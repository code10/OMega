export type LatencyMetricMode = 'streaming' | 'non_streaming';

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
  private _inFlight: Map<string, number>;
  private _requestTimestamps: Map<string, number[]>;
  private _halfOpenProbeInFlight: Set<string>;
  private _getConfig: () => HealthTrackerConfig;

  constructor(getConfig: () => HealthTrackerConfig) {
    this._getConfig = getConfig;
    this.cooldowns = new Map();
    this.consecutiveFailures = new Map();
    this.providerMetrics = new Map();
    this._inFlight = new Map();
    this._requestTimestamps = new Map();
    this._halfOpenProbeInFlight = new Set();
  }

  key(provider: string, model?: string): string {
    return `${(provider || '').toLowerCase()}/${model || 'default'}`;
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

  isAtSoftCap(provider: string, model?: string): boolean {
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
    if (softRpm > 0 && this.getRecentRpm(provider, model) >= softRpm) {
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
  }

  /**
   * Returns true if the target is currently blocked by an active cooldown OR if
   * it is in half-open state and another single probe is already in flight.
   */
  isInCooldown(provider: string, model?: string, now = Date.now()): boolean {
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
    const duration = retryAfterMs || this._getConfig().rateLimitCooldownMs || 60000;
    if (duration <= 0) return;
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
    this._halfOpenProbeInFlight.delete(k);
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
