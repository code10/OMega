import { getModelContextLimit } from '../../tokenizer.js';
import type { RouterStateDb } from '../../storage/stateDb.js';
import type { LatencyMetricMode, ProviderHealthTracker } from './healthTracker.js';
import type { RouterFallbackCandidate, RouterProviderLike, RouterResolvedConfig } from '../router.js';

export interface CandidateSpec {
  provider: string;
  model: string;
  providerInstance: RouterProviderLike | null;
  reason?: string | null;
  costPer1MInput?: number;
  free?: boolean;
  apiKey?: string;
  apiKeys?: string[];
}

export interface BalancedTargetSelection extends CandidateSpec {
  isPrimary: boolean;
}

export interface SessionTargetPin {
  provider: string;
  model: string;
  pinnedAt: number;
}

export interface CandidateSelectorDeps {
  health: ProviderHealthTracker;
  getRoutingConfig: () => RouterResolvedConfig;
  isLocalProvider: (providerName?: string) => boolean;
  getDefaultModelForProvider: (providerName: string) => string;
  canUseCandidate: (candidate: RouterFallbackCandidate) => boolean;
  onRpmSpillover: () => void;
  stateDb?: RouterStateDb | null;
}

/**
 * Rough catalog input-token prices (USD / 1M tokens) for `cost-optimized` routing.
 * Candidates may override this via `costPer1MInput` or `free: true`.
 */
const ESTIMATED_INPUT_COST_PER_1M: Array<{ match: RegExp; usd: number }> = [
  { match: /:free\b|\/free\b|openrouter\/free/i, usd: 0 },
  { match: /flash-lite|glm-4\.5-flash|gemma/i, usd: 0.05 },
  { match: /gemini.*flash|gpt-4o-mini|gpt-5-mini|gpt-5-nano|deepseek-chat/i, usd: 0.15 },
  { match: /qwen-turbo|qwen-plus|kimi-k2|claude.*haiku/i, usd: 0.40 },
  { match: /deepseek-reasoner|gemini.*pro/i, usd: 1.25 },
  { match: /gpt-5(?:\.|\b)|gpt-4o\b|claude.*sonnet|claude-fable/i, usd: 2.50 },
  { match: /claude.*opus|o3\b|o1\b/i, usd: 10.0 }
];

export function estimateCandidateInputCost(cand: { provider: string; model: string; costPer1MInput?: number; free?: boolean }): number {
  if (cand.free === true) return 0;
  if (typeof cand.costPer1MInput === 'number' && Number.isFinite(cand.costPer1MInput) && cand.costPer1MInput >= 0) {
    return cand.costPer1MInput;
  }
  const combined = `${cand.provider}/${cand.model}`;
  for (const entry of ESTIMATED_INPUT_COST_PER_1M) {
    if (entry.match.test(combined)) return entry.usd;
  }
  // Unknowns sort after known priced models
  return Number.POSITIVE_INFINITY;
}

export function normalizeStrategyName(raw?: string): string {
  return String(raw || 'priority').trim().toLowerCase().replace(/-/g, '_');
}

/**
 * Selects and ranks fallback and load-balanced candidates using
 * ProviderHealthTracker's 3-layer resilience, live quota headroom,
 * session stickiness (LKGP), and TTFT/latency time-decayed scores.
 */
export class CandidateSelector {
  private _deps: CandidateSelectorDeps;
  rrCursor: number;
  sessionPins: Map<string, SessionTargetPin>;
  lastKnownGood: SessionTargetPin | null;

  constructor(deps: CandidateSelectorDeps) {
    this._deps = deps;
    this.rrCursor = 0;
    this.sessionPins = new Map();
    this.lastKnownGood = null;
    this._hydrateFromDb();
  }

  private _hydrateFromDb(): void {
    const db = this._deps.stateDb;
    if (!db?.available) return;
    const ttlMs = Number(this._deps.getRoutingConfig().sessionStickinessTtlMs ?? 1_800_000);
    const since = ttlMs > 0 ? Date.now() - ttlMs : 0;
    for (const pin of db.loadSessionPins(since)) {
      this.sessionPins.set(pin.sessionId, {
        provider: pin.provider,
        model: pin.model,
        pinnedAt: pin.pinnedAt
      });
    }
  }

  recordLastKnownGood(sessionId: string | undefined, provider: string, model: string, now = Date.now()): void {
    const p = String(provider || '').toLowerCase();
    const m = String(model || 'default');
    if (!p) return;
    const pin: SessionTargetPin = { provider: p, model: m, pinnedAt: now };
    this.lastKnownGood = pin;
    if (sessionId && String(sessionId).trim()) {
      const sid = String(sessionId).trim();
      this.sessionPins.set(sid, pin);
      this._deps.stateDb?.upsertSessionPin({ sessionId: sid, provider: p, model: m, pinnedAt: now });
      if (this.sessionPins.size > 500) {
        const oldestKey = this.sessionPins.keys().next().value;
        if (oldestKey) this.sessionPins.delete(oldestKey);
      }
    }
  }

  getSessionPin(sessionId?: string, now = Date.now()): SessionTargetPin | null {
    if (!sessionId || !String(sessionId).trim()) return null;
    const key = String(sessionId).trim();
    const pin = this.sessionPins.get(key);
    if (!pin) return null;
    const ttlMs = Number(this._deps.getRoutingConfig().sessionStickinessTtlMs ?? 1_800_000);
    if (ttlMs > 0 && now - pin.pinnedAt > ttlMs) {
      this.sessionPins.delete(key);
      return null;
    }
    return pin;
  }

  clearSessionPin(sessionId?: string): void {
    if (!sessionId) return;
    const sid = String(sessionId).trim();
    this.sessionPins.delete(sid);
    this._deps.stateDb?.deleteSessionPin(sid);
  }

  private _sortByStrategy(
    list: CandidateSpec[],
    strategy: string,
    mode: LatencyMetricMode,
    now: number,
    opts: { advanceCursor?: boolean; sessionId?: string } = {}
  ): CandidateSpec[] {
    if (list.length <= 1) return list;

    if (strategy === 'latency') {
      list.sort((a, b) => {
        const sa = this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score;
        const sb = this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
        return sa - sb;
      });
    } else if (strategy === 'round_robin' && opts.advanceCursor !== false) {
      const offset = this.rrCursor % list.length;
      this.rrCursor = (this.rrCursor + 1) % 1_000_000;
      if (offset > 0) {
        return [...list.slice(offset), ...list.slice(0, offset)];
      }
    } else if (strategy === 'cost_optimized') {
      list.sort((a, b) => {
        const ca = estimateCandidateInputCost(a);
        const cb = estimateCandidateInputCost(b);
        if (ca !== cb) return ca - cb;
        const sa = this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score;
        const sb = this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
        return sa - sb;
      });
    } else if (strategy === 'context_optimized') {
      list.sort((a, b) => {
        const ctxA = getModelContextLimit(a.provider, a.model);
        const ctxB = getModelContextLimit(b.provider, b.model);
        if (ctxA !== ctxB) return ctxB - ctxA;
        const sa = this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score;
        const sb = this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
        return sa - sb;
      });
    } else if (strategy === 'quota_weighted') {
      list.sort((a, b) => {
        const ha = this._deps.health.getQuotaHeadroom(a.provider, a.model, now);
        const hb = this._deps.health.getQuotaHeadroom(b.provider, b.model, now);
        if (Math.abs(ha - hb) > 0.001) return hb - ha;
        const infDiff = this._deps.health.getInFlight(a.provider, a.model) - this._deps.health.getInFlight(b.provider, b.model);
        if (infDiff !== 0) return infDiff;
        const sa = this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score;
        const sb = this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
        return sa - sb;
      });
    } else if (strategy === 'lkgp') {
      const pin = this.getSessionPin(opts.sessionId, now) || this.lastKnownGood;
      if (pin) {
        const idx = list.findIndex((c) => c.provider === pin.provider && c.model === pin.model);
        if (idx > 0) {
          return [list[idx], ...list.slice(0, idx), ...list.slice(idx + 1)];
        }
      }
    }
    // `priority` and `fill_first` preserve configured order
    return list;
  }

  getFallbackCandidates(
    primaryProviderName: string,
    primaryModel: string,
    opts: { advanceCursor?: boolean; mode?: LatencyMetricMode; now?: number; sessionId?: string } = {}
  ): CandidateSpec[] {
    const cfg = this._deps.getRoutingConfig();
    const primaryIsLocal = this._deps.isLocalProvider(primaryProviderName);
    const chain = cfg.fallbackChain || [];
    const usable: CandidateSpec[] = [];
    const seen = new Set<string>();
    const mode: LatencyMetricMode = opts.mode || 'non_streaming';
    const now = opts.now ?? Date.now();

    const privacyMode = cfg.privacyMode || 'local_only';
    const allowLocalToCloud = primaryIsLocal && privacyMode === 'hybrid_opt_in';

    for (const item of chain) {
      const cand = typeof item === 'string' ? { provider: item } : { ...item };
      const candProv = (cand.provider || '').toLowerCase();
      const candModel = cand.model || this._deps.getDefaultModelForProvider(candProv);
      const candIsLocal = this._deps.isLocalProvider(candProv);

      // Enforce strict privacy isolation:
      // - local_only & cloud_cost_saver: local -> local only (Local Small -> Local Large), cloud -> cloud only
      // - hybrid_opt_in: local may escalate to cloud only when explicitly enabled (secret redaction applied on failover)
      if (candIsLocal !== primaryIsLocal) {
        if (!(allowLocalToCloud && !candIsLocal)) {
          continue;
        }
      }

      // Skip if identical to primary or currently in cooldown / provider breaker open / model locked out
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
          reason: cand.reason || null,
          ...(cand.costPer1MInput !== undefined ? { costPer1MInput: cand.costPer1MInput } : {}),
          ...(cand.free !== undefined ? { free: cand.free } : {}),
          ...(cand.apiKey ? { apiKey: cand.apiKey } : {}),
          ...(cand.apiKeys ? { apiKeys: cand.apiKeys } : {})
        });
      }
    }

    const strategy = normalizeStrategyName(cfg.strategy);
    return this._sortByStrategy(usable, strategy, mode, now, opts);
  }

  selectBalancedTarget(
    primaryProvider: RouterProviderLike,
    primaryName: string,
    primaryModel: string,
    opts: { mode?: LatencyMetricMode; now?: number; sessionId?: string } = {}
  ): BalancedTargetSelection | null {
    // Never silently load-balance a user-selected local model
    if (this._deps.isLocalProvider(primaryName)) return null;

    const cfg = this._deps.getRoutingConfig();
    if (!cfg.enabled) return null;

    const strategy = normalizeStrategyName(cfg.strategy);
    const rpmGuardEnabled = Boolean(cfg.rpmGuard?.enabled);
    const quotaAware = cfg.quotaAware !== false;
    const stickyEnabled = Boolean(cfg.sessionStickiness) || strategy === 'lkgp';
    const isPoolStrategy =
      strategy === 'round_robin' ||
      strategy === 'cost_optimized' ||
      strategy === 'context_optimized' ||
      strategy === 'quota_weighted' ||
      strategy === 'fill_first' ||
      strategy === 'lkgp';

    const shouldBalance =
      isPoolStrategy ||
      rpmGuardEnabled ||
      stickyEnabled ||
      quotaAware ||
      (strategy === 'latency' && cfg.balancePrimary === true);

    if (!shouldBalance) return null;

    const mode: LatencyMetricMode = opts.mode || 'non_streaming';
    const now = opts.now ?? Date.now();
    const fallbacks = this.getFallbackCandidates(primaryName, primaryModel, {
      advanceCursor: false,
      mode,
      now,
      sessionId: opts.sessionId
    });
    if (fallbacks.length === 0) return null;

    const pool: BalancedTargetSelection[] = [];
    const primaryNorm = (primaryName || '').toLowerCase();
    if (!this._deps.health.isInCooldown(primaryNorm, primaryModel, now)) {
      pool.push({
        provider: primaryNorm,
        model: primaryModel,
        providerInstance: primaryProvider,
        isPrimary: true
      });
    }
    for (const fb of fallbacks) {
      pool.push({ ...fb, isPrimary: false });
    }
    if (pool.length <= 1) return null;

    // 1. Session stickiness / LKGP: keep a session pinned to its last healthy target
    //    to preserve Anthropic/OpenAI/Gemini prompt-cache prefixes unless it hits soft-cap/low-quota.
    if (stickyEnabled) {
      const pin = this.getSessionPin(opts.sessionId, now) || (strategy === 'lkgp' ? this.lastKnownGood : null);
      if (pin) {
        const match = pool.find((t) => t.provider === pin.provider && t.model === pin.model);
        if (match && !this._deps.health.isAtSoftCap(match.provider, match.model, now)) {
          return match.isPrimary ? null : { ...match, reason: 'session_sticky' };
        }
      }
    }

    // 2. Proactive RPM / concurrency / live-quota-header spillover
    const primaryAtCap = this._deps.health.isAtSoftCap(primaryNorm, primaryModel, now);
    if ((rpmGuardEnabled || quotaAware) && primaryAtCap) {
      const underCap = pool.filter((t) => !this._deps.health.isAtSoftCap(t.provider, t.model, now));
      const candidates = underCap.length > 0 ? underCap : pool;
      candidates.sort((a, b) => {
        const ha = this._deps.health.getQuotaHeadroom(a.provider, a.model, now);
        const hb = this._deps.health.getQuotaHeadroom(b.provider, b.model, now);
        if (Math.abs(ha - hb) > 0.05) return hb - ha;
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
        const isQuotaSpill = this._deps.health.isQuotaLow(primaryNorm, primaryModel, now);
        this._deps.onRpmSpillover();
        return { ...chosen, reason: isQuotaSpill ? 'quota_spillover' : 'rpm_spillover' };
      }
    }

    // 3. Strategy-specific primary selection
    if (strategy === 'fill_first') {
      // Drain first healthy target with headroom before moving to the next
      const firstHealthy = pool.find((t) => !this._deps.health.isAtSoftCap(t.provider, t.model, now)) || pool[0];
      return firstHealthy.isPrimary ? null : { ...firstHealthy, reason: 'fill_first' };
    }

    if (strategy === 'cost_optimized') {
      const underCap = pool.filter((t) => !this._deps.health.isAtSoftCap(t.provider, t.model, now));
      const activePool = underCap.length > 0 ? underCap : pool;
      const sorted = [...activePool].sort((a, b) => {
        const ca = estimateCandidateInputCost(a);
        const cb = estimateCandidateInputCost(b);
        if (ca !== cb) return ca - cb;
        return this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score -
          this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
      });
      return sorted[0].isPrimary ? null : { ...sorted[0], reason: 'cost_optimized' };
    }

    if (strategy === 'context_optimized') {
      const underCap = pool.filter((t) => !this._deps.health.isAtSoftCap(t.provider, t.model, now));
      const activePool = underCap.length > 0 ? underCap : pool;
      const sorted = [...activePool].sort((a, b) => {
        const ctxA = getModelContextLimit(a.provider, a.model);
        const ctxB = getModelContextLimit(b.provider, b.model);
        if (ctxA !== ctxB) return ctxB - ctxA;
        return this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score -
          this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
      });
      return sorted[0].isPrimary ? null : { ...sorted[0], reason: 'context_optimized' };
    }

    if (strategy === 'quota_weighted') {
      const sorted = [...pool].sort((a, b) => {
        const ha = this._deps.health.getQuotaHeadroom(a.provider, a.model, now);
        const hb = this._deps.health.getQuotaHeadroom(b.provider, b.model, now);
        if (Math.abs(ha - hb) > 0.001) return hb - ha;
        const infDiff = this._deps.health.getInFlight(a.provider, a.model) - this._deps.health.getInFlight(b.provider, b.model);
        if (infDiff !== 0) return infDiff;
        return this._deps.health.getEffectiveScore(a.provider, a.model, mode, now).score -
          this._deps.health.getEffectiveScore(b.provider, b.model, mode, now).score;
      });
      return sorted[0].isPrimary ? null : { ...sorted[0], reason: 'quota_weighted' };
    }

    if (strategy === 'round_robin') {
      const underCap = rpmGuardEnabled ? pool.filter((t) => !this._deps.health.isAtSoftCap(t.provider, t.model, now)) : pool;
      const activePool = underCap.length > 0 ? underCap : pool;
      const idx = this.rrCursor % activePool.length;
      this.rrCursor = (this.rrCursor + 1) % 1_000_000;
      return activePool[idx];
    }

    if (strategy === 'latency' && cfg.balancePrimary === true) {
      const primaryEval = this._deps.health.getEffectiveScore(primaryNorm, primaryModel, mode, now);
      if (!primaryEval.measured) return null;

      let best = pool[0];
      let bestScore = primaryEval.score;
      for (let i = 1; i < pool.length; i++) {
        if (rpmGuardEnabled && this._deps.health.isAtSoftCap(pool[i].provider, pool[i].model, now)) continue;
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
