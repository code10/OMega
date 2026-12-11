import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export interface PersistedBudgetEvent {
  sessionId: string;
  at: number;
  tokens: number;
  costUsd: number;
}

export interface PersistedKeyQuarantine {
  provider: string;
  keyId: string;
  status: number;
  reason: string;
  quarantinedAt: number;
}

export interface PersistedSessionPin {
  sessionId: string;
  provider: string;
  model: string;
  pinnedAt: number;
}

export interface PersistedProviderMetric {
  targetKey: string;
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
}

const SCHEMA_SQL = `
  PRAGMA busy_timeout = 3000;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS budget_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    at INTEGER NOT NULL,
    tokens INTEGER NOT NULL,
    cost_usd REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_budget_session_at ON budget_events(session_id, at);

  CREATE TABLE IF NOT EXISTS key_quarantine (
    provider TEXT NOT NULL,
    key_id TEXT NOT NULL,
    status INTEGER NOT NULL,
    reason TEXT NOT NULL,
    quarantined_at INTEGER NOT NULL,
    PRIMARY KEY (provider, key_id)
  );

  CREATE TABLE IF NOT EXISTS session_pins (
    session_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    pinned_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS provider_metrics (
    target_key TEXT PRIMARY KEY,
    calls INTEGER NOT NULL,
    successes INTEGER NOT NULL,
    failures INTEGER NOT NULL,
    ewma_latency_ms REAL,
    ewma_ttft_ms REAL,
    last_latency_ms REAL,
    last_ttft_ms REAL,
    last_latency_at INTEGER,
    last_ttft_at INTEGER,
    last_success_at INTEGER,
    last_failure_at INTEGER
  );
`;

let _cachedDatabaseSync: (new (location: string) => any) | null | undefined;

function getDatabaseSyncCtor(): (new (location: string) => any) | null {
  if (_cachedDatabaseSync !== undefined) return _cachedDatabaseSync;
  try {
    const req = createRequire(import.meta.url);
    const sqlite = req('node:sqlite');
    _cachedDatabaseSync = typeof sqlite?.DatabaseSync === 'function' ? sqlite.DatabaseSync : null;
  } catch {
    _cachedDatabaseSync = null;
  }
  return _cachedDatabaseSync ?? null;
}

/**
 * Zero-dependency SQLite persistence backed by Node's built-in `node:sqlite`
 * (Node >= 22.5). Gracefully degrades to a no-op store on older Node runtimes.
 *
 * Uses short-lived file handles for on-disk databases so Windows never suffers
 * EBUSY file-lock leaks when short-lived CLI/test instances exit without calling
 * `.close()`. Persists rolling budget events, terminal key quarantines, and
 * session pins across restarts of `om` / `om gateway`.
 */
export class RouterStateDb {
  filePath: string;
  private _memDb: any | null;
  private _schemaReady: boolean;
  private _pendingBudgetEvents: PersistedBudgetEvent[];
  private _pendingMetrics: Map<string, PersistedProviderMetric>;
  private _flushTimer: NodeJS.Timeout | null;
  available: boolean;

  constructor(filePath: string) {
    this.filePath = filePath;
    this._memDb = null;
    this._schemaReady = false;
    this._pendingBudgetEvents = [];
    this._pendingMetrics = new Map();
    this._flushTimer = null;
    this.available = false;
    this._init();
  }

  private _scheduleFlush(): void {
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush();
    }, 250);
    this._flushTimer.unref?.();
  }

  flush(): void {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this.flushBudgetEvents();
    this.flushProviderMetrics();
  }

  private _init(): void {
    const DatabaseSync = getDatabaseSyncCtor();
    if (!DatabaseSync) return;
    try {
      if (this.filePath === ':memory:') {
        this._memDb = new DatabaseSync(':memory:');
        this._memDb.exec(SCHEMA_SQL);
        this._schemaReady = true;
        this.available = true;
        return;
      }
      // Lazily create directory/file on first write; only initialize schema now if file already exists
      if (fs.existsSync(this.filePath)) {
        if (fs.statSync(this.filePath).isDirectory()) {
          this.available = false;
          return;
        }
        this.available = true;
        this._withDb((db) => {
          db.exec(SCHEMA_SQL);
          this._schemaReady = true;
        });
        return;
      }
      this.available = true;
    } catch {
      this._memDb = null;
      this.available = false;
    }
  }

  private _withDb<T>(fn: (db: any) => T, createIfMissing = false): T | undefined {
    if (!this.available && !this._memDb) return undefined;
    if (this._memDb) {
      return fn(this._memDb);
    }
    if (!createIfMissing && !fs.existsSync(this.filePath)) {
      return undefined;
    }
    const DatabaseSync = getDatabaseSyncCtor();
    if (!DatabaseSync) return undefined;
    if (createIfMissing) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    }
    const db = new DatabaseSync(this.filePath);
    try {
      if (!this._schemaReady) {
        db.exec(SCHEMA_SQL);
        this._schemaReady = true;
      }
      return fn(db);
    } finally {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
  }

  // ── Budget Events ──

  insertBudgetEvent(ev: PersistedBudgetEvent): void {
    if (!this.available && !this._memDb) return;
    if (this._memDb) {
      this._writeBudgetEvents([ev]);
      return;
    }
    this._pendingBudgetEvents.push(ev);
    this._scheduleFlush();
  }

  flushBudgetEvents(): void {
    if (this._pendingBudgetEvents.length === 0) return;
    const batch = this._pendingBudgetEvents.splice(0, this._pendingBudgetEvents.length);
    this._writeBudgetEvents(batch);
  }

  private _writeBudgetEvents(batch: PersistedBudgetEvent[]): void {
    if (batch.length === 0) return;
    try {
      this._withDb((db) => {
        const stmt = db.prepare('INSERT INTO budget_events (session_id, at, tokens, cost_usd) VALUES (?, ?, ?, ?)');
        for (const ev of batch) {
          stmt.run(ev.sessionId, ev.at, ev.tokens, ev.costUsd);
        }
      }, true);
    } catch {
      // non-fatal
    }
  }

  loadRecentBudgetEvents(sinceMs: number): PersistedBudgetEvent[] {
    this.flushBudgetEvents();
    try {
      return (
        this._withDb((db) => {
          const rows = db
            .prepare('SELECT session_id, at, tokens, cost_usd FROM budget_events WHERE at >= ? ORDER BY at ASC')
            .all(sinceMs) as Array<{ session_id: string; at: number; tokens: number; cost_usd: number }>;
          return rows.map((r) => ({
            sessionId: r.session_id,
            at: Number(r.at),
            tokens: Number(r.tokens),
            costUsd: Number(r.cost_usd)
          }));
        }, false) || []
      );
    } catch {
      return [];
    }
  }

  pruneBudgetEvents(olderThanMs: number): void {
    try {
      this._withDb((db) => {
        db.prepare('DELETE FROM budget_events WHERE at < ?').run(olderThanMs);
      }, false);
    } catch {
      // non-fatal
    }
  }

  deleteBudgetEventsForSession(sessionId: string): void {
    try {
      this._withDb((db) => {
        db.prepare('DELETE FROM budget_events WHERE session_id = ?').run(sessionId);
      }, false);
    } catch {
      // non-fatal
    }
  }

  // ── Key Quarantine (Terminal 401/402) ──

  upsertKeyQuarantine(rec: PersistedKeyQuarantine): void {
    try {
      this._withDb((db) => {
        db.prepare(
          `INSERT INTO key_quarantine (provider, key_id, status, reason, quarantined_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(provider, key_id) DO UPDATE SET
             status = excluded.status,
             reason = excluded.reason,
             quarantined_at = excluded.quarantined_at`
        ).run(rec.provider, rec.keyId, rec.status, rec.reason, rec.quarantinedAt);
      }, true);
    } catch {
      // non-fatal
    }
  }

  deleteKeyQuarantine(provider: string, keyId: string): void {
    try {
      this._withDb((db) => {
        db.prepare('DELETE FROM key_quarantine WHERE provider = ? AND key_id = ?').run(provider, keyId);
      }, false);
    } catch {
      // non-fatal
    }
  }

  loadKeyQuarantines(): PersistedKeyQuarantine[] {
    try {
      return (
        this._withDb((db) => {
          const rows = db
            .prepare('SELECT provider, key_id, status, reason, quarantined_at FROM key_quarantine')
            .all() as Array<{ provider: string; key_id: string; status: number; reason: string; quarantined_at: number }>;
          return rows.map((r) => ({
            provider: r.provider,
            keyId: r.key_id,
            status: Number(r.status),
            reason: r.reason,
            quarantinedAt: Number(r.quarantined_at)
          }));
        }, false) || []
      );
    } catch {
      return [];
    }
  }

  // ── Session Stickiness Pins ──

  upsertSessionPin(pin: PersistedSessionPin): void {
    try {
      this._withDb((db) => {
        db.prepare(
          `INSERT INTO session_pins (session_id, provider, model, pinned_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             provider = excluded.provider,
             model = excluded.model,
             pinned_at = excluded.pinned_at`
        ).run(pin.sessionId, pin.provider, pin.model, pin.pinnedAt);
      }, true);
    } catch {
      // non-fatal
    }
  }

  deleteSessionPin(sessionId: string): void {
    try {
      this._withDb((db) => {
        db.prepare('DELETE FROM session_pins WHERE session_id = ?').run(sessionId);
      }, false);
    } catch {
      // non-fatal
    }
  }

  loadSessionPins(sinceMs: number): PersistedSessionPin[] {
    try {
      return (
        this._withDb((db) => {
          const rows = db
            .prepare('SELECT session_id, provider, model, pinned_at FROM session_pins WHERE pinned_at >= ?')
            .all(sinceMs) as Array<{ session_id: string; provider: string; model: string; pinned_at: number }>;
          return rows.map((r) => ({
            sessionId: r.session_id,
            provider: r.provider,
            model: r.model,
            pinnedAt: Number(r.pinned_at)
          }));
        }, false) || []
      );
    } catch {
      return [];
    }
  }

  // ── Provider EWMA Latency / TTFT Metrics ──

  upsertProviderMetric(m: PersistedProviderMetric): void {
    if (!this.available && !this._memDb) return;
    if (this._memDb) {
      this._writeProviderMetrics([m]);
      return;
    }
    this._pendingMetrics.set(m.targetKey, m);
    this._scheduleFlush();
  }

  flushProviderMetrics(): void {
    if (this._pendingMetrics.size === 0) return;
    const batch = Array.from(this._pendingMetrics.values());
    this._pendingMetrics.clear();
    this._writeProviderMetrics(batch);
  }

  private _writeProviderMetrics(batch: PersistedProviderMetric[]): void {
    if (batch.length === 0) return;
    try {
      this._withDb((db) => {
        const stmt = db.prepare(
          `INSERT INTO provider_metrics (
             target_key, calls, successes, failures,
             ewma_latency_ms, ewma_ttft_ms, last_latency_ms, last_ttft_ms,
             last_latency_at, last_ttft_at, last_success_at, last_failure_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(target_key) DO UPDATE SET
             calls = excluded.calls,
             successes = excluded.successes,
             failures = excluded.failures,
             ewma_latency_ms = excluded.ewma_latency_ms,
             ewma_ttft_ms = excluded.ewma_ttft_ms,
             last_latency_ms = excluded.last_latency_ms,
             last_ttft_ms = excluded.last_ttft_ms,
             last_latency_at = excluded.last_latency_at,
             last_ttft_at = excluded.last_ttft_at,
             last_success_at = excluded.last_success_at,
             last_failure_at = excluded.last_failure_at`
        );
        for (const m of batch) {
          stmt.run(
            m.targetKey,
            m.calls,
            m.successes,
            m.failures,
            m.ewmaLatencyMs,
            m.ewmaTtftMs,
            m.lastLatencyMs,
            m.lastTtftMs,
            m.lastLatencyAt,
            m.lastTtftAt,
            m.lastSuccessAt,
            m.lastFailureAt
          );
        }
      }, true);
    } catch {
      // non-fatal
    }
  }

  loadProviderMetrics(): PersistedProviderMetric[] {
    this.flushProviderMetrics();
    try {
      return (
        this._withDb((db) => {
          const rows = db
            .prepare(
              `SELECT target_key, calls, successes, failures,
                      ewma_latency_ms, ewma_ttft_ms, last_latency_ms, last_ttft_ms,
                      last_latency_at, last_ttft_at, last_success_at, last_failure_at
               FROM provider_metrics`
            )
            .all() as Array<Record<string, any>>;
          return rows.map((r) => ({
            targetKey: String(r.target_key),
            calls: Number(r.calls || 0),
            successes: Number(r.successes || 0),
            failures: Number(r.failures || 0),
            ewmaLatencyMs: r.ewma_latency_ms == null ? null : Number(r.ewma_latency_ms),
            ewmaTtftMs: r.ewma_ttft_ms == null ? null : Number(r.ewma_ttft_ms),
            lastLatencyMs: r.last_latency_ms == null ? null : Number(r.last_latency_ms),
            lastTtftMs: r.last_ttft_ms == null ? null : Number(r.last_ttft_ms),
            lastLatencyAt: r.last_latency_at == null ? null : Number(r.last_latency_at),
            lastTtftAt: r.last_ttft_at == null ? null : Number(r.last_ttft_at),
            lastSuccessAt: r.last_success_at == null ? null : Number(r.last_success_at),
            lastFailureAt: r.last_failure_at == null ? null : Number(r.last_failure_at)
          }));
        }, false) || []
      );
    } catch {
      return [];
    }
  }

  close(): void {
    this.flush();
    if (!this._memDb) return;
    try {
      this._memDb.close();
    } catch {
      // ignore
    }
    this._memDb = null;
    this.available = false;
  }
}
