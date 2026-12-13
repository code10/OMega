import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { OMAgent } from '../agent.js';
import { OMAuditLedger } from '../audit.js';
import { SessionManager } from './sessionManager.js';
import type { ConfirmCommandHandler } from '../types.js';
import type { DistributedLockStore } from './distributedState.js';

export interface TenantRuntime {
  ownerId: string;
  slug: string;
  memoryDir: string;
  workspaceDir: string;
  agent: OMAgent;
  sessionManager: SessionManager;
  lastActiveAt: number;
}

/**
 * Convert an arbitrary tenant/user ID (e.g. OIDC `sub` or email) into a collision-resistant,
 * path-traversal-safe directory slug.
 */
export function sanitizeTenantId(ownerId: string): string {
  const raw = String(ownerId || '').trim();
  const safe = raw
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 48);
  const hash = crypto.createHash('sha256').update(raw || 'anonymous', 'utf8').digest('hex').slice(0, 10);
  if (!safe || safe === '.' || safe === '..' || safe !== raw) {
    return `${safe || 'tenant'}_${hash}`;
  }
  return safe;
}

/**
 * Lazily provisions and isolates per-tenant OMAgent + SessionManager runtimes
 * with dedicated memoryDir and workspaceDir boundaries in multiuser mode.
 */
export class TenantRegistry {
  private _tenants = new Map<string, TenantRuntime>();
  private _pending = new Map<string, Promise<TenantRuntime>>();
  private _baseAgent: OMAgent;
  private _tenantsRootDir: string;
  private _idleTtlMs: number;
  private _confirmHandler?: ConfirmCommandHandler | null;
  private _onActivity?: (ownerId: string, entry: unknown) => void;
  private _lockStore?: DistributedLockStore | null;
  private _evictTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: {
    baseAgent: OMAgent;
    tenantsRootDir?: string;
    idleTtlMs?: number;
    confirmHandler?: ConfirmCommandHandler | null;
    onActivity?: (ownerId: string, entry: unknown) => void;
    lockStore?: DistributedLockStore | null;
  }) {
    this._baseAgent = options.baseAgent;
    this._tenantsRootDir = path.resolve(
      options.tenantsRootDir || path.join(options.baseAgent.config.memoryDir, 'tenants')
    );
    this._idleTtlMs = Math.max(60_000, options.idleTtlMs ?? 30 * 60_000);
    this._confirmHandler = options.confirmHandler;
    this._onActivity = options.onActivity;
    this._lockStore = options.lockStore || null;

    this._evictTimer = setInterval(() => {
      void this.evictIdle();
    }, Math.min(this._idleTtlMs, 60_000));
    this._evictTimer.unref?.();
  }

  get size(): number {
    return this._tenants.size;
  }

  getActiveSessionCount(): number {
    let total = 0;
    for (const t of this._tenants.values()) {
      total += t.sessionManager.sessions.size;
    }
    return total;
  }

  getTenantDirs(ownerId: string): { slug: string; memoryDir: string; workspaceDir: string } {
    const slug = sanitizeTenantId(ownerId);
    const root = path.join(this._tenantsRootDir, slug);
    return {
      slug,
      memoryDir: path.join(root, 'memory'),
      workspaceDir: path.join(root, 'workspace')
    };
  }

  async getOrCreate(ownerId: string): Promise<TenantRuntime> {
    const key = String(ownerId || '').trim() || 'anonymous';
    const existing = this._tenants.get(key);
    if (existing) {
      existing.lastActiveAt = Date.now();
      return existing;
    }
    const inFlight = this._pending.get(key);
    if (inFlight) return inFlight;

    const promise = (async () => {
      const { slug, memoryDir, workspaceDir } = this.getTenantDirs(key);
      fs.mkdirSync(memoryDir, { recursive: true });
      fs.mkdirSync(workspaceDir, { recursive: true });

      const tenantAgent = new OMAgent({
        ...this._baseAgent.options,
        runtime: undefined,
        memoryDir,
        workspaceDir,
        sessionId: 'session_1',
        confirmCommand: this._confirmHandler ?? this._baseAgent.confirmCommand
      });
      await tenantAgent.init();
      // Scope audit ledger ownership to this tenant
      (tenantAgent as any).audit = new OMAuditLedger(memoryDir, { ownerId: key });
      if (this._onActivity) {
        tenantAgent.on('activity', (entry) => this._onActivity?.(key, entry));
      }

      const sessionManager = new SessionManager(tenantAgent, { lockStore: this._lockStore });
      const runtime: TenantRuntime = {
        ownerId: key,
        slug,
        memoryDir,
        workspaceDir,
        agent: tenantAgent,
        sessionManager,
        lastActiveAt: Date.now()
      };
      this._tenants.set(key, runtime);
      return runtime;
    })();

    this._pending.set(key, promise);
    try {
      return await promise;
    } finally {
      this._pending.delete(key);
    }
  }

  async evictIdle(now = Date.now()): Promise<number> {
    let evicted = 0;
    for (const [key, runtime] of this._tenants.entries()) {
      if (now - runtime.lastActiveAt < this._idleTtlMs) continue;
      if (runtime.sessionManager.locks.size > 0) continue;
      this._tenants.delete(key);
      evicted++;
      try {
        await runtime.agent.close?.();
      } catch {
        // Ignore close errors during idle eviction
      }
    }
    return evicted;
  }

  async drainAndClose(timeoutMs = 15_000): Promise<void> {
    if (this._evictTimer) {
      clearInterval(this._evictTimer);
      this._evictTimer = null;
    }
    const lockPromises: Promise<void>[] = [];
    for (const runtime of this._tenants.values()) {
      for (const lock of runtime.sessionManager.locks.values()) {
        lockPromises.push(lock.catch(() => {}));
      }
    }
    if (lockPromises.length > 0) {
      await Promise.race([
        Promise.all(lockPromises),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          t.unref?.();
        })
      ]);
    }
    for (const runtime of this._tenants.values()) {
      runtime.sessionManager.abortSession(undefined, 'Gateway shutting down');
      try {
        await runtime.agent.close?.();
      } catch {
        // Ignore close errors
      }
    }
    this._tenants.clear();
  }
}
