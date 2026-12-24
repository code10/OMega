import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OMAgentOptions, OMConfig } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
export const PACKAGE_ROOT_DIR: string = ROOT_DIR;

/**
 * Canonical global user config path (`~/.omega/config.json`, overridable via `OM_CONFIG_PATH`).
 * External launchers (e.g. `ollama launch`, `ori`, IDE plugins) can write provider/model settings here.
 */
export function getGlobalConfigPath(): string {
  if (process.env.OM_CONFIG_PATH && process.env.OM_CONFIG_PATH.trim()) {
    return path.resolve(process.env.OM_CONFIG_PATH.trim());
  }
  return path.join(os.homedir(), '.omega', 'config.json');
}

function parsePositiveInt(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function readJsonConfig(filePath: string, label: string): Record<string, any> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err: any) {
    console.warn(`[OM Config] Warning: Could not parse ${label} (${filePath}): ${err.message}`);
    return null;
  }
}

function mergeProviderMaps(
  base?: Record<string, any>,
  overlay?: Record<string, any>
): Record<string, any> | undefined {
  if (!base && !overlay) return undefined;
  const merged: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(overlay || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && merged[k] && typeof merged[k] === 'object') {
      merged[k] = { ...merged[k], ...v };
    } else {
      merged[k] = v;
    }
  }
  return merged;
}

function mergeConfigLayers(base: Record<string, any>, overlay: Record<string, any>): Record<string, any> {
  const merged: Record<string, any> = { ...base, ...overlay };
  const providers = mergeProviderMaps(base.providers, overlay.providers);
  if (providers) merged.providers = providers;
  if (base.routing || overlay.routing) merged.routing = { ...base.routing, ...overlay.routing };
  if (base.security || overlay.security) merged.security = { ...base.security, ...overlay.security };
  if (base.gateway || overlay.gateway) merged.gateway = { ...base.gateway, ...overlay.gateway };
  if (base.systemOne || overlay.systemOne) merged.systemOne = { ...base.systemOne, ...overlay.systemOne };
  if (base.embedding || overlay.embedding) merged.embedding = { ...base.embedding, ...overlay.embedding };
  return merged;
}

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(ROOT_DIR, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch (_) {}
  return '0.0.0';
}

export const PACKAGE_VERSION: string = readPackageVersion();

/**
 * Lightweight .env parser (zero external dependencies)
 * @param {string} [customPath] - Optional path to .env file
 * @param {boolean} [override=false] - Whether to overwrite existing process.env keys
 */
export function loadEnv(customPath?: string, override = false) {
  if (!customPath && process.env.OM_HERMETIC_TEST === '1') return;
  const envPath = customPath || path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;

  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (override || !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

/**
 * Load and merge config deterministically across layers (lowest -> highest precedence):
 *   1. Package defaults (`<ROOT_DIR>/om.config.json`)
 *   2. Global user config (`~/.omega/config.json` or `OM_CONFIG_PATH`)
 *   3. Project-local config (`<cwd>/om.config.json`)
 *   4. Explicit config file (`overrides.configPath`)
 *   5. Environment variables (`OM_PROVIDER`, `OM_MODEL`, `OM_BASE_URL`, `OM_API_KEY`, `OM_CONTEXT_LENGTH`, ...)
 *   6. CLI flags / programmatic `overrides`
 */
export function loadConfig(overrides: OMAgentOptions = {}): OMConfig {
  const envFilePath = overrides.rootDir
    ? path.join(path.resolve(overrides.rootDir), '.env')
    : undefined;
  loadEnv(envFilePath, Boolean(overrides.reloadEnv));

  const isHermeticTest = process.env.OM_HERMETIC_TEST === '1';
  const cwdConfigPath = path.join(process.cwd(), 'om.config.json');
  const rootConfigPath =
    isHermeticTest && process.env.OM_ROOT_DEFAULTS_PATH
      ? path.resolve(process.env.OM_ROOT_DEFAULTS_PATH)
      : path.join(ROOT_DIR, 'om.config.json');
  const explicitRootConfigPath = overrides.rootDir ? path.join(path.resolve(overrides.rootDir), 'om.config.json') : null;
  const explicitConfigPath = overrides.configPath ? path.resolve(overrides.configPath) : null;
  const envConfigPath = process.env.OM_CONFIG_PATH ? path.resolve(process.env.OM_CONFIG_PATH) : null;
  const globalConfigPath = getGlobalConfigPath();

  let fileConfig: Record<string, any> = {};
  let activeConfigPath = path.join(ROOT_DIR, 'om.config.json');

  if (explicitRootConfigPath) {
    // Isolated rootDir mode (used by tests & multi-workspace callers)
    const parsed = readJsonConfig(explicitRootConfigPath, 'om.config.json');
    if (parsed) fileConfig = parsed;
    activeConfigPath = explicitRootConfigPath;
    if (explicitConfigPath) {
      const explicitParsed = readJsonConfig(explicitConfigPath, path.basename(explicitConfigPath));
      if (explicitParsed) fileConfig = mergeConfigLayers(fileConfig, explicitParsed);
      activeConfigPath = explicitConfigPath;
    } else if (envConfigPath) {
      const envParsed = readJsonConfig(envConfigPath, path.basename(envConfigPath));
      if (envParsed) fileConfig = mergeConfigLayers(fileConfig, envParsed);
      activeConfigPath = envConfigPath;
    }
  } else {
    // Layer 1: Package defaults
    const rootParsed = readJsonConfig(rootConfigPath, 'om.config.json');
    if (rootParsed) fileConfig = mergeConfigLayers(fileConfig, rootParsed);

    // Layer 2: Global user config (~/.omega/config.json or OM_CONFIG_PATH)
    if (path.resolve(globalConfigPath) !== path.resolve(rootConfigPath)) {
      const globalParsed = readJsonConfig(globalConfigPath, path.basename(globalConfigPath));
      if (globalParsed) {
        fileConfig = mergeConfigLayers(fileConfig, globalParsed);
        activeConfigPath = globalConfigPath;
      }
    }

    // Layer 3: Project-local om.config.json (if distinct from root defaults and not running hermetic tests)
    if (!isHermeticTest) {
      if (path.resolve(cwdConfigPath) !== path.resolve(rootConfigPath) && fs.existsSync(cwdConfigPath)) {
        const cwdParsed = readJsonConfig(cwdConfigPath, 'om.config.json');
        if (cwdParsed) {
          fileConfig = mergeConfigLayers(fileConfig, cwdParsed);
          activeConfigPath = cwdConfigPath;
        }
      } else if (fs.existsSync(cwdConfigPath)) {
        activeConfigPath = cwdConfigPath;
      }
    }

    // Layer 4: Explicit --config <path>
    if (explicitConfigPath) {
      const explicitParsed = readJsonConfig(explicitConfigPath, path.basename(explicitConfigPath));
      if (explicitParsed) {
        fileConfig = mergeConfigLayers(fileConfig, explicitParsed);
        activeConfigPath = explicitConfigPath;
      }
    }
  }

  const configBaseDir = path.dirname(
    explicitRootConfigPath || (!isHermeticTest && fs.existsSync(cwdConfigPath) ? cwdConfigPath : path.join(ROOT_DIR, 'om.config.json'))
  );

  // Resolve directory paths relative to active workspace/config directory
  const resolvePath = (p: string) => (path.isAbsolute(p) ? p : path.resolve(configBaseDir, p));

  let provider = (overrides.provider || process.env.OM_PROVIDER || fileConfig.provider || 'auto').toLowerCase();
  const providerAliases: Record<string, string> = {
    moonshot: 'kimi',
    dashscope: 'qwen',
    zhipu: 'glm',
    hf: 'huggingface',
    custom: 'openai-compatible'
  };
  if (providerAliases[provider]) {
    provider = providerAliases[provider];
  }

  // Auto-detect real LLM provider only when set to 'auto'
  if (provider === 'auto') {
    if (process.env.GEMINI_API_KEY) {
      provider = 'gemini';
    } else if (process.env.OPENAI_API_KEY) {
      provider = 'openai';
    } else if (process.env.ANTHROPIC_API_KEY) {
      provider = 'anthropic';
    } else if (process.env.OPENROUTER_API_KEY) {
      provider = 'openrouter';
    } else if (process.env.DEEPSEEK_API_KEY) {
      provider = 'deepseek';
    } else if (process.env.KIMI_API_KEY || process.env.MOONSHOT_API_KEY) {
      provider = 'kimi';
    } else if (process.env.QWEN_API_KEY || process.env.DASHSCOPE_API_KEY) {
      provider = 'qwen';
    } else if (process.env.GLM_API_KEY || process.env.ZHIPU_API_KEY) {
      provider = 'glm';
    } else if (process.env.HF_TOKEN || process.env.HUGGINGFACE_API_KEY || process.env.HUGGINGFACEHUB_API_TOKEN) {
      provider = 'huggingface';
    } else if (process.env.OLLAMA_HOST || process.env.OLLAMA_BASE_URL || process.env.OLLAMA_API_KEY) {
      provider = 'ollama';
    } else if (process.env.OM_BASE_URL) {
      provider = 'openai-compatible';
    } else {
      throw new Error(
        '[OM Config] No model provider configured: provider is "auto" and no API key was found ' +
        '(GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, KIMI_API_KEY, QWEN_API_KEY, GLM_API_KEY, HF_TOKEN, OLLAMA_HOST). ' +
        'Set an API key, set provider to "ollama", "local", "lmstudio", "vllm", or "openai-compatible", or explicitly choose provider "mock" for testing.'
      );
    }
  }

  const defaultModels: Record<string, string> = {
    gemini: fileConfig.providers?.gemini?.model || 'gemini-3-flash-preview',
    openai: fileConfig.providers?.openai?.model || 'gpt-4o',
    anthropic: fileConfig.providers?.anthropic?.model || 'claude-3-5-sonnet-20241022',
    openrouter: process.env.OPENROUTER_MODEL || fileConfig.providers?.openrouter?.model || 'openai/gpt-4o-mini',
    deepseek: fileConfig.providers?.deepseek?.model || 'deepseek-chat',
    kimi: fileConfig.providers?.kimi?.model || 'kimi-k2-0711-preview',
    qwen: fileConfig.providers?.qwen?.model || 'qwen-plus',
    glm: fileConfig.providers?.glm?.model || 'glm-4.5-flash',
    huggingface: fileConfig.providers?.huggingface?.model || 'google/gemma-3-4b-it',
    ollama: process.env.OLLAMA_MODEL || fileConfig.providers?.ollama?.model || 'qwen3:8b',
    'openai-compatible': fileConfig.providers?.['openai-compatible']?.model || 'default',
    local: fileConfig.providers?.local?.model || 'auto',
    vllm: process.env.VLLM_MODEL || fileConfig.providers?.vllm?.model || 'default',
    lmstudio: process.env.LMSTUDIO_MODEL || fileConfig.providers?.lmstudio?.model || 'local-model',
    mock: fileConfig.providers?.mock?.model || 'mock-turbo'
  };

  const envModel = process.env.OM_MODEL && process.env.OM_MODEL.toLowerCase() !== 'auto'
    ? process.env.OM_MODEL
    : undefined;
  // When the user explicitly switched provider via override or env (different from fileConfig.provider),
  // avoid leaking fileConfig's default model for a different provider unless model was also explicitly set.
  const providerSwitched =
    Boolean(overrides.provider || process.env.OM_PROVIDER) &&
    fileConfig.provider &&
    provider !== String(fileConfig.provider).toLowerCase();
  const model =
    overrides.model ||
    envModel ||
    (providerSwitched ? defaultModels[provider] : fileConfig.model) ||
    defaultModels[provider] ||
    'default';

  const baseUrl = overrides.baseUrl || process.env.OM_BASE_URL || fileConfig.baseUrl;
  const apiKey = overrides.apiKey || process.env.OM_API_KEY || fileConfig.apiKey;
  const contextLength =
    parsePositiveInt(overrides.contextLength) ||
    parsePositiveInt(process.env.OM_CONTEXT_LENGTH) ||
    (provider === 'ollama' ? parsePositiveInt(process.env.OLLAMA_NUM_CTX) : undefined) ||
    parsePositiveInt(fileConfig.providers?.[provider]?.contextLength) ||
    parsePositiveInt(fileConfig.contextLength);

  const mergedProviders = mergeProviderMaps(fileConfig.providers, overrides.providers);

  const resolvedMemoryDir = resolvePath(
    overrides.memoryDir || process.env.OM_MEMORY_DIR || fileConfig.memoryDir || './memory'
  );
  const resolvedWorkspaceDir = resolvePath(
    overrides.workspaceDir || process.env.OM_WORKSPACE_DIR || fileConfig.workspaceDir || './workspace'
  );

  return {
    ...fileConfig,
    ...overrides,
    ...(mergedProviders ? { providers: mergedProviders } : {}),
    rootDir: overrides.rootDir ? path.resolve(overrides.rootDir) : ROOT_DIR,
    configPath: activeConfigPath,
    provider,
    model,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(contextLength ? { contextLength } : {}),
    memoryDir: resolvedMemoryDir,
    skillsDir: resolvePath(overrides.skillsDir || fileConfig.skillsDir || './skills'),
    workspaceDir: resolvedWorkspaceDir,
    maxSteps: Number(overrides.maxSteps ?? fileConfig.maxSteps ?? 50),
    routing: {
      enabled: true,
      maxRetries: 1,
      autoHandoffOnContextLimit: true,
      fallbackChain: [
        { provider: 'gemini', model: 'gemini-3-flash-preview' },
        { provider: 'gemini', model: 'gemini-3.1-flash-lite' },
        { provider: 'openai', model: 'gpt-4o' },
        { provider: 'anthropic', model: 'claude-3-5-sonnet-20241022' }
      ],
      ...fileConfig.routing,
      ...overrides.routing
    },
    systemOne: {
      device: overrides.systemOne?.device || fileConfig.systemOne?.device || 'auto',
      dtype: overrides.systemOne?.dtype || fileConfig.systemOne?.dtype || 'q8',
      model: overrides.systemOne?.model || fileConfig.systemOne?.model || '',
      complexityRouting: overrides.systemOne?.complexityRouting ?? fileConfig.systemOne?.complexityRouting ?? true,
      riskGating: overrides.systemOne?.riskGating ?? fileConfig.systemOne?.riskGating ?? true,
      riskThreshold: Number(overrides.systemOne?.riskThreshold ?? fileConfig.systemOne?.riskThreshold ?? 0.45),
      toolShortlisting: overrides.systemOne?.toolShortlisting ?? fileConfig.systemOne?.toolShortlisting ?? true,
      toolShortlistK: Number(overrides.systemOne?.toolShortlistK ?? fileConfig.systemOne?.toolShortlistK ?? 20),
      selfHealTriage: overrides.systemOne?.selfHealTriage ?? fileConfig.systemOne?.selfHealTriage ?? true,
      ...fileConfig.systemOne,
      ...overrides.systemOne,
      enabled: (process.env.NODE_TEST_CONTEXT && overrides.systemOne?.enabled === undefined)
        ? false
        : Boolean(overrides.systemOne?.enabled ?? fileConfig.systemOne?.enabled ?? false),
    },
    security: {
      requireConfirmationForShell: true,
      requireConfirmationForTools: [
        'exec_command',
        'http_request',
        'fetch_page',
        'delete_file',
        'desktop_click',
        'desktop_type',
        'desktop_hotkey'
      ],
      allowedCommands: ['git'],
      deniedCommands: ['format C:', 'rm -rf /', 'del /f /s /q C:\\*'],
      commandRules: { allow: [], deny: [] },
      ...fileConfig.security,
      ...overrides.security
    },
    gateway: {
      ...fileConfig.gateway,
      ...overrides.gateway,
      port: Number(process.env.OM_GATEWAY_PORT || overrides.port || overrides.gateway?.port || fileConfig.gateway?.port || 3000),
      host: overrides.host || overrides.gateway?.host || fileConfig.gateway?.host || '127.0.0.1',
      openBrowser: Boolean(overrides.gateway?.openBrowser ?? fileConfig.gateway?.openBrowser ?? false),
    },
    embedding: {
      url: overrides.embedding?.url || process.env.OM_EMBEDDING_URL || fileConfig.embedding?.url || '',
      model: overrides.embedding?.model || process.env.OM_EMBEDDING_MODEL || fileConfig.embedding?.model || 'text-embedding-3-small',
      apiKey: overrides.embedding?.apiKey || process.env.OM_EMBEDDING_API_KEY || fileConfig.embedding?.apiKey || ''
    },
    llmCompaction: overrides.llmCompaction ?? (process.env.OM_LLM_COMPACTION === 'true' || Boolean(fileConfig.llmCompaction)),
    outputStyle: (overrides.outputStyle || process.env.OM_OUTPUT_STYLE || fileConfig.outputStyle || 'default') as any,
    toolCompression: overrides.toolCompression !== undefined ? overrides.toolCompression : fileConfig.toolCompression,
    contextBudget: (fileConfig.contextBudget || overrides.contextBudget)
      ? { ...fileConfig.contextBudget, ...overrides.contextBudget }
      : undefined,
    selfHeal: {
      enabled: false,
      autoCommit: false,
      testCommand: 'npm test',
      maxHealAttempts: 1,
      maxSubagentSteps: 6,
      healOnToolFailure: true,
      healOnUnhandledError: true,
      ...(fileConfig.selfHeal && typeof fileConfig.selfHeal === 'object' ? fileConfig.selfHeal : {}),
      ...(overrides.selfHeal === true
        ? { enabled: true }
        : overrides.selfHeal === false
          ? { enabled: false }
          : overrides.selfHeal && typeof overrides.selfHeal === 'object'
            ? overrides.selfHeal
            : {})
    }
  };
}

function atomicWriteFileSync(targetPath: string, content: string) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw err;
  }
}

/**
 * Persist the active provider and model to om.config.json and .env so it remains active on next launch
 */
export function persistActiveProvider(provider: string, model?: string, rootDir: string = ROOT_DIR) {
  const configPath = path.join(rootDir, 'om.config.json');
  if (fs.existsSync(configPath)) {
    try {
      const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      fileConfig.provider = provider;
      if (model) {
        fileConfig.model = model;
        if (fileConfig.providers && fileConfig.providers[provider]) {
          fileConfig.providers[provider].model = model;
        }
      }
      atomicWriteFileSync(configPath, JSON.stringify(fileConfig, null, 2) + '\n');
    } catch (err: any) {
      console.warn(`[OM Config] Warning: Could not persist om.config.json: ${err.message}`);
    }
  }

  const envPath = path.join(rootDir, '.env');
  if (fs.existsSync(envPath)) {
    try {
      let envContent = fs.readFileSync(envPath, 'utf8');
      if (/^OM_PROVIDER=/m.test(envContent)) {
        envContent = envContent.replace(/^OM_PROVIDER=.*$/m, `OM_PROVIDER=${provider}`);
      } else {
        envContent = `OM_PROVIDER=${provider}\n` + envContent;
      }
      process.env.OM_PROVIDER = provider;

      if (model) {
        if (/^OM_MODEL=/m.test(envContent)) {
          envContent = envContent.replace(/^OM_MODEL=.*$/m, `OM_MODEL=${model}`);
        } else if (/^#\s*OM_MODEL=/m.test(envContent)) {
          envContent = envContent.replace(/^#\s*OM_MODEL=.*$/m, `OM_MODEL=${model}`);
        }
        process.env.OM_MODEL = model;
      }

      atomicWriteFileSync(envPath, envContent);
    } catch (err: any) {
      console.warn(`[OM Config] Warning: Could not persist .env: ${err.message}`);
    }
  }
}

/**
 * Persist a partial runtime config update (e.g. temperature, systemPrompt, provider, model)
 * back to om.config.json when present.
 */
export function saveConfigPatch(
  patch: Partial<Pick<OMConfig, 'provider' | 'model' | 'temperature' | 'effort' | 'maxSteps' | 'systemPrompt' | 'routing' | 'security'>>,
  rootDir: string = ROOT_DIR
): boolean {
  const configPath = path.join(rootDir, 'om.config.json');
  if (!fs.existsSync(configPath)) return false;

  try {
    const fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (patch.provider !== undefined) fileConfig.provider = patch.provider;
    if (patch.model !== undefined) fileConfig.model = patch.model;
    if (patch.temperature !== undefined) fileConfig.temperature = patch.temperature;
    if (patch.effort !== undefined) fileConfig.effort = patch.effort;
    if (patch.maxSteps !== undefined) fileConfig.maxSteps = patch.maxSteps;
    if (patch.systemPrompt !== undefined) fileConfig.systemPrompt = patch.systemPrompt;
    if (patch.routing !== undefined) {
      fileConfig.routing = { ...fileConfig.routing, ...patch.routing };
    }
    if (patch.security !== undefined) {
      fileConfig.security = { ...fileConfig.security, ...patch.security };
    }

    atomicWriteFileSync(configPath, JSON.stringify(fileConfig, null, 2) + '\n');
    return true;
  } catch (err: any) {
    console.warn(`[OM Config] Warning: Could not save config patch to om.config.json: ${err.message}`);
    return false;
  }
}
