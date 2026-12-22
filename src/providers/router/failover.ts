import type { LatencyMetricMode, ProviderHealthTracker } from './healthTracker.js';
import type { CandidateSelector } from './candidateSelector.js';
import type { RouterResolvedConfig, RouterStats } from '../router.js';
import { isLocalProvider } from './classifiers.js';
import { redactChatParamsForCloudEscalation } from './preRoutes.js';

export interface FailoverHost {
  config: Record<string, any>;
  routingConfig: RouterResolvedConfig;
  stats: RouterStats;
  health: ProviderHealthTracker;
  selector: CandidateSelector;
  cooldowns: Map<string, number>;
  onEvent: (event: string, payload: Record<string, unknown>) => void;
  cooldownKey: (provider: string, model?: string) => string;
  getFallbackCandidates: (
    primaryName: string,
    primaryModel: string,
    opts?: Record<string, any>
  ) => Array<Record<string, any>>;
  getOrCreateProvider: (candidate: Record<string, any>) => any;
  resolveKeyId: (providerInstance: any, candidate?: Record<string, any>) => string | null;
  invokeWithTelemetry: (
    provider: any,
    providerName: string,
    modelName: string,
    chatParams: Record<string, any>
  ) => Promise<{ response: Record<string, any>; ttftMs: number | null; latencyMs: number }>;
  recordSuccess: (provider: string, model?: string) => void;
  recordUsage: (sessionId: string | undefined, provider: string, model: string, usage: any) => void;
  handleScopedFailure: (
    providerName: string,
    model: string | undefined,
    keyId: string | null,
    err: any,
    candidate?: Record<string, any>
  ) => void;
}

export async function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function waitAndResumeRateLimit(
  host: FailoverHost,
  primaryProvider: any,
  chatParams: Record<string, any>,
  primaryError: any,
  options: Record<string, any> = {}
): Promise<Record<string, any>> {
  const primaryName = primaryProvider.name || host.config.provider || 'unknown';
  const primaryModel = primaryProvider.model || host.config.model || 'default';
  const maxWaitMs = Number(options.maxRateLimitWaitMs ?? host.routingConfig.maxRateLimitWaitMs ?? 65000);
  if (options.waitOnRateLimit === false || maxWaitMs <= 0) {
    throw primaryError;
  }

  const key = host.cooldownKey(primaryName, primaryModel);
  const until = host.cooldowns.get(key);
  const rawWait = until
    ? Math.max(0, until - Date.now())
    : Number(primaryError?.retryAfterMs || host.routingConfig.rateLimitCooldownMs || 15000);
  const waitMs = Math.min(Math.max(rawWait, 250), maxWaitMs);

  host.stats.retries++;
  host.onEvent('retry', {
    attempt: 1,
    maxRetries: 1,
    provider: primaryName,
    model: primaryModel,
    reason: `Rate limit reached — waiting ${Math.ceil(waitMs / 1000)}s to resume`,
    waitMs,
    timestamp: new Date().toISOString()
  });

  await sleepWithSignal(waitMs, chatParams.signal);
  host.cooldowns.delete(key);

  const { response, ttftMs, latencyMs } = await host.invokeWithTelemetry(
    primaryProvider,
    primaryName,
    primaryModel,
    chatParams
  );
  host.recordSuccess(primaryName, primaryModel);
  host.recordUsage(options.sessionId, primaryName, primaryModel, response.usage);
  return {
    ...response,
    routedProvider: primaryProvider.name || primaryName,
    routedModel: primaryProvider.model || primaryModel,
    routedProviderInstance: primaryProvider,
    fallbackUsed: false,
    rateLimitWaitedMs: waitMs,
    ttftMs,
    latencyMs
  };
}

export async function executeFailoverChain(
  host: FailoverHost,
  primaryProvider: any,
  chatParams: Record<string, any>,
  primaryError: any,
  reasonType: string,
  options: Record<string, any> = {}
): Promise<Record<string, any>> {
  const primaryName = primaryProvider.name || host.config.provider || 'unknown';
  const primaryModel = primaryProvider.model || host.config.model || 'default';
  const metricMode: LatencyMetricMode = typeof chatParams.onToken === 'function' ? 'streaming' : 'non_streaming';
  const candidates = host.getFallbackCandidates(primaryName, primaryModel, {
    mode: metricMode,
    sessionId: options.sessionId
  });

  if (candidates.length === 0) {
    if (reasonType.includes('rate_limit')) {
      return waitAndResumeRateLimit(host, primaryProvider, chatParams, primaryError, options);
    }
    throw primaryError;
  }

  const errors = [`${primaryName}/${primaryModel}: ${primaryError.message}`];

  for (const candidate of candidates) {
    let targetProvider: any = null;
    try {
      targetProvider = host.getOrCreateProvider(candidate);

      let adaptedTools = chatParams.tools;
      if (options.getToolsForProvider && typeof options.getToolsForProvider === 'function') {
        adaptedTools = options.getToolsForProvider(candidate.provider);
      }

      const crossingLocalToCloud = isLocalProvider(primaryName) && !isLocalProvider(candidate.provider);
      const effectiveParams = crossingLocalToCloud
        ? redactChatParamsForCloudEscalation({ ...chatParams, tools: adaptedTools })
        : { ...chatParams, tools: adaptedTools };

      const fallbackEvent = {
        fromProvider: primaryName,
        fromModel: primaryModel,
        toProvider: candidate.provider,
        toModel: candidate.model,
        reasonType,
        reason: primaryError.message,
        ...(crossingLocalToCloud ? { redacted: true, privacyMode: host.routingConfig.privacyMode || 'hybrid_opt_in' } : {}),
        timestamp: new Date().toISOString()
      };

      host.stats.fallbacks++;
      if (reasonType.includes('context')) {
        host.stats.contextHandoffs++;
      }
      if (reasonType.includes('rate_limit')) {
        host.stats.rateLimitFallbacks++;
      }
      host.stats.history.push(fallbackEvent);
      if (host.stats.history.length > 200) host.stats.history.shift();
      host.onEvent('fallback', fallbackEvent);

      const candKeyId = host.resolveKeyId(targetProvider, candidate);
      const { response, ttftMs, latencyMs } = await host.invokeWithTelemetry(
        targetProvider,
        candidate.provider,
        targetProvider.model || candidate.model,
        effectiveParams
      );
      host.recordSuccess(candidate.provider, candidate.model);
      if (candKeyId) host.health.recordKeySuccess(candidate.provider, candKeyId);
      host.selector.recordLastKnownGood(options.sessionId, candidate.provider, targetProvider.model || candidate.model);
      host.recordUsage(options.sessionId, candidate.provider, targetProvider.model || candidate.model, response.usage);

      return {
        ...response,
        routedProvider: candidate.provider,
        routedModel: targetProvider.model || candidate.model,
        routedProviderInstance: targetProvider,
        fallbackUsed: true,
        fallbackInfo: fallbackEvent,
        ttftMs,
        latencyMs
      };
    } catch (fallbackErr: any) {
      if (fallbackErr.name === 'AbortError' || chatParams.signal?.aborted) {
        throw fallbackErr;
      }
      if (fallbackErr._emittedTokens > 0) {
        host.onEvent('stream_reset', {
          provider: candidate.provider,
          model: candidate.model,
          emittedTokens: fallbackErr._emittedTokens,
          reason: fallbackErr.message
        });
      }
      host.handleScopedFailure(
        candidate.provider,
        candidate.model,
        host.resolveKeyId(targetProvider || candidate.providerInstance, candidate),
        fallbackErr,
        candidate
      );
      errors.push(`${candidate.provider}/${candidate.model}: ${fallbackErr.message}`);
    }
  }

  if (reasonType.includes('rate_limit') && options.waitOnRateLimit !== false) {
    try {
      return await waitAndResumeRateLimit(host, primaryProvider, chatParams, primaryError, options);
    } catch (waitErr: any) {
      if (waitErr.name === 'AbortError' || chatParams.signal?.aborted) throw waitErr;
      errors.push(`rate_limit_wait_retry: ${waitErr.message}`);
    }
  }

  const combined: Error & { primaryError?: Error; code?: string; chainErrors?: string[] } = new Error(
    `All model providers failed after failover. Primary error: ${primaryError.message}. Chain errors: [${errors.join(' | ')}]`
  );
  combined.code = 'ALL_PROVIDERS_FAILED';
  combined.primaryError = primaryError;
  combined.chainErrors = errors;
  host.onEvent('all_providers_failed', {
    primaryProvider: primaryName,
    primaryModel,
    reasonType,
    errors,
    timestamp: new Date().toISOString()
  });
  throw combined;
}
