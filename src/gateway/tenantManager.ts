import fs from 'node:fs';
import path from 'node:path';
import { OMAgent } from '../agent.js';
import { SessionManager } from './sessionManager.js';
import { AgentManager } from './agentManager.js';

export interface TenantContext {
  userId: string;
  agent: OMAgent;
  sessionManager: SessionManager;
  agentManager: AgentManager;
  memoryDir: string;
  workspaceDir: string;
  lastAccessAt: number;
}

export function sanitizeTenantId(userId: string): string {
  return String(userId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Manages per-tenant isolated OMAgent, SessionManager, and AgentManager instances
 * with configurable idle-eviction TTL to bound RAM usage.
 */
export class TenantManager {
  baseConfig: Record<string, any>;
  tenantsRoot: string;
  idleTtlMs: number;
  tenants: Map<string, TenantContext>;
  onActivity?: (userId: string, entry: any) => void;
  onAgentUpdate?: (userId: string, payload: any) => void;
  confirmCommand?: (info: Record<string, any>) => Promise<boolean>;
  confirmCommandFactory?: (userId: string) => (info: Record<string, any>) => Promise<boolean>;
  _evictTimer: ReturnType<typeof setInterval> | null;

  constructor(options: {
    baseConfig: Record<string, any>;
    tenantsRoot?: string;
    idleTtlMs?: number;
    onActivity?: (userId: string, entry: any) => void;
    onAgentUpdate?: (userId: string, payload: any) => void;
    confirmCommand?: (info: Record<string, any>) => Promise<boolean>;
    confirmCommandFactory?: (userId: string) => (info: Record<string, any>) => Promise<boolean>;
  }) {
    this.baseConfig = options.baseConfig;
    const baseRoot = path.resolve(options.baseConfig.workspaceDir || process.cwd());
    this.tenantsRoot = path.resolve(options.tenantsRoot || path.join(baseRoot, 'tenants'));
    this.idleTtlMs = Math.max(1000, Number(options.idleTtlMs ?? 15 * 60 * 1000));
    this.tenants = new Map();
    this.onActivity = options.onActivity;
    this.onAgentUpdate = options.onAgentUpdate;
    this.confirmCommand = options.confirmCommand;
    this.confirmCommandFactory = options.confirmCommandFactory;

    const sweepInterval = Math.min(this.idleTtlMs, 60_000);
    this._evictTimer = setInterval(() => {
      void this.evictIdle();
    }, sweepInterval);
    this._evictTimer.unref?.();
  }

  async getTenant(userId: string): Promise<TenantContext> {
    const safeId = sanitizeTenantId(userId);
    const existing = this.tenants.get(safeId);
    if (existing) {
      existing.lastAccessAt = Date.now();
      return existing;
    }

    const tenantBase = path.join(this.tenantsRoot, safeId);
    const memoryDir = path.join(tenantBase, 'memory');
    const workspaceDir = path.join(tenantBase, 'workspace');
    const skillsDir = path.join(tenantBase, 'skills');
    fs.mkdirSync(memoryDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });

    const tenantConfig = {
      ...this.baseConfig,
      ownerId: safeId,
      memoryDir,
      workspaceDir,
      skillsDir
    };
    const agent = new OMAgent(tenantConfig);
    await agent.init();
    const confirmHandler = this.confirmCommandFactory ? this.confirmCommandFactory(safeId) : this.confirmCommand;
    if (confirmHandler) {
      agent.confirmCommand = confirmHandler;
      agent.options.confirmCommand = confirmHandler;
    }
    if (this.onActivity) {
      agent.on('activity', (entry) => this.onActivity?.(safeId, entry));
    }

    const sessionManager = new SessionManager(agent);
    const agentManager = new AgentManager(agent, {
      onUpdate: (payload) => this.onAgentUpdate?.(safeId, payload)
    });

    const ctx: TenantContext = {
      userId: safeId,
      agent,
      sessionManager,
      agentManager,
      memoryDir,
      workspaceDir,
      lastAccessAt: Date.now()
    };
    this.tenants.set(safeId, ctx);
    return ctx;
  }

  hasActiveWork(ctx: TenantContext): boolean {
    // 1. Active chat/session runs
    if (ctx.sessionManager?.locks?.size > 0) return true;
    if (ctx.agent?._activeAbortController) return true;
    if (ctx.sessionManager?.sessions) {
      for (const sessionAgent of ctx.sessionManager.sessions.values()) {
        if (sessionAgent?._activeAbortController) return true;
      }
    }

    // 2. Active persistent/one-off agent runs, watchers, or scheduled timers
    if (ctx.agentManager?.runs?.some((r) => r.status === 'running')) return true;
    if (ctx.agentManager?.activeControllers?.size > 0) return true;
    if (ctx.agentManager?.persistentAgents) {
      for (const record of ctx.agentManager.persistentAgents.values()) {
        if (record.status === 'running') return true;
      }
    }
    if (ctx.agentManager?.timers?.size > 0 || ctx.agentManager?.watchers?.size > 0) return true;

    // 3. Registered or running scheduler triggers (cron, interval, file watch)
    const schedStats = ctx.agent?.runtime?.scheduler?.getStats?.();
    if (schedStats && (schedStats.registered > 0 || schedStats.activeRuns > 0 || schedStats.queuedRuns > 0)) {
      return true;
    }

    return false;
  }

  async evictIdle(now = Date.now()): Promise<string[]> {
    const evicted: string[] = [];
    for (const [id, ctx] of this.tenants.entries()) {
      if (now - ctx.lastAccessAt >= this.idleTtlMs) {
        if (this.hasActiveWork(ctx)) continue;
        this.tenants.delete(id);
        evicted.push(id);
        try {
          ctx.agentManager?.dispose?.();
          await ctx.agent.close();
        } catch {
          // ignore close errors during eviction
        }
      }
    }
    return evicted;
  }

  async closeAll(): Promise<void> {
    if (this._evictTimer) {
      clearInterval(this._evictTimer);
      this._evictTimer = null;
    }
    for (const [, ctx] of this.tenants.entries()) {
      try {
        await ctx.agent.close();
      } catch {
        // ignore
      }
    }
    this.tenants.clear();
  }
}
