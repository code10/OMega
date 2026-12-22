import type { RateLimitHeaderSnapshot } from '../../utils/http.js';
import type { RouterStateDb } from '../../storage/stateDb.js';

export type LatencyMetricMode = 'streaming' | 'non_streaming';

export interface ProviderBreakerState {
  consecutiveOutages: number;
  openUntil: number | null;
  openCount: number;
  halfOpen: boolean;
  lastOutageAt: number | null;
}

export interface KeyHealthState {
  cooldownUntil: number | null;
  consecutiveRateLimits: number;
  terminal: boolean;
  terminalStatus?: number;
  terminalReason?: string;
  terminalAt?: number;
  lastSuccessAt: number | null;
}

export interface ModelLockoutState {
  lockedUntil: number;
  reason?: string;
  status?: number;
}

export interface QuotaState {
  remainingRequests?: number;
  limitRequests?: number;
  remainingTokens?: number;
  limitTokens?: number;
  resetRequestsAt?: number;
  resetTokensAt?: number;
  updatedAt: number;
}

export interface ProviderHealthMetrics {
  calls: number;
  successes: number;
  failures: number;
  ewmaLatencyMs: number | null;
  ewmaTtftMs: number | null;
  lastLatencyMs: number | null;
  lastTtftMs: number | null;
  lastLatencyAt: number | null;
  lastTtftAt: number | null;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  openCount: number;
  halfOpen: boolean;
  halfOpenProbeInFlight?: boolean;
  inFlight?: number;
  rpm60s?: number;
}

export interface HealthTrackerConfig {
  ewmaAlpha?: number;
  rateLimitCooldownMs?: number;
  overloadCooldownMs?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
  maxCircuitBreakerCooldownMs?: number;
  providerBreakerThreshold?: number;
  providerBreakerCooldownMs?: number;
  keyBaseCooldownMs?: number;
  keyMaxCooldownMs?: number;
  modelLockoutCooldownMs?: number;
  quotaAware?: boolean;
  quotaMinRemainingRequests?: number;
  quotaMinRemainingTokens?: number;
  quotaLowWatermark?: number;
  scoreDecayHalfLifeMs?: number;
  neutralLatencyMs?: number;
  neutralTtftMs?: number;
  rpmGuard?: {
    enabled?: boolean;
    softRpmPerModel?: number;
    maxInFlightPerModel?: number;
    providerRpmLimits?: Record<string, number>;
  };
}

/**
 * Tracks per-target provider health: circuit breakers with single-probe half-open,
 * RPM/concurrency load, and separate time-decayed TTFT (streaming) vs total latency
 * (non-streaming) EWMA metrics.
 */
export class ProviderHealthTracker {
  cooldowns: Map<string, number>;
  consecutiveFailures: Map<string, number>;
  providerMetrics: Map<string, ProviderHealthMetrics>;
  providerBreakers: Map<string, ProviderBreakerState>;
  keyStates: Map<string, KeyHealthState>;
  modelLockouts: Map<string, ModelLockoutState>;
  quotaSnapshots: Map<string, QuotaState>;
  private _inFlight: Map<string, number>;
  private _requestTimestamps: Map<string, number[]>;
  private _halfOpenProbeInFlight: Set<string>;
  private _getConfig: () => HealthTrackerConfig;
  private _db: RouterStateDb | null;

  constructor(getConfig: () => HealthTrackerConfig, stateDb?: RouterStateDb | null) {
    this._getConfig = getConfig;
    this._db = stateDb || null;
    this.cooldowns = new Map();
    this.consecutiveFailures = new Map();
    this.providerMetrics = new Map();
    this.providerBreakers = new Map();
    this.keyStates = new Map();
    this.modelLockouts = new Map();
    this.quotaSnapshots = new Map();
    this._inFlight = new Map();
    this._requestTimestamps = new Map();
    this._halfOpenProbeInFlight = new Set();
    this._hydrateFromDb();
  }

  private _hydrateFromDb(): void {
    if (!this._db?.available) return;
    for (const q of this._db.loadKeyQuarantines()) {
      const ck = this.connectionKey(q.provider, q.keyId);
      this.keyStates.set(ck, {
        cooldownUntil: null,
        consecutiveRateLimits: 0,
        terminal: true,
        terminalStatus: q.status,
        terminalReason: q.reason,
        terminalAt: q.quarantinedAt,
        lastSuccessAt: null
      });
    }
    for (const pm of this._db.loadProviderMetrics()) {
      this.providerMetrics.set(pm.targetKey, {
        calls: pm.calls,
        successes: pm.successes,
        failures: pm.failures,
        ewmaLatencyMs: pm.ewmaLatencyMs,
        ewmaTtftMs: pm.ewmaTtftMs,
        lastLatencyMs: pm.lastLatencyMs,
        lastTtftMs: pm.lastTtftMs,
        lastLatencyAt: pm.lastLatencyAt,
        lastTtftAt: pm.lastTtftAt,
        lastSuccessAt: pm.lastSuccessAt,
        lastFailureAt: pm.lastFailureAt,
        openCount: 0,
        halfOpen: false
      });
    }
  }

  key(provider: string, model?: string): string {
    return `${(provider || '').toLowerCase()}/${model || 'default'}`;
  }

  providerKey(provider: string): string {
    return (provider || '').toLowerCase();
  }

  connectionKey(provider: string, keyId: string): string {
    return `${(provider || '').toLowerCase()}#${keyId}`;
  }

  // ── Layer 1: Provider-level circuit breaker (408 / 5xx outages only) ──

  recordProviderOutage(provider: string, retryAfterMs?: number, now = Date.now()): void {
    const pKey = this.providerKey(provider);
    if (!pKey) return;
    const cfg = this._getConfig();
    const threshold = Number(cfg.providerBreakerThreshold ?? 6);
    if (threshold <= 0) return;

    const baseCooldownMs = Number(cfg.providerBreakerCooldownMs ?? cfg.circuitBreakerCooldownMs ?? 30_000);
    const maxCooldownMs = Number(cfg.maxCircuitBreakerCooldownMs ?? 120_000);
    const state: ProviderBreakerState = this.providerBreakers.get(pKey) || {
      consecutiveOutages: 0,
      openUntil: null,
      openCount: 0,
      halfOpen: false,
      lastOutageAt: null
    };
    state.lastOutageAt = now;

    if (state.halfOpen) {
      state.halfOpen = false;
      state.consecutiveOutages = 0;
      state.openCount = Math.min(state.openCount + 1, 5);
      const backoff = retryAfterMs || Math.min(baseCooldownMs * Math.pow(2, state.openCount - 1), maxCooldownMs);
      state.openUntil = now + backoff;
      this.providerBreakers.set(pKey, state);
      return;
    }

    state.consecutiveOutages += 1;
    if (state.consecutiveOutages >= threshold) {
      state.consecutiveOutages = 0;
      state.openCount = Math.min(state.openCount + 1, 5);
      const backoff = retryAfterMs || Math.min(baseCooldownMs * Math.pow(2, state.openCount - 1), maxCooldownMs);
      state.openUntil = now + backoff;
    }
    this.providerBreakers.set(pKey, state);
  }

  recordProviderSuccess(provider: string): void {
    const pKey = this.providerKey(provider);
    const state = this.providerBreakers.get(pKey);
    if (!state) return;
    state.consecutiveOutages = 0;
    state.openUntil = null;
    state.openCount = 0;
    state.halfOpen = false;
  }

  isProviderBreakerOpen(provider: string, now = Date.now()): boolean {
    const pKey = this.providerKey(provider);
    const state = this.providerBreakers.get(pKey);
    if (!state || !state.openUntil) return false;
    if (now >= state.openUntil) {
      state.openUntil = null;
      state.halfOpen = true;
      return false;
    }
    return true;
  }

  // ── Layer 2: Key / Connection cooldown & terminal quarantine (401/402) ──

  markKeyCooldown(provider: string, keyId: string, retryAfterMs?: number, now = Date.now()): void {
    const ck = this.connectionKey(provider, keyId);
    const cfg = this._getConfig();
    const baseMs = Number(cfg.keyBaseCooldownMs ?? 5000);
    const maxMs = Number(cfg.keyMaxCooldownMs ?? 120_000);
    const state: KeyHealthState = this.keyStates.get(ck) || {
      cooldownUntil: null,
      consecutiveRateLimits: 0,
      terminal: false,
      lastSuccessAt: null
    };
    state.consecutiveRateLimits = Math.min(state.consecutiveRateLimits + 1, 6);
    const hardCapMs = Math.max(maxMs, 3_600_000);
    const duration = retryAfterMs && retryAfterMs > 0
      ? Math.min(retryAfterMs, hardCapMs)
      : Math.min(baseMs * Math.pow(2, state.consecutiveRateLimits - 1), maxMs);
    state.cooldownUntil = now + duration;
    this.keyStates.set(ck, state);
  }

  markKeyTerminal(provider: string, keyId: string, status: number, reason?: string, now = Date.now()): void {
    const ck = this.connectionKey(provider, keyId);
    const state: KeyHealthState = this.keyStates.get(ck) || {
      cooldownUntil: null,
      consecutiveRateLimits: 0,
      terminal: true,
      lastSuccessAt: null
    };
    state.terminal = true;
    state.terminalStatus = status;
    state.terminalReason = reason || `HTTP ${status}`;
    state.terminalAt = now;
    state.cooldownUntil = null;
    this.keyStates.set(ck, state);
    this._db?.upsertKeyQuarantine({
      provider: this.providerKey(provider),
      keyId,
      status,
      reason: state.terminalReason,
      quarantinedAt: now
    });
  }

  clearKeyTerminal(provider: string, keyId: string): void {
    const state = this.keyStates.get(this.connectionKey(provider, keyId));
    this._db?.deleteKeyQuarantine(this.providerKey(provider), keyId);
    if (!state) return;
    state.terminal = false;
    delete state.terminalStatus;
    delete state.terminalReason;
    delete state.terminalAt;
  }

  recordKeySuccess(provider: string, keyId: string, now = Date.now()): void {
    const ck = this.connectionKey(provider, keyId);
    const state = this.keyStates.get(ck);
    if (!state) return;
    state.cooldownUntil = null;
    state.consecutiveRateLimits = 0;
    state.lastSuccessAt = now;
  }

  isKeyTerminal(provider: string, keyId: string): boolean {
    return Boolean(this.keyStates.get(this.connectionKey(provider, keyId))?.terminal);
  }

  isKeyAvailable(provider: string, keyId: string, now = Date.now()): boolean {
    const state = this.keyStates.get(this.connectionKey(provider, keyId));
    if (!state) return true;
    if (state.terminal) return false;
    if (state.cooldownUntil) {
      if (now >= state.cooldownUntil) {
        state.cooldownUntil = null;
        return true;
      }
      return false;
    }
    return true;
  }

  selectAvailableKeyIndex(provider: string, keyIds: string[], startIndex = 0, now = Date.now()): number {
    if (!Array.isArray(keyIds) || keyIds.length === 0) return -1;
    const len = keyIds.length;
    const offset = ((startIndex % len) + len) % len;
    for (let i = 0; i < len; i++) {
      const idx = (offset + i) % len;
      if (this.isKeyAvailable(provider, keyIds[idx], now)) {
        return idx;
      }
    }
    return -1;
  }

  areAllKeysTerminal(provider: string, keyIds: string[]): boolean {
    if (!Array.isArray(keyIds) || keyIds.length === 0) return false;
    return keyIds.every((id) => this.isKeyTerminal(provider, id));
  }

  // ── Layer 3: Per-model lockout (404 / access denied / model-scoped 429) ──

  markModelLockout(provider: string, model: string, durationMs?: number, status?: number, reason?: string, now = Date.now()): void {
    const k = this.key(provider, model);
    const cfg = this._getConfig();
    const dur = durationMs && durationMs > 0
      ? durationMs
      : Number(cfg.modelLockoutCooldownMs ?? cfg.rateLimitCooldownMs ?? 60_000);
    if (dur <= 0) return;
    this.modelLockouts.set(k, {
      lockedUntil: now + dur,
      status,
      reason
    });
  }

  isModelLockedOut(provider: string, model?: string, now = Date.now()): boolean {
    const k = this.key(provider, model);
    const lock = this.modelLockouts.get(k);
    if (!lock) return false;
    if (now >= lock.lockedUntil) {
      this.modelLockouts.delete(k);
      return false;
    }
    return true;
  }

  // ── Header-driven live quota tracking ──

  recordRateLimitHeaders(provider: string, model: string | undefined, headers: RateLimitHeaderSnapshot, now = Date.now()): void {
    if (!headers) return;
    const k = this.key(provider, model);
    const prev = this.quotaSnapshots.get(k);
    const next: QuotaState = {
      remainingRequests: headers.remainingRequests ?? prev?.remainingRequests,
      limitRequests: headers.limitRequests ?? prev?.limitRequests,
      remainingTokens: headers.remainingTokens ?? prev?.remainingTokens,
      limitTokens: headers.limitTokens ?? prev?.limitTokens,
      resetRequestsAt: headers.resetRequestsMs !== undefined ? now + headers.resetRequestsMs : prev?.resetRequestsAt,
      resetTokensAt: headers.resetTokensMs !== undefined ? now + headers.resetTokensMs : prev?.resetTokensAt,
      updatedAt: now
    };
    this.quotaSnapshots.set(k, next);
  }

  getQuotaState(provider: string, model?: string, now = Date.now()): QuotaState | null {
    const k = this.key(provider, model);
    const q = this.quotaSnapshots.get(k);
    if (!q) return null;
    // Expire stale quota snapshots after their reset window or after 5 minutes
    const reqResetPassed = q.resetRequestsAt !== undefined && now >= q.resetRequestsAt;
    const tokResetPassed = q.resetTokensAt !== undefined && now >= q.resetTokensAt;
    if (now - q.updatedAt > 300_000 && (!q.resetRequestsAt || reqResetPassed) && (!q.resetTokensAt || tokResetPassed)) {
      this.quotaSnapshots.delete(k);
      return null;
    }
    return {
      ...q,
      ...(reqResetPassed ? { remainingRequests: q.limitRequests, resetRequestsAt: undefined } : {}),
      ...(tokResetPassed ? { remainingTokens: q.limitTokens, resetTokensAt: undefined } : {})
    };
  }

  isQuotaLow(provider: string, model?: string, now = Date.now()): boolean {
    const cfg = this._getConfig();
    if (cfg.quotaAware === false) return false;
    const q = this.getQuotaState(provider, model, now);
    if (!q) return false;

    const minReq = Number(cfg.quotaMinRemainingRequests ?? 1);
    const minTok = Number(cfg.quotaMinRemainingTokens ?? 2000);
    const lowWatermark = Number(cfg.quotaLowWatermark ?? 0.05);

    if (typeof q.remainingRequests === 'number') {
      if (q.remainingRequests <= minReq) return true;
      if (typeof q.limitRequests === 'number' && q.limitRequests >= 20 && q.remainingRequests / q.limitRequests <= lowWatermark) {
        return true;
      }
    }
    if (typeof q.remainingTokens === 'number') {
      if (q.remainingTokens <= minTok) return true;
      if (typeof q.limitTokens === 'number' && q.limitTokens >= 10_000 && q.remainingTokens / q.limitTokens <= lowWatermark) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns a normalized 0..1 headroom score from live rate-limit headers.
   * Defaults to 1.0 when no quota headers have been observed or window has reset.
   */
  getQuotaHeadroom(provider: string, model?: string, now = Date.now()): number {
    const q = this.getQuotaState(provider, model, now);
    if (!q) return 1.0;

    const ratios: number[] = [];
    if (typeof q.remainingRequests === 'number' && typeof q.limitRequests === 'number' && q.limitRequests > 0) {
      ratios.push(Math.max(0, Math.min(1, q.remainingRequests / q.limitRequests)));
    } else if (typeof q.remainingRequests === 'number' && q.remainingRequests <= 1) {
      ratios.push(0);
    }
    if (typeof q.remainingTokens === 'number' && typeof q.limitTokens === 'number' && q.limitTokens > 0) {
      ratios.push(Math.max(0, Math.min(1, q.remainingTokens / q.limitTokens)));
    } else if (typeof q.remainingTokens === 'number' && q.remainingTokens <= 2000) {
      ratios.push(0);
    }
    return ratios.length > 0 ? Math.min(...ratios) : 1.0;
  }

  getOrInitMetrics(provider: string, model?: string): ProviderHealthMetrics {
    const k = this.key(provider, model);
    let m = this.providerMetrics.get(k);
    if (!m) {
      m = {
        calls: 0,
        successes: 0,
        failures: 0,
        ewmaLatencyMs: null,
        ewmaTtftMs: null,
        lastLatencyMs: null,
        lastTtftMs: null,
        lastLatencyAt: null,
        lastTtftAt: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        openCount: 0,
        halfOpen: false
      };
      this.providerMetrics.set(k, m);
    }
    return m;
  }

  getInFlight(provider: string, model?: string): number {
    return this._inFlight.get(this.key(provider, model)) || 0;
  }

  getRecentRpm(provider: string, model?: string, now = Date.now()): number {
    const k = this.key(provider, model);
    const list = this._requestTimestamps.get(k);
    if (!list || list.length === 0) return 0;
    const cutoff = now - 60_000;
    let firstValid = 0;
    while (firstValid < list.length && list[firstValid] < cutoff) firstValid++;
    if (firstValid > 0) {
      list.splice(0, firstValid);
    }
    return list.length;
  }

  /**
   * Begin tracking an in-flight request. If the target is in half-open state,
   * claims the single probe slot; returns false if another probe is already in flight.
   */
  tryAcquireHalfOpenProbe(provider: string, model?: string): boolean {
    const k = this.key(provider, model);
    const m = this.providerMetrics.get(k);
    if (!m?.halfOpen) return true;
    if (this._halfOpenProbeInFlight.has(k)) {
      return false;
    }
    this._halfOpenProbeInFlight.add(k);
    m.halfOpenProbeInFlight = true;
    return true;
  }

  releaseHalfOpenProbe(provider: string, model?: string): void {
    const k = this.key(provider, model);
    this._halfOpenProbeInFlight.delete(k);
    const m = this.providerMetrics.get(k);
    if (m) m.halfOpenProbeInFlight = false;
  }

  isHalfOpenProbeInFlight(provider: string, model?: string): boolean {
    return this._halfOpenProbeInFlight.has(this.key(provider, model));
  }

  beginRequestLoad(provider: string, model?: string): void {
    const k = this.key(provider, model);
    this._inFlight.set(k, (this._inFlight.get(k) || 0) + 1);
    const now = Date.now();
    let list = this._requestTimestamps.get(k);
    if (!list) {
      list = [];
      this._requestTimestamps.set(k, list);
    }
    list.push(now);
    const cutoff = now - 60_000;
    if (list.length > 200) {
      let i = 0;
      while (i < list.length && list[i] < cutoff) i++;
      if (i > 0) list.splice(0, i);
    }
  }

  endRequestLoad(provider: string, model?: string): void {
    const k = this.key(provider, model);
    const cur = this._inFlight.get(k) || 0;
    if (cur <= 1) this._inFlight.delete(k);
    else this._inFlight.set(k, cur - 1);
    this.releaseHalfOpenProbe(provider, model);
  }

  isAtSoftCap(provider: string, model?: string, now = Date.now()): boolean {
    if (this.isQuotaLow(provider, model, now)) {
      return true;
    }
    const guard = this._getConfig().rpmGuard;
    if (!guard?.enabled) return false;
    const maxInFlight = Number(guard.maxInFlightPerModel ?? 4);
    if (maxInFlight > 0 && this.getInFlight(provider, model) >= maxInFlight) {
      return true;
    }
    const pName = (provider || '').toLowerCase();
    const k = this.key(provider, model);
    const softRpm = Number(
      guard.providerRpmLimits?.[k] ??
      guard.providerRpmLimits?.[pName] ??
      guard.softRpmPerModel ??
      25
    );
    if (softRpm > 0 && this.getRecentRpm(provider, model, now) >= softRpm) {
      return true;
    }
    return false;
  }

  recordTelemetry(provider: string, model: string | undefined, latencyMs: number, ttftMs: number | null, now = Date.now()): void {
    const alpha = Math.min(0.9, Math.max(0.05, Number(this._getConfig().ewmaAlpha ?? 0.3)));
    const m = this.getOrInitMetrics(provider, model);
    m.calls++;
    m.successes++;
    m.lastLatencyMs = latencyMs;
    m.lastLatencyAt = now;
    m.ewmaLatencyMs = m.ewmaLatencyMs === null ? latencyMs : Math.round(alpha * latencyMs + (1 - alpha) * m.ewmaLatencyMs);
    if (ttftMs !== null) {
      m.lastTtftMs = ttftMs;
      m.lastTtftAt = now;
      m.ewmaTtftMs = m.ewmaTtftMs === null ? ttftMs : Math.round(alpha * ttftMs + (1 - alpha) * m.ewmaTtftMs);
    }
    m.lastSuccessAt = now;
    this._db?.upsertProviderMetric({
      targetKey: this.key(provider, model),
      calls: m.calls,
      successes: m.successes,
      failures: m.failures,
      ewmaLatencyMs: m.ewmaLatencyMs,
      ewmaTtftMs: m.ewmaTtftMs,
      lastLatencyMs: m.lastLatencyMs,
      lastTtftMs: m.lastTtftMs,
      lastLatencyAt: m.lastLatencyAt,
      lastTtftAt: m.lastTtftAt,
      lastSuccessAt: m.lastSuccessAt,
      lastFailureAt: m.lastFailureAt
    });
  }

  /**
   * Returns true if the target is currently blocked by an active cooldown OR if
   * it is in half-open state and another single probe is already in flight.
   */
  isInCooldown(provider: string, model?: string, now = Date.now()): boolean {
    if (this.isProviderBreakerOpen(provider, now)) {
      return true;
    }
    if (this.isModelLockedOut(provider, model, now)) {
      return true;
    }
    const k = this.key(provider, model);
    const until = this.cooldowns.get(k);
    if (until) {
      if (now >= until) {
        this.cooldowns.delete(k);
        const m = this.getOrInitMetrics(provider, model);
        m.halfOpen = true;
        return this._halfOpenProbeInFlight.has(k);
      }
      return true;
    }
    // Single-probe half-open: block concurrent callers while the lone probe is in flight
    const m = this.providerMetrics.get(k);
    if (m?.halfOpen && this._halfOpenProbeInFlight.has(k)) {
      return true;
    }
    return false;
  }

  markCooldown(provider: string, model?: string, retryAfterMs?: number): void {
    const rawDuration = retryAfterMs || this._getConfig().rateLimitCooldownMs || 60000;
    if (rawDuration <= 0) return;
    const duration = Math.min(rawDuration, 3_600_000);
    const k = this.key(provider, model);
    this._halfOpenProbeInFlight.delete(k);
    const m = this.providerMetrics.get(k);
    if (m) m.halfOpenProbeInFlight = false;
    this.cooldowns.set(k, Date.now() + duration);
  }

  recordSuccess(provider: string, model?: string): void {
    const k = this.key(provider, model);
    this.consecutiveFailures.delete(k);
    this.cooldowns.delete(k);
    this.modelLockouts.delete(k);
    this._halfOpenProbeInFlight.delete(k);
    this.recordProviderSuccess(provider);
    const m = this.getOrInitMetrics(provider, model);
    m.halfOpen = false;
    m.halfOpenProbeInFlight = false;
    m.openCount = 0;
  }

  recordFailure(provider: string, model?: string): void {
    const cfg = this._getConfig();
    const m = this.getOrInitMetrics(provider, model);
    m.calls++;
    m.failures++;
    m.lastFailureAt = Date.now();

    const threshold = Number(cfg.circuitBreakerThreshold ?? 3);
    if (threshold <= 0) return;
    const k = this.key(provider, model);
    const baseCooldownMs = Number(cfg.circuitBreakerCooldownMs ?? 30000);
    const maxCooldownMs = Number(cfg.maxCircuitBreakerCooldownMs ?? 120000);

    // If a half-open probe fails, re-open immediately with exponential backoff
    if (m.halfOpen) {
      m.halfOpen = false;
      m.halfOpenProbeInFlight = false;
      this._halfOpenProbeInFlight.delete(k);
      m.openCount = Math.min(m.openCount + 1, 5);
      this.consecutiveFailures.delete(k);
      const backoffMs = Math.min(baseCooldownMs * Math.pow(2, m.openCount - 1), maxCooldownMs);
      this.markCooldown(provider, model, backoffMs);
      return;
    }

    const nextCount = (this.consecutiveFailures.get(k) || 0) + 1;
    if (nextCount >= threshold) {
      this.consecutiveFailures.delete(k);
      m.openCount = Math.min(m.openCount + 1, 5);
      const backoffMs = Math.min(baseCooldownMs * Math.pow(2, m.openCount - 1), maxCooldownMs);
      this.markCooldown(provider, model, backoffMs);
    } else {
      this.consecutiveFailures.set(k, nextCount);
    }
  }

  /**
   * Compute a time-decayed effective score for a candidate using ONLY the metric
   * matching the request mode (TTFT for streaming, total latency for non-streaming).
   *
   * - Never mixes streaming TTFT with non-streaming total latency.
   * - Decays stale measurements exponentially toward a finite neutral prior so
   *   previously slow or failing providers can be re-sampled after recovering.
   * - Unmeasured candidates receive the finite neutral prior instead of +Infinity
   *   so they remain eligible for sampling.
   */
  getEffectiveScore(
    provider: string,
    model: string | undefined,
    mode: LatencyMetricMode = 'non_streaming',
    now = Date.now()
  ): { score: number; measured: boolean } {
    const cfg = this._getConfig();
    const neutralMs = mode === 'streaming'
      ? Number(cfg.neutralTtftMs ?? 400)
      : Number(cfg.neutralLatencyMs ?? 1000);
    const halfLifeMs = Math.max(1000, Number(cfg.scoreDecayHalfLifeMs ?? 300_000));

    const m = this.providerMetrics.get(this.key(provider, model));
    if (!m) return { score: neutralMs, measured: false };

    const rawMetric = mode === 'streaming' ? m.ewmaTtftMs : m.ewmaLatencyMs;
    if (rawMetric === null || rawMetric === undefined) {
      return { score: neutralMs, measured: false };
    }

    const lastSampleAt = mode === 'streaming'
      ? (m.lastTtftAt ?? m.lastSuccessAt ?? now)
      : (m.lastLatencyAt ?? m.lastSuccessAt ?? now);
    const ageMs = Math.max(0, now - lastSampleAt);
    const decay = Math.pow(0.5, ageMs / halfLifeMs);

    const decayedMetric = rawMetric * decay + neutralMs * (1 - decay);
    const errRate = m.calls > 0 ? m.failures / m.calls : 0;
    const errAgeMs = m.lastFailureAt ? Math.max(0, now - m.lastFailureAt) : ageMs;
    const errDecay = Math.pow(0.5, errAgeMs / halfLifeMs);
    const score = decayedMetric * (1 + errRate * errDecay * 2);

    return { score, measured: true };
  }

  snapshotResilience(now = Date.now()) {
    const providerBreakers: Record<string, ProviderBreakerState & { open: boolean }> = {};
    for (const [k, v] of this.providerBreakers.entries()) {
      providerBreakers[k] = { ...v, open: this.isProviderBreakerOpen(k, now) };
    }
    const keyStates: Record<string, KeyHealthState & { available: boolean }> = {};
    for (const [k, v] of this.keyStates.entries()) {
      const hashIdx = k.indexOf('#');
      const prov = hashIdx >= 0 ? k.slice(0, hashIdx) : k;
      const keyId = hashIdx >= 0 ? k.slice(hashIdx + 1) : '';
      keyStates[k] = { ...v, available: this.isKeyAvailable(prov, keyId, now) };
    }
    const modelLockouts: Record<string, ModelLockoutState> = {};
    for (const [k, v] of this.modelLockouts.entries()) {
      if (now < v.lockedUntil) modelLockouts[k] = { ...v };
    }
    const quotas: Record<string, QuotaState & { headroom: number }> = {};
    for (const [k] of this.quotaSnapshots.entries()) {
      const slashIdx = k.indexOf('/');
      const prov = slashIdx >= 0 ? k.slice(0, slashIdx) : k;
      const mod = slashIdx >= 0 ? k.slice(slashIdx + 1) : 'default';
      const q = this.getQuotaState(prov, mod, now);
      if (q) {
        quotas[k] = { ...q, headroom: this.getQuotaHeadroom(prov, mod, now) };
      }
    }
    return { providerBreakers, keyStates, modelLockouts, quotas };
  }

  snapshotMetrics(): Record<string, ProviderHealthMetrics> {
    const out: Record<string, ProviderHealthMetrics> = {};
    for (const [k, v] of this.providerMetrics.entries()) {
      const slashIdx = k.indexOf('/');
      const prov = slashIdx >= 0 ? k.slice(0, slashIdx) : k;
      const mod = slashIdx >= 0 ? k.slice(slashIdx + 1) : 'default';
      out[k] = {
        ...v,
        halfOpenProbeInFlight: this._halfOpenProbeInFlight.has(k),
        inFlight: this.getInFlight(prov, mod),
        rpm60s: this.getRecentRpm(prov, mod)
      };
    }
    return out;
  }
}
