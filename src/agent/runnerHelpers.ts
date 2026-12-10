import os from 'node:os';
import path from 'node:path';
import { getFileDiagnostics } from '../skills/codeIntel.js';
import { ToolExecutionPipeline, type ApprovalChannel } from './toolPipeline.js';
import { buildSafeChildEnv, redactSecrets } from '../utils/redact.js';
import type { OMAgent } from '../agent.js';
import type { AgentRunOptions, AgentRunResult, ToolCall } from '../types.js';

export interface ToolExecutionOutcome {
  tc: ToolCall;
  result: Record<string, any> & { success?: boolean; error?: string };
  durationMs: number;
  repeated: boolean;
}

export interface VerificationGateSummary {
  passed: boolean;
  attempts: number;
  results: Array<{ command: string; exitCode: number; output: string }>;
}

/**
 * Detect unambiguously pure conversational turns (greetings, simple chitchat)
 * that do not reference files, code, shell commands, web URLs, or memory so
 * step 1 can skip sending 50+ tool JSON schemas (~3.5K tokens saved per turn).
 */
export function isPureConversationalPrompt(prompt: string): boolean {
  const s = String(prompt || '').trim();
  if (!s || s.length > 160) return false;
  if (/[/\\.`]|https?:\/\/|@\w|^\/[a-z]/i.test(s)) return false;
  if (/\b(file|folder|dir|repo|code|bug|fix|edit|patch|write|read|run|exec|test|build|lint|git|commit|push|branch|install|search|grep|find|memory|remember|recall|email|gmail|browser|click|open|url|fetch|mcp|skill|agent|harness|benchmark|config|error|stack|trace|function|class|api|server|gateway|docker|ssh|terminal)\b/i.test(s)) {
    return false;
  }
  return /^(?:hi|hey|hello|yo|sup|good\s+(?:morning|afternoon|evening|night)|thanks?(?:\s+you)?|thx|ok(?:ay)?|cool|nice|great|bye|goodbye|how\s+are\s+you|who\s+are\s+you|what(?:'s|\s+is)\s+up)\b/i.test(s);
}

/**
 * Deterministic FastPathRouter short-circuit (0 LLM tokens for unambiguous routes).
 */
export async function tryExecuteFastPath(
  agent: OMAgent,
  trimmedPrompt: string,
  options: AgentRunOptions
): Promise<AgentRunResult | null> {
  const fastRunId = `fp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const fpOutcome = await agent.fastPath.tryHandle(agent, trimmedPrompt, {
    runId: fastRunId,
    confirmCommand: options.confirmCommand,
    approvalChannel: (options as Record<string, any>).approvalChannel as ApprovalChannel | undefined
  });
  if (!fpOutcome.handled) return null;

  const answerText = fpOutcome.content || '';
  const nowIso = new Date().toISOString();
  agent.history.push({ role: 'user', content: trimmedPrompt });
  agent.history.push({
    role: 'assistant',
    content: answerText,
    provider: 'fast-path',
    model: fpOutcome.routeId || 'deterministic',
    target: 'local',
    timestamp: nowIso
  });
  agent.answers.push({
    prompt: trimmedPrompt,
    answer: answerText,
    provider: 'fast-path',
    model: fpOutcome.routeId || 'deterministic',
    timestamp: nowIso
  });
  const fpCompletion: AgentRunResult = {
    content: answerText,
    answer: answerText,
    provider: 'fast-path',
    model: fpOutcome.routeId || 'deterministic',
    target: 'local',
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    steps: [],
    totalSteps: 0,
    sessionId: agent.sessionId,
    runId: fastRunId,
    fastPathUsed: true,
    fastPathRouteId: fpOutcome.routeId,
    fastPathConfidence: fpOutcome.confidence,
    zeroToken: true,
    answers: agent.answers,
    success: fpOutcome.success !== false
  };
  agent.emit('done', fpCompletion);
  agent._recordActivity('fast_path_hit', {
    sessionId: agent.sessionId,
    runId: fastRunId,
    routeId: fpOutcome.routeId,
    strategy: fpOutcome.strategy,
    confidence: fpOutcome.confidence,
    durationMs: fpOutcome.durationMs,
    zeroToken: true
  });
  await agent.eventBus?.flush?.();
  return fpCompletion;
}

/**
 * Deterministic Post-Edit Verification Gate: runs configured shell checks after code edits
 * before allowing the ReAct loop to conclude.
 */
export async function runPostEditVerificationGate(
  agent: OMAgent,
  params: {
    currentStep: number;
    attempt: number;
    commands: string[];
    mutatedFiles: Set<string>;
    timeoutMs: number;
  }
): Promise<VerificationGateSummary> {
  const shell = os.platform() === 'win32' ? 'powershell.exe' : '/bin/bash';
  const verifyEnv = buildSafeChildEnv(process.env);
  const verifyResults: Array<{ command: string; exitCode: number; output: string }> = [];
  let allPassed = true;

  agent.emit('verification_start', {
    step: params.currentStep,
    attempt: params.attempt,
    commands: params.commands,
    mutatedFiles: Array.from(params.mutatedFiles)
  });
  agent._recordActivity('verification_start', {
    step: params.currentStep,
    attempt: params.attempt,
    commands: params.commands
  });

  for (const cmd of params.commands) {
    const execRes = await agent.execution.exec(cmd, {
      cwd: agent.config.workspaceDir || process.cwd(),
      shell,
      env: verifyEnv,
      timeoutMs: params.timeoutMs
    });
    const combinedOut = redactSecrets([execRes.stdout, execRes.stderr].filter(Boolean).join('\n').trim()).slice(0, 4000);
    verifyResults.push({ command: cmd, exitCode: execRes.exitCode, output: combinedOut });
    if (execRes.exitCode !== 0 || execRes.timedOut) {
      allPassed = false;
      break;
    }
  }

  const summary: VerificationGateSummary = {
    passed: allPassed,
    attempts: params.attempt,
    results: verifyResults
  };
  agent.emit('verification_result', { step: params.currentStep, ...summary });
  agent._recordActivity('verification_result', { step: params.currentStep, ...summary });
  return summary;
}

function extractWritePaths(tc: ToolCall, baseDir: string): string[] {
  const args = tc.args || {};
  const raw: string[] = [];
  for (const key of ['path', 'from', 'to', 'outputPath']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      raw.push(path.resolve(baseDir, args[key].trim()).toLowerCase());
    }
  }
  return raw;
}

/**
 * Execute a step's tool calls with parallel read_only batching and disjoint-path
 * parallel write batching (followed by a single end-of-batch diagnostics pass).
 */
export async function executeToolBatch(
  agent: OMAgent,
  toolCalls: ToolCall[],
  options: {
    useParallel: boolean;
    resolveToolCall: (tc: ToolCall, deferDiagnostics: boolean) => Promise<ToolExecutionOutcome>;
  }
): Promise<ToolExecutionOutcome[]> {
  const { useParallel, resolveToolCall } = options;
  const confirmToolsSet = new Set<string>(
    Array.isArray(agent.config.security?.requireConfirmationForTools)
      ? agent.config.security.requireConfirmationForTools
      : []
  );
  const workspaceBase = agent.config.workspaceDir || process.cwd();
  const executionResults: ToolExecutionOutcome[] = [];

  if (!useParallel || toolCalls.length <= 1) {
    for (const tc of toolCalls) {
      executionResults.push(await resolveToolCall(tc, false));
    }
    return executionResults;
  }

  let idx = 0;
  while (idx < toolCalls.length) {
    const tc = toolCalls[idx];
    const sideEffect = ToolExecutionPipeline.classifyTool(agent, tc.name, tc.args);
    if (sideEffect === 'read_only') {
      const readBatch = [tc];
      idx++;
      while (
        idx < toolCalls.length &&
        ToolExecutionPipeline.classifyTool(agent, toolCalls[idx].name, toolCalls[idx].args) === 'read_only'
      ) {
        readBatch.push(toolCalls[idx]);
        idx++;
      }
      if (readBatch.length > 1) {
        executionResults.push(...(await Promise.all(readBatch.map((c) => resolveToolCall(c, false)))));
      } else {
        executionResults.push(await resolveToolCall(readBatch[0], false));
      }
    } else if (sideEffect === 'write_path' && !confirmToolsSet.has(tc.name)) {
      const writeBatch: ToolCall[] = [tc];
      const claimedPaths = new Set<string>(extractWritePaths(tc, workspaceBase));
      idx++;
      while (idx < toolCalls.length) {
        const nextTc = toolCalls[idx];
        if (
          ToolExecutionPipeline.classifyTool(agent, nextTc.name, nextTc.args) !== 'write_path' ||
          confirmToolsSet.has(nextTc.name)
        ) {
          break;
        }
        const nextPaths = extractWritePaths(nextTc, workspaceBase);
        if (nextPaths.length === 0 || nextPaths.some((p) => claimedPaths.has(p))) {
          break;
        }
        for (const p of nextPaths) claimedPaths.add(p);
        writeBatch.push(nextTc);
        idx++;
      }
      if (writeBatch.length > 1) {
        const batchResults = await Promise.all(writeBatch.map((c) => resolveToolCall(c, true)));
        const diagTargets = batchResults.filter(
          (r) =>
            r.result?.success !== false &&
            (r.tc.name === 'write_file' || r.tc.name === 'patch_file') &&
            typeof r.result?.path === 'string'
        );
        if (diagTargets.length > 0) {
          const lspMgr = (agent.runtime as { lspManager?: any } | undefined)?.lspManager;
          await Promise.all(
            diagTargets.map(async (entry) => {
              try {
                const diags = await getFileDiagnostics(entry.result.path, workspaceBase, 10, undefined, undefined, lspMgr);
                if (diags.length > 0) {
                  entry.result = { ...entry.result, diagnostics: diags };
                }
              } catch {
                // non-fatal diagnostics error
              }
            })
          );
        }
        executionResults.push(...batchResults);
      } else {
        executionResults.push(await resolveToolCall(writeBatch[0], false));
      }
    } else {
      executionResults.push(await resolveToolCall(tc, false));
      idx++;
    }
  }

  return executionResults;
}
