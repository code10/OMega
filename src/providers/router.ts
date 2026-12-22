import path from 'node:path';
import { createProvider, resolveProviderApiKeys, hashApiKeyId } from './index.js';
import { RouterStateDb } from '../storage/stateDb.js';
import { estimateMessagesTokens, getModelContextLimit } from '../tokenizer.js';
import { collectDeviceSpecs, type DeviceSpecsSnapshot } from '../deviceSpecs.js';
import type { OMSystemOne } from '../systemOne.js';
import type { ProviderLike } from '../types.js';
import { SessionBudgetLedger, type BudgetPolicy } from './router/budgetLedger.js';
import { ProviderHealthTracker, type LatencyMetricMode, type ProviderHealthMetrics } from './router/healthTracker.js';
import { CandidateSelector } from './router/candidateSelector.js';
import {
  estimateCost as estimateRouterCost,
  classifyComplexity as classifyRouterComplexity,
  classifyExecutionPhase as classifyRouterExecutionPhase,
  isLocalProvider as isRouterLocalProvider,
  isOverloadError as isRouterOverloadError,
  isRateLimitError as isRouterRateLimitError,
  isContextLimitError as isRouterContextLimitError,
  isTerminalKeyError as isRouterTerminalKeyError,
  type PhaseClassificationContext
} from './router/classifiers.js';
import { executeHedgedChat } from './router/hedging.js';
import { resolveDefaultModelForProvider, tryPrePrimaryRoutes, type PreRouteHost } from './router/preRoutes.js';
import { executeFailoverChain, sleepWithSignal, waitAndResumeRateLimit, type FailoverHost } from './router/failover.js';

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
  allowLocalFallback?: boolean;
  costPer1MInput?: number;
  free?: boolean;
  apiKey?: string;
  apiKeys?: string[];
}

export type ExecutionPhase = 'explore' | 'plan' | 'edit' | 'verify' | 'synthesize';

export type RoutingPrivacyMode = 'local_only' | 'cloud_cost_saver' | 'hybrid_opt_in';

function normalizePrivacyMode(raw?: string): RoutingPrivacyMode {
  const v = String(raw || '').trim().toLowerCase().replace(/-/g, '_');
  if (v === 'cloud_cost_saver' || v === 'hybrid_opt_in' || v === 'local_only') return v;
  return 'local_only';
}

export interface PhaseRouteTarget {
  provider: string;
  model?: string;
  effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high';
  providerInstance?: RouterProviderLike | null;
}

export interface RouterResolvedConfig {
  enabled: boolean;
  privacyMode: RoutingPrivacyMode;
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
  stateDb?: RouterStateDb | null;
  stateDbPath?: string;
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
  stateDb: RouterStateDb | null;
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
      privacyMode: normalizePrivacyMode(options.routing?.privacyMode ?? this.config.routing?.privacyMode),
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
    const resolvedDbPath =
      options.stateDbPath ||
      this.config.routing?.stateDbPath ||
      (this.config.persistRouterState !== false && this.config.memoryDir
        ? path.join(this.config.memoryDir, 'router-state.sqlite')
        : null);
    this.stateDb = options.stateDb ?? (resolvedDbPath ? new RouterStateDb(String(resolvedDbPath)) : null);
    this.health = new ProviderHealthTracker(() => this.routingConfig, this.stateDb);
    this.budgetLedger = new SessionBudgetLedger(this.stateDb);
    this.selector = new CandidateSelector({
      health: this.health,
      getRoutingConfig: () => this.routingConfig,
      isLocalProvider: ModelRouter.isLocalProvider,
      getDefaultModelForProvider: (p) => this.getDefaultModelForProvider(p),
      canUseCandidate: (c) => this.canUseCandidate(c),
      onRpmSpillover: () => {
        this.stats.rpmSpillovers++;
      },
      stateDb: this.stateDb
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

  clearSessionPin(sessionId?: string): void {
    this.selector?.clearSessionPin(sessionId);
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
    return estimateRouterCost(providerName, modelName, usage);
  }

  /**
   * Weighted multi-signal complexity classifier ('simple' | 'moderate' | 'complex').
   */
  static classifyComplexity(chatParams: Record<string, any> = {}) {
    return classifyRouterComplexity(chatParams);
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
    // Strip primary-provider-specific top-level overrides (`baseUrl`, `apiKey`, `model`, `headers`)
    // when instantiating a different provider so credentials and endpoints never leak across providers.
    const cfgProvider = String(this.config?.provider || '').toLowerCase();
    const sameProvider = Boolean(cfgProvider && cfgProvider === pName);
    const sanitizedBaseConfig: Record<string, any> = { ...this.config };
    if (!sameProvider) {
      delete sanitizedBaseConfig.provider;
      delete sanitizedBaseConfig.model;
      delete sanitizedBaseConfig.baseUrl;
      delete sanitizedBaseConfig.apiKey;
      delete sanitizedBaseConfig.headers;
    }
    const inst = this.providerFactory({
      ...sanitizedBaseConfig,
      ...target,
      provider: pName,
      model: mName,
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
    return isRouterTerminalKeyError(err);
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
    const promptTok = Number(usage?.promptTokens ?? usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.promptTokenCount ?? 0) || 0;
    const compTok = Number(usage?.completionTokens ?? usage?.completion_tokens ?? usage?.output_tokens ?? usage?.candidatesTokenCount ?? 0) || 0;
    const tok = Number(usage?.totalTokens ?? usage?.total_tokens ?? usage?.totalTokenCount ?? (promptTok + compTok)) || (promptTok + compTok);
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

  static isOverloadError(err: any) {
    return isRouterOverloadError(err);
  }

  static isRateLimitError(err: any) {
    return isRouterRateLimitError(err);
  }

  static isLocalProvider(providerName?: string) {
    return isRouterLocalProvider(providerName);
  }

  static isContextLimitError(err: any) {
    return isRouterContextLimitError(err);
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
    return executeHedgedChat(
      {
        getOrCreateProvider: (cand) => this._getOrCreateProvider(cand),
        beginRequestLoad: (p, m) => this._beginRequestLoad(p, m),
        endRequestLoad: (p, m) => this._endRequestLoad(p, m),
        recordTelemetry: (p, m, lat, ttft) => this._recordTelemetry(p, m, lat, ttft),
        recordSuccess: (p, m) => this.recordSuccess(p, m),
        recordUsage: (sid, p, m, u) => this._recordUsage(sid, p, m, u),
        recordLastKnownGood: (sid, p, m) => this.selector.recordLastKnownGood(sid, p, m),
        onHedgeWon: (ev) => {
          this.stats.hedgesWon++;
          this.stats.fallbacks++;
          this.onEvent('hedge_won', ev);
        }
      },
      primaryProvider,
      primaryName,
      primaryModel,
      hedgeCandidate,
      chatParams,
      delayMs,
      options
    );
  }

  getDefaultModelForProvider(providerName: string) {
    return resolveDefaultModelForProvider(this.config, providerName);
  }

  /**
   * Execute chat with intelligent routing, retry, context-overflow detection, and fallback
   */
  /**
   * Classify the current agent ReAct step into an execution phase for phase-based routing.
   */
  static classifyExecutionPhase(ctx: PhaseClassificationContext = {}): ExecutionPhase {
    return classifyRouterExecutionPhase(ctx);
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

    // 0. Pre-primary routes: budget guardrails, complexity routing, phase routing, hardware routing
    const preRouteHost: PreRouteHost = {
      config: this.config,
      routingConfig: this.routingConfig,
      stats: this.stats,
      budgetLedger: this.budgetLedger,
      systemOne: this.systemOne,
      providerFactory: this.providerFactory,
      onEvent: this.onEvent,
      canUseCandidate: (c) => this.canUseCandidate(c),
      getOrCreateProvider: (t) => this._getOrCreateProvider(t),
      resolvePhaseTarget: (p) => this.resolvePhaseTarget(p),
      getHardwareSnapshot: (o, ttl) => this._getHardwareSnapshot(o, ttl),
      findUsableCloudFallback: () => this._findUsableCloudFallback(),
      recordUsage: (sid, p, m, u) => this._recordUsage(sid, p, m, u)
    };
    const preRouted = await tryPrePrimaryRoutes(preRouteHost, primaryName, primaryModel, chatParams, options);
    if (preRouted) return preRouted;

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
          if (hedgeErr?._emittedTokens > 0) {
            this.onEvent('stream_reset', {
              provider: activePrimaryName,
              model: activePrimaryModel,
              emittedTokens: hedgeErr._emittedTokens,
              reason: hedgeErr.message
            });
          }
          const primaryKeyId = this._resolveKeyId(activePrimary);
          // Immediate non-retryable errors skip retry loop and fail over directly
          if (ModelRouter.isContextLimitError(hedgeErr)) {
            return this._executeFailover(activePrimary, effectiveChatParams, hedgeErr, 'context_limit', options);
          }
          if (ModelRouter.isTerminalKeyError(hedgeErr)) {
            this._handleScopedFailure(activePrimaryName, activePrimaryModel, primaryKeyId, hedgeErr);
            return this._executeFailover(activePrimary, effectiveChatParams, hedgeErr, 'terminal_key_error', options);
          }
          if (ModelRouter.isRateLimitError(hedgeErr)) {
            this._handleScopedFailure(activePrimaryName, activePrimaryModel, primaryKeyId, hedgeErr);
            return this._executeFailover(activePrimary, effectiveChatParams, hedgeErr, 'rate_limit', options);
          }
          if (hedgeErr.status === 408 || hedgeErr.status === 529 || /overloaded_error/i.test(String(hedgeErr.message || ''))) {
            this._handleScopedFailure(activePrimaryName, activePrimaryModel, primaryKeyId, hedgeErr);
            return this._executeFailover(activePrimary, effectiveChatParams, hedgeErr, 'provider_overload', options);
          }
          if (this._isNonTransientHttpError(hedgeErr)) {
            this._handleScopedFailure(activePrimaryName, activePrimaryModel, primaryKeyId, hedgeErr);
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

  private _getFailoverHost(): FailoverHost {
    return {
      config: this.config,
      routingConfig: this.routingConfig,
      stats: this.stats,
      health: this.health,
      selector: this.selector,
      cooldowns: this.cooldowns,
      onEvent: this.onEvent,
      cooldownKey: (p, m) => this._cooldownKey(p, m),
      getFallbackCandidates: (p, m, o) => this.getFallbackCandidates(p, m, o),
      getOrCreateProvider: (c) => this._getOrCreateProvider(c),
      resolveKeyId: (inst, c) => this._resolveKeyId(inst, c),
      invokeWithTelemetry: (prov, p, m, params) => this._invokeWithTelemetry(prov, p, m, params),
      recordSuccess: (p, m) => this.recordSuccess(p, m),
      recordUsage: (sid, p, m, u) => this._recordUsage(sid, p, m, u),
      handleScopedFailure: (p, m, k, err, c) => this._handleScopedFailure(p, m || 'default', k, err, c)
    };
  }

  async _sleepWithSignal(ms: number, signal?: AbortSignal) {
    return sleepWithSignal(ms, signal);
  }

  async _waitAndResumeRateLimit(primaryProvider: any, chatParams: Record<string, any>, primaryError: any, options: Record<string, any> = {}) {
    return waitAndResumeRateLimit(this._getFailoverHost(), primaryProvider, chatParams, primaryError, options);
  }

  async _executeFailover(primaryProvider: any, chatParams: Record<string, any>, primaryError: any, reasonType: string, options: Record<string, any> = {}) {
    return executeFailoverChain(this._getFailoverHost(), primaryProvider, chatParams, primaryError, reasonType, options);
  }

  close(): void {
    this.stateDb?.close();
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

