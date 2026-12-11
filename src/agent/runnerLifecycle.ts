import { computeCacheHitRate, recordRunTelemetry, type ToolTelemetryStats } from '../telemetry.js';
import {
  captureWorkspaceState,
  detectWorkspaceDrift,
  saveCheckpoint,
  type CheckpointBudgets,
  type CheckpointStatus
} from './checkpoint.js';
import type { OMAgent } from '../agent.js';
import type { AgentRunOptions, AgentRunResult } from '../types.js';

export interface RunUsageCounters {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

export interface RunTelemetryTracker {
  compactionCount: number;
  staleReadsEvicted: number;
  peakContextChars: number;
  toolCalls: number;
  toolFailures: number;
  toolRetries: number;
  perTool: Record<string, ToolTelemetryStats>;
  recordToolResult(name: string, durationMs: number, result: Record<string, any> | undefined): void;
  updatePeakContext(history: Array<{ content?: unknown }>): void;
  flush(params: {
    runId: string;
    provider: string;
    model: string;
    workspaceDir?: string;
    runWallStart: number;
    steps: number;
    usage: RunUsageCounters;
    success: boolean;
    aborted?: boolean;
  }): void;
}

export function createRunTelemetryTracker(): RunTelemetryTracker {
  const tracker: RunTelemetryTracker = {
    compactionCount: 0,
    staleReadsEvicted: 0,
    peakContextChars: 0,
    toolCalls: 0,
    toolFailures: 0,
    toolRetries: 0,
    perTool: {},
    recordToolResult(name, durationMs, result) {
      this.toolCalls += 1;
      const stat = this.perTool[name] || { calls: 0, failures: 0, retries: 0, totalDurationMs: 0 };
      stat.calls += 1;
      stat.totalDurationMs += Number(durationMs || 0);
      if (result?.success === false) {
        this.toolFailures += 1;
        stat.failures += 1;
      }
      if ((result as any)?.transientRetried) {
        this.toolRetries += 1;
        stat.retries += 1;
      }
      this.perTool[name] = stat;
    },
    updatePeakContext(history) {
      const histChars = history.reduce(
        (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0),
        0
      );
      if (histChars > this.peakContextChars) {
        this.peakContextChars = histChars;
      }
    },
    flush({ runId, provider, model, workspaceDir, runWallStart, steps, usage, success, aborted = false }) {
      recordRunTelemetry({
        runId,
        timestamp: new Date().toISOString(),
        provider,
        model,
        workspaceDir,
        durationMs: Math.max(0, Date.now() - runWallStart),
        steps,
        success,
        ...(aborted ? { aborted: true } : {}),
        promptTokens: usage.promptTokens,
        cachedTokens: usage.cachedTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        cacheHitRate: computeCacheHitRate(usage.promptTokens, usage.cachedTokens),
        compactionCount: this.compactionCount,
        staleReadsEvicted: this.staleReadsEvicted,
        peakContextChars: this.peakContextChars,
        toolCalls: this.toolCalls,
        toolFailures: this.toolFailures,
        toolRetries: this.toolRetries,
        perTool: this.perTool
      });
    }
  };
  return tracker;
}

/**
 * Crash-safe recovery: if a previous worker crashed mid-tool-execution,
 * roll back partial snapshot mutations and prune any dangling tool calls.
 */
export function recoverFromPendingCrash(agent: OMAgent, resumeCp: Record<string, any> | null): void {
  if (!resumeCp || typeof resumeCp.pendingStep !== 'number') return;

  const snapId = resumeCp.snapshotRunId || resumeCp.runId;
  if (snapId && agent.snapshots?.loadManifest?.(snapId)) {
    try {
      agent.snapshots.rollback(snapId);
      agent._recordActivity('recovery_rollback', {
        sessionId: agent.sessionId,
        runId: snapId,
        crashedStep: resumeCp.pendingStep
      });
    } catch (_) {
      // non-fatal if snapshot files already cleaned up
    }
  }
  while (agent.history.length > 0 && agent.history[agent.history.length - 1]?.role === 'tool') {
    agent.history.pop();
  }
  if (
    agent.history.length > 0 &&
    agent.history[agent.history.length - 1]?.role === 'assistant' &&
    Array.isArray(agent.history[agent.history.length - 1]?.toolCalls) &&
    (agent.history[agent.history.length - 1].toolCalls?.length ?? 0) > 0
  ) {
    agent.history.pop();
  }
}

/**
 * Stale-world detection on resume: warn the agent if git HEAD or working tree drifted while paused.
 */
export function warnOnWorkspaceDrift(agent: OMAgent, resumeCp: Record<string, any> | null): void {
  if (!resumeCp) return;
  const drift = detectWorkspaceDrift(
    agent.config.workspaceDir || process.cwd(),
    resumeCp.workspaceHead,
    resumeCp.workspaceDirtyHash
  );
  if (drift.drifted) {
    agent.history.push({
      role: 'user',
      content: `[OM Resume Notice] Workspace changed while this session was paused (${drift.summary}). Re-verify relevant files before assuming prior state.`
    });
    agent._recordActivity('workspace_drift', { sessionId: agent.sessionId, summary: drift.summary });
  }
}

export interface CheckpointStateAccessor {
  agent: OMAgent;
  options: AgentRunOptions;
  resumeCp: Record<string, any> | null;
  runId: string;
  prompt: string;
  effectivePrompt: string;
  startedAt: string;
  maxSteps: number;
  effectiveBudgets: CheckpointBudgets;
  runUsage: RunUsageCounters;
  steps: Array<Record<string, unknown>>;
  getActiveProvider: () => string;
  getActiveModel: () => string;
  getCurrentStep: () => number;
}

export function persistRunCheckpoint(
  ctx: CheckpointStateAccessor,
  status: CheckpointStatus,
  extra: Record<string, unknown> = {}
): void {
  if (ctx.options.checkpoint === false || !ctx.agent.config?.memoryDir) return;
  try {
    const wsState = ctx.options.detached || status === 'paused'
      ? captureWorkspaceState(ctx.agent.config.workspaceDir || process.cwd())
      : { head: null, dirtyHash: null, isGitRepo: false };
    saveCheckpoint(ctx.agent.config.memoryDir, {
      sessionId: ctx.agent.sessionId,
      runId: ctx.runId,
      pid: process.pid,
      detached: Boolean(ctx.options.detached),
      status,
      prompt: ctx.prompt || ctx.effectivePrompt,
      systemPrompt: ctx.agent.config.systemPrompt,
      provider: ctx.getActiveProvider(),
      model: ctx.getActiveModel(),
      workspaceDir: ctx.agent.config.workspaceDir || process.cwd(),
      workspaceMode: ctx.options.workspaceMode || ctx.resumeCp?.workspaceMode,
      swarmId: ctx.options.swarmId ?? ctx.resumeCp?.swarmId ?? null,
      parentSessionId: ctx.options.parentSessionId ?? ctx.resumeCp?.parentSessionId ?? null,
      currentStep: ctx.getCurrentStep(),
      maxSteps: Number.isFinite(ctx.maxSteps) ? ctx.maxSteps : 0,
      snapshotRunId: ctx.runId,
      workspaceHead: wsState.head,
      workspaceDirtyHash: wsState.dirtyHash,
      budgets: ctx.effectiveBudgets,
      usage: { ...ctx.runUsage },
      history: ctx.agent.history,
      steps: ctx.steps,
      answers: ctx.agent.answers,
      logFile: ctx.options.logFile || ctx.resumeCp?.logFile || null,
      startedAt: ctx.startedAt,
      updatedAt: new Date().toISOString(),
      ...extra
    });
  } catch (_) {
    // Never fail a run due to checkpoint serialization
  }
}

export function buildAbortedRunResult(params: {
  agent: OMAgent;
  provider: string;
  model: string;
  usage: RunUsageCounters;
  steps: Array<Record<string, unknown>>;
  currentStep: number;
  runId: string;
}): AgentRunResult {
  return {
    content: '[OM Notice] Execution aborted.',
    answer: '[OM Notice] Execution aborted.',
    provider: params.provider,
    model: params.model,
    target: params.agent._getTarget(params.provider),
    usage: params.usage,
    steps: params.steps,
    totalSteps: params.currentStep,
    sessionId: params.agent.sessionId,
    runId: params.runId,
    aborted: true,
    success: false
  };
}

export interface ActiveWorktreeLease {
  leaseId: string;
  worktreePath: string;
  branch: string;
  baseBranch: string;
  reused: boolean;
}

export function finalizeRunWorktree(
  agent: OMAgent,
  activeWorktree: ActiveWorktreeLease | null,
  autoMerge?: boolean
): Record<string, unknown> | undefined {
  if (!activeWorktree || !agent.git) return undefined;
  try {
    const summary = agent.git.getWorktreeSummary(activeWorktree.worktreePath);
    if (summary.clean) {
      agent.runtime.worktreePool.release(activeWorktree, 'discard');
      return { ...activeWorktree, hasChanges: false, files: [], cleanedUp: true };
    }
    if (autoMerge) {
      agent.runtime.worktreePool.release(activeWorktree, 'merge');
      return { ...activeWorktree, hasChanges: true, files: summary.files, merged: true };
    }
    agent.runtime.worktreePool.release(activeWorktree, 'keep');
    return {
      ...activeWorktree,
      hasChanges: true,
      files: summary.files,
      diff: summary.diff
    };
  } catch (wtErr: any) {
    return { ...activeWorktree, error: wtErr.message };
  }
}
