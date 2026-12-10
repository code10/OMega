import { createProvider, resolveProviderApiKeys, hashApiKeyId } from './index.js';
import { estimateMessagesTokens, getModelContextLimit } from '../tokenizer.js';
import { collectDeviceSpecs, type DeviceSpecsSnapshot } from '../deviceSpecs.js';
import type { OMSystemOne } from '../systemOne.js';
import type { ProviderLike } from '../types.js';
import { SessionBudgetLedger, type BudgetPolicy } from './router/budgetLedger.js';
import { ProviderHealthTracker, type LatencyMetricMode, type ProviderHealthMetrics } from './router/healthTracker.js';
import { CandidateSelector } from './router/candidateSelector.js';

export { SessionBudgetLedger, ProviderHealthTracker, CandidateSelector };
export type { BudgetPolicy, LatencyMetricMode, ProviderHealthMetrics };

export interface RouterHedgingConfig {
  enabled: boolean;
  delayMs: number;
}

export interface RouterRpmGuardConfig {
  enabled: boolean;
  softRpmPerModel: number;
  maxInFlightPerModel: number;
  providerRpmLimits?: Record<string, number>;
}

export interface RouterProviderLike extends Omit<ProviderLike, 'chat'> {
  chat(params: Record<string, any>): Promise<Record<string, any>>;
}

export interface RouterFallbackCandidate {
  provider: string;
  model?: string;
  reason?: string;
  providerInstance?: RouterProviderLike | null;
  costPer1MInput?: number;
  free?: boolean;
  apiKey?: string;
  apiKeys?: string[];
}

export type ExecutionPhase = 'explore' | 'plan' | 'edit' | 'verify' | 'synthesize';

export interface PhaseRouteTarget {
  provider: string;
  model?: string;
  effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high';
  providerInstance?: RouterProviderLike | null;
}

export interface RouterResolvedConfig {
  enabled: boolean;
  strategy: 'priority' | 'latency' | 'round_robin' | 'fill_first' | 'cost_optimized' | 'context_optimized' | 'quota_weighted' | 'lkgp' | string;
  balancePrimary: boolean;
  sessionStickiness?: boolean;
  sessionStickinessTtlMs?: number;
  quotaAware?: boolean;
  adaptiveEffort: boolean;
  maxRetries: number;
  retryDelayMs: number;
  rateLimitCooldownMs: number;
  overloadCooldownMs: number;
  maxRateLimitWaitMs: number;
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
  maxCircuitBreakerCooldownMs: number;
  ewmaAlpha: number;
  autoHandoffOnContextLimit: boolean;
  fallbackChain: Array<string | RouterFallbackCandidate>;
  hedging: RouterHedgingConfig;
  rpmGuard: RouterRpmGuardConfig;
  phases?: Partial<Record<ExecutionPhase, PhaseRouteTarget>>;
  [key: string]: any;
}

export interface RouterStats {
  totalCalls: number;
  retries: number;
  fallbacks: number;
  hedgesWon: number;
  rpmSpillovers: number;
  keyRotations: number;
  contextHandoffs: number;
  rateLimitFallbacks: number;
  complexityRoutes: number;
  hardwareRoutes: number;
  totalTokens: number;
  estimatedCostUsd: number;
  history: Array<Record<string, unknown>>;
}

export interface ModelRouterOptions {
  config?: Record<string, any>;
  routing?: Record<string, any>;
  onEvent?: (event: string, payload: Record<string, unknown>) => void;
  providerFactory?: (cfg: Record<string, any>) => RouterProviderLike;
  systemOne?: OMSystemOne | null;
  hardwareSampler?: () => Promise<DeviceSpecsSnapshot>;
}

/**
 * Multi-Model Router & Automatic Failover Engine for OMega.
 *
 * Provides:
 * - Graceful failover between local models (LM Studio, vLLM, OM)
 *   and cloud providers (Gemini, OpenAI, Anthropic).
 * - Automatic retry with exponential backoff + jitter on transient failures.
 * - EWMA TTFT & latency tracking, load balancing ('priority' | 'latency' | 'round_robin'),
 *   half-open circuit breaker with exponential cooldown backoff, and optional hedged requests.
 * - Context window overflow / token limit detection with seamless handoff
 *   to larger-context cloud models.
 * - Full telemetry and event emission ('retry', 'fallback', 'hedge_won', 'stream_reset') for UI & CLI visibility.
 */
export class ModelRouter {
  config: Record<string, any>;
  routingConfig: RouterResolvedConfig;
  onEvent: (event: string, payload: Record<string, unknown>) => void;
  providerFactory: (cfg: Record<string, any>) => RouterProviderLike;
  systemOne: OMSystemOne | null;
  hardwareSampler: (() => Promise<DeviceSpecsSnapshot>) | null;
  _cachedHardware: { at: number; specs: DeviceSpecsSnapshot } | null;
  _providerCache: Map<string, RouterProviderLike>;
  health: ProviderHealthTracker;
  selector: CandidateSelector;
  budgetLedger: SessionBudgetLedger;
  cooldowns: Map<string, number>;
  consecutiveFailures: Map<string, number>;
  providerMetrics: Map<string, ProviderHealthMetrics>;
  stats: RouterStats;

  constructor(options: ModelRouterOptions = {}) {
    this.config = options.config || {};
    const defaultHedging = { enabled: false, delayMs: 3500 };
    const defaultRpmGuard = { enabled: false, softRpmPerModel: 25, maxInFlightPerModel: 4 };
    this.routingConfig = {
      enabled: true,
      strategy: 'priority',
      balancePrimary: false,
      adaptiveEffort: false,
      maxRetries: 1,
      retryDelayMs: 75,
      rateLimitCooldownMs: 15000,
      overloadCooldownMs: 8000,
      maxRateLimitWaitMs: 65000,
      circuitBreakerThreshold: 3,
      circuitBreakerCooldownMs: 30000,
      maxCircuitBreakerCooldownMs: 120000,
      ewmaAlpha: 0.3,
      autoHandoffOnContextLimit: true,
      fallbackChain: [
        { provider: 'gemini', model: 'gemini-3.5-flash' },
        { provider: 'gemini', model: 'gemini-3.8-flash' },
        { provider: 'openai', model: 'gpt-5-mini-2025-08-07' },
        { provider: 'anthropic', model: 'claude-fable-5-2' }
      ],
      ...this.config.routing,
      ...options.routing,
      hedging: {
        ...defaultHedging,
        ...this.config.routing?.hedging,
        ...options.routing?.hedging
      },
      rpmGuard: {
        ...defaultRpmGuard,
        ...this.config.routing?.rpmGuard,
        ...options.routing?.rpmGuard
      }
    };
    this.onEvent = options.onEvent || (() => { });
    this.providerFactory = options.providerFactory || createProvider;
    this.systemOne = options.systemOne || null;
    this.hardwareSampler = typeof options.hardwareSampler === 'function' ? options.hardwareSampler : null;
    this._cachedHardware = null;
    this._providerCache = new Map();
    this.health = new ProviderHealthTracker(() => this.routingConfig);
    this.budgetLedger = new SessionBudgetLedger();
    this.selector = new CandidateSelector({
      health: this.health,
      getRoutingConfig: () => this.routingConfig,
      isLocalProvider: ModelRouter.isLocalProvider,
      getDefaultModelForProvider: (p) => this.getDefaultModelForProvider(p),
      canUseCandidate: (c) => this.canUseCandidate(c),
      onRpmSpillover: () => {
        this.stats.rpmSpillovers++;
      }
    });
    this.cooldowns = this.health.cooldowns;
    this.consecutiveFailures = this.health.consecutiveFailures;
    this.providerMetrics = this.health.providerMetrics;
    this.stats = {
      totalCalls: 0,
      retries: 0,
      fallbacks: 0,
      hedgesWon: 0,
      rpmSpillovers: 0,
      keyRotations: 0,
      contextHandoffs: 0,
      rateLimitFallbacks: 0,
      complexityRoutes: 0,
      hardwareRoutes: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      history: []
    };
  }

  async _getHardwareSnapshot(options: Record<string, any> = {}, ttlMs = 5000): Promise<DeviceSpecsSnapshot> {
    if (options.hardwareSpecs) return options.hardwareSpecs;
    const now = Date.now();
    if (this._cachedHardware && now - this._cachedHardware.at < ttlMs) {
      return this._cachedHardware.specs;
    }
    const specs = this.hardwareSampler ? await this.hardwareSampler() : await collectDeviceSpecs();
    this._cachedHardware = { at: now, specs };
    return specs;
  }

  _findUsableCloudFallback(): Record<string, any> | null {
    const chain = this.routingConfig.fallbackChain || [];
    for (const item of chain) {
      const cand = typeof item === 'string' ? { provider: item } : { ...item };
      const pName = (cand.provider || '').toLowerCase();
      if (ModelRouter.isLocalProvider(pName)) continue;
      const model = cand.model || this.getDefaultModelForProvider(pName);
      if (!this.isInCooldown(pName, model) && this.canUseCandidate({ ...cand, provider: pName, model })) {
        return { provider: pName, model, providerInstance: cand.providerInstance || null };
      }
    }
    return null;
  }

  static estimateCost(providerName: string, modelName: string, usage: Record<string, any> = {}) {
    if (ModelRouter.isLocalProvider(providerName)) return 0;
    const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokenCount ?? 0) || 0;
    const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.candidatesTokenCount ?? 0) || 0;
    const m = (modelName || '').toLowerCase();
    // Approximate USD per 1M tokens -> per token
    let inPerM = 0.5;
    let outPerM = 1.5;
    if (m.includes('opus')) { inPerM = 15; outPerM = 75; }
    else if (m.includes('sonnet') || m.includes('fable') || (m.includes('gpt-4o') && !m.includes('mini'))) { inPerM = 3; outPerM = 15; }
    else if (m.includes('pro')) { inPerM = 1.25; outPerM = 5; }
    else if (m.includes('deepseek-reasoner') || m.includes('deepseek-r1')) { inPerM = 0.55; outPerM = 2.19; }
    else if (m.includes('deepseek')) { inPerM = 0.27; outPerM = 1.1; }
    else if (m.includes('flash-lite') || m.includes('mini') || m.includes('glm-4.5-flash')) { inPerM = 0.1; outPerM = 0.4; }
    else if (m.includes('flash')) { inPerM = 0.15; outPerM = 0.6; }
    return (prompt * inPerM + completion * outPerM) / 1_000_000;
  }

  /**
   * Weighted multi-signal complexity classifier ('simple' | 'moderate' | 'complex').
   * Evaluates token density, code/stack-trace presence, tool-error recovery, conversation depth, and intent.
   */
  static classifyComplexity(chatParams: Record<string, any> = {}) {
    const messages = chatParams.messages || [];
    const last = messages[messages.length - 1];
    const userMsg = [...messages].reverse().find((m) => m.role === 'user');
    const text = String(userMsg?.content || '');

    let score = 0;
    const { estimatedTokens } = estimateMessagesTokens(messages, chatParams.systemPrompt);
    if (estimatedTokens > 1500) score += 2;
    else if (estimatedTokens > 400) score += 1;

    // Code blocks, stack traces, or multi-file references
    if (/```|Error:|at\s+\S+\s*\(|function\s+\w+|class\s+\w+/.test(text)) score += 2;
    // Multi-step or architectural reasoning intent
    if (/\b(architect|refactor|debug|security|audit|plan|analyze|compare|multi-step|implement|migrate)\b/i.test(text)) score += 2;
    // Prior tool failure requires stronger reasoning to recover
    const lastContent = String(last?.content || '');
    if (last?.role === 'tool' && (lastContent.includes('"success":false') || lastContent.includes('Error'))) {
      score += 3;
    } else if (last?.role === 'tool' && lastContent.length < 1800 && score < 2) {
      return 'simple';
    }

    if (messages.length > 8) score += 1;
    if (Array.isArray(chatParams.tools) && chatParams.tools.length > 12) score += 1;

    if (score >= 3) return 'complex';
    if (score <= 0 && messages.length <= 2 && text.length < 180) return 'simple';
    return 'moderate';
  }

  _getOrCreateProvider(target: Record<string, any>, apiKeyOverride?: string) {
    if (target.providerInstance && !apiKeyOverride) return target.providerInstance;
    const pName = String(target.provider || '').toLowerCase();
    const mName = target.model || this.getDefaultModelForProvider(pName);
    let chosenKey = apiKeyOverride || target.apiKey;
    if (!chosenKey && !ModelRouter.isLocalProvider(pName)) {
      const pool = resolveProviderApiKeys(pName, this.config, target);
      if (pool.length > 0) {
        const keyIds = pool.map(hashApiKeyId);
        const availIdx = this.health.selectAvailableKeyIndex(pName, keyIds);
        if (availIdx >= 0) {
          chosenKey = pool[availIdx];
        }
      }
    }
    const keySuffix = chosenKey ? `#${hashApiKeyId(chosenKey)}` : '';
    const cacheKey = `${this._cooldownKey(pName, mName)}${keySuffix}`;
    if (this.providerFactory === createProvider && this._providerCache.has(cacheKey)) {
      return this._providerCache.get(cacheKey);
    }
    const inst = this.providerFactory({
      ...this.config,
      ...target,
      ...(chosenKey ? { apiKey: chosenKey } : {})
    });
    if (this.providerFactory === createProvider) {
      this._providerCache.set(cacheKey, inst);
    }
    return inst;
  }

  _resolveKeyId(providerInstance: any, candidate?: Record<string, any>): string | null {
    const rawKey = providerInstance?.apiKey || candidate?.apiKey;
    if (typeof rawKey === 'string' && rawKey.trim()) {
      return hashApiKeyId(rawKey.trim());
    }
    return null;
  }

  _tryRotateSiblingKey(
    providerName: string,
    modelName: string,
    currentKeyId: string | null,
    candidate?: Record<string, any>
  ): { providerInstance: RouterProviderLike; keyId: string; apiKey: string } | null {
    const pName = String(providerName || '').toLowerCase();
    if (ModelRouter.isLocalProvider(pName)) return null;
    const pool = resolveProviderApiKeys(pName, this.config, candidate);
    if (pool.length <= 1) return null;

    const keyIds = pool.map(hashApiKeyId);
    const curIdx = currentKeyId ? keyIds.indexOf(currentKeyId) : -1;
    const startIdx = curIdx >= 0 ? (curIdx + 1) % pool.length : 0;
    const nextIdx = this.health.selectAvailableKeyIndex(pName, keyIds, startIdx);
    if (nextIdx < 0 || keyIds[nextIdx] === currentKeyId) return null;

    const nextApiKey = pool[nextIdx];
    const nextKeyId = keyIds[nextIdx];
    const nextInst = this._getOrCreateProvider(
      { ...candidate, provider: pName, model: modelName, providerInstance: null },
      nextApiKey
    );
    this.stats.keyRotations++;
    this.onEvent('key_rotated', {
      provider: pName,
      model: modelName,
      fromKeyId: currentKeyId,
      toKeyId: nextKeyId,
      poolSize: pool.length,
      timestamp: new Date().toISOString()
    });
    return { providerInstance: nextInst, keyId: nextKeyId, apiKey: nextApiKey };
  }

  static isTerminalKeyError(err: any): boolean {
    if (!err) return false;
    const status = Number(err.status ?? err.statusCode ?? 0);
    if (status === 401 || status === 402) return true;
    const msg = String(err.message || '').toLowerCase();
    return (
      msg.includes('invalid_api_key') ||
      msg.includes('invalid api key') ||
      msg.includes('credits exhausted') ||
      msg.includes('insufficient_quota') ||
      msg.includes('billing_hard_limit_reached') ||
      msg.includes('account_deactivated') ||
      msg.includes('key revoked')
    );
  }

  _handleScopedFailure(
    providerName: string,
    modelName: string,
    keyId: string | null,
    err: any,
    candidate?: Record<string, any>
  ): void {
    if (err?.rateLimit) {
      this.health.recordRateLimitHeaders(providerName, modelName, err.rateLimit);
    }
    const status = Number(err?.status ?? err?.statusCode ?? 0);
    const msg = String(err?.message || '');

    // Layer 2 (Terminal): 401 / 402 / revoked / out-of-credits -> quarantine key, do not trip provider breaker
    if (ModelRouter.isTerminalKeyError(err)) {
      if (keyId) {
        this.health.markKeyTerminal(providerName, keyId, status || 401, msg.slice(0, 200));
        const pool = resolveProviderApiKeys(providerName, this.config, candidate);
        const keyIds = pool.map(hashApiKeyId);
        if (pool.length <= 1 || this.health.areAllKeysTerminal(providerName, keyIds)) {
          this.health.markModelLockout(providerName, modelName, 300_000, status || 401, msg.slice(0, 200));
        }
      } else {
        this.health.markModelLockout(providerName, modelName, 300_000, status || 401, msg.slice(0, 200));
      }
      return;
    }

    // Layer 2 (Rate Limit): bench this key; only cool down model if no sibling keys remain
    if (ModelRouter.isRateLimitError(err)) {
      if (keyId) {
        this.health.markKeyCooldown(providerName, keyId, err.retryAfterMs);
        const pool = resolveProviderApiKeys(providerName, this.config, candidate);
        const keyIds = pool.map(hashApiKeyId);
        if (pool.length <= 1 || this.health.selectAvailableKeyIndex(providerName, keyIds) < 0) {
          this.markCooldown(providerName, modelName, err.retryAfterMs);
        }
      } else {
        this.markCooldown(providerName, modelName, err.retryAfterMs);
      }
      return;
    }

    // Layer 3 (Model Lockout): 403 / 404 locks only that model, never the whole provider
    if (status === 403 || status === 404) {
      this.health.markModelLockout(providerName, modelName, undefined, status, msg.slice(0, 200));
      return;
    }

    // Layer 1 (Provider Outage): 408 / 500 / 502 / 503 / 504 / 529
    if (status === 408 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529 || ModelRouter.isOverloadError(err)) {
      this.health.recordProviderOutage(providerName, err.retryAfterMs);
      if (status === 408 || status === 529 || ModelRouter.isOverloadError(err)) {
        this.markCooldown(providerName, modelName, err.retryAfterMs || this.routingConfig.overloadCooldownMs || 8000);
      } else {
        this.recordFailure(providerName, modelName);
      }
      return;
    }

    if (!ModelRouter.isContextLimitError(err) && status !== 400) {
      this.recordFailure(providerName, modelName);
    }
  }

  /**
   * Public accessor for the router's cached provider instances (single source of truth).
   */
  getOrCreateProvider(target: Record<string, any>) {
    return this._getOrCreateProvider(target);
  }

  _recordUsage(sessionId: string | undefined, provider: string, model: string, usage: any) {
    const tok = Number(usage?.total_tokens ?? usage?.totalTokenCount ?? 0) || 0;
    const costUsd = ModelRouter.isLocalProvider(provider) ? 0 : ModelRouter.estimateCost(provider, model, usage);
    this.stats.totalTokens += tok;
    this.stats.estimatedCostUsd += costUsd;
    this.budgetLedger.recordUsage(sessionId, tok, costUsd);
  }

  _isNonTransientHttpError(err: any): boolean {
    const status = Number(err?.status ?? err?.statusCode ?? 0);
    return status === 400 || status === 401 || status === 402 || status === 403 || status === 404;
  }

  _cooldownKey(provider: string, model?: string) {
    return this.health.key(provider, model);
  }

  _getOrInitMetrics(provider: string, model?: string): ProviderHealthMetrics {
    return this.health.getOrInitMetrics(provider, model);
  }

  _getRecentRpm(provider: string, model?: string): number {
    return this.health.getRecentRpm(provider, model);
  }

  _getInFlight(provider: string, model?: string): number {
    return this.health.getInFlight(provider, model);
  }

  _beginRequestLoad(provider: string, model?: string) {
    this.health.beginRequestLoad(provider, model);
  }

  _endRequestLoad(provider: string, model?: string) {
    this.health.endRequestLoad(provider, model);
  }

  _isAtSoftCap(provider: string, model?: string): boolean {
    return this.health.isAtSoftCap(provider, model);
  }

  _recordTelemetry(provider: string, model: string | undefined, latencyMs: number, ttftMs: number | null, now?: number) {
    this.health.recordTelemetry(provider, model, latencyMs, ttftMs, now);
  }

  async _invokeWithTelemetry(providerInstance: any, providerName: string, modelName: string, chatParams: Record<string, any>) {
    if (!this.health.tryAcquireHalfOpenProbe(providerName, modelName)) {
      const probeBusyErr: Error & { status?: number; code?: string } = new Error(
        `Model '${modelName}' (${providerName}) already has a half-open probe in flight.`
      );
      probeBusyErr.status = 429;
      probeBusyErr.code = 'HALF_OPEN_PROBE_IN_FLIGHT';
      throw probeBusyErr;
    }
    const startMs = Date.now();
    let ttftMs: number | null = null;
    let emittedTokens = 0;
    const origOnToken = typeof chatParams.onToken === 'function' ? chatParams.onToken : undefined;
    const wrappedParams = origOnToken
      ? {
        ...chatParams,
        onToken: (token: string) => {
          if (ttftMs === null) ttftMs = Date.now() - startMs;
          emittedTokens++;
          origOnToken(token);
        }
      }
      : chatParams;
    this._beginRequestLoad(providerName, modelName);
    try {
      const response = await providerInstance.chat(wrappedParams);
      const latencyMs = Date.now() - startMs;
      if (response?.rateLimit) {
        this.health.recordRateLimitHeaders(providerName, modelName, response.rateLimit);
      }
      this._recordTelemetry(providerName, modelName, latencyMs, ttftMs);
      return { response, ttftMs, latencyMs, emittedTokens };
    } catch (err: any) {
      if (err && typeof err === 'object') {
        err._emittedTokens = emittedTokens;
      }
      throw err;
    } finally {
      this._endRequestLoad(providerName, modelName);
    }
  }

  isInCooldown(provider: string, model?: string) {
    return this.health.isInCooldown(provider, model);
  }

  markCooldown(provider: string, model?: string, retryAfterMs?: number) {
    this.health.markCooldown(provider, model, retryAfterMs);
  }

  /**
   * Reset consecutive failure count, half-open state, and any active cooldown after a successful call.
   */
  recordSuccess(provider: string, model?: string) {
    this.health.recordSuccess(provider, model);
  }

  /**
   * Track consecutive non-429 failures and open a circuit-breaker cooldown once the threshold is reached.
   * Uses half-open probe detection and exponential cooldown backoff to avoid hammering recovering backends.
   */
  recordFailure(provider: string, model?: string) {
    this.health.recordFailure(provider, model);
  }

  /**
   * Determine if an error indicates transient upstream overload (HTTP 502/503/504/529)
   */
  static isOverloadError(err: any) {
    if (!err) return false;
    const status = Number(err.status ?? err.statusCode ?? 0);
    const msg = (err.message || String(err)).toLowerCase();
    return (
      status === 502 ||
      status === 503 ||
      status === 504 ||
      status === 529 ||
      msg.includes('overloaded') ||
      msg.includes('high demand') ||
      msg.includes('service unavailable')
    );
  }

  /**
   * Determine if an error indicates rate-limit / quota exhaustion (HTTP 429)
   */
  static isRateLimitError(err: any) {
    if (!err) return false;
    const msg = (err.message || String(err)).toLowerCase();
    return (
      err.status === 429 ||
      err.code === 'RATE_LIMIT_EXCEEDED' ||
      /\b429\b/.test(msg) ||
      msg.includes('rate limit') ||
      msg.includes('quota') ||
      msg.includes('resource_exhausted') ||
      msg.includes('too many requests')
    );
  }

  /**
   * Determine if a provider is considered a local runtime
   */
  static isLocalProvider(providerName?: string) {
    const p = (providerName || '').toLowerCase();
    return ['local', 'lmstudio', 'vllm', 'mock'].includes(p);
  }

  /**
   * Determine if an error indicates context window / token limit exhaustion
   */
  static isContextLimitError(err: any) {
    if (!err) return false;
    const msg = (err.message || String(err)).toLowerCase();
    return (
      msg.includes('context_length_exceeded') ||
      msg.includes('context length') ||
      msg.includes('context window') ||
      msg.includes('maximum context') ||
      msg.includes('token limit') ||
      msg.includes('too many tokens') ||
      msg.includes('prompt is too long') ||
      msg.includes('max_tokens') ||
      err.code === 'CONTEXT_LIMIT_EXCEEDED' ||
      err.status === 413
    );
  }

  /**
   * Estimate total character/token count across messages and systemPrompt using model-aware tokenization
   */
  static estimateContextUsage(messages = [], systemPrompt = '', model = '') {
    return estimateMessagesTokens(messages, systemPrompt, model);
  }

  /**
   * Check whether a candidate fallback provider is usable (has credentials or is a custom/mock instance)
   */
  canUseCandidate(candidate: Record<string, any>) {
    if (candidate.providerInstance) return true;
    const pName = (candidate.provider || '').toLowerCase();
    if (pName === 'mock') return true;
    if (this.health.isProviderBreakerOpen(pName)) return false;
    if (['lmstudio', 'vllm'].includes(pName)) {
      return Boolean(candidate.allowLocalFallback);
    }
    const keys = resolveProviderApiKeys(pName, this.config, candidate);
    if (keys.length === 0) return false;
    const keyIds = keys.map(hashApiKeyId);
    if (this.health.areAllKeysTerminal(pName, keyIds)) {
      return false;
    }
    return true;
  }

  /**
   * Build the ordered list of fallback candidates for a given primary provider
   */
  getFallbackCandidates(
    primaryProviderName: string,
    primaryModel: string,
    opts: { advanceCursor?: boolean; mode?: LatencyMetricMode; now?: number; sessionId?: string } = {}
  ) {
    return this.selector.getFallbackCandidates(primaryProviderName, primaryModel, opts);
  }

  /**
   * Select the best starting target from [primary, ...healthyFallbacks] when load balancing,
   * session stickiness, quota-aware spillover, or RPM guard is enabled.
   */
  _selectBalancedTarget(
    primaryProvider: any,
    primaryName: string,
    primaryModel: string,
    opts: { mode?: LatencyMetricMode; now?: number; sessionId?: string } = {}
  ) {
    return this.selector.selectBalancedTarget(primaryProvider, primaryName, primaryModel, opts);
  }

  /**
   * Speculative hedged request: if primary doesn't emit a first token or resolve within `delayMs`,
   * launch the top healthy fallback in parallel and cancel the loser as soon as a winner emerges.
   */
  async _executeHedgedChat(
    primaryProvider: any,
    primaryName: string,
    primaryModel: string,
    hedgeCandidate: Record<string, any>,
    chatParams: Record<string, any>,
    delayMs: number,
    options: Record<string, any> = {}
  ): Promise<Record<string, any>> {
    const externalSignal: AbortSignal | undefined = chatParams.signal;
    const origOnToken = typeof chatParams.onToken === 'function' ? chatParams.onToken : undefined;

    const makeLinkedController = () => {
      const ctrl = new AbortController();
      const onExt = () => ctrl.abort(externalSignal?.reason);
      if (externalSignal) {
        if (externalSignal.aborted) ctrl.abort(externalSignal.reason);
        else externalSignal.addEventListener('abort', onExt, { once: true });
      }
      return {
        controller: ctrl,
        cleanup: () => {
          if (externalSignal) externalSignal.removeEventListener('abort', onExt);
        }
      };
    };

    const primaryLink = makeLinkedController();
    let hedgeController: AbortController | null = null;
    const cleanups: Array<() => void> = [primaryLink.cleanup];
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;
    let winner: 'primary' | 'hedge' | null = null;
    let primaryFirstTokenAt: number | null = null;
    let hedgeFirstTokenAt: number | null = null;
    const primaryStart = Date.now();
    let hedgeStart = 0;

    const primaryBuf: string[] = [];
    const hedgeBuf: string[] = [];

    const claimWinner = (who: 'primary' | 'hedge') => {
      if (winner) return winner === who;
      winner = who;
      if (hedgeTimer) {
        clearTimeout(hedgeTimer);
        hedgeTimer = null;
      }
      if (who === 'primary') {
        hedgeController?.abort(new Error('Hedge cancelled: primary won'));
        if (origOnToken) {
          for (const tok of primaryBuf) origOnToken(tok);
          primaryBuf.length = 0;
        }
      } else {
        primaryLink.controller.abort(new Error('Primary cancelled: hedge won'));
        if (origOnToken) {
          for (const tok of hedgeBuf) origOnToken(tok);
          hedgeBuf.length = 0;
        }
      }
      return true;
    };

    const runPrimary = async () => {
      const params = {
        ...chatParams,
        signal: primaryLink.controller.signal,
        ...(origOnToken
          ? {
            onToken: (tok: string) => {
              if (primaryFirstTokenAt === null) primaryFirstTokenAt = Date.now() - primaryStart;
              if (winner === 'primary') {
                origOnToken(tok);
              } else if (!winner) {
                primaryBuf.push(tok);
                claimWinner('primary');
              }
            }
          }
          : {})
      };
      this._beginRequestLoad(primaryName, primaryModel);
      try {
        const res = await primaryProvider.chat(params);
        const latencyMs = Date.now() - primaryStart;
        this._recordTelemetry(primaryName, primaryModel, latencyMs, primaryFirstTokenAt);
        this.recordSuccess(primaryName, primaryModel);
        claimWinner('primary');
        return { who: 'primary' as const, response: res, latencyMs, ttftMs: primaryFirstTokenAt };
      } finally {
        this._endRequestLoad(primaryName, primaryModel);
      }
    };

    const runHedge = async () => {
      const hLink = makeLinkedController();
      hedgeController = hLink.controller;
      cleanups.push(hLink.cleanup);
      hedgeStart = Date.now();
      const targetProvider = this._getOrCreateProvider(hedgeCandidate);
      const hedgeModel = targetProvider.model || hedgeCandidate.model;
      let adaptedTools = chatParams.tools;
      if (options.getToolsForProvider && typeof options.getToolsForProvider === 'function') {
        adaptedTools = options.getToolsForProvider(hedgeCandidate.provider);
      }
      const params = {
        ...chatParams,
        tools: adaptedTools,
        signal: hLink.controller.signal,
        ...(origOnToken
          ? {
            onToken: (tok: string) => {
              if (hedgeFirstTokenAt === null) hedgeFirstTokenAt = Date.now() - hedgeStart;
              if (winner === 'hedge') {
                origOnToken(tok);
              } else if (!winner) {
                hedgeBuf.push(tok);
                claimWinner('hedge');
              }
            }
          }
          : {})
      };
      this._beginRequestLoad(hedgeCandidate.provider, hedgeModel);
      try {
        const res = await targetProvider.chat(params);
        const latencyMs = Date.now() - hedgeStart;
        this._recordTelemetry(hedgeCandidate.provider, hedgeModel, latencyMs, hedgeFirstTokenAt);
        this.recordSuccess(hedgeCandidate.provider, hedgeModel);
        claimWinner('hedge');
        return { who: 'hedge' as const, response: res, latencyMs, ttftMs: hedgeFirstTokenAt, modelName: hedgeModel };
      } finally {
        this._endRequestLoad(hedgeCandidate.provider, hedgeModel);
      }
    };

    try {
      const result = await new Promise<any>((resolve, reject) => {
        let settled = false;
        let primaryErr: any = null;
        let hedgeStarted = false;
        let hedgeErr: any = null;
        let pendingCount = 1;

        const finishReject = () => {
          if (settled) return;
          settled = true;
          reject(primaryErr || hedgeErr || new Error('Hedged request failed'));
        };

        const launchHedge = () => {
          if (settled || winner || hedgeStarted || externalSignal?.aborted) return;
          hedgeStarted = true;
          pendingCount++;
          runHedge().then(
            (r) => {
              if (!settled && winner === 'hedge') {
                settled = true;
                resolve(r);
              }
            },
            (err) => {
              hedgeErr = err;
              pendingCount--;
              if (pendingCount === 0) finishReject();
            }
          );
        };

        hedgeTimer = setTimeout(launchHedge, Math.max(50, delayMs));

        runPrimary().then(
          (r) => {
            if (!settled && winner === 'primary') {
              settled = true;
              resolve(r);
            }
          },
          (err) => {
            primaryErr = err;
            pendingCount--;
            if (externalSignal?.aborted || err?.name === 'AbortError') {
              if (!winner) finishReject();
              return;
            }
            if (!hedgeStarted && !winner) {
              // Primary failed before hedge timer fired: cancel timer and let standard retry/failover loop handle it
              if (hedgeTimer) {
                clearTimeout(hedgeTimer);
                hedgeTimer = null;
              }
              finishReject();
            } else if (pendingCount === 0) {
              finishReject();
            }
          }
        );
      });

      if (result.who === 'hedge') {
        this.stats.hedgesWon++;
        this.stats.fallbacks++;
        this.selector.recordLastKnownGood(options.sessionId, hedgeCandidate.provider, result.modelName);
        this._recordUsage(options.sessionId, hedgeCandidate.provider, result.modelName, result.response.usage);
        const hedgeEvent = {
          fromProvider: primaryName,
          fromModel: primaryModel,
          toProvider: hedgeCandidate.provider,
          toModel: result.modelName,
          reasonType: 'hedged_failover',
          reason: `Hedged fallback won (delay ${delayMs}ms)`,
          hedgeDelayMs: delayMs,
          ttftMs: result.ttftMs,
          latencyMs: result.latencyMs,
          timestamp: new Date().toISOString()
        };
        this.onEvent('hedge_won', hedgeEvent);
        return {
          ...result.response,
          routedProvider: hedgeCandidate.provider,
          routedModel: result.modelName,
          routedProviderInstance: this._getOrCreateProvider(hedgeCandidate),
          fallbackUsed: true,
          fallbackInfo: hedgeEvent,
          hedged: true,
          ttftMs: result.ttftMs,
          latencyMs: result.latencyMs
        };
      }

      this.selector.recordLastKnownGood(options.sessionId, primaryName, primaryModel);
      this._recordUsage(options.sessionId, primaryName, primaryModel, result.response.usage);
      return {
        ...result.response,
        routedProvider: primaryProvider.name || primaryName,
        routedModel: primaryProvider.model || primaryModel,
        routedProviderInstance: primaryProvider,
        fallbackUsed: false,
        hedged: false,
        ttftMs: result.ttftMs,
        latencyMs: result.latencyMs
      };
    } finally {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      for (const fn of cleanups) fn();
    }
  }

  getDefaultModelForProvider(providerName: string) {
    const p = (providerName || '').toLowerCase();
    const defaults: Record<string, string> = {
      gemini: this.config.providers?.gemini?.model || 'gemini-3.5-flash',
      openai: this.config.providers?.openai?.model || 'gpt-5-mini-2025-08-07',
      anthropic: this.config.providers?.anthropic?.model || 'claude-fable-5-2',
      deepseek: this.config.providers?.deepseek?.model || 'deepseek-chat',
      kimi: this.config.providers?.kimi?.model || 'kimi-k2-0711-preview',
      moonshot: this.config.providers?.kimi?.model || 'kimi-k2-0711-preview',
      qwen: this.config.providers?.qwen?.model || 'qwen-plus',
      dashscope: this.config.providers?.qwen?.model || 'qwen-plus',
      glm: this.config.providers?.glm?.model || 'glm-4.5-flash',
      zhipu: this.config.providers?.glm?.model || 'glm-4.5-flash',
      openrouter: this.config.providers?.openrouter?.model || 'openrouter/free',
      groq: this.config.providers?.groq?.model || 'llama-3.3-70b-versatile',
      cerebras: this.config.providers?.cerebras?.model || 'llama-3.3-70b',
      mistral: this.config.providers?.mistral?.model || 'mistral-small-latest',
      sambanova: this.config.providers?.sambanova?.model || 'Meta-Llama-3.3-70B-Instruct',
      github: this.config.providers?.github?.model || 'gpt-4o-mini',
      'github-models': this.config.providers?.github?.model || 'gpt-4o-mini',
      local: this.config.providers?.local?.model || 'auto',
      lmstudio: this.config.providers?.lmstudio?.model || 'local-model',
      vllm: this.config.providers?.vllm?.model || 'default',
      mock: this.config.providers?.mock?.model || 'mock-reasoning'
    };
    return defaults[p] || 'default';
  }

  /**
   * Execute chat with intelligent routing, retry, context-overflow detection, and fallback
   */
  /**
   * Classify the current agent ReAct step into an execution phase for phase-based routing.
   */
  static classifyExecutionPhase(ctx: {
    step?: number;
    isPlanMode?: boolean;
    prompt?: string;
    history?: Array<Record<string, any>>;
    mutatedFilesCount?: number;
    lastVerificationFailed?: boolean;
  } = {}): ExecutionPhase {
    if (ctx.isPlanMode) return 'plan';
    if (ctx.lastVerificationFailed) return 'verify';

    const step = Number(ctx.step || 1);
    const history = Array.isArray(ctx.history) ? ctx.history : [];
    const lastAssistant = [...history].reverse().find((m) => m?.role === 'assistant');
    const lastToolCalls = Array.isArray(lastAssistant?.toolCalls) ? lastAssistant.toolCalls : [];

    if (step === 1) {
      const p = String(ctx.prompt || '');
      if (/\b(architect|architecture|design|plan|rfc|migration|refactor strategy|root cause|investigate)\b/i.test(p)) {
        return 'plan';
      }
      return 'explore';
    }

    const READ_TOOLS = new Set([
      'read_file', 'list_dir', 'search_files', 'file_outline', 'go_to_definition',
      'find_references', 'repo_map', 'git_status', 'git_diff', 'read_memory', 'search_memory'
    ]);
    const WRITE_TOOLS = new Set(['write_file', 'patch_file', 'delete_file', 'move_file']);

    if (lastToolCalls.length > 0) {
      const names = lastToolCalls.map((tc: any) => String(tc?.name || ''));
      if (names.some((n) => n === 'exec_command' || n === 'get_diagnostics' || n === 'get_workspace_diagnostics')) {
        return 'verify';
      }
      if (names.some((n) => WRITE_TOOLS.has(n))) {
        return 'edit';
      }
      if (names.every((n) => READ_TOOLS.has(n)) && !ctx.mutatedFilesCount) {
        return 'explore';
      }
    }

    if ((ctx.mutatedFilesCount || 0) > 0) return 'edit';
    return 'synthesize';
  }

  /**
   * Resolve a configured phase-specific provider/model/effort target if healthy and usable.
   */
  resolvePhaseTarget(phase?: ExecutionPhase): { provider: string; model: string; effort?: string; providerInstance: RouterProviderLike } | null {
    if (!phase) return null;
    const phaseSpec = this.routingConfig.phases?.[phase];
    if (!phaseSpec || !phaseSpec.provider) return null;
    const provName = String(phaseSpec.provider).toLowerCase();
    const modelName = phaseSpec.model || this.getDefaultModelForProvider(provName);
    if (!phaseSpec.providerInstance && !this.canUseCandidate({ provider: provName, model: modelName })) {
      return null;
    }
    if (!phaseSpec.providerInstance && this.health.isInCooldown(provName, modelName)) {
      return null;
    }
    const inst = phaseSpec.providerInstance || this._getOrCreateProvider({ provider: provName, model: modelName });
    return {
      provider: provName,
      model: modelName,
      effort: phaseSpec.effort,
      providerInstance: inst
    };
  }

  async chat(primaryProvider: any, chatParams: Record<string, any>, options: Record<string, any> = {}): Promise<Record<string, any>> {
    this.stats.totalCalls++;
    const primaryName = primaryProvider.name || this.config.provider || 'unknown';
    const primaryModel = primaryProvider.model || this.config.model || 'default';
    const isLocal = ModelRouter.isLocalProvider(primaryName);

    if (chatParams.signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    // 0. Per-session budget guardrails (token & cost ceiling)
    const budget = options.budget || this.routingConfig.budget;
    if (budget) {
      const check = this.budgetLedger.checkBudget(options.sessionId, budget);
      if (check.exceeded) {
        if (budget.fallbackToLocal && !isLocal && budget.localTarget) {
          const localTarget = budget.localTarget;
          const localProv = this._getOrCreateProvider(localTarget);
          this.onEvent('route_decision', {
            reason: 'budget_exceeded_local_fallback',
            fromProvider: primaryName,
            toProvider: localTarget.provider,
            toModel: localTarget.model
          });
          const res = await localProv.chat(chatParams);
          return { ...res, routedProvider: localTarget.provider, routedModel: localTarget.model, routedProviderInstance: localProv, fallbackUsed: true };
        }
        const budgetErr: Error & { code?: string } = new Error(
          check.overCost
            ? `Session cost budget exceeded ($${check.estimatedCostUsd.toFixed(4)} >= $${budget.maxSessionCostUsd})`
            : `Session token budget exceeded (${check.totalTokens} >= ${budget.maxSessionTokens})`
        );
        budgetErr.code = 'BUDGET_EXCEEDED';
        throw budgetErr;
      }
    }

    // 0b. Complexity-aware hybrid routing (optional; supports custom classifier callback)
    const complexityCfg = options.complexityRouting || this.routingConfig.complexityRouting;
    if (complexityCfg?.enabled) {
      const complexity = typeof complexityCfg.classifier === 'function'
        ? await complexityCfg.classifier(chatParams)
        : (await this.systemOne?.classifyComplexity?.(chatParams)) || ModelRouter.classifyComplexity(chatParams);
      if (complexity === 'simple' && !isLocal && complexityCfg.simpleToLocal && complexityCfg.localTarget) {
        const target = complexityCfg.localTarget;
        const localProv = this.providerFactory({ ...this.config, ...target });
        this.stats.complexityRoutes++;
        this.onEvent('route_decision', { complexity, fromProvider: primaryName, toProvider: target.provider, toModel: target.model });
        const res = await localProv.chat(chatParams);
        return { ...res, routedProvider: target.provider, routedModel: target.model, fallbackUsed: false, complexityRouted: true };
      }
      if (complexity === 'complex' && isLocal && complexityCfg.complexToCloud && complexityCfg.cloudTarget && this.canUseCandidate(complexityCfg.cloudTarget)) {
        const target = complexityCfg.cloudTarget;
        const cloudProv = this.providerFactory({ ...this.config, ...target });
        let adaptedTools = chatParams.tools;
        if (options.getToolsForProvider) adaptedTools = options.getToolsForProvider(target.provider);
        this.stats.complexityRoutes++;
        this.onEvent('route_decision', { complexity, fromProvider: primaryName, toProvider: target.provider, toModel: target.model });
        const res = await cloudProv.chat({ ...chatParams, tools: adaptedTools });
        this._recordUsage(options.sessionId, target.provider, target.model, res.usage);
        return { ...res, routedProvider: target.provider, routedModel: target.model, routedProviderInstance: cloudProv, fallbackUsed: false, complexityRouted: true };
      }
    }

    // 0b-2. Phase-based model routing (explore / plan / edit / verify / synthesize)
    const phaseTarget = options.phase ? this.resolvePhaseTarget(options.phase as ExecutionPhase) : null;
    if (phaseTarget) {
      let adaptedTools = chatParams.tools;
      if (options.getToolsForProvider && phaseTarget.provider !== primaryName) {
        adaptedTools = options.getToolsForProvider(phaseTarget.provider);
      }
      const phaseParams = {
        ...chatParams,
        tools: adaptedTools,
        ...(phaseTarget.effort ? { effort: phaseTarget.effort } : {})
      };
      this.onEvent('route_decision', {
        reason: 'phase_route',
        phase: options.phase,
        fromProvider: primaryName,
        toProvider: phaseTarget.provider,
        toModel: phaseTarget.model,
        effort: phaseTarget.effort
      });
      try {
        const res = await phaseTarget.providerInstance.chat(phaseParams);
        this._recordUsage(options.sessionId, phaseTarget.provider, phaseTarget.model, res.usage);
        return {
          ...res,
          routedProvider: phaseTarget.provider,
          routedModel: phaseTarget.model,
          routedProviderInstance: phaseTarget.providerInstance,
          fallbackUsed: false,
          phaseRouted: options.phase
        };
      } catch (phaseErr: any) {
        if (phaseErr?.name === 'AbortError' || chatParams.signal?.aborted) throw phaseErr;
        // Fall through cleanly to normal primary/fallback routing on phase-target error
      }
    }

    // 0c. Hardware-aware VRAM / RAM / Thermal routing for local inference
    const hwCfg = options.hardwareRouting || this.routingConfig.hardwareRouting;
    if (hwCfg?.enabled && isLocal) {
      const ttlMs = Number(hwCfg.cacheTtlMs ?? 5000);
      const specs = await this._getHardwareSnapshot(options, ttlMs);
      const gpus = Array.isArray(specs?.gpus) ? specs.gpus : [];
      const freeVramList = gpus
        .map((g) => (typeof g.vramFreeMb === 'number' ? g.vramFreeMb : g.vramTotalMb > 0 && typeof g.vramUsedMb === 'number' ? Math.max(0, g.vramTotalMb - g.vramUsedMb) : null))
        .filter((v): v is number => typeof v === 'number');
      const freeVramMb = freeVramList.length > 0 ? Math.max(...freeVramList) : null;
      const freeRamMb = Math.round(Number(specs?.ram?.freeGb ?? 0) * 1024);
      const maxTempC = gpus.length > 0 ? Math.max(...gpus.map((g) => Number(g.temperatureC ?? 0))) : 0;

      const minFreeVramMb = Number(hwCfg.minFreeVramMb ?? 1536);
      const minFreeRamMb = Number(hwCfg.minFreeRamMb ?? 1024);
      const maxTempLimit = Number(hwCfg.maxTempC ?? 88);

      let hardwareReason: string | null = null;
      if (minFreeVramMb > 0 && freeVramMb !== null && freeVramMb < minFreeVramMb) {
        hardwareReason = `hardware_vram_pressure (${freeVramMb}MB < ${minFreeVramMb}MB)`;
      } else if (minFreeRamMb > 0 && freeRamMb > 0 && freeRamMb < minFreeRamMb) {
        hardwareReason = `hardware_ram_pressure (${freeRamMb}MB < ${minFreeRamMb}MB)`;
      } else if (maxTempLimit > 0 && maxTempC >= maxTempLimit) {
        hardwareReason = `hardware_thermal_pressure (${maxTempC}C >= ${maxTempLimit}C)`;
      }

      if (hardwareReason) {
        const cloudTarget =
          hwCfg.cloudTarget && this.canUseCandidate(hwCfg.cloudTarget)
            ? hwCfg.cloudTarget
            : hwCfg.autoCloudFallback !== false
              ? this._findUsableCloudFallback()
              : null;
        const target = cloudTarget || hwCfg.localFallbackTarget || null;

        if (target) {
          const targetProv = target.providerInstance || this.providerFactory({ ...this.config, ...target });
          let adaptedTools = chatParams.tools;
          if (options.getToolsForProvider && target.provider) {
            adaptedTools = options.getToolsForProvider(target.provider);
          }
          this.stats.hardwareRoutes++;
          this.onEvent('route_decision', {
            reason: hardwareReason,
            fromProvider: primaryName,
            fromModel: primaryModel,
            toProvider: target.provider,
            toModel: target.model,
            freeVramMb,
            freeRamMb,
            maxTempC
          });
          const res = await targetProv.chat({ ...chatParams, tools: adaptedTools });
          this._recordUsage(options.sessionId, target.provider, target.model, res.usage);
          return {
            ...res,
            routedProvider: target.provider,
            routedModel: target.model,
            routedProviderInstance: targetProv,
            fallbackUsed: true,
            hardwareRouted: true,
            hardwareReason
          };
        }
      }
    }

    // 1. Proactive Context Limit Handoff: only tokenize when local auto-handoff is active
    if (
      this.routingConfig.enabled &&
      this.routingConfig.autoHandoffOnContextLimit &&
      isLocal
    ) {
      const contextLimitTokens =
        options.contextLimitTokens ||
        this.routingConfig.contextLimitTokens ||
        (this.routingConfig.autoDetectContextLimit ? getModelContextLimit(primaryName, primaryModel) : 0);
      if (contextLimitTokens > 0) {
        const usage = ModelRouter.estimateContextUsage(chatParams.messages, chatParams.systemPrompt, primaryModel);
        if (usage.estimatedTokens > contextLimitTokens) {
          const contextErr: Error & { code?: string } = new Error(
            `Local model '${primaryModel}' (${primaryName}) context limit exceeded (${usage.estimatedTokens} estimated tokens > ${contextLimitTokens} limit)`
          );
          contextErr.code = 'CONTEXT_LIMIT_EXCEEDED';
          return this._executeFailover(primaryProvider, chatParams, contextErr, 'context_limit_exceeded', options);
        }
      }
    }

    // 1b. Rate-Limit Cooldown Circuit Breaker: skip primary if it recently hit 429
    if (
      this.routingConfig.enabled &&
      !options.disableFailover &&
      this.isInCooldown(primaryName, primaryModel)
    ) {
      const cooldownErr: Error & { status?: number } = new Error(
        `Model '${primaryModel}' (${primaryName}) is in rate-limit cooldown; routing directly to fallback.`
      );
      cooldownErr.status = 429;
      return this._executeFailover(primaryProvider, chatParams, cooldownErr, 'rate_limit_cooldown', options);
    }

    // 1c. Adaptive effort tuning for simple turns (cuts thinking-token TTFT)
    let effectiveChatParams = chatParams;
    if (this.routingConfig.adaptiveEffort && (!chatParams.effort || chatParams.effort === 'medium')) {
      const turnComplexity = ModelRouter.classifyComplexity(chatParams);
      if (turnComplexity === 'simple') {
        effectiveChatParams = { ...chatParams, effort: 'low' };
      }
    }

    // 1d. Optional load-balanced / session-sticky / quota-aware primary selection
    const metricMode: LatencyMetricMode = typeof effectiveChatParams.onToken === 'function' ? 'streaming' : 'non_streaming';
    let activePrimary = primaryProvider;
    let activePrimaryName = primaryName;
    let activePrimaryModel = primaryModel;
    if (!options.disableFailover) {
      const balanced = this._selectBalancedTarget(primaryProvider, primaryName, primaryModel, {
        mode: metricMode,
        sessionId: options.sessionId
      });
      if (balanced) {
        activePrimary = this._getOrCreateProvider(balanced);
        activePrimaryName = balanced.provider;
        activePrimaryModel = activePrimary.model || balanced.model;
        if (options.getToolsForProvider && typeof options.getToolsForProvider === 'function') {
          effectiveChatParams = { ...effectiveChatParams, tools: options.getToolsForProvider(activePrimaryName) };
        }
        this.onEvent('route_decision', {
          reason: (balanced as any).reason || `load_balance_${this.routingConfig.strategy}`,
          fromProvider: primaryName,
          fromModel: primaryModel,
          toProvider: activePrimaryName,
          toModel: activePrimaryModel
        });
      }
    }

    // 1e. Optional speculative hedging for cloud tail-latency / TTFT protection
    // (Disabled for local providers unless hedging.allowLocal is true to avoid GPU/CPU contention)
    let initialHedgeError: any = null;
    const hedgeCfg = options.hedging || this.routingConfig.hedging;
    const activeIsLocal = ModelRouter.isLocalProvider(activePrimaryName);
    if (hedgeCfg?.enabled && this.routingConfig.enabled && !options.disableFailover && (!activeIsLocal || hedgeCfg.allowLocal)) {
      const hedgeCandidates = this.getFallbackCandidates(activePrimaryName, activePrimaryModel, { advanceCursor: false, mode: metricMode });
      if (hedgeCandidates.length > 0) {
        try {
          return await this._executeHedgedChat(
            activePrimary,
            activePrimaryName,
            activePrimaryModel,
            hedgeCandidates[0],
            effectiveChatParams,
            Number(hedgeCfg.delayMs ?? 3500),
            options
          );
        } catch (hedgeErr: any) {
          if (hedgeErr?.name === 'AbortError' || effectiveChatParams.signal?.aborted) {
            throw hedgeErr;
          }
          // Immediate non-retryable errors skip retry loop and fail over directly
          if (ModelRouter.isContextLimitError(hedgeErr)) {
            return this._executeFailover(activePrimary, effectiveChatParams, hedgeErr, 'context_limit', options);
          }
          if (ModelRouter.isRateLimitError(hedgeErr)) {
            this.markCooldown(activePrimaryName, activePrimaryModel, hedgeErr.retryAfterMs);
            return this._executeFailover(activePrimary, effectiveChatParams, hedgeErr, 'rate_limit', options);
          }
          if (hedgeErr.status === 408 || hedgeErr.status === 529 || /overloaded_error/i.test(String(hedgeErr.message || ''))) {
            this.markCooldown(activePrimaryName, activePrimaryModel, hedgeErr.retryAfterMs || this.routingConfig.overloadCooldownMs || 8000);
            return this._executeFailover(activePrimary, effectiveChatParams, hedgeErr, 'provider_overload', options);
          }
          if (this._isNonTransientHttpError(hedgeErr)) {
            if (hedgeErr.status === 401 || hedgeErr.status === 403 || hedgeErr.status === 404) {
              this.markCooldown(activePrimaryName, activePrimaryModel);
            }
            return this._executeFailover(activePrimary, effectiveChatParams, hedgeErr, 'provider_error', options);
          }
          // Transient error already consumed attempt 0 — resume at retry attempt 1 so we don't double-attempt primary
          initialHedgeError = hedgeErr;
        }
      }
    }

    // 2. Attempt primary provider with automatic retries for transient errors & sibling-key rotation
    const maxRetries = options.maxRetries ?? this.routingConfig.maxRetries ?? 1;
    let lastError = initialHedgeError;
    const startAttempt = initialHedgeError ? 1 : 0;
    const maxKeyRotations = Math.max(0, resolveProviderApiKeys(activePrimaryName, this.config).length - 1);
    let keyRotationCount = 0;

    for (let attempt = startAttempt; attempt <= maxRetries; attempt++) {
      try {
        if (attempt > 0) {
          this.stats.retries++;
          const retryEvent = {
            attempt,
            maxRetries,
            provider: activePrimaryName,
            model: activePrimaryModel,
            reason: lastError?.message || 'Transient error',
            timestamp: new Date().toISOString()
          };
          this.onEvent('retry', retryEvent);
          const baseDelay = this.routingConfig.retryDelayMs ?? 100;
          if (baseDelay > 0) {
            const expDelay = baseDelay * Math.pow(2, attempt - 1);
            const jitter = Math.floor(Math.random() * Math.max(10, Math.round(expDelay * 0.35)));
            await this._sleepWithSignal(expDelay + jitter, effectiveChatParams.signal);
          }
        }

        const activeKeyId = this._resolveKeyId(activePrimary);
        const { response, ttftMs, latencyMs } = await this._invokeWithTelemetry(
          activePrimary,
          activePrimaryName,
          activePrimaryModel,
          effectiveChatParams
        );
        this.recordSuccess(activePrimaryName, activePrimaryModel);
        if (activeKeyId) this.health.recordKeySuccess(activePrimaryName, activeKeyId);
        this.selector.recordLastKnownGood(options.sessionId, activePrimaryName, activePrimaryModel);
        this._recordUsage(options.sessionId, activePrimaryName, activePrimaryModel, response.usage);
        return {
          ...response,
          routedProvider: activePrimary.name || activePrimaryName,
          routedModel: activePrimary.model || activePrimaryModel,
          routedProviderInstance: activePrimary,
          fallbackUsed: false,
          attempts: attempt + 1,
          ttftMs,
          latencyMs
        };
      } catch (err: any) {
        lastError = err;
        if (err.name === 'AbortError' || effectiveChatParams.signal?.aborted) {
          throw err;
        }
        if (err._emittedTokens > 0) {
          this.onEvent('stream_reset', {
            provider: activePrimaryName,
            model: activePrimaryModel,
            emittedTokens: err._emittedTokens,
            reason: err.message
          });
        }
        const activeKeyId = this._resolveKeyId(activePrimary);
        // Never waste retries on context limit
        if (ModelRouter.isContextLimitError(err)) {
          break;
        }
        // Per-key 429 or terminal 401/402: quarantine/cool down this key and immediately rotate to a healthy sibling key if available
        if (ModelRouter.isRateLimitError(err) || ModelRouter.isTerminalKeyError(err)) {
          this._handleScopedFailure(activePrimaryName, activePrimaryModel, activeKeyId, err);
          if (keyRotationCount < maxKeyRotations) {
            const rotated = this._tryRotateSiblingKey(activePrimaryName, activePrimaryModel, activeKeyId);
            if (rotated) {
              activePrimary = rotated.providerInstance;
              keyRotationCount++;
              attempt--; // do not consume transient retry budget for key rotation
              continue;
            }
          }
          break;
        }
        if (err.status === 529 || /overloaded_error/i.test(String(err.message || ''))) {
          this._handleScopedFailure(activePrimaryName, activePrimaryModel, activeKeyId, err);
          break;
        }
        if (this._isNonTransientHttpError(err)) {
          this._handleScopedFailure(activePrimaryName, activePrimaryModel, activeKeyId, err);
          break;
        }
        // fetchWithTimeout / consumeSSEStream timeout — cool down and fail over immediately
        if (err.status === 408) {
          this._handleScopedFailure(activePrimaryName, activePrimaryModel, activeKeyId, err);
          break;
        }
      }
    }

    if (lastError && ModelRouter.isOverloadError(lastError)) {
      this._handleScopedFailure(activePrimaryName, activePrimaryModel, this._resolveKeyId(activePrimary), lastError);
    } else if (
      lastError &&
      !ModelRouter.isContextLimitError(lastError) &&
      !ModelRouter.isRateLimitError(lastError) &&
      !ModelRouter.isTerminalKeyError(lastError) &&
      !this._isNonTransientHttpError(lastError) &&
      lastError.status !== 408
    ) {
      this._handleScopedFailure(activePrimaryName, activePrimaryModel, this._resolveKeyId(activePrimary), lastError);
    }

    // 3. If routing/failover is disabled, rethrow primary error
    if (this.routingConfig.enabled === false || options.disableFailover) {
      throw lastError;
    }

    // 4. Execute seamless failover to fallback chain
    const isQuotaZero = /quota limit:\s*0|limit:\s*0/i.test(String(lastError?.message || ''));
    const reasonType = ModelRouter.isContextLimitError(lastError)
      ? 'context_limit'
      : isQuotaZero
        ? 'quota_unavailable'
        : ModelRouter.isRateLimitError(lastError)
          ? 'rate_limit'
          : ModelRouter.isOverloadError(lastError)
            ? 'provider_overload'
            : 'provider_error';
    return this._executeFailover(activePrimary, effectiveChatParams, lastError, reasonType, options);
  }

  async _sleepWithSignal(ms: number, signal?: AbortSignal) {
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

  async _waitAndResumeRateLimit(primaryProvider: any, chatParams: Record<string, any>, primaryError: any, options: Record<string, any> = {}) {
    const primaryName = primaryProvider.name || this.config.provider || 'unknown';
    const primaryModel = primaryProvider.model || this.config.model || 'default';
    const maxWaitMs = Number(options.maxRateLimitWaitMs ?? this.routingConfig.maxRateLimitWaitMs ?? 65000);
    if (options.waitOnRateLimit === false || maxWaitMs <= 0) {
      throw primaryError;
    }

    const key = this._cooldownKey(primaryName, primaryModel);
    const until = this.cooldowns.get(key);
    const rawWait = until ? Math.max(0, until - Date.now()) : Number(primaryError?.retryAfterMs || this.routingConfig.rateLimitCooldownMs || 15000);
    const waitMs = Math.min(Math.max(rawWait, 250), maxWaitMs);

    this.stats.retries++;
    this.onEvent('retry', {
      attempt: 1,
      maxRetries: 1,
      provider: primaryName,
      model: primaryModel,
      reason: `Rate limit reached — waiting ${Math.ceil(waitMs / 1000)}s to resume`,
      waitMs,
      timestamp: new Date().toISOString()
    });

    await this._sleepWithSignal(waitMs, chatParams.signal);
    this.cooldowns.delete(key);

    const { response, ttftMs, latencyMs } = await this._invokeWithTelemetry(
      primaryProvider,
      primaryName,
      primaryModel,
      chatParams
    );
    this.recordSuccess(primaryName, primaryModel);
    this._recordUsage(options.sessionId, primaryName, primaryModel, response.usage);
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

  async _executeFailover(primaryProvider: any, chatParams: Record<string, any>, primaryError: any, reasonType: string, options: Record<string, any> = {}) {
    const primaryName = primaryProvider.name || this.config.provider || 'unknown';
    const primaryModel = primaryProvider.model || this.config.model || 'default';
    const metricMode: LatencyMetricMode = typeof chatParams.onToken === 'function' ? 'streaming' : 'non_streaming';
    const candidates = this.getFallbackCandidates(primaryName, primaryModel, {
      mode: metricMode,
      sessionId: options.sessionId
    });

    if (candidates.length === 0) {
      if (reasonType.includes('rate_limit')) {
        return this._waitAndResumeRateLimit(primaryProvider, chatParams, primaryError, options);
      }
      throw primaryError;
    }

    const errors = [`${primaryName}/${primaryModel}: ${primaryError.message}`];

    for (const candidate of candidates) {
      try {
        const targetProvider = this._getOrCreateProvider(candidate);

        // Reformat tools if switching between provider families (e.g. vLLM/OpenAI -> Gemini/Anthropic)
        let adaptedTools = chatParams.tools;
        if (options.getToolsForProvider && typeof options.getToolsForProvider === 'function') {
          adaptedTools = options.getToolsForProvider(candidate.provider);
        }

        const fallbackEvent = {
          fromProvider: primaryName,
          fromModel: primaryModel,
          toProvider: candidate.provider,
          toModel: candidate.model,
          reasonType,
          reason: primaryError.message,
          timestamp: new Date().toISOString()
        };

        this.stats.fallbacks++;
        if (reasonType.includes('context')) {
          this.stats.contextHandoffs++;
        }
        if (reasonType.includes('rate_limit')) {
          this.stats.rateLimitFallbacks++;
        }
        this.stats.history.push(fallbackEvent);
        if (this.stats.history.length > 200) this.stats.history.shift();
        this.onEvent('fallback', fallbackEvent);

        const candKeyId = this._resolveKeyId(targetProvider, candidate);
        const { response, ttftMs, latencyMs } = await this._invokeWithTelemetry(
          targetProvider,
          candidate.provider,
          targetProvider.model || candidate.model,
          {
            ...chatParams,
            tools: adaptedTools
          }
        );
        this.recordSuccess(candidate.provider, candidate.model);
        if (candKeyId) this.health.recordKeySuccess(candidate.provider, candKeyId);
        this.selector.recordLastKnownGood(options.sessionId, candidate.provider, targetProvider.model || candidate.model);
        this._recordUsage(options.sessionId, candidate.provider, targetProvider.model || candidate.model, response.usage);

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
          this.onEvent('stream_reset', {
            provider: candidate.provider,
            model: candidate.model,
            emittedTokens: fallbackErr._emittedTokens,
            reason: fallbackErr.message
          });
        }
        this._handleScopedFailure(
          candidate.provider,
          candidate.model,
          this._resolveKeyId(candidate.providerInstance, candidate),
          fallbackErr,
          candidate
        );
        errors.push(`${candidate.provider}/${candidate.model}: ${fallbackErr.message}`);
      }
    }

    if (reasonType.includes('rate_limit') && options.waitOnRateLimit !== false) {
      try {
        return await this._waitAndResumeRateLimit(primaryProvider, chatParams, primaryError, options);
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
    this.onEvent('all_providers_failed', {
      primaryProvider: primaryName,
      primaryModel,
      reasonType,
      errors,
      timestamp: new Date().toISOString()
    });
    throw combined;
  }

  getStats() {
    return {
      ...this.stats,
      enabled: this.routingConfig.enabled,
      strategy: this.routingConfig.strategy,
      fallbackChain: this.routingConfig.fallbackChain,
      providerMetrics: this.health.snapshotMetrics(),
      resilience: this.health.snapshotResilience()
    };
  }
}

