export interface SessionBudgetEntry {
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface BudgetPolicy {
  maxSessionTokens?: number;
  maxSessionCostUsd?: number;
  fallbackToLocal?: boolean;
  localTarget?: { provider: string; model?: string };
}

export interface BudgetCheckResult {
  sessionId: string;
  exceeded: boolean;
  overTokens: boolean;
  overCost: boolean;
  totalTokens: number;
  estimatedCostUsd: number;
}

/**
 * Per-session token and USD spend ledger so one session's budget
 * never throttles unrelated sessions or tenants sharing a ModelRouter.
 */
export class SessionBudgetLedger {
  private _sessions: Map<string, SessionBudgetEntry>;

  constructor() {
    this._sessions = new Map();
  }

  private _key(sessionId?: string): string {
    return sessionId && String(sessionId).trim() ? String(sessionId).trim() : 'default';
  }

  getUsage(sessionId?: string): SessionBudgetEntry {
    const entry = this._sessions.get(this._key(sessionId));
    return entry ? { ...entry } : { totalTokens: 0, estimatedCostUsd: 0 };
  }

  recordUsage(sessionId: string | undefined, tokens: number, costUsd: number): SessionBudgetEntry {
    const key = this._key(sessionId);
    const existing = this._sessions.get(key) || { totalTokens: 0, estimatedCostUsd: 0 };
    const safeTokens = Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
    const safeCost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
    existing.totalTokens += safeTokens;
    existing.estimatedCostUsd += safeCost;
    this._sessions.set(key, existing);
    return { ...existing };
  }

  checkBudget(sessionId: string | undefined, budget?: BudgetPolicy): BudgetCheckResult {
    const key = this._key(sessionId);
    const usage = this.getUsage(key);
    const overTokens = Boolean(budget && (budget.maxSessionTokens ?? 0) > 0 && usage.totalTokens >= (budget.maxSessionTokens as number));
    const overCost = Boolean(budget && (budget.maxSessionCostUsd ?? 0) > 0 && usage.estimatedCostUsd >= (budget.maxSessionCostUsd as number));
    return {
      sessionId: key,
      exceeded: overTokens || overCost,
      overTokens,
      overCost,
      totalTokens: usage.totalTokens,
      estimatedCostUsd: usage.estimatedCostUsd
    };
  }

  resetSession(sessionId?: string): void {
    this._sessions.delete(this._key(sessionId));
  }

  clear(): void {
    this._sessions.clear();
  }
}
