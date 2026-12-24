import {
  finalizeRunWorktree,
  persistRunCheckpoint,
  type ActiveWorktreeLease,
  type RunUsageCounters
} from './runnerLifecycle.js';
import type { OMAgent } from '../agent.js';
import type { SelfHealResult } from '../selfHeal.js';

export interface FinalizeRunParams {
  agent: OMAgent;
  cpCtx: Parameters<typeof persistRunCheckpoint>[0];
  prompt: string;
  finalAnswer: string;
  activeTurnProvider: string;
  activeTurnModel: string;
  runUsage: RunUsageCounters;
  fallbackEvents: Array<Record<string, unknown>>;
  healEvents: SelfHealResult[];
  steps: Array<Record<string, unknown>>;
  currentStep: number;
  maxSteps: number;
  runId: string;
  runWallStart: number;
  originalWorkspaceDir: string;
  activeWorktree: ActiveWorktreeLease | null;
  autoMergeWorktree: boolean;
  telemetry: {
    flush(payload: Record<string, any>): void;
  };
  lastVerificationSummary: {
    passed: boolean;
    attempts: number;
    results: Array<{ command: string; exitCode: number; output: string }>;
  } | null;
  isPlanMode: boolean;
}

/**
 * Persist session state, finalize worktree, flush telemetry, emit `done`,
 * and return the structured `AgentRunResult` for a completed run.
 */
export async function finalizeCompletedRun(params: FinalizeRunParams) {
  const {
    agent,
    cpCtx,
    prompt,
    activeTurnProvider,
    activeTurnModel,
    runUsage,
    fallbackEvents,
    healEvents,
    steps,
    currentStep,
    maxSteps,
    runId,
    runWallStart,
    originalWorkspaceDir,
    activeWorktree,
    autoMergeWorktree,
    telemetry,
    lastVerificationSummary,
    isPlanMode
  } = params;

  let finalAnswer = params.finalAnswer;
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
  agent.config.workspaceDir = originalWorkspaceDir;
  const worktreeResult = finalizeRunWorktree(agent, activeWorktree, autoMergeWorktree);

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
}
