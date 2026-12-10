import path from 'node:path';
import { loadConfig } from './config.js';
import { OMMemory } from './memory.js';
import { SkillRegistry } from './skills/index.js';
import { ModelRouter } from './providers/index.js';
import { MCPManager } from './mcp/client.js';
import { WorkspaceSnapshotManager } from './snapshot.js';
import { OMGitManager } from './git.js';
import { OMSystemOne } from './systemOne.js';
import { createExecutionBackend } from './execution/remote.js';
import { OMAuditLedger } from './audit.js';
import { EmbeddingService } from './embeddingService.js';
import { RunEventBus } from './eventBus.js';
import { TriggerScheduler } from './scheduler.js';
import { WorktreePool } from './worktreePool.js';
import { FastPathRouter } from './agent/fastPath.js';
import { TerminalSessionManager } from './skills/terminal.js';
import { LspClientManager } from './skills/codeIntel.js';
import type { ExecutionBackend, OMAgentOptions, OMConfig } from './types.js';

export interface HarnessRuntimeOptions extends OMAgentOptions {
  resolvedConfig?: OMConfig;
  embeddingService?: EmbeddingService;
  eventBus?: RunEventBus;
  onRouterEvent?: (event: string, payload: unknown) => void;
}

export class HarnessRuntime {
  readonly id: string;
  config: OMConfig;
  embeddingService: EmbeddingService;
  memory: OMMemory;
  execution: ExecutionBackend;
  git: OMGitManager;
  skills: SkillRegistry;
  systemOne: OMSystemOne;
  router: ModelRouter;
  mcpManager: MCPManager;
  snapshots: WorkspaceSnapshotManager;
  audit: OMAuditLedger;
  eventBus: RunEventBus;
  scheduler: TriggerScheduler;
  worktreePool: WorktreePool;
  fastPath: FastPathRouter;
  terminalManager: TerminalSessionManager;
  lspManager: LspClientManager;
  initialized: boolean;
  private _initPromise: Promise<void> | null;
  private _closed: boolean;
  private _auditUnsub: (() => void) | null;
  private _routerEventHandlers: Set<(event: string, payload: unknown) => void>;

  constructor(options: HarnessRuntimeOptions = {}) {
    this.id = `rt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.config = options.resolvedConfig || loadConfig(options);
    this.eventBus = options.eventBus || new RunEventBus();
    this._routerEventHandlers = new Set();
    if (options.onRouterEvent) {
      this._routerEventHandlers.add(options.onRouterEvent);
    }

    this.embeddingService = options.embeddingService || new EmbeddingService({
      asyncEmbedder: options.asyncEmbedder,
      httpConfig: this.config.embedding?.url ? this.config.embedding : undefined
    });

    this.memory = new OMMemory(this.config.memoryDir, {
      embeddingService: this.embeddingService,
      asyncEmbedder: this.embeddingService.asAsyncEmbedder()
    });
    this.execution = options.executionBackend || createExecutionBackend(this.config.execution, this.config.workspaceDir);
    this.git = new OMGitManager(this.config.workspaceDir, this.execution);
    this.skills = new SkillRegistry();
    this.systemOne = new OMSystemOne(this.config.systemOne, {
      embedder: options.systemOneEmbedder,
      embeddingService: options.systemOneEmbedder ? undefined : (this.embeddingService.hasAsyncBackend() ? this.embeddingService : undefined)
    });
    this.router = new ModelRouter({
      config: this.config,
      routing: options.routing || this.config.routing,
      systemOne: this.systemOne,
      onEvent: (event: string, payload: unknown) => {
        this.eventBus.publish('router_event', { event, ...(payload && typeof payload === 'object' ? payload : { payload }) });
        for (const handler of this._routerEventHandlers) {
          try {
            handler(event, payload);
          } catch (_) {
            // Isolate listener errors
          }
        }
      }
    });
    this.mcpManager = new MCPManager();
    this.snapshots = new WorkspaceSnapshotManager(this.config.workspaceDir, null, this.execution);
    this.scheduler = new TriggerScheduler();
    const rawCfg = this.config as unknown as Record<string, unknown>;
    this.worktreePool = new WorktreePool(this.git, {
      maxWarm: Number(rawCfg.worktreePoolSize ?? 0)
    });
    this.fastPath = new FastPathRouter(
      options.fastPath || (rawCfg.fastPath as Record<string, unknown> | undefined) || {},
      { embeddingService: this.embeddingService }
    );
    this.terminalManager = new TerminalSessionManager();
    this.lspManager = new LspClientManager();
    this.audit = new OMAuditLedger(this.config.memoryDir, {
      ownerId: typeof (options as Record<string, unknown>).ownerId === 'string'
        ? String((options as Record<string, unknown>).ownerId)
        : 'local'
    });

    this._auditUnsub = this._attachAuditSubscriber();

    this.initialized = false;
    this._initPromise = null;
    this._closed = false;
  }

  private _attachAuditSubscriber(): () => void {
    const unsubLlm = this.eventBus.subscribe('llm_call', (evt) => {
      const d = evt.data as Record<string, unknown>;
      this.audit.recordLlmUsage({
        provider: evt.provider || String(d.provider || 'unknown'),
        model: evt.model || String(d.model || 'unknown'),
        promptTokens: Number(d.promptTokens || 0),
        completionTokens: Number(d.completionTokens || 0),
        totalTokens: Number(d.totalTokens || 0),
        step: typeof d.step === 'number' ? d.step : undefined,
        sessionId: evt.sessionId,
        runId: evt.runId
      });
    });
    const unsubTool = this.eventBus.subscribe('tool_result', (evt) => {
      const d = evt.data as Record<string, unknown>;
      this.audit.recordToolCall({
        toolName: String(d.toolName || 'unknown'),
        args: d.args as Record<string, unknown> | undefined,
        success: d.success !== false,
        durationMs: Number(d.durationMs || 0),
        error: d.error ? String(d.error) : undefined,
        step: typeof d.step === 'number' ? d.step : undefined,
        sessionId: evt.sessionId,
        runId: evt.runId
      });
    });
    const unsubApproval = this.eventBus.subscribe('approval_decision', (evt) => {
      const d = evt.data as Record<string, unknown>;
      this.audit.append('approval_decision', d, { sessionId: evt.sessionId, runId: evt.runId });
    });
    const unsubHeal = this.eventBus.subscribe('self_heal', (evt) => {
      const d = evt.data as Record<string, unknown>;
      this.audit.append('security_event', {
        category: 'self_heal',
        ...d
      }, { sessionId: evt.sessionId, runId: evt.runId });
    });
    return () => {
      unsubLlm();
      unsubTool();
      unsubApproval();
      unsubHeal();
    };
  }

  addRouterEventListener(handler: (event: string, payload: unknown) => void): () => void {
    this._routerEventHandlers.add(handler);
    return () => {
      this._routerEventHandlers.delete(handler);
    };
  }

  isSameWorkspace(workspaceDir?: string): boolean {
    if (!workspaceDir) return true;
    return path.resolve(workspaceDir) === path.resolve(this.config.workspaceDir);
  }

  async init(options: { forceReloadSkills?: boolean } = {}): Promise<this> {
    if (this.initialized && !options.forceReloadSkills) {
      return this;
    }
    if (this._initPromise && !options.forceReloadSkills) {
      await this._initPromise;
      return this;
    }
    this._initPromise = (async () => {
      if (this.systemOne?.isConfigured() && !this.systemOne.isReady()) {
        this.systemOne.warmup();
      }
      if (this.config.skillsDir) {
        await this.skills.loadFromDirectory(this.config.skillsDir);
      }
      if (!this.initialized && this.config.mcpServers && Object.keys(this.config.mcpServers).length > 0) {
        await this.mcpManager.connectAll(this.config.mcpServers, this.skills);
      }
      this.initialized = true;
    })();
    try {
      await this._initPromise;
    } finally {
      this._initPromise = null;
    }
    return this;
  }

  async flush(): Promise<void> {
    await this.eventBus.flush();
    await this.memory?.flush?.();
  }

  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this._auditUnsub?.();
    this._auditUnsub = null;
    this.scheduler.stopAll();
    this.worktreePool.drain();
    await this.eventBus.flush();
    this.eventBus.clear();
    this.terminalManager.closeAll();
    this.lspManager.disposeAll();
    this.mcpManager?.closeAll();
    this.router?.close?.();
    await this.memory?.flush?.();
    this.memory?.close?.();
  }
}
