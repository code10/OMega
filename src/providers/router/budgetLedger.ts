import type { RouterStateDb } from '../../storage/stateDb.js';

export interface SessionBudgetEntry {
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface UsageWindowEvent {
  at: number;
  tokens: number;
  costUsd: number;
}

export interface BudgetPolicy {
  maxSessionTokens?: number;
  maxSessionCostUsd?: number;
  maxHourlyTokens?: number;
  maxHourlyCostUsd?: number;
  maxDailyTokens?: number;
  maxDailyCostUsd?: number;
  rollingWindowMs?: number;
  maxWindowTokens?: number;
  maxWindowCostUsd?: number;
  fallbackToLocal?: boolean;
  localTarget?: { provider: string; model?: string };
}

export interface BudgetCheckResult {
  sessionId: string;
  exceeded: boolean;
  overTokens: boolean;
  overCost: boolean;
  exceededWindow?: 'session' | 'hourly' | 'daily' | 'rolling';
  totalTokens: number;
  estimatedCostUsd: number;
  hourlyTokens?: number;
  hourlyCostUsd?: number;
  dailyTokens?: number;
  dailyCostUsd?: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Per-session and rolling time-window (hourly / daily / custom window) token & USD
 * spend ledger so one session or user never blows through spend limits.
 */
export class SessionBudgetLedger {
  private _sessions: Map<string, SessionBudgetEntry>;
  private _events: Map<string, UsageWindowEvent[]>;
  private _db: RouterStateDb | null;

  constructor(stateDb?: RouterStateDb | null) {
    this._sessions = new Map();
    this._events = new Map();
    this._db = stateDb || null;
    this._hydrateFromDb();
  }

  private _hydrateFromDb(): void {
    if (!this._db?.available) return;
    const cutoff = Date.now() - DAY_MS;
    const rows = this._db.loadRecentBudgetEvents(cutoff);
    for (const row of rows) {
      const existing = this._sessions.get(row.sessionId) || { totalTokens: 0, estimatedCostUsd: 0 };
      existing.totalTokens += row.tokens;
      existing.estimatedCostUsd += row.costUsd;
      this._sessions.set(row.sessionId, existing);
      let list = this._events.get(row.sessionId);
      if (!list) {
        list = [];
        this._events.set(row.sessionId, list);
      }
      list.push({ at: row.at, tokens: row.tokens, costUsd: row.costUsd });
    }
  }

  private _key(sessionId?: string): string {
    return sessionId && String(sessionId).trim() ? String(sessionId).trim() : 'default';
  }

  private _pruneEvents(key: string, now: number, maxRetentionMs = DAY_MS): UsageWindowEvent[] {
    const list = this._events.get(key);
    if (!list || list.length === 0) return [];
    const cutoff = now - maxRetentionMs;
    let firstValid = 0;
    while (firstValid < list.length && list[firstValid].at < cutoff) {
      firstValid++;
    }
    if (firstValid > 0) {
      list.splice(0, firstValid);
    }
    return list;
  }

  getUsage(sessionId?: string): SessionBudgetEntry {
    const entry = this._sessions.get(this._key(sessionId));
    return entry ? { ...entry } : { totalTokens: 0, estimatedCostUsd: 0 };
  }

  getWindowUsage(sessionId: string | undefined, windowMs: number, now = Date.now()): SessionBudgetEntry {
    const key = this._key(sessionId);
    const list = this._pruneEvents(key, now, Math.max(DAY_MS, windowMs));
    const cutoff = now - windowMs;
    let totalTokens = 0;
    let estimatedCostUsd = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const ev = list[i];
      if (ev.at < cutoff) break;
      totalTokens += ev.tokens;
      estimatedCostUsd += ev.costUsd;
    }
    return { totalTokens, estimatedCostUsd };
  }

  recordUsage(sessionId: string | undefined, tokens: number, costUsd: number, now = Date.now()): SessionBudgetEntry {
    const key = this._key(sessionId);
    const existing = this._sessions.get(key) || { totalTokens: 0, estimatedCostUsd: 0 };
    const safeTokens = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
    const safeCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
    existing.totalTokens += safeTokens;
    existing.estimatedCostUsd += safeCost;
    this._sessions.set(key, existing);

    if (safeTokens > 0 || safeCost > 0) {
      let list = this._events.get(key);
      if (!list) {
        list = [];
        this._events.set(key, list);
      }
      list.push({ at: now, tokens: safeTokens, costUsd: safeCost });
      this._db?.insertBudgetEvent({ sessionId: key, at: now, tokens: safeTokens, costUsd: safeCost });
      if (list.length > 1000) {
        this._pruneEvents(key, now, DAY_MS);
        this._db?.pruneBudgetEvents(now - DAY_MS);
      }
    }
    return { ...existing };
  }

  checkBudget(sessionId: string | undefined, budget?: BudgetPolicy, now = Date.now()): BudgetCheckResult {
    const key = this._key(sessionId);
    const usage = this.getUsage(key);
    const overSessionTokens = Boolean(budget && (budget.maxSessionTokens ?? 0) > 0 && usage.totalTokens >= (budget.maxSessionTokens as number));
    const overSessionCost = Boolean(budget && (budget.maxSessionCostUsd ?? 0) > 0 && usage.estimatedCostUsd >= (budget.maxSessionCostUsd as number));

    let overTokens = overSessionTokens;
    let overCost = overSessionCost;
    let exceededWindow: BudgetCheckResult['exceededWindow'] = (overSessionTokens || overSessionCost) ? 'session' : undefined;

    let hourlyUsage: SessionBudgetEntry | undefined;
    if (budget && ((budget.maxHourlyTokens ?? 0) > 0 || (budget.maxHourlyCostUsd ?? 0) > 0)) {
      hourlyUsage = this.getWindowUsage(key, HOUR_MS, now);
      const hTok = Boolean((budget.maxHourlyTokens ?? 0) > 0 && hourlyUsage.totalTokens >= (budget.maxHourlyTokens as number));
      const hCost = Boolean((budget.maxHourlyCostUsd ?? 0) > 0 && hourlyUsage.estimatedCostUsd >= (budget.maxHourlyCostUsd as number));
      if (hTok || hCost) {
        overTokens = overTokens || hTok;
        overCost = overCost || hCost;
        exceededWindow = exceededWindow || 'hourly';
      }
    }

    let dailyUsage: SessionBudgetEntry | undefined;
    if (budget && ((budget.maxDailyTokens ?? 0) > 0 || (budget.maxDailyCostUsd ?? 0) > 0)) {
      dailyUsage = this.getWindowUsage(key, DAY_MS, now);
      const dTok = Boolean((budget.maxDailyTokens ?? 0) > 0 && dailyUsage.totalTokens >= (budget.maxDailyTokens as number));
      const dCost = Boolean((budget.maxDailyCostUsd ?? 0) > 0 && dailyUsage.estimatedCostUsd >= (budget.maxDailyCostUsd as number));
      if (dTok || dCost) {
        overTokens = overTokens || dTok;
        overCost = overCost || dCost;
        exceededWindow = exceededWindow || 'daily';
      }
    }

    if (budget && (budget.rollingWindowMs ?? 0) > 0 && ((budget.maxWindowTokens ?? 0) > 0 || (budget.maxWindowCostUsd ?? 0) > 0)) {
      const winUsage = this.getWindowUsage(key, Number(budget.rollingWindowMs), now);
      const wTok = Boolean((budget.maxWindowTokens ?? 0) > 0 && winUsage.totalTokens >= (budget.maxWindowTokens as number));
      const wCost = Boolean((budget.maxWindowCostUsd ?? 0) > 0 && winUsage.estimatedCostUsd >= (budget.maxWindowCostUsd as number));
      if (wTok || wCost) {
        overTokens = overTokens || wTok;
        overCost = overCost || wCost;
        exceededWindow = exceededWindow || 'rolling';
      }
    }

    return {
      sessionId: key,
      exceeded: overTokens || overCost,
      overTokens,
      overCost,
      ...(exceededWindow ? { exceededWindow } : {}),
      totalTokens: usage.totalTokens,
      estimatedCostUsd: usage.estimatedCostUsd,
      ...(hourlyUsage ? { hourlyTokens: hourlyUsage.totalTokens, hourlyCostUsd: hourlyUsage.estimatedCostUsd } : {}),
      ...(dailyUsage ? { dailyTokens: dailyUsage.totalTokens, dailyCostUsd: dailyUsage.estimatedCostUsd } : {})
    };
  }

  resetSession(sessionId?: string): void {
    const key = this._key(sessionId);
    this._sessions.delete(key);
    this._events.delete(key);
    this._db?.deleteBudgetEventsForSession(key);
  }

  clear(): void {
    this._sessions.clear();
    this._events.clear();
  }
}
