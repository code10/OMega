import crypto from 'node:crypto';
import fs from 'node:fs';
import { MockProvider } from './mock.js';
import { EncryptedKeyVault } from '../utils/keyVault.js';
import { OpenAIProvider } from './openai.js';
import { AnthropicProvider } from './anthropic.js';
import { GeminiProvider } from './gemini.js';
import { LocalDirectProvider } from './localDirect.js';
import { OllamaProvider } from './ollama.js';
import { ModelRouter } from './router.js';

interface OpenAICompatSpec {
  canonical: string;
  defaultModel: string;
  defaultBaseUrl: string;
  apiKeyEnvs: string[];
  baseUrlEnvs: string[];
  fallbackApiKey?: string;
  allowEmptyApiKey?: boolean;
  defaultHeaders?: Record<string, string>;
}

const KIMI_SPEC: OpenAICompatSpec = {
  canonical: 'kimi',
  defaultModel: 'kimi-k2-0711-preview',
  defaultBaseUrl: 'https://api.moonshot.ai/v1',
  apiKeyEnvs: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  baseUrlEnvs: ['KIMI_BASE_URL', 'MOONSHOT_BASE_URL']
};

const QWEN_SPEC: OpenAICompatSpec = {
  canonical: 'qwen',
  defaultModel: 'qwen-plus',
  defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
  apiKeyEnvs: ['QWEN_API_KEY', 'DASHSCOPE_API_KEY'],
  baseUrlEnvs: ['QWEN_BASE_URL', 'DASHSCOPE_BASE_URL']
};

const GLM_SPEC: OpenAICompatSpec = {
  canonical: 'glm',
  defaultModel: 'glm-4.5-flash',
  defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  apiKeyEnvs: ['GLM_API_KEY', 'ZHIPU_API_KEY'],
  baseUrlEnvs: ['GLM_BASE_URL', 'ZHIPU_BASE_URL']
};

const HUGGINGFACE_SPEC: OpenAICompatSpec = {
  canonical: 'huggingface',
  defaultModel: 'google/gemma-3-4b-it',
  defaultBaseUrl: 'https://router.huggingface.co/v1',
  apiKeyEnvs: ['HF_TOKEN', 'HUGGINGFACE_API_KEY', 'HUGGINGFACEHUB_API_TOKEN'],
  baseUrlEnvs: ['HF_BASE_URL', 'HUGGINGFACE_BASE_URL']
};

const OPENAI_COMPAT_PROVIDERS: Record<string, OpenAICompatSpec> = {
  deepseek: {
    canonical: 'deepseek',
    defaultModel: 'deepseek-chat',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnvs: ['DEEPSEEK_API_KEY'],
    baseUrlEnvs: ['DEEPSEEK_BASE_URL']
  },
  kimi: KIMI_SPEC,
  moonshot: KIMI_SPEC,
  qwen: QWEN_SPEC,
  dashscope: QWEN_SPEC,
  glm: GLM_SPEC,
  zhipu: GLM_SPEC,
  huggingface: HUGGINGFACE_SPEC,
  hf: HUGGINGFACE_SPEC,
  lmstudio: {
    canonical: 'lmstudio',
    defaultModel: 'local-model',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    apiKeyEnvs: ['LMSTUDIO_API_KEY'],
    baseUrlEnvs: ['LMSTUDIO_BASE_URL'],
    fallbackApiKey: 'lm-studio'
  },
  vllm: {
    canonical: 'vllm',
    defaultModel: 'default',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    apiKeyEnvs: ['VLLM_API_KEY'],
    baseUrlEnvs: ['VLLM_BASE_URL'],
    fallbackApiKey: 'vllm',
    allowEmptyApiKey: true
  },
  openrouter: {
    canonical: 'openrouter',
    defaultModel: 'openai/gpt-4o-mini',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnvs: ['OPENROUTER_API_KEY'],
    baseUrlEnvs: ['OPENROUTER_BASE_URL'],
    defaultHeaders: {
      'HTTP-Referer': 'https://github.com/code10/OMega',
      'X-Title': 'OMega'
    }
  },
  groq: {
    canonical: 'groq',
    defaultModel: 'llama-3.3-70b-versatile',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    apiKeyEnvs: ['GROQ_API_KEY'],
    baseUrlEnvs: ['GROQ_BASE_URL']
  },
  cerebras: {
    canonical: 'cerebras',
    defaultModel: 'llama-3.3-70b',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    apiKeyEnvs: ['CEREBRAS_API_KEY'],
    baseUrlEnvs: ['CEREBRAS_BASE_URL']
  },
  mistral: {
    canonical: 'mistral',
    defaultModel: 'mistral-small-latest',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    apiKeyEnvs: ['MISTRAL_API_KEY'],
    baseUrlEnvs: ['MISTRAL_BASE_URL']
  },
  sambanova: {
    canonical: 'sambanova',
    defaultModel: 'Meta-Llama-3.3-70B-Instruct',
    defaultBaseUrl: 'https://api.sambanova.ai/v1',
    apiKeyEnvs: ['SAMBANOVA_API_KEY'],
    baseUrlEnvs: ['SAMBANOVA_BASE_URL']
  },
  github: {
    canonical: 'github',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://models.inference.ai.azure.com',
    apiKeyEnvs: ['GITHUB_MODELS_API_KEY', 'GITHUB_TOKEN'],
    baseUrlEnvs: ['GITHUB_MODELS_BASE_URL']
  },
  'github-models': {
    canonical: 'github',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://models.inference.ai.azure.com',
    apiKeyEnvs: ['GITHUB_MODELS_API_KEY', 'GITHUB_TOKEN'],
    baseUrlEnvs: ['GITHUB_MODELS_BASE_URL']
  },
  'openai-compatible': {
    canonical: 'openai-compatible',
    defaultModel: 'default',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnvs: ['OM_API_KEY', 'OPENAI_API_KEY'],
    baseUrlEnvs: ['OM_BASE_URL', 'OPENAI_BASE_URL'],
    allowEmptyApiKey: true
  },
  custom: {
    canonical: 'openai-compatible',
    defaultModel: 'default',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnvs: ['OM_API_KEY', 'OPENAI_API_KEY'],
    baseUrlEnvs: ['OM_BASE_URL', 'OPENAI_BASE_URL'],
    allowEmptyApiKey: true
  }
};

function firstEnv(keys: string[]): string | undefined {
  for (const key of keys) {
    if (process.env[key]) return process.env[key];
  }
  return undefined;
}

function splitApiKeys(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.flatMap((item) => splitApiKeys(item));
  }
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

let _vaultCache: { filePath: string; mtimeMs: number; entries: Record<string, string[]> } | null = null;

export function clearKeyVaultCache(): void {
  _vaultCache = null;
}

function loadVaultKeys(providerName: string, config: Record<string, any> = {}): string[] {
  if (config.useKeyVault === false) return [];
  try {
    const vault = new EncryptedKeyVault({
      ...(config.keyVaultPath ? { filePath: String(config.keyVaultPath) } : {}),
      ...(config.keyVaultPassphrase ? { passphrase: String(config.keyVaultPassphrase) } : {})
    });
    if (!fs.existsSync(vault.filePath)) return [];
    const stat = fs.statSync(vault.filePath);
    if (_vaultCache && _vaultCache.filePath === vault.filePath && _vaultCache.mtimeMs === stat.mtimeMs) {
      return [...(_vaultCache.entries[providerName] || [])];
    }
    const entries = vault.load();
    _vaultCache = { filePath: vault.filePath, mtimeMs: stat.mtimeMs, entries };
    return [...(entries[providerName] || [])];
  } catch {
    return [];
  }
}

/**
 * Compute a safe short identifier for an API key so health/telemetry maps never
 * store raw secrets.
 */
export function hashApiKeyId(apiKey: string): string {
  return crypto.createHash('sha1').update(apiKey).digest('hex').slice(0, 10);
}

/**
 * Resolve all configured API keys for a provider, supporting:
 * - `providers[name].apiKeys: string[]`
 * - comma/semicolon-separated `apiKey` or env vars (e.g. `OPENAI_API_KEYS` or `OPENAI_API_KEY="k1,k2"`)
 * - single `apiKey` or standard provider env vars
 */
export function resolveProviderApiKeys(
  providerName: string,
  config: Record<string, any> = {},
  candidate?: Record<string, any>
): string[] {
  const p = String(providerName || '').toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (vals: string[]) => {
    for (const v of vals) {
      if (v && !seen.has(v)) {
        seen.add(v);
        out.push(v);
      }
    }
  };

  if (candidate) {
    push(splitApiKeys(candidate.apiKeys));
    push(splitApiKeys(candidate.apiKey));
  }

  let canonical = p;
  let envNames: string[] = [];
  if (p in OPENAI_COMPAT_PROVIDERS) {
    const spec = OPENAI_COMPAT_PROVIDERS[p];
    canonical = spec.canonical;
    envNames = [...spec.apiKeyEnvs];
  } else if (p === 'openai' || p === 'gpt' || p === 'chatgpt') {
    canonical = 'openai';
    envNames = ['OPENAI_API_KEY'];
  } else if (p === 'anthropic' || p === 'claude') {
    canonical = 'anthropic';
    envNames = ['ANTHROPIC_API_KEY'];
  } else if (p === 'gemini' || p === 'google') {
    canonical = 'gemini';
    envNames = ['GEMINI_API_KEY'];
  }

  const provCfg = config.providers?.[canonical] || config.providers?.[p] || {};
  push(splitApiKeys(provCfg.apiKeys));
  push(splitApiKeys(provCfg.apiKey));

  const envCandidates = new Set<string>();
  if (provCfg.apiKeyEnv) {
    envCandidates.add(String(provCfg.apiKeyEnv));
    envCandidates.add(`${String(provCfg.apiKeyEnv)}S`);
  }
  for (const e of envNames) {
    envCandidates.add(e);
    envCandidates.add(`${e}S`);
  }
  for (const envName of envCandidates) {
    if (process.env[envName]) {
      push(splitApiKeys(process.env[envName]));
    }
  }

  // Fallback to encrypted local key vault (~/.omega/keys.enc.json)
  push(loadVaultKeys(canonical, config));
  if (p !== canonical) {
    push(loadVaultKeys(p, config));
  }

  return out;
}

export function createProvider(config: Record<string, any> = {}) {
  const providerName = String(config.provider || '').toLowerCase();

  const getOptions = (key: string) => {
    const provCfg = config.providers?.[key] || {};
    const explicitKey = config.apiKey ? splitApiKeys(config.apiKey)[0] : undefined;
    const poolKeys = resolveProviderApiKeys(key, config);
    const resolvedKey = explicitKey || poolKeys[0];
    return {
      ...provCfg,
      ...config,
      ...(config.model ? { model: config.model } : {}),
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(resolvedKey ? { apiKey: resolvedKey } : {}),
      ...(config.contextLength ? { contextLength: config.contextLength } : {})
    };
  };

  if (providerName in OPENAI_COMPAT_PROVIDERS) {
    const spec = OPENAI_COMPAT_PROVIDERS[providerName];
    const provCfg = config.providers?.[spec.canonical] || config.providers?.[providerName] || {};
    const apiKeyEnv = provCfg.apiKeyEnv || spec.apiKeyEnvs[0];
    const explicitKey = config.apiKey ? splitApiKeys(config.apiKey)[0] : undefined;
    const poolKeys = resolveProviderApiKeys(providerName, config);
    return new OpenAIProvider({
      ...getOptions(spec.canonical),
      name: spec.canonical,
      apiKeyEnv,
      baseUrl: config.baseUrl || provCfg.baseUrl || firstEnv(spec.baseUrlEnvs) || spec.defaultBaseUrl,
      apiKey: explicitKey || poolKeys[0] || spec.fallbackApiKey,
      model: config.model || provCfg.model || spec.defaultModel,
      allowEmptyApiKey: spec.allowEmptyApiKey ?? provCfg.allowEmptyApiKey,
      headers: {
        ...spec.defaultHeaders,
        ...provCfg.headers,
        ...config.headers
      }
    });
  }

  switch (providerName) {
    case 'ollama':
      return new OllamaProvider(getOptions('ollama'));
    case 'openai':
    case 'gpt':
    case 'chatgpt':
      return new OpenAIProvider(getOptions('openai'));
    case 'anthropic':
    case 'claude':
      return new AnthropicProvider(getOptions('anthropic'));
    case 'gemini':
    case 'google':
      return new GeminiProvider(getOptions('gemini'));
    case 'local':
      return new LocalDirectProvider(getOptions('local'));
    case 'mock':
      return new MockProvider(getOptions('mock'));
    default:
      throw new Error(
        providerName
          ? `Unknown model provider "${providerName}".`
          : 'No model provider configured.'
      );
  }
}

export {
  MockProvider,
  OpenAIProvider,
  AnthropicProvider,
  GeminiProvider,
  LocalDirectProvider,
  OllamaProvider,
  ModelRouter
};
