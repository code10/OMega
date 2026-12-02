import type { LatencyMetricMode, ProviderHealthTracker } from './healthTracker.js';
import type { RouterFallbackCandidate, RouterProviderLike, RouterResolvedConfig } from '../router.js';

export interface CandidateSpec {
  provider: string;
  model: string;
  providerInstance: RouterProviderLike | null;
  reason?: string | null;
}

export interface BalancedTargetSelection extends CandidateSpec {
  isPrimary: boolean;
}

export interface CandidateSelectorDeps {
  health: ProviderHealthTracker;
  getRoutingConfig: () => RouterResolvedConfig;
  isLocalProvider: (providerName?: string) => boolean;
  getDefaultModelForProvider: (providerName: string) => string;
  canUseCandidate: (candidate: RouterFallbackCandidate) => boolean;
  onRpmSpillover: () => void;
}

/**
 * Selects and ranks fallback and load-balanced candidates using
 * ProviderHealthTracker's separate TTFT / latency time-decayed scores.
 */
export class CandidateSelector {
  private _deps: CandidateSelectorDeps;
  rrCursor: number;

  constructor(deps: CandidateSelectorDeps) {
    this._deps = deps;
    this.rrCursor = 0;
  }

  getFallbackCandidates(
    primaryProviderName: string,
    primaryModel: string,
    opts: { advanceCursor?: boolean; mode?: LatencyMetricMode; now?: number } = {}
  ): CandidateSpec[] {
    const cfg = this._deps.getRoutingConfig();
    const primaryIsLocal = this._deps.isLocalProvider(primaryProviderName);
    const chain = cfg.fallbackChain || [];
    const usable: CandidateSpec[] = [];
    const seen = new Set<string>();
    const mode: LatencyMetricMode = opts.mode || 'non_streaming';
    const now = opts.now ?? Date.now();

    for (const item of chain) {
      const cand = typeof item === 'string' ? { provider: item } : { ...item };
      const candProv = (cand.provider || '').toLowerCase();
      const candModel = cand.model || this._deps.getDefaultModelForProvider(candProv);

      // Enforce strict target isolation: cloud -> cloud only, local -> local only
      if (this._deps.isLocalProvider(candProv) !== primaryIsLocal) {
        continue;
      }

      // Skip if identical to primary or currently in cooldown / half-open probe in flight
      if (candProv === (primaryProviderName || '').toLowerCase() && candModel === primaryModel && !cand.providerInstance) {
        continue;
      }
      if (!cand.providerInstance && this._deps.health.isInCooldown(candProv, candModel, now)) {
        continue;
      }

      const dedupKey = this._deps.health.key(candProv, candModel);
      if (!cand.providerInstance && seen.has(dedupKey)) {
        continue;
      }

      if (this._deps.canUseCandidate(cand)) {
        seen.add(dedupKey);
        usable.push({
          provider: candProv,
          model: candModel,
          providerInstance: cand.providerInstance || null,
          reason: cand.reason || null
        });
      }
    }

    const strategy = String(cfg.strategy || 'priority').toLowerCase();
    if (strategy === 'latency' && usable.length > 1) {
      usable.sort((a, b) => {
        const sa = this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score;
        const sb = this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
        if (sa === sb) return 0;
        return sa - sb;
      });
    } else if (strategy === 'round_robin' && usable.length > 1 && opts.advanceCursor !== false) {
      const offset = this.rrCursor % usable.length;
      this.rrCursor = (this.rrCursor + 1) % 1_000_000;
      if (offset > 0) {
        return [...usable.slice(offset), ...usable.slice(0, offset)];
      }
    }

    return usable;
  }

  selectBalancedTarget(
    primaryProvider: RouterProviderLike,
    primaryName: string,
    primaryModel: string,
    opts: { mode?: LatencyMetricMode; now?: number } = {}
  ): BalancedTargetSelection | null {
    // Never silently load-balance a user-selected local model
    if (this._deps.isLocalProvider(primaryName)) return null;

    const cfg = this._deps.getRoutingConfig();
    const strategy = String(cfg.strategy || 'priority').toLowerCase();
    const rpmGuardEnabled = Boolean(cfg.rpmGuard?.enabled);
    const shouldBalance =
      strategy === 'round_robin' ||
      rpmGuardEnabled ||
      (strategy === 'latency' && cfg.balancePrimary === true);
    if (!shouldBalance || !cfg.enabled) return null;

    const mode: LatencyMetricMode = opts.mode || 'non_streaming';
    const now = opts.now ?? Date.now();
    const fallbacks = this.getFallbackCandidates(primaryName, primaryModel, { advanceCursor: false, mode, now });
    if (fallbacks.length === 0) return null;

    const pool: BalancedTargetSelection[] = [];
    if (!this._deps.health.isInCooldown(primaryName, primaryModel, now)) {
      pool.push({ provider: primaryName, model: primaryModel, providerInstance: primaryProvider, isPrimary: true });
    }
    for (const fb of fallbacks) {
      pool.push({ ...fb, isPrimary: false });
    }
    if (pool.length <= 1) return null;

    // 1. Proactive RPM / concurrency spillover
    if (rpmGuardEnabled && this._deps.health.isAtSoftCap(primaryName, primaryModel)) {
      const underCap = pool.filter((t) => !this._deps.health.isAtSoftCap(t.provider, t.model));
      const candidates = underCap.length > 0 ? underCap : pool;
      candidates.sort((a, b) => {
        const infDiff = this._deps.health.getInFlight(a.provider, a.model) - this._deps.health.getInFlight(b.provider, b.model);
        if (infDiff !== 0) return infDiff;
        const rpmDiff = this._deps.health.getRecentRpm(a.provider, a.model, now) - this._deps.health.getRecentRpm(b.provider, b.model, now);
        if (rpmDiff !== 0) return rpmDiff;
        const la = this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score;
        const lb = this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
        return la - lb;
      });
      const chosen = candidates[0];
      if (!chosen.isPrimary) {
        this._deps.onRpmSpillover();
        return { ...chosen, reason: 'rpm_spillover' };
      }
    }

    if (strategy === 'round_robin') {
      const underCap = rpmGuardEnabled ? pool.filter((t) => !this._deps.health.isAtSoftCap(t.provider, t.model)) : pool;
      const activePool = underCap.length > 0 ? underCap : pool;
      const idx = this.rrCursor % activePool.length;
      this.rrCursor = (this.rrCursor + 1) % 1_000_000;
      return activePool[idx];
    }

    if (strategy === 'latency' && cfg.balancePrimary === true) {
      const primaryEval = this._deps.health.getEffectiveScore(primaryName, primaryModel, mode, now);
      if (!primaryEval.measured) return null;

      let best = pool[0];
      let bestScore = primaryEval.score;
      for (let i = 1; i < pool.length; i++) {
        if (rpmGuardEnabled && this._deps.health.isAtSoftCap(pool[i].provider, pool[i].model)) continue;
        const candEval = this._deps.health.getEffectiveScore(pool[i].provider, pool[i].model, mode, now);
        // Prefer a 15%+ faster candidate, or sample an unmeasured candidate if primary is slower than neutral
        if (candEval.score < bestScore * 0.85) {
          best = pool[i];
          bestScore = candEval.score;
        }
      }
      return best.isPrimary ? null : best;
    }

    return null;
  }
}
