import { compactHistory } from './compaction.js';
import { buildIncrementalRepoMap } from '../skills/codeIntel.js';
import { ModelRouter } from '../providers/router.js';
import { OMSelfHealer, type SelfHealResult } from '../selfHeal.js';
import { ToolExecutionPipeline, type ApprovalChannel } from './toolPipeline.js';
import { markPendingStep, type CheckpointBudgets } from './checkpoint.js';
import {
  tryExecuteFastPath,
  runPostEditVerificationGate,
  executeToolBatch,
  isPureConversationalPrompt
} from './runnerHelpers.js';
import {
  buildAbortedRunResult,
  createRunTelemetryTracker,
  finalizeRunWorktree,
  persistRunCheckpoint,
  recoverFromPendingCrash,
  warnOnWorkspaceDrift,
  type ActiveWorktreeLease,
  type RunUsageCounters
} from './runnerLifecycle.js';
import {
  checkRepeatLoopBreaker,
  processToolExecutionResults
} from './runnerStep.js';
import type { OMAgent } from '../agent.js';
import type { AgentRunOptions, AgentRunResult, ChatMessage, ToolCall } from '../types.js';

/**
 * Execute a single user prompt through the autonomous ReAct loop.
 */
export async function executeAgentRun(
  agent: OMAgent,
  prompt: string,
  options: AgentRunOptions = {}
): Promise<AgentRunResult> {
  const rawMaxSteps = options.maxSteps ?? agent.config.maxSteps ?? 50;
  const maxSteps = rawMaxSteps === 0 ? Infinity : Math.max(1, Number(rawMaxSteps) || 50);
  const resumeCp = options.resumeCheckpoint || null;
  const steps: Array<Record<string, unknown>> = Array.isArray(resumeCp?.steps) ? [...resumeCp.steps] : [];
  const trimmedPrompt = (prompt || resumeCp?.prompt || '').trim();

  const controlResponse = await agent._handleSlashControl(trimmedPrompt);
  if (controlResponse) return controlResponse;

  // Deterministic FastPathRouter (0 LLM tokens for unambiguous high-confidence routes)
  const allowFastPath = !options.disableFastPath
    && !resumeCp
    && !(Array.isArray(agent.hooks) && agent.hooks.length > 0)
    && !(Array.isArray(options.attachments) && options.attachments.length > 0)
    && Boolean(agent.fastPath?.isEnabled?.());
  if (allowFastPath) {
    const fpCompletion = await tryExecuteFastPath(agent, trimmedPrompt, options);
    if (fpCompletion) return fpCompletion;
  }

  // Resolve workflow slash directives (e.g. /state, /no-overthinking, /deepapi)
  let effectivePrompt = prompt || resumeCp?.prompt || '';
  const slashMatch = trimmedPrompt.match(/^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/);
  if (slashMatch) {
    const workflowSkill = agent.skills.get(slashMatch[1].toLowerCase());
    if (workflowSkill && workflowSkill.type === 'workflow') {
      const extraArgs = (slashMatch[2] || '').trim();
      effectivePrompt = `[Workflow Directive (${workflowSkill.name})]\n${workflowSkill.body}${extraArgs ? `\n\nUser Context/Instruction: ${extraArgs}` : ''}`.trim();
    }
  }

  if (resumeCp && Array.isArray(resumeCp.history) && resumeCp.history.length > 0) {
    agent.history = [...resumeCp.history] as ChatMessage[];
    if (Array.isArray(resumeCp.answers)) {
      agent.answers = [...resumeCp.answers];
    }
    const lastRole = agent.history[agent.history.length - 1]?.role;
    if (prompt && lastRole === 'assistant' && (prompt !== resumeCp.prompt || resumeCp.status === 'completed')) {
      agent.history.push({ role: 'user', content: effectivePrompt });
    }
  } else {
    const userMessage: ChatMessage = { role: 'user', content: effectivePrompt };
    if (Array.isArray(options.attachments) && options.attachments.length > 0) {
      userMessage.attachments = options.attachments;
    }
    agent.history.push(userMessage);
  }
  agent.memory.logDailyAsync(`User Task: "${(prompt || effectivePrompt).slice(0, 100)}"`).catch(() => {});

  let currentStep = typeof resumeCp?.currentStep === 'number' ? resumeCp.currentStep : 0;
  let finalAnswer = '';
  let activeTurnProvider = agent.config.provider;
  let activeTurnModel = agent.config.model;
  let activeProviderInstance = agent.provider;
  let lastResponseId: string | undefined = undefined;
  const fallbackEvents: Array<Record<string, unknown>> = [];
  const healEvents: SelfHealResult[] = [];
  let healAttempts = 0;

  const selfHealOverride = options.selfHeal === true
    ? { enabled: true }
    : options.selfHeal === false
      ? { enabled: false }
      : options.selfHeal && typeof options.selfHeal === 'object'
        ? options.selfHeal
        : undefined;
  const effectiveSelfHeal = { ...agent.config?.selfHeal, ...selfHealOverride };
  const maxHealAttempts = Number(effectiveSelfHeal.maxHealAttempts ?? 1);
  const canSelfHeal = (source: 'tool_failure' | 'unhandled_error') => {
    if (!effectiveSelfHeal.enabled) return false;
    if (agent._isSelfHealing || (options.subagentDepth || 0) > 0) return false;
    if (healAttempts >= maxHealAttempts) return false;
    return source === 'tool_failure'
      ? effectiveSelfHeal.healOnToolFailure !== false
      : effectiveSelfHeal.healOnUnhandledError !== false;
  };

  const runId = resumeCp?.runId || `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const originalWorkspaceDir = agent.config.workspaceDir;
  let activeWorktree: ActiveWorktreeLease | null = null;
  const useWorktree = options.worktree === true || (agent.config.worktreeIsolation === true && options.worktree !== false);
  if (useWorktree && agent.runtime?.worktreePool?.isAvailable?.()) {
    try {
      activeWorktree = agent.runtime.worktreePool.acquire(runId);
      agent.config.workspaceDir = activeWorktree.worktreePath;
      agent._recordActivity('worktree_created', { sessionId: agent.sessionId, runId, ...activeWorktree });
    } catch (wtErr: any) {
      agent._recordActivity('worktree_error', { sessionId: agent.sessionId, runId, error: wtErr.message });
    }
  }

  const seenToolSignatures = new Map<string, number>();
  const mutatedFiles = new Set<string>();
  const isPlanMode = Boolean((options as Record<string, any>).planMode ?? agent.config.planMode);
  const verificationCfg = {
    ...agent.config.verification,
    ...(options as Record<string, any>).verification
  };
  const verificationCommands: string[] = Array.isArray(verificationCfg.onCodeEdit)
    ? verificationCfg.onCodeEdit.filter((c: unknown): c is string => typeof c === 'string' && c.trim().length > 0)
    : [];
  const verificationEnabled = verificationCfg.enabled !== false && verificationCommands.length > 0 && !isPlanMode;
  const maxVerificationRetries = Math.max(0, Number(verificationCfg.maxRetries ?? 2));
  const verificationTimeoutMs = Math.max(5000, Number(verificationCfg.timeoutMs ?? 120000));
  let verificationAttempts = 0;
  let intentNudgeCount = 0;
  let lastVerificationSummary: { passed: boolean; attempts: number; results: Array<{ command: string; exitCode: number; output: string }> } | null = null;

  let activeTools = agent.getFormattedTools();
  if (isPlanMode) {
    const MUTATING_TOOLS = new Set(['write_file', 'patch_file', 'delete_file', 'move_file', 'exec_command', 'terminal_start', 'terminal_write', 'desktop_click', 'desktop_type', 'desktop_hotkey']);
    activeTools = activeTools.filter((t: any) => !MUTATING_TOOLS.has(t.name || t.function?.name));
  }
  const useDynamicShortlisting =
    (agent.config as Record<string, any>).immutableToolPrefix === false ||
    (agent.config.systemOne as Record<string, any> | undefined)?.dynamicToolShortlisting === true;
  if (useDynamicShortlisting && agent.systemOne?.isConfigured() && effectivePrompt) {
    activeTools = await agent.systemOne.shortlistTools(effectivePrompt, activeTools, undefined, { maxWaitMs: 150 });
  }

  const initialPromptParts = agent.buildPromptParts({ query: effectivePrompt });
  const systemPrompt = isPlanMode
    ? `${initialPromptParts.staticSystemPrompt}\n\n[PLAN MODE ACTIVE — READ-ONLY]\nYou are in Plan Mode. Inspect the codebase using read-only tools only, do NOT modify files, and produce a clear, numbered implementation plan listing exact files to edit, key changes, and verification steps. Wait for user approval before execution.`
    : initialPromptParts.staticSystemPrompt;
  let dynamicContext = initialPromptParts.dynamicContext;
  if ((agent.config as Record<string, any>).autoRepoMap === true && agent.history.length <= 2) {
    try {
      const repoMapRes = await buildIncrementalRepoMap(
        agent.config.workspaceDir || process.cwd(),
        agent.execution,
        { maxFiles: Number((agent.config as Record<string, any>).autoRepoMapMaxFiles || 25), maxSymbolsPerFile: 8 }
      );
      if (repoMapRes.map) {
        const repoMapBlock = `<REPO_MAP files="${repoMapRes.returnedFiles}/${repoMapRes.totalScanned}">\n${repoMapRes.map}\n</REPO_MAP>`;
        dynamicContext = dynamicContext ? `${dynamicContext}\n\n${repoMapBlock}` : repoMapBlock;
      }
    } catch {
      // non-fatal repo-map error
    }
  }
  let promptNeedsRefresh = false;

  const runUsage: RunUsageCounters = resumeCp?.usage
    ? {
        promptTokens: Number(resumeCp.usage.promptTokens || 0),
        completionTokens: Number(resumeCp.usage.completionTokens || 0),
        totalTokens: Number(resumeCp.usage.totalTokens || 0),
        cachedTokens: Number((resumeCp.usage as any).cachedTokens || 0),
        cacheCreationTokens: Number((resumeCp.usage as any).cacheCreationTokens || 0)
      }
    : { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, cacheCreationTokens: 0 };

  const telemetry = createRunTelemetryTracker();
  const startPayload = { prompt: prompt || effectivePrompt, sessionId: agent.sessionId, provider: agent.config.provider, model: agent.config.model };
  agent.emit('start', startPayload);
  agent._recordActivity('start', startPayload);

  const startedAt = resumeCp?.startedAt || new Date().toISOString();
  const runWallStart = Date.now();
  const effectiveBudgets: CheckpointBudgets = {
    ...resumeCp?.budgets,
    ...(options.budgets && typeof options.budgets === 'object' ? options.budgets : {})
  };
  const maxBudgetTokens = Number(effectiveBudgets.maxTokens || 0);
  const maxBudgetDurationMs = Number(
    effectiveBudgets.maxDurationMs !== undefined
      ? effectiveBudgets.maxDurationMs
      : options.detached ? 30 * 60 * 1000 : 0
  );
  const maxConsecutiveErrors = Number(
    effectiveBudgets.maxConsecutiveErrors !== undefined
      ? effectiveBudgets.maxConsecutiveErrors
      : options.detached ? 4 : 6
  );
  const maxIdenticalToolRepeats = 4;
  let consecutiveErrors = 0;

  agent.lastRunId = runId;
  recoverFromPendingCrash(agent, resumeCp);
  agent.snapshots.startRun(runId, { sessionId: agent.sessionId, prompt: (prompt || effectivePrompt).slice(0, 120) });
  warnOnWorkspaceDrift(agent, resumeCp);

  const cpCtx = {
    agent,
    options,
    resumeCp,
    runId,
    prompt,
    effectivePrompt,
    startedAt,
    maxSteps,
    effectiveBudgets,
    runUsage,
    steps,
    getActiveProvider: () => activeTurnProvider,
    getActiveModel: () => activeTurnModel,
    getCurrentStep: () => currentStep
  };

  const pauseRun = (pauseReason: string, notice: string) => {
    persistRunCheckpoint(cpCtx, 'paused', { pauseReason, pendingStep: null });
    agent._recordActivity('paused', { sessionId: agent.sessionId, step: currentStep, pauseReason, reason: notice });
    agent.emit('paused', { sessionId: agent.sessionId, step: currentStep, pauseReason, reason: notice });
    return {
      content: notice,
      answer: notice,
      provider: activeTurnProvider,
      model: activeTurnModel,
      target: agent._getTarget(activeTurnProvider),
      usage: runUsage,
      steps,
      totalSteps: currentStep,
      sessionId: agent.sessionId,
      runId,
      paused: true,
      pauseReason,
      checkpointStatus: 'paused',
      success: false
    };
  };

  persistRunCheckpoint(cpCtx, 'running', { pendingStep: null, pauseReason: null });

  const runAbortController = new AbortController();
  agent._activeAbortController = runAbortController;
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, runAbortController.signal])
    : runAbortController.signal;

  try {
    while (currentStep < maxSteps) {
      if (maxBudgetDurationMs > 0 && Date.now() - runWallStart >= maxBudgetDurationMs) {
        return pauseRun('budget_time', `[OM Notice] Paused after reaching wall-clock budget (${maxBudgetDurationMs}ms). Resume to continue.`);
      }
      if (maxBudgetTokens > 0 && runUsage.totalTokens >= maxBudgetTokens) {
        return pauseRun('budget_tokens', `[OM Notice] Paused after reaching token budget (${runUsage.totalTokens}/${maxBudgetTokens} tokens). Resume to continue.`);
      }
      if (maxConsecutiveErrors > 0 && consecutiveErrors >= maxConsecutiveErrors) {
        return pauseRun('loop_circuit_breaker', `[OM Notice] Paused by loop circuit breaker after ${consecutiveErrors} consecutive tool-error steps.`);
      }

      if (combinedSignal.aborted) {
        persistRunCheckpoint(cpCtx, 'aborted', { finishedAt: new Date().toISOString() });
        agent._recordActivity('aborted', { step: currentStep, reason: 'Run aborted' });
        agent.emit('aborted', { step: currentStep, reason: 'Run aborted' });
        return buildAbortedRunResult({ agent, provider: activeTurnProvider, model: activeTurnModel, usage: runUsage, steps, currentStep, runId });
      }

      while (agent._steeringQueue.length > 0) {
        const note = agent._steeringQueue.shift();
        agent.history.push({ role: 'user', content: `[Live Steering Directive]: ${note}` });
        agent._recordActivity('steer', { step: currentStep + 1, note });
      }

      currentStep++;
      const stepStartPayload = { step: currentStep, maxSteps: Number.isFinite(maxSteps) ? maxSteps : 0, provider: activeTurnProvider, model: activeTurnModel };
      agent.emit('step_start', stepStartPayload);
      agent._recordActivity('step_start', stepStartPayload);

      if (promptNeedsRefresh) {
        const refreshed = agent.buildPromptParts({ query: effectivePrompt });
        dynamicContext = refreshed.dynamicContext;
        promptNeedsRefresh = false;
      }

      const compactionRes = await compactHistory(agent);
      if (compactionRes?.compacted) {
        lastResponseId = undefined;
        telemetry.compactionCount += 1;
      }
      if (typeof (compactionRes as any)?.staleEvicted === 'number') {
        telemetry.staleReadsEvicted += (compactionRes as any).staleEvicted;
      }
      telemetry.updatePeakContext(agent.history);

      const shouldStream = options.stream !== false && !options.responseFormat;
      const onStatus = (message: string) => {
        if (!message) return;
        agent.emit('status', { step: currentStep, message, provider: activeTurnProvider, model: activeTurnModel });
      };
      const onToken = shouldStream
        ? (token: string) => {
            if (typeof options.onToken === 'function') options.onToken(token, currentStep);
            agent.emit('token', { step: currentStep, token, provider: activeTurnProvider, model: activeTurnModel });
          }
        : undefined;

      const useParallel = options.parallelToolExecution ?? agent.config.parallelToolExecution ?? true;
      const allowSpeculativeReads =
        useParallel &&
        (options as Record<string, any>).speculativeReads !== false &&
        (agent.config as Record<string, any>).speculativeReads !== false;
      const speculativeReads = new Map<string, Promise<{ tc: any; result: any; durationMs: number; repeated: boolean }>>();
      const emittedToolStartIds = new Set<string>();

      const runToolCall = async (tc: ToolCall, deferDiagnostics = false) => {
        const sig = `${tc.name}:${JSON.stringify(tc.args || {})}`;
        const prevCount = seenToolSignatures.get(sig) || 0;
        seenToolSignatures.set(sig, prevCount + 1);

        const pipelineRes = await ToolExecutionPipeline.execute({
          agent,
          toolCall: tc,
          step: currentStep,
          runId,
          effectivePrompt,
          signal: combinedSignal,
          subagentDepth: options.subagentDepth || 0,
          confirmCommand: options.confirmCommand,
          approvalChannel: (options as Record<string, any>).approvalChannel as ApprovalChannel | undefined,
          canSelfHeal,
          onSelfHealAttempt: () => { healAttempts++; },
          effectiveSelfHeal,
          deferDiagnostics
        });
        if (pipelineRes.healEvent) healEvents.push(pipelineRes.healEvent);
        return {
          tc: pipelineRes.tc,
          result: pipelineRes.result,
          durationMs: pipelineRes.durationMs,
          repeated: prevCount >= 1
        };
      };

      const onToolCallReady = allowSpeculativeReads
        ? (tc: ToolCall) => {
            if (!tc?.id || !tc?.name || speculativeReads.has(tc.id)) return;
            if (ToolExecutionPipeline.classifyTool(agent, tc.name, tc.args) !== 'read_only') return;
            emittedToolStartIds.add(tc.id);
            const toolStartPayload = { id: tc.id, step: currentStep, name: tc.name, args: tc.args, speculative: true };
            agent.emit('tool_start', toolStartPayload);
            agent._recordActivity('tool_start', toolStartPayload);
            speculativeReads.set(
              tc.id,
              runToolCall(tc, false).catch((err: any) => ({
                tc,
                result: { success: false, error: err?.message || String(err) },
                durationMs: 0,
                repeated: false
              }))
            );
          }
        : undefined;

      let response;
      try {
        const modelHookCtx = await agent._runHooks('beforeModel', {
          step: currentStep,
          messages: agent.history,
          tools: activeTools,
          systemPrompt,
          dynamicContext
        });

        const currentPhase = ModelRouter.classifyExecutionPhase({
          step: currentStep,
          isPlanMode,
          prompt: effectivePrompt,
          history: agent.history,
          mutatedFilesCount: mutatedFiles.size,
          lastVerificationFailed: lastVerificationSummary?.passed === false
        });

        const skipToolsThisTurn =
          currentStep === 1 &&
          (agent.config as Record<string, any>).trimToolsOnPureChat !== false &&
          !(Array.isArray(options.attachments) && options.attachments.length > 0) &&
          !(Array.isArray(agent.hooks) && agent.hooks.length > 0) &&
          isPureConversationalPrompt(trimmedPrompt);

        // Isolate mid-session model switches: label prior assistant turns generated by a different
        // model and inject a strict handoff directive so the new model never adopts the old model's persona.
        const switchedFromModels = new Set<string>();
        const hookMessages = Array.isArray(modelHookCtx.messages) ? modelHookCtx.messages : [];
        const outgoingMessages = hookMessages.map((msg: any) => {
          if (
            msg?.role === 'assistant' &&
            typeof msg.model === 'string' &&
            msg.model.trim() &&
            msg.model.trim().toLowerCase() !== String(activeTurnModel || '').trim().toLowerCase()
          ) {
            switchedFromModels.add(msg.model);
            if (typeof msg.content === 'string' && msg.content.trim()) {
              return {
                ...msg,
                content: `[Previous response by ${msg.model}]:\n${msg.content}`
              };
            }
          }
          return msg;
        });

        let outgoingSystemPrompt = modelHookCtx.systemPrompt;
        if (switchedFromModels.size > 0) {
          lastResponseId = undefined;
          const prevList = Array.from(switchedFromModels).join(', ');
          const handoffNotice =
            `[Model Switch Notice] You are now '${activeTurnModel}' (${activeTurnProvider}). ` +
            `Earlier assistant messages marked [Previous response by ...] were generated by a different model (${prevList}). ` +
            `Answer strictly as '${activeTurnModel}'; never claim to be or copy the identity/answers of ${prevList}.`;
          outgoingSystemPrompt = outgoingSystemPrompt
            ? `${handoffNotice}\n\n${outgoingSystemPrompt}`
            : handoffNotice;
        }

        response = await agent.router.chat(
          activeProviderInstance,
          {
            messages: outgoingMessages,
            tools: skipToolsThisTurn ? [] : modelHookCtx.tools,
            systemPrompt: outgoingSystemPrompt,
            dynamicContext: modelHookCtx.dynamicContext,
            temperature: options.temperature ?? agent.config.temperature,
            effort: options.effort ?? agent.config.effort,
            maxTokens: options.maxTokens,
            responseFormat: options.responseFormat,
            promptCacheKey: agent.sessionId,
            ...(lastResponseId ? { previousResponseId: lastResponseId } : {}),
            onToken,
            onStatus,
            onToolCallReady,
            signal: combinedSignal
          },
          {
            sessionId: agent.sessionId,
            phase: currentPhase,
            getToolsForProvider: (pName: string) => agent.getFormattedTools(pName),
            maxRetries: options.maxRetries ?? agent.config.routing?.maxRetries,
            contextLimitTokens: options.contextLimitTokens ?? agent.config.routing?.contextLimitTokens,
            disableFailover: options.disableFailover
          }
        );

        await agent._runHooks('afterModel', { step: currentStep, response });

        const stepUsage = agent._accumulateUsage(response.usage);
        if (stepUsage) {
          runUsage.promptTokens += stepUsage.promptTokens;
          runUsage.completionTokens += stepUsage.completionTokens;
          runUsage.totalTokens += stepUsage.totalTokens;
          runUsage.cachedTokens += stepUsage.cachedTokens || 0;
          runUsage.cacheCreationTokens += stepUsage.cacheCreationTokens || 0;
          agent.eventBus?.publish('llm_call', {
            provider: activeTurnProvider,
            model: activeTurnModel,
            promptTokens: stepUsage.promptTokens,
            completionTokens: stepUsage.completionTokens,
            totalTokens: stepUsage.totalTokens,
            cachedTokens: stepUsage.cachedTokens || 0,
            step: currentStep
          }, { sessionId: agent.sessionId, runId, provider: activeTurnProvider, model: activeTurnModel });
        }

        if (typeof response.responseId === 'string' && response.responseId) {
          lastResponseId = response.responseId;
        }

        if (response.fallbackUsed && response.fallbackInfo) {
          lastResponseId = undefined;
          fallbackEvents.push(response.fallbackInfo);
          activeTurnProvider = response.routedProvider;
          activeTurnModel = response.routedModel;
          if (
            activeTurnProvider &&
            (activeTurnProvider !== activeProviderInstance.name || activeTurnModel !== activeProviderInstance.model)
          ) {
            activeProviderInstance =
              response.routedProviderInstance ||
              agent.router.getOrCreateProvider({ provider: activeTurnProvider, model: activeTurnModel });
            activeTools = agent.getFormattedTools(activeTurnProvider);
          }
        } else if (activeProviderInstance === agent.provider && agent.provider.model && agent.provider.model !== agent.config.model) {
          agent.config.model = agent.provider.model;
          activeTurnModel = agent.provider.model;
          agent._emitConfigUpdate();
        }
        // Strip any parroted "[Previous response by ...]:" label that small local models may mimic
        if (typeof response?.content === 'string' && /^\s*\[Previous response by [^\]]+\]:\s*/i.test(response.content)) {
          response.content = response.content.replace(/^\s*\[Previous response by [^\]]+\]:\s*/i, '');
        }
      } catch (err: any) {
        await agent._runHooks('onError', { step: currentStep, error: err });
        if (err.name === 'AbortError' || combinedSignal.aborted) {
          agent._recordActivity('aborted', { step: currentStep, reason: err.message });
          agent.emit('aborted', { step: currentStep, reason: err.message });
          return buildAbortedRunResult({ agent, provider: activeTurnProvider, model: activeTurnModel, usage: runUsage, steps, currentStep, runId });
        }
        if (err.code !== 'ALL_PROVIDERS_FAILED' && canSelfHeal('unhandled_error')) {
          healAttempts++;
          const healResult = await OMSelfHealer.heal(
            agent,
            { error: err, source: 'unhandled_error', step: currentStep, runId, subagentDepth: options.subagentDepth || 0, signal: combinedSignal },
            effectiveSelfHeal
          );
          if (healResult.healed) {
            healEvents.push(healResult);
            agent.history.push({
              role: 'user',
              content: `[OM Self-Heal Notice]: Intercepted runtime error (${err.message}). Diagnostic sub-agent patched ${healResult.offendingFile || 'the offending file'}, verified with test suite, and${healResult.committed ? ` committed (${healResult.commitHash})` : ' applied the fix'}. Resuming execution.`
            });
            currentStep = Math.max(0, currentStep - 1);
            continue;
          }
        }
        agent._recordActivity('error', { step: currentStep, error: err.message });
        persistRunCheckpoint(cpCtx, 'failed', { error: err.message, finishedAt: new Date().toISOString() });
        if (agent.listenerCount('error') > 0) {
          agent.emit('error', { step: currentStep, error: err.message });
        }
        throw err;
      }

      const { content, toolCalls = [], rawParts } = response;
      const cleanThought = agent._conciseOutput(content);

      if (cleanThought && toolCalls.length > 0) {
        const thoughtPayload = { step: currentStep, content: cleanThought, provider: activeTurnProvider, model: activeTurnModel };
        agent.emit('thought', thoughtPayload);
        agent._recordActivity('thought', thoughtPayload);
      }

      // Final synthesis when no tool calls remain
      if (toolCalls.length === 0) {
        if (verificationEnabled && mutatedFiles.size > 0 && verificationAttempts <= maxVerificationRetries) {
          verificationAttempts++;
          lastVerificationSummary = await runPostEditVerificationGate(agent, {
            currentStep,
            attempt: verificationAttempts,
            commands: verificationCommands,
            mutatedFiles,
            timeoutMs: verificationTimeoutMs
          });

          if (!lastVerificationSummary.passed && verificationAttempts <= maxVerificationRetries) {
            const failed = lastVerificationSummary.results[lastVerificationSummary.results.length - 1];
            agent.history.push({
              role: 'assistant',
              content: cleanThought || '(Attempting to conclude after edits)',
              provider: activeTurnProvider,
              model: activeTurnModel,
              timestamp: new Date().toISOString()
            });
            agent.history.push({
              role: 'user',
              content: `[OM Verification Gate Failed — Attempt ${verificationAttempts}/${maxVerificationRetries}]\nCommand \`${failed.command}\` exited with code ${failed.exitCode}.\nOutput:\n${failed.output || '(no output)'}\n\nFix the issue and re-verify before concluding.`
            });
            continue;
          }
        }

        // Rescue small/local models that narrate an intended next tool action ("Let me search...")
        // without actually emitting a tool call, capping at 1 nudge per run to prevent loops.
        const looksLikeUnfulfilledIntent =
          intentNudgeCount < 1 &&
          activeTools.length > 0 &&
          cleanThought.length > 0 &&
          cleanThought.length < 320 &&
          /\b(?:let me|let's|i(?:'ll| will) (?:now )?)(?:search|check|look up|open|run|read|inspect|try|query|fetch|find)\b/i.test(cleanThought);
        if (looksLikeUnfulfilledIntent && (!maxSteps || currentStep < maxSteps)) {
          intentNudgeCount++;
          agent.history.push({
            role: 'assistant',
            content: cleanThought,
            provider: activeTurnProvider,
            model: activeTurnModel,
            timestamp: new Date().toISOString()
          });
          agent.history.push({
            role: 'user',
            content: '[Continue] You stated a next action without calling a tool. Either emit the tool call now, or give your direct final answer to the user.'
          });
          continue;
        }

        finalAnswer = cleanThought || '(Agent completed task with no verbal output)';
        if (currentStep > 1 && cleanThought) {
          const synthPayload = { step: currentStep, content: 'Synthesizing final response.', provider: activeTurnProvider, model: activeTurnModel };
          agent.emit('thought', synthPayload);
          agent._recordActivity('thought', synthPayload);
        }
        agent.history.push({
          role: 'assistant',
          content: finalAnswer,
          provider: activeTurnProvider,
          model: activeTurnModel,
          target: agent._getTarget(activeTurnProvider),
          timestamp: new Date().toISOString(),
          ...(rawParts ? { rawParts } : {})
        });
        steps.push({
          step: currentStep,
          thought: cleanThought,
          answer: finalAnswer,
          provider: activeTurnProvider,
          model: activeTurnModel,
          toolCalls: [],
          final: true
        });
        persistRunCheckpoint(cpCtx, 'running');
        break;
      }

      agent.history.push({
        role: 'assistant',
        content: cleanThought,
        provider: activeTurnProvider,
        model: activeTurnModel,
        target: agent._getTarget(activeTurnProvider),
        timestamp: new Date().toISOString(),
        toolCalls,
        ...(rawParts ? { rawParts } : {})
      });

      for (const tc of toolCalls) {
        if (!emittedToolStartIds.has(tc.id)) {
          const toolStartPayload = { id: tc.id, step: currentStep, name: tc.name, args: tc.args };
          agent.emit('tool_start', toolStartPayload);
          agent._recordActivity('tool_start', toolStartPayload);
        }
      }

      const resolveToolCall = (tc: ToolCall, deferDiagnostics = false) => {
        const spec = tc?.id ? speculativeReads.get(tc.id) : undefined;
        if (spec) {
          speculativeReads.delete(tc.id);
          return spec;
        }
        return runToolCall(tc, deferDiagnostics);
      };

      if (options.checkpoint !== false && agent.config?.memoryDir) {
        markPendingStep(agent.config.memoryDir, agent.sessionId, currentStep);
      }

      const executionResults = await executeToolBatch(agent, toolCalls, {
        useParallel: Boolean(useParallel),
        resolveToolCall
      });

      const processed = processToolExecutionResults({
        agent,
        executionResults,
        currentStep,
        runId,
        activeTurnProvider,
        activeTurnModel,
        cleanThought,
        mutatedFiles,
        telemetry
      });
      if (processed.promptNeedsRefresh) promptNeedsRefresh = true;
      if (processed.toolsNeedRefresh) activeTools = agent.getFormattedTools(activeTurnProvider);
      consecutiveErrors = processed.allToolsFailed ? consecutiveErrors + 1 : 0;

      steps.push(processed.stepRecord);
      persistRunCheckpoint(cpCtx, 'running', { pendingStep: null });

      const loopCheck = checkRepeatLoopBreaker(seenToolSignatures, maxIdenticalToolRepeats);
      if (loopCheck.tripped) {
        return pauseRun(
          'loop_circuit_breaker',
          `[OM Notice] Paused by loop circuit breaker after repeating '${loopCheck.toolName}' with identical arguments ${loopCheck.count} times.`
        );
      }
    }

    if (currentStep >= maxSteps && !finalAnswer) {
      finalAnswer = `[OM Notice] Reached maximum autonomous execution steps (${maxSteps}) without concluding.`;
      agent.history.push({
        role: 'assistant',
        content: finalAnswer,
        provider: activeTurnProvider,
        model: activeTurnModel,
        target: agent._getTarget(activeTurnProvider),
        timestamp: new Date().toISOString()
      });
    }

    const target = agent._getTarget(activeTurnProvider);
    agent.answers.push({
      prompt,
      answer: finalAnswer,
      provider: activeTurnProvider,
      requestedModel: agent.config.model,
      model: activeTurnModel,
      target,
      fallbackUsed: fallbackEvents.length > 0,
      fallbackEvents,
      timestamp: new Date().toISOString(),
      stepsCount: currentStep
    });

    agent.memory.saveSession(agent.sessionId, {
      sessionId: agent.sessionId,
      timestamp: new Date().toISOString(),
      provider: activeTurnProvider,
      model: activeTurnModel,
      target,
      usage: runUsage,
      answers: agent.answers,
      history: agent.history,
      steps
    });

    persistRunCheckpoint(cpCtx, 'completed', { finishedAt: new Date().toISOString() });
    const worktreeResult = finalizeRunWorktree(agent, activeWorktree, Boolean(options.autoMergeWorktree));

    telemetry.flush({
      runId,
      provider: activeTurnProvider || agent.config.provider,
      model: activeTurnModel || agent.config.model,
      workspaceDir: agent.config.workspaceDir,
      runWallStart,
      steps: currentStep,
      usage: runUsage,
      success: true
    });

    const completion = {
      content: finalAnswer,
      answer: finalAnswer,
      provider: activeTurnProvider,
      model: activeTurnModel,
      target,
      usage: runUsage,
      fallbackUsed: fallbackEvents.length > 0,
      fallbackEvents,
      selfHealed: healEvents.length > 0,
      healEvents,
      ...(worktreeResult ? { worktree: worktreeResult } : {}),
      ...(lastVerificationSummary ? { verification: lastVerificationSummary } : {}),
      ...(isPlanMode ? { planMode: true } : {}),
      answers: agent.answers,
      steps,
      totalSteps: currentStep,
      sessionId: agent.sessionId,
      runId,
      success: true
    };

    agent.emit('done', completion);
    agent._recordActivity('done', {
      sessionId: agent.sessionId,
      runId,
      provider: activeTurnProvider,
      model: activeTurnModel,
      totalSteps: currentStep,
      fallbackUsed: fallbackEvents.length > 0
    });
    await agent.eventBus?.flush?.();
    return completion;
  } finally {
    await agent.eventBus?.flush?.();
    if (activeWorktree) {
      agent.config.workspaceDir = originalWorkspaceDir;
    }
    if (agent._activeAbortController === runAbortController) {
      agent._activeAbortController = null;
    }
  }
}
