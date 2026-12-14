import { OMAgent } from '../agent.js';
import type { ChatMessage } from '../types.js';
import type { DistributedLockStore } from './distributedState.js';

export interface SessionSnapshot {
  sessionId: string;
  provider: string;
  model: string;
  target: string;
  history: ChatMessage[];
  answers: Record<string, unknown>[];
  timestamp: string;
  [key: string]: unknown;
}

/**
 * Manages isolated per-session OMAgent instances and serializes concurrent
 * turns within the same session to prevent history corruption.
 */
export class SessionManager {
  defaultAgent: OMAgent;
  activeSessionId: string;
  sessions: Map<string, OMAgent>;
  locks: Map<string, Promise<void>>;
  preferredProvider?: string;
  preferredModel?: string;
  lockStore?: DistributedLockStore | null;
  lockTtlMs: number;

  constructor(baseAgent: OMAgent, options: { lockStore?: DistributedLockStore | null; lockTtlMs?: number } = {}) {
    this.defaultAgent = baseAgent;
    this.activeSessionId = baseAgent?.sessionId || 'session_1';
    this.sessions = new Map();
    this.locks = new Map();
    this.preferredProvider = baseAgent?.config?.provider;
    this.preferredModel = baseAgent?.config?.model;
    this.lockStore = options.lockStore || null;
    this.lockTtlMs = Math.max(5_000, options.lockTtlMs ?? 120_000);
    if (baseAgent?.sessionId) {
      this.sessions.set(baseAgent.sessionId, baseAgent);
    }
  }

  private _syncRuntimeConfig(targetAgent: OMAgent) {
    if (!targetAgent || targetAgent === this.defaultAgent) return;
    const base = this.defaultAgent.config;
    targetAgent.config.maxSteps = base.maxSteps;
    targetAgent.config.temperature = base.temperature;
    targetAgent.config.effort = base.effort;
    targetAgent.config.systemPrompt = base.systemPrompt;
    targetAgent.config.security = base.security;
  }

  getAgent(sessionId?: string): OMAgent {
    const resolvedId = sessionId || this.activeSessionId || this.defaultAgent.sessionId;
    if (!resolvedId || resolvedId === this.defaultAgent.sessionId) {
      if (this.defaultAgent?.sessionId) {
        this.sessions.set(this.defaultAgent.sessionId, this.defaultAgent);
      }
      return this.defaultAgent;
    }
    if (this.sessions.has(resolvedId)) {
      const existing = this.sessions.get(resolvedId)!;
      this._syncRuntimeConfig(existing);
      return existing;
    }

    const isolated = new OMAgent({
      ...this.defaultAgent.options,
      runtime: this.defaultAgent.runtime,
      provider: this.preferredProvider || this.defaultAgent.config.provider,
      model: this.preferredModel || this.defaultAgent.config.model,
      maxSteps: this.defaultAgent.config.maxSteps,
      temperature: this.defaultAgent.config.temperature,
      effort: this.defaultAgent.config.effort,
      systemPrompt: this.defaultAgent.config.systemPrompt,
      memoryDir: this.defaultAgent.config.memoryDir,
      skillsDir: this.defaultAgent.config.skillsDir,
      workspaceDir: this.defaultAgent.config.workspaceDir,
      sessionId: resolvedId
    });
    // Share live security config across sessions (skills, router, memory, systemOne, mcp, audit are shared via HarnessRuntime)
    isolated.skills = this.defaultAgent.skills;
    isolated.router = this.defaultAgent.router;
    isolated.config.security = this.defaultAgent.config.security;
    // Forward per-session activity events to the default agent so Live Activity SSE + GET /api/activity capture all sessions
    isolated.on('activity', (entry: any) => {
      if (Array.isArray(this.defaultAgent.activityLog)) {
        this.defaultAgent.activityLog.push(entry);
        if (this.defaultAgent.activityLog.length > 200) {
          this.defaultAgent.activityLog.shift();
        }
      }
      this.defaultAgent.emit('activity', entry);
    });
    try {
      const resumed = isolated.resumeSession(resolvedId);
      if (resumed?.provider && resumed.provider !== 'unknown') {
        const savedModel = resumed.model && resumed.model !== 'unknown' ? resumed.model : undefined;
        try {
          isolated.setProvider(resumed.provider, savedModel);
        } catch (_) {
          // Keep current provider if previously saved provider is unavailable
        }
      }
    } catch (_) {
      // Fresh session if not yet on disk
    }
    this.sessions.set(resolvedId, isolated);
    return isolated;
  }

  private _isSessionEmptyAndIdle(sessionId: string): boolean {
    if (!sessionId || this.locks.has(sessionId)) return false;
    const ag = sessionId === this.defaultAgent.sessionId
      ? this.defaultAgent
      : this.sessions.get(sessionId);
    if (!ag) return false;
    const hasHistory = Array.isArray(ag.history) && ag.history.length > 0;
    const hasAnswers = Array.isArray(ag.answers) && ag.answers.length > 0;
    if (hasHistory || hasAnswers) return false;
    try {
      const saved = this.defaultAgent.memory?.listSessions?.() || [];
      if (saved.some((s: any) => s.sessionId === sessionId)) return false;
    } catch (_) { }
    return true;
  }

  private _pruneEmptySession(sessionId?: string) {
    if (!sessionId) return;
    if (this._isSessionEmptyAndIdle(sessionId)) {
      this.sessions.delete(sessionId);
    }
  }

  createNewSession(): { sessionId: string; agent: OMAgent } {
    if (this.activeSessionId && this._isSessionEmptyAndIdle(this.activeSessionId)) {
      return { sessionId: this.activeSessionId, agent: this.getAgent(this.activeSessionId) };
    }
    let maxNum = 0;
    const fromDisk = this.defaultAgent.memory?.getNextSessionId?.() || 'session_1';
    const diskMatch = String(fromDisk).match(/^session_(\d+)$/);
    if (diskMatch) maxNum = Math.max(maxNum, parseInt(diskMatch[1], 10) - 1);
    for (const id of this.sessions.keys()) {
      if (this._isSessionEmptyAndIdle(id)) continue;
      const m = String(id).match(/^session_(\d+)$/);
      if (m) maxNum = Math.max(maxNum, parseInt(m[1], 10));
    }
    const nextId = `session_${maxNum + 1}`;
    const newAgent = this.getAgent(nextId);
    this.activeSessionId = nextId;
    return { sessionId: nextId, agent: newAgent };
  }

  switchToSession(sessionId: string): { sessionId: string; agent: OMAgent; sessionData: SessionSnapshot } {
    const prevSessionId = this.activeSessionId;
    const targetAgent = this.getAgent(sessionId);
    this.activeSessionId = sessionId;
    if (prevSessionId && prevSessionId !== sessionId) {
      this._pruneEmptySession(prevSessionId);
    }
    let sessionData: SessionSnapshot | null = null;
    if (!this.locks.has(sessionId)) {
      try {
        sessionData = targetAgent.resumeSession(sessionId) as SessionSnapshot | null;
      } catch (_) {
        sessionData = null;
      }
    }
    if (!sessionData) {
      sessionData = {
        sessionId: targetAgent.sessionId,
        provider: targetAgent.config.provider,
        model: targetAgent.config.model,
        target: targetAgent._getTarget?.() || 'local',
        history: Array.isArray(targetAgent.history) ? targetAgent.history : [],
        answers: Array.isArray(targetAgent.answers) ? targetAgent.answers : [],
        timestamp: new Date().toISOString()
      };
    }
    return { sessionId: targetAgent.sessionId, agent: targetAgent, sessionData };
  }

  resetAllSessions() {
    this.abortSession(undefined, 'All sessions cleared by user');
    this.sessions.clear();
    const res = this.defaultAgent.resetSessionCounter();
    this.activeSessionId = this.defaultAgent.sessionId;
    if (this.defaultAgent.sessionId) {
      this.sessions.set(this.defaultAgent.sessionId, this.defaultAgent);
    }
    return res;
  }

  setProvider(provider: string, model?: string, targetSessionId?: string) {
    this.preferredProvider = provider;
    this.preferredModel = model;
    const resolvedTarget = targetSessionId || this.activeSessionId || this.defaultAgent.sessionId;
    if (resolvedTarget && !this.locks.has(resolvedTarget)) {
      this.getAgent(resolvedTarget).setProvider(provider, model);
    }
  }

  /**
   * Abort an active in-process run for a specific session (or all active sessions if omitted).
   */
  abortSession(sessionId?: string, reason = 'Stopped by user'): string[] {
    const aborted: string[] = [];
    if (sessionId) {
      const target =
        sessionId === this.defaultAgent.sessionId
          ? this.defaultAgent
          : this.sessions.get(sessionId);
      if (target?.abort?.(reason)) {
        aborted.push(sessionId);
      }
      return aborted;
    }
    const seen = new Set<OMAgent>();
    for (const [id, agent] of this.sessions.entries()) {
      seen.add(agent);
      if (agent?.abort?.(reason)) aborted.push(id);
    }
    if (this.defaultAgent && !seen.has(this.defaultAgent) && this.defaultAgent.abort?.(reason)) {
      aborted.push(this.defaultAgent.sessionId || 'default');
    }
    return aborted;
  }

  async runExclusive<T>(sessionId: string | undefined, taskFn: (sessionAgent: OMAgent) => Promise<T>): Promise<T> {
    const resolvedId = sessionId || this.activeSessionId || this.defaultAgent.sessionId || 'default';
    const prev = this.locks.get(resolvedId) || Promise.resolve();
    let release: () => void = () => {};
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.locks.set(resolvedId, tail);

    await prev;
    let distToken: string | null = null;
    if (this.lockStore) {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        try {
          distToken = await this.lockStore.acquire(`session:${resolvedId}`, this.lockTtlMs);
          if (distToken) break;
        } catch {
          // Fall back to local in-process lock if distributed store is transiently unavailable
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    try {
      return await taskFn(this.getAgent(resolvedId));
    } finally {
      if (this.lockStore && distToken) {
        await this.lockStore.release(`session:${resolvedId}`, distToken).catch(() => {});
      }
      release();
      if (this.locks.get(resolvedId) === tail) {
        this.locks.delete(resolvedId);
      }
    }
  }
}

