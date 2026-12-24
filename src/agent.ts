import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, persistActiveProvider } from './config.js';
import { OMMemory } from './memory.js';
import { SkillRegistry } from './skills/index.js';
import {
  createProvider,
  ModelRouter,
  resolveProviderApiKeys,
  PROVIDER_CATALOG,
  parseModelSpec,
  canonicalizeProviderName,
  suggestClosestProvider,
  formatProviderError
} from './providers/index.js';
import { ModelService } from './modelService.js';
import { MCPManager } from './mcp/client.js';
import { WorkspaceSnapshotManager } from './snapshot.js';
import { OMGitManager } from './git.js';
import { createLogger } from './utils/logger.js';
import { handleSlashControl } from './agent/slashCommands.js';
import { compactHistoryIfNeeded } from './agent/compaction.js';
import { compressToolOutput } from './agent/toolCompression.js';
import { buildPromptParts as buildAgentPromptParts, buildRecallContext, buildSystemPrompt as buildAgentSystemPrompt } from './agent/promptBuilder.js';
import { executeAgentRun } from './agent/runner.js';
import { OMSystemOne } from './systemOne.js';
import { createExecutionBackend } from './execution/remote.js';
import { OMAuditLedger } from './audit.js';
import { HarnessRuntime } from './runtime.js';
import { EmbeddingService } from './embeddingService.js';
import { RunEventBus } from './eventBus.js';
import { countTokens, estimateMessagesTokens, getModelContextLimit } from './tokenizer.js';
import type {
  AgentActivityEntry,
  AgentHook,
  AgentRunOptions,
  AgentRunResult,
  AgentUsageStats,
  ChatMessage,
  ConfirmCommandHandler,
  ExecutionBackend,
  ModelInfo,
  OMAgentOptions,
  OMConfig,
  ProviderLike,
  SkillDefinition,
  TokenUsage
} from './types.js';

const log = createLogger('OMAgent');

/**
 * Compact core tool set exposed by default to local/small models (local, ollama, lmstudio)
 * so turn-1 prompts stay fast and within 8K–16K context windows. All other registered skills
 * remain dynamically discoverable via `search_tools` + `load_tool`.
 */
export const LOCAL_LITE_CORE_TOOLS = new Set<string>([
  'read_file',
  'write_file',
  'patch_file',
  'list_dir',
  'search_files',
  'exec_command',
  'search_web',
  'fetch_page',
  'get_current_time',
  'save_memory',
  'search_memory',
  'search_tools',
  'load_tool'
]);

const LOCAL_PROVIDERS = new Set(['local', 'ollama', 'lmstudio']);

export function isLocalLiteProfileActive(config: Record<string, any> | undefined, providerName?: string): boolean {
  const mode = String(config?.localToolProfile || 'auto').trim().toLowerCase();
  if (mode === 'full') return false;
  if (mode === 'lite') return true;
  const p = String(providerName || config?.provider || '').trim().toLowerCase();
  return LOCAL_PROVIDERS.has(p);
}

const PROVIDER_ALIASES: Record<string, string> = {
  claude: 'anthropic',
  google: 'gemini',
  gpt: 'openai',
  chatgpt: 'openai',
  moonshot: 'kimi',
  dashscope: 'qwen',
  zhipu: 'glm',
  hf: 'huggingface',
  grok: 'xai',
  'github-models': 'github',
  custom: 'openai-compatible'
};
const SUPPORTED_PROVIDERS = new Set(Object.keys(PROVIDER_CATALOG));
const MAX_TOOL_OUTPUT_CHARS = 48000;
const DEFAULT_PER_TOOL_OUTPUT_LIMITS: Record<string, number> = {
  exec_command: 8000,
  terminal_read: 8000,
  search_files: 6000,
  search_code: 6000,
  fetch_page: 12000
};
const LOCAL_LITE_PER_TOOL_OUTPUT_LIMITS: Record<string, number> = {
  exec_command: 4000,
  terminal_read: 4000,
  search_files: 3000,
  search_code: 3000,
  fetch_page: 6000
};

export class OMAgent extends EventEmitter {
  static ModelService = ModelService;
  options: OMAgentOptions;
  config: OMConfig;
  runtime: HarnessRuntime;
  embeddingService: EmbeddingService;
  eventBus: RunEventBus;
  private _ownsRuntime: boolean;
  private _routerEventUnsub: (() => void) | null;
  memory: OMMemory;
  git: OMGitManager;
  skills: SkillRegistry;
  provider: ProviderLike;
  router: ModelRouter;
  systemOne: OMSystemOne;
  execution: ExecutionBackend;
  history: ChatMessage[];
  answers: Record<string, any>[];
  activityLog: AgentActivityEntry[];
  sessionId: string;
  _watchers: fs.FSWatcher[];
  _watchDebounceTimer: NodeJS.Timeout | null = null;
  _ignoreWatchUntil: number;
  _toolsCache: Map<string, any[]>;
  _loadedDeferredTools: Set<string>;
  _isSelfHealing?: boolean;
  modelService: typeof ModelService;
  mcpManager: MCPManager;
  snapshots: WorkspaceSnapshotManager;
  lastRunId: string | null;
  hooks: AgentHook[];
  _activeAbortController: AbortController | null;
  _steeringQueue: string[];
  confirmCommand: ConfirmCommandHandler | null;
  usageStats: AgentUsageStats;
  lastContextUsage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    historyLength: number;
    model: string;
  } | null;
  audit: OMAuditLedger;

  static normalizeModel(model: string) {
    if (typeof model !== 'string') return model;
    return model;
  }

  static normalizeProvider(name?: string) {
    return canonicalizeProviderName(name) || PROVIDER_ALIASES[(name || '').toLowerCase().trim()] || (name || '').toLowerCase().trim();
  }

  /**
   * One-line helper to ask any model (e.g. `await OM.ask('openai/gpt-4o-mini', 'Explain Promises')`)
   * with automatic init & cleanup and a standardized result.
   */
  static async ask(
    modelSpecOrPrompt: string,
    promptOrOptions?: string | (OMAgentOptions & AgentRunOptions),
    maybeOptions: OMAgentOptions & AgentRunOptions = {}
  ): Promise<AgentRunResult> {
    let agentOpts: OMAgentOptions;
    let prompt: string;
    let runOpts: AgentRunOptions;
    if (typeof promptOrOptions === 'string') {
      const parsed = parseModelSpec(modelSpecOrPrompt);
      agentOpts = { ...maybeOptions, provider: parsed.provider, model: parsed.model };
      prompt = promptOrOptions;
      runOpts = maybeOptions;
    } else {
      agentOpts = promptOrOptions || {};
      prompt = modelSpecOrPrompt;
      runOpts = promptOrOptions || {};
    }
    const agent = new OMAgent(agentOpts);
    await agent.init();
    try {
      return await agent.run(prompt, runOpts);
    } finally {
      await agent.close();
    }
  }

  constructor(optionsOrModel: OMAgentOptions | string = {}, extraOptions: OMAgentOptions = {}) {
    super();
    const options: OMAgentOptions =
      typeof optionsOrModel === 'string'
        ? (() => {
            const parsed = parseModelSpec(optionsOrModel);
            return { ...extraOptions, provider: parsed.provider, model: parsed.model };
          })()
        : { ...optionsOrModel };

    // Allow `{ model: 'anthropic/claude-sonnet-4-5' }` when `provider` is omitted or 'auto'
    // (never override an explicit `provider` like `{ provider: 'openrouter', model: 'openai/gpt-4o-mini' }`).
    if ((!options.provider || options.provider === 'auto') && typeof options.model === 'string' && options.model.trim()) {
      const parsed = parseModelSpec(options.model);
      if (parsed.provider && parsed.provider !== 'auto') {
        options.provider = parsed.provider;
        options.model = parsed.model;
      }
    }

    this.options = options;
    this.config = loadConfig(options);
    this.config.model = OMAgent.normalizeModel(this.config.model);

    const sharedRuntime: HarnessRuntime | null = options.runtime instanceof HarnessRuntime ? options.runtime : null;
    if (sharedRuntime) {
      this.runtime = sharedRuntime;
      this._ownsRuntime = false;
    } else {
      this.runtime = new HarnessRuntime({
        ...options,
        resolvedConfig: this.config,
        embeddingService: options.embeddingService,
        eventBus: options.eventBus
      });
      this._ownsRuntime = true;
    }

    this.embeddingService = this.runtime.embeddingService;
    this.eventBus = this.runtime.eventBus;
    this.memory = this.runtime.memory;
    const sameWorkspace = this.runtime.isSameWorkspace(this.config.workspaceDir);
    this.execution = options.executionBackend
      || (sameWorkspace ? this.runtime.execution : createExecutionBackend(this.config.execution, this.config.workspaceDir));
    this.git = sameWorkspace ? this.runtime.git : new OMGitManager(this.config.workspaceDir, this.execution);
    this.skills = this.runtime.skills;
    this.provider = options.providerInstance || createProvider(this.config);
    this.systemOne = options.systemOneEmbedder
      ? new OMSystemOne(this.config.systemOne, { embedder: options.systemOneEmbedder })
      : this.runtime.systemOne;
    this.router = this.runtime.router;
    this._routerEventUnsub = this.runtime.addRouterEventListener((event: string, payload: any) => {
      this.emit(event, payload);
      this._recordActivity(event, payload);
    });
    this.history = [];
    this.answers = [];
    this.activityLog = [];
    this.sessionId = options.sessionId || this.memory.getNextSessionId();
    this._watchers = [];
    this._ignoreWatchUntil = 0;
    this._toolsCache = new Map();
    this._loadedDeferredTools = new Set();
    this.modelService = ModelService;
    this.mcpManager = this.runtime.mcpManager;
    this.snapshots = sameWorkspace ? this.runtime.snapshots : new WorkspaceSnapshotManager(this.config.workspaceDir, null, this.execution);
    this.lastRunId = null;
    this.hooks = [];
    if (Array.isArray(options.hooks)) this.hooks.push(...options.hooks);
    else if (options.hooks && typeof options.hooks === 'object') this.hooks.push(options.hooks);
    this._activeAbortController = null;
    this._steeringQueue = [];
    this.confirmCommand = options.confirmCommand || null;
    this.usageStats = {
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      calls: 0
    };
    this.lastContextUsage = null;
    this.audit = this.runtime.audit;
  }

  _getTarget(providerName = this.config.provider) {
    return ModelRouter.isLocalProvider(providerName) ? 'local' : 'cloud';
  }

  _invalidateToolsCache() {
    this._toolsCache.clear();
  }

  /**
   * Record structured activity events for live dashboard visibility
   */
  _recordActivity(type: string, data: Record<string, unknown> = {}): AgentActivityEntry {
    const entry = {
      id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      type,
      timestamp: new Date().toISOString(),
      provider: this.config.provider,
      model: this.config.model,
      sessionId: this.sessionId,
      data
    };
    this.activityLog.push(entry);
    if (this.activityLog.length > 200) this.activityLog.shift();
    this.emit('activity', entry);
    this.eventBus?.publish('activity', entry, {
      id: entry.id,
      timestamp: entry.timestamp,
      sessionId: this.sessionId,
      provider: this.config.provider,
      model: this.config.model
    });
    return entry;
  }

  /**
   * Check whether a provider has the required API key configured
   */
  checkProviderCredentials(providerName: string) {
    const pName = OMAgent.normalizeProvider(providerName);
    const info = PROVIDER_CATALOG[pName];
    if (!info || info.isLocal || !info.envVar || pName === 'openai-compatible') {
      return { ok: true };
    }
    const keys = resolveProviderApiKeys(pName, this.config);
    if (keys.length === 0) {
      return { ok: false, envVar: info.envVar, label: info.displayName };
    }
    return { ok: true };
  }

  /**
   * One-line model/provider switcher accepting either `"provider/model"` (e.g. `agent.useModel('mistral/mistral-small-latest')`)
   * or a bare model ID (`agent.useModel('claude-sonnet-4-5')`). Returns `this` for chaining.
   */
  useModel(modelSpec: string, persist = false): this {
    const parsed = parseModelSpec(modelSpec, this.config.provider);
    this.setProvider(parsed.provider, parsed.model, persist);
    return this;
  }

  /**
   * Switch the active LLM provider and/or model dynamically at runtime and persist it
   */
  setProvider(providerName: string, modelOverride?: string, persist = true) {
    let rawProvider = providerName;
    let resolvedModelOverride = modelOverride;
    if (!modelOverride && (providerName.includes('/') || /^hf:/i.test(providerName))) {
      const parsed = parseModelSpec(providerName);
      rawProvider = parsed.provider;
      resolvedModelOverride = parsed.model;
    }

    const pName = OMAgent.normalizeProvider(rawProvider);
    if (!SUPPORTED_PROVIDERS.has(pName)) {
      const suggestion = suggestClosestProvider(rawProvider);
      const supported = Object.keys(PROVIDER_CATALOG).filter((k) => k !== 'mock').join(', ');
      throw new Error(
        `Unknown provider '${providerName}'.${suggestion ? ` Did you mean '${suggestion}'?` : ''} Supported providers: ${supported}.`
      );
    }

    const credCheck = this.checkProviderCredentials(pName);
    if (!credCheck.ok) {
      throw new Error(
        formatProviderError({
          provider: pName,
          model: resolvedModelOverride,
          apiKeyEnv: credCheck.envVar,
          code: 'MISSING_API_KEY'
        })
      );
    }

    const catalogDefault = PROVIDER_CATALOG[pName]?.defaultModel;
    const configuredModel =
      (pName === 'ollama' ? process.env.OLLAMA_MODEL : undefined) ||
      (pName === 'lmstudio' ? process.env.LMSTUDIO_MODEL : undefined) ||
      (pName === 'vllm' ? process.env.VLLM_MODEL : undefined) ||
      this.config.providers?.[pName]?.model ||
      catalogDefault;

    this.config.provider = pName;
    this.config.model = OMAgent.normalizeModel(resolvedModelOverride || configuredModel || this.config.model);
    // Clear any sticky session pin so an explicit mid-session model switch is strictly honored
    this.router?.clearSessionPin?.(this.sessionId);
    this.provider = createProvider({
      ...this.config,
      provider: pName,
      model: this.config.model,
      providers: {
        ...this.config.providers,
        [pName]: {
          ...this.config.providers?.[pName],
          model: this.config.model
        }
      }
    });
    if (persist) {
      this._ignoreWatchUntil = Date.now() + 1000;
      persistActiveProvider(this.config.provider, this.config.model, this.config.rootDir);
    }
    this._emitConfigUpdate();
    return this;
  }

  /**
   * List available models using ModelService
   */
  async listModels(providerName?: string, options: Record<string, unknown> = {}): Promise<ModelInfo[]> {
    const pName = OMAgent.normalizeProvider(providerName || this.config.provider || 'gemini');
    return ModelService.listModels({
      provider: pName,
      config: this.config,
      ...options
    });
  }

  async ListModels(providerName?: string, options: Record<string, unknown> = {}): Promise<ModelInfo[]> {
    return this.listModels(providerName, options);
  }

  _emitConfigUpdate() {
    this._invalidateToolsCache();
    const skillList = this.skills.list();
    this.emit('config_updated', {
      provider: this.config.provider,
      model: this.config.model,
      skillsCount: skillList.length,
      skills: skillList,
      memoryDir: this.config.memoryDir
    });
  }

  /**
   * Start real-time filesystem watchers on .env, om.config.json, and skills/ directory
   */
  startWatching() {
    this.stopWatching();

    const triggerReload = (source: string) => {
      if (source === 'config' && Date.now() < this._ignoreWatchUntil) return;
      if (this._watchDebounceTimer) clearTimeout(this._watchDebounceTimer);
      this._watchDebounceTimer = setTimeout(async () => {
        this._watchDebounceTimer = null;
        if (this._watchers.length === 0) return;
        try {
          const prevSkillsCount = this.skills.list().length;
          if (source === 'skills') {
            if (this.config.skillsDir) await this.skills.loadFromDirectory(this.config.skillsDir);
            if (this.skills.list().length !== prevSkillsCount) this._emitConfigUpdate();
          } else {
            const freshConfig = loadConfig({ ...this.options, reloadEnv: true });
            const providerChanged = freshConfig.provider !== this.config.provider || freshConfig.model !== this.config.model;
            this.config = freshConfig;
            if (providerChanged && !this.options.providerInstance) {
              this.provider = createProvider(this.config);
            }
            if (this.config.skillsDir) await this.skills.loadFromDirectory(this.config.skillsDir);
            if (providerChanged || this.skills.list().length !== prevSkillsCount) {
              this._emitConfigUpdate();
            }
          }
        } catch (err: any) {
          log.warn(`Hot-reload watcher error (${source}): ${err.message}`);
        }
      }, 150);
      this._watchDebounceTimer.unref?.();
    };

    for (const file of [path.join(this.config.rootDir, '.env'), path.join(this.config.rootDir, 'om.config.json')]) {
      if (fs.existsSync(file)) {
        try {
          const w = fs.watch(file, () => triggerReload('config'));
          w.unref?.();
          this._watchers.push(w);
        } catch (err: any) {
          log.debug(`Could not watch config file ${file}: ${err.message}`);
        }
      }
    }

    if (this.config.skillsDir && fs.existsSync(this.config.skillsDir)) {
      try {
        const w = fs.watch(this.config.skillsDir, { recursive: true }, () => triggerReload('skills'));
        w.unref?.();
        this._watchers.push(w);
      } catch (err: any) {
        log.debug(`Could not watch skillsDir: ${err.message}`);
      }
    }

    return this;
  }

  stopWatching() {
    if (this._watchDebounceTimer) {
      clearTimeout(this._watchDebounceTimer);
      this._watchDebounceTimer = null;
    }
    for (const w of this._watchers) {
      try {
        w.close();
      } catch (err: any) {
        log.debug(`Error closing watcher: ${err.message}`);
      }
    }
    this._watchers = [];
  }

  /**
   * Initialize agent environment, dynamic skill plugins, and configured MCP servers
   */
  async init() {
    await this.runtime.init();
    this._invalidateToolsCache();
    return this;
  }

  async close() {
    this.stopWatching();
    this._routerEventUnsub?.();
    this._routerEventUnsub = null;
    if (this._ownsRuntime) {
      await this.runtime.close();
    }
  }

  /**
   * Register a custom skill dynamically
   */
  registerSkill(skill: SkillDefinition) {
    this.skills.register(skill, 'custom');
    this._emitConfigUpdate();
    return this;
  }

  /**
   * Reset the conversation context and start a new sequential session
   */
  reset() {
    this.history = [];
    this.answers = [];
    this.lastContextUsage = null;
    this.sessionId = this.memory.getNextSessionId();
    return this;
  }

  /**
   * Clear the active session history keeping the current sessionId
   */
  clearCurrentSession() {
    this.history = [];
    this.answers = [];
    this.lastContextUsage = null;
    this.memory.saveSession(this.sessionId, {
      sessionId: this.sessionId,
      timestamp: new Date().toISOString(),
      provider: this.config.provider,
      model: this.config.model,
      target: this._getTarget(),
      answers: [],
      history: [],
      steps: []
    });
    this._emitConfigUpdate();
    return { success: true, sessionId: this.sessionId, message: 'Page cleared.' };
  }

  /**
   * Delete all saved sessions and reset session counter back to 1
   */
  resetSessionCounter() {
    this.memory.clearAllSessions();
    this.history = [];
    this.answers = [];
    this.lastContextUsage = null;
    this.sessionId = 'session_1';
    this._emitConfigUpdate();
    return {
      success: true,
      sessionId: 'session_1',
      message: 'All sessions deleted and counter reset to 1'
    };
  }

  /**
   * Resume an existing conversation session from saved logs
   */
  resumeSession(sessionId: string) {
    const data = this.memory.loadSession(sessionId);
    if (!data) throw new Error(`Session ${sessionId} not found`);
    this.sessionId = sessionId;
    this.history = data.history || [];
    this.answers = data.answers || [];
    this.lastContextUsage = null;
    return data;
  }

  /**
   * Build high-relevance semantic memory recall for the active query
   */
  _buildRecallContext(query: string, topK = 4) {
    return buildRecallContext(this, query, topK);
  }

  /**
   * Build the complete dynamic system prompt with memory, semantic recall, and environment context
   */
  buildSystemPrompt(options = {}) {
    return buildAgentSystemPrompt(this, options);
  }

  /**
   * Build cache-friendly static system prompt + separate dynamic context block
   */
  buildPromptParts(options = {}) {
    return buildAgentPromptParts(this, options);
  }

  /**
   * Format registered skills for the active or specified provider (cached per provider type)
   * Sorted deterministically by tool name so KV prompt-cache prefixes never drift.
   */
  getFormattedTools(providerOverride?: string): any[] {
    const pName = OMAgent.normalizeProvider(providerOverride || this.provider.name || '');
    const formatKey = pName === 'anthropic' ? 'anthropic' : pName === 'gemini' ? 'gemini' : 'openai';
    const useLiteProfile = isLocalLiteProfileActive(this.config, pName);
    const cacheKey = `${formatKey}:${useLiteProfile ? 'lite' : 'full'}`;
    if (this._toolsCache.has(cacheKey)) {
      return this._toolsCache.get(cacheKey) || [];
    }
    let formatted;
    if (formatKey === 'anthropic') formatted = this.skills.toAnthropicTools();
    else if (formatKey === 'gemini') formatted = this.skills.toGeminiTools();
    else formatted = this.skills.toOpenAITools();
    if (Array.isArray(formatted)) {
      const deferMcp = (this.config as Record<string, any>).deferMcpTools !== false;
      const deferredPatterns: string[] = Array.isArray((this.config as Record<string, any>).deferredToolPatterns)
        ? (this.config as Record<string, any>).deferredToolPatterns
        : [];
      const extraLocalCore: string[] = Array.isArray((this.config as Record<string, any>).localCoreTools)
        ? (this.config as Record<string, any>).localCoreTools
        : [];
      if (useLiteProfile) {
        formatted = formatted.filter((t: any) => {
          const name = String(t?.name || t?.function?.name || '');
          if (this._loadedDeferredTools?.has(name)) return true;
          if (LOCAL_LITE_CORE_TOOLS.has(name)) return true;
          if (extraLocalCore.includes(name)) return true;
          return false;
        });
      }
      if (deferMcp || deferredPatterns.length > 0) {
        formatted = formatted.filter((t: any) => {
          const name = String(t?.name || t?.function?.name || '');
          if (this._loadedDeferredTools?.has(name)) return true;
          if (name === 'search_tools' || name === 'load_tool') return true;
          if (deferMcp && (name.startsWith('mcp__') || name.startsWith('mcp_'))) return false;
          if (deferredPatterns.some((pat) => name.includes(pat))) return false;
          return true;
        });
      }
      formatted = [...formatted].sort((a: any, b: any) => {
        const na = String(a?.name || a?.function?.name || '');
        const nb = String(b?.name || b?.function?.name || '');
        return na.localeCompare(nb);
      });
    }
    this._toolsCache.set(cacheKey, formatted);
    return formatted;
  }

  _offloadLargeOutput(fullText: string, meta?: { toolName?: string; runId?: string }): string | null {
    if ((this.config as Record<string, any>).offloadLargeOutputs === false) return null;
    try {
      const baseDir =
        (this.config as Record<string, any>).offloadCacheDir ||
        path.join(this.config.workspaceDir || process.cwd(), 'offload_cache');
      fs.mkdirSync(baseDir, { recursive: true });
      const safeTool = String(meta?.toolName || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeRun = String(meta?.runId || this.lastRunId || 'run').replace(/[^a-zA-Z0-9_-]/g, '_');
      const hash = crypto.createHash('sha1').update(fullText).digest('hex').slice(0, 8);
      const filePath = path.join(baseDir, `${safeRun}_${safeTool}_${hash}.log`);
      fs.writeFileSync(filePath, fullText, 'utf8');
      return filePath;
    } catch {
      return null;
    }
  }

  _headTailWithErrors(text: string, keepLen: number, offloadedPath: string | null): string {
    const headLen = Math.max(128, Math.floor(keepLen * 0.55));
    const tailLen = Math.max(128, Math.floor(keepLen * 0.30));
    const middle = text.slice(headLen, Math.max(headLen, text.length - tailLen));
    const errorLines: string[] = [];
    if (middle.length > 0) {
      for (const line of middle.split('\n')) {
        if (/(?:error|fail(?:ed|ure)?|exception|traceback|assertionerror|syntaxerror|typeerror)/i.test(line)) {
          errorLines.push(line.trim().slice(0, 200));
          if (errorLines.length >= 6) break;
        }
      }
    }
    const removed = Math.max(0, text.length - (headLen + tailLen));
    const errBlock = errorLines.length > 0
      ? `\n[Extracted middle error lines]:\n${errorLines.join('\n')}`
      : '';
    const offloadNote = offloadedPath
      ? ` Full output saved to ${offloadedPath} (inspect via read_file).`
      : '';
    return `${text.slice(0, headLen)}\n...[truncated ${removed} chars for token efficiency.${offloadNote}]${errBlock}\n${text.slice(text.length - tailLen)}`;
  }

  _compactToolOutput(rawOutput: any, meta?: { toolName?: string; runId?: string; toolArgs?: Record<string, any> }) {
    const globalLimit = Number((this.config as Record<string, any>).maxToolOutputChars) || MAX_TOOL_OUTPUT_CHARS;
    const customToolLimits = ((this.config as Record<string, any>).toolOutputLimits || {}) as Record<string, number>;
    const perToolLimit = meta?.toolName
      ? (customToolLimits[meta.toolName] ?? (isLocalLiteProfileActive(this.config, this.provider?.name) ? LOCAL_LITE_PER_TOOL_OUTPUT_LIMITS[meta.toolName] : undefined) ?? DEFAULT_PER_TOOL_OUTPUT_LIMITS[meta.toolName])
      : undefined;
    const limit = typeof perToolLimit === 'number' && perToolLimit > 0
      ? Math.min(globalLimit, perToolLimit)
      : globalLimit;

    // Lossless-first, command-aware pre-compression (ANSI strip, test/build noise filter,
    // repeated-line collapse, and tabular JSON array compaction). Never mutates read_file/patch_file.
    const compressionCfg = (this.config as Record<string, any>).toolCompression;
    const compRes = compressToolOutput(rawOutput, meta, compressionCfg);
    const compressed = compRes.output;

    if (typeof compressed === 'string') {
      const rawLen = typeof rawOutput === 'string' ? rawOutput.length : compressed.length;
      if (compressed.length <= limit) {
        if (rawLen > limit && compRes.savedChars > 0) {
          const offloadedPath = this._offloadLargeOutput(typeof rawOutput === 'string' ? rawOutput : compressed, meta);
          if (offloadedPath) {
            return `${compressed}\n[Compressed from ${rawLen} chars; full output saved to ${offloadedPath}]`;
          }
        }
        return compressed;
      }
      const offloadedPath = this._offloadLargeOutput(typeof rawOutput === 'string' ? rawOutput : compressed, meta);
      return this._headTailWithErrors(compressed, limit, offloadedPath);
    }

    const str = JSON.stringify(compressed);
    const rawStr = compressed === rawOutput ? str : JSON.stringify(rawOutput);
    if (str.length <= limit) {
      // If the raw payload exceeded `limit` before compression, still preserve the full raw
      // output in offload_cache and annotate the compressed object so nothing is ever lost.
      if (rawStr.length > limit && compRes.savedChars > 0 && compressed && typeof compressed === 'object' && !Array.isArray(compressed)) {
        const offloadedPath = this._offloadLargeOutput(rawStr, meta);
        return JSON.stringify({
          ...compressed,
          outputTruncated: true,
          outputCompressed: true,
          ...(offloadedPath ? { offloadedPath } : {})
        });
      }
      return str;
    }

    const offloadedPath = this._offloadLargeOutput(rawStr, meta);

    // Preserve valid JSON by truncating large string fields inside object results
    if (compressed && typeof compressed === 'object' && !Array.isArray(compressed)) {
      const cloned: Record<string, any> = {
        ...compressed,
        outputTruncated: true,
        ...(offloadedPath ? { offloadedPath } : {})
      };
      const largeStringFields = ['content', 'stdout', 'stderr', 'output', 'text', 'body', 'diff'];
      let excess = str.length - limit + 384; // leave room for truncation notice + metadata

      for (const field of largeStringFields) {
        if (excess <= 0) break;
        if (typeof cloned[field] === 'string' && cloned[field].length > 512) {
          const curLen = cloned[field].length;
          const keepLen = Math.max(256, curLen - excess);
          const removed = curLen - keepLen;
          if (removed > 0) {
            cloned[field] = this._headTailWithErrors(cloned[field], keepLen, offloadedPath);
            excess -= removed;
          }
        }
      }

      const compacted = JSON.stringify(cloned);
      if (compacted.length <= limit) return compacted;

      // Secondary pass: truncate any remaining oversized string properties
      for (const [k, v] of Object.entries(cloned)) {
        if (k === 'offloadedPath') continue;
        if (typeof v === 'string' && v.length > 2000) {
          cloned[k] = `${v.slice(0, 1500)}...[truncated ${v.length - 1500} chars]`;
        }
      }
      const secondPass = JSON.stringify(cloned);
      if (secondPass.length <= limit) return secondPass;
    }

    return JSON.stringify({
      success: compressed?.success !== false,
      outputTruncated: true,
      ...(offloadedPath ? { offloadedPath } : {}),
      preview: `${str.slice(0, Math.max(512, limit - 250))}...[truncated ${str.length - Math.max(512, limit - 250)} chars for token efficiency]`
    });
  }

  _conciseOutput(text: any) {
    if (typeof text !== 'string') return '';
    return text.replace(/\n{3,}/g, '\n\n').trim();
  }

  _handleSlashControl(trimmedPrompt: string) {
    return handleSlashControl(this, trimmedPrompt);
  }

  _accumulateUsage(usage: TokenUsage | Record<string, unknown> | undefined) {
    if (!usage || typeof usage !== 'object') return;
    const u = usage as Record<string, any>;
    const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount ?? u.promptTokens ?? 0) || 0;
    const completion = Number(u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount ?? u.completionTokens ?? 0) || 0;
    const total = Number(u.total_tokens ?? u.totalTokenCount ?? u.totalTokens ?? (prompt + completion)) || (prompt + completion);
    const cached = Number(
      u.cachedTokens ??
      u.cached_tokens ??
      u.cache_read_input_tokens ??
      u.cachedContentTokenCount ??
      u.prompt_tokens_details?.cached_tokens ??
      u.input_tokens_details?.cached_tokens ??
      0
    ) || 0;
    const cacheCreation = Number(
      u.cacheCreationTokens ??
      u.cache_creation_input_tokens ??
      0
    ) || 0;
    this.usageStats.promptTokens += prompt;
    this.usageStats.completionTokens += completion;
    this.usageStats.totalTokens += total;
    this.usageStats.calls += 1;
    if (prompt > 0) {
      this.lastContextUsage = {
        promptTokens: prompt,
        completionTokens: completion,
        totalTokens: total,
        historyLength: this.history.length,
        model: this.config.model
      };
    }
    return {
      promptTokens: prompt,
      completionTokens: completion,
      totalTokens: total,
      cachedTokens: cached,
      cacheCreationTokens: cacheCreation
    };
  }

  /**
   * Compute accurate current context window occupancy using the latest provider-reported
   * token usage when aligned with active history, falling back to the built-in BPE tokenizer
   * over system prompt, tool schemas, and conversation history.
   */
  getContextUsage() {
    const model = this.config.model || '';
    const provider = this.config.provider || '';
    const configuredLimit =
      Number(this.config.contextLength || 0) ||
      Number(this.config.providers?.[provider]?.contextLength || 0) ||
      Number(this.config.routing?.contextLimitTokens || 0) ||
      undefined;
    const contextLimit = getModelContextLimit(provider, model, configuredLimit);

    const history = Array.isArray(this.history) ? this.history : [];
    const { estimatedTokens: historyTokens } = estimateMessagesTokens(history, '', model);

    let systemTokens = 0;
    let toolsTokens = 0;
    try {
      const sysPrompt = this.buildSystemPrompt();
      systemTokens = sysPrompt ? countTokens(sysPrompt, model) + 4 : 0;
    } catch (_) {
      systemTokens = 0;
    }
    try {
      const formattedTools = this.getFormattedTools();
      toolsTokens = Array.isArray(formattedTools) && formattedTools.length > 0
        ? countTokens(formattedTools, model)
        : 0;
    } catch (_) {
      toolsTokens = 0;
    }

    const overheadTokens = systemTokens + toolsTokens;

    if (history.length === 0) {
      return {
        usedTokens: 0,
        contextLimit,
        historyTokens: 0,
        systemTokens,
        toolsTokens,
        overheadTokens,
        lastPromptTokens: 0,
        lastCompletionTokens: 0,
        sessionTotalTokens: this.usageStats.totalTokens,
        messageCount: 0,
        source: 'idle' as const
      };
    }

    const last = this.lastContextUsage;
    const providerAligned =
      Boolean(last) &&
      (last?.promptTokens || 0) > 0 &&
      last?.model === model &&
      Math.abs(history.length - (last?.historyLength ?? -99)) <= 2;

    if (providerAligned && last) {
      const usedTokens = last.promptTokens + last.completionTokens;
      return {
        usedTokens,
        contextLimit,
        historyTokens,
        systemTokens,
        toolsTokens,
        overheadTokens,
        lastPromptTokens: last.promptTokens,
        lastCompletionTokens: last.completionTokens,
        sessionTotalTokens: this.usageStats.totalTokens,
        messageCount: history.length,
        source: 'provider' as const
      };
    }

    return {
      usedTokens: historyTokens + overheadTokens,
      contextLimit,
      historyTokens,
      systemTokens,
      toolsTokens,
      overheadTokens,
      lastPromptTokens: last?.promptTokens || 0,
      lastCompletionTokens: last?.completionTokens || 0,
      sessionTotalTokens: this.usageStats.totalTokens,
      messageCount: history.length,
      source: 'bpe' as const
    };
  }

  use(hookOrModelSpec: AgentHook | string, persist = false): this {
    if (typeof hookOrModelSpec === 'string') {
      return this.useModel(hookOrModelSpec, persist);
    }
    if (hookOrModelSpec && typeof hookOrModelSpec === 'object') {
      this.hooks.push(hookOrModelSpec);
    }
    return this;
  }

  async _runHooks(hookName: string, payload: Record<string, unknown>) {
    let current: Record<string, unknown> = payload;
    for (const h of this.hooks) {
      const fn = h?.[hookName];
      if (typeof fn === 'function') {
        const res = await (fn as (ctx: Record<string, unknown>, agent: OMAgent) => Promise<unknown> | unknown)(current, this);
        if (res && typeof res === 'object') {
          current = { ...current, ...(res as Record<string, unknown>) };
        }
      }
    }
    return current;
  }

  abort(reason = 'Aborted by user') {
    if (this._activeAbortController && !this._activeAbortController.signal.aborted) {
      this._activeAbortController.abort(new Error(reason));
      return true;
    }
    return false;
  }

  steer(instruction: string) {
    if (typeof instruction === 'string' && instruction.trim()) {
      this._steeringQueue.push(instruction.trim());
      return true;
    }
    return false;
  }

  _compactHistoryIfNeeded() {
    compactHistoryIfNeeded(this);
  }

  /**
   * Execute a single user prompt through the autonomous ReAct loop
   * @param {string} prompt - User request or instruction
   * @param {Record<string, any>} [options] - Per-call options
   * @returns {Promise<{ content: string, answer?: string, provider?: string, model?: string, target?: string, usage?: Record<string, number>, steps: Array<any>, totalSteps?: number, sessionId?: string, runId?: string, aborted?: boolean, fallbackUsed?: boolean, fallbackEvents?: Array<any>, answers?: Array<any>, success: boolean }>}
   */
  async run(prompt: string, options: AgentRunOptions = {}): Promise<AgentRunResult> {
    return executeAgentRun(this, prompt, options) as Promise<AgentRunResult>;
  }
}
