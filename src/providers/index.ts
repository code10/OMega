import { MockProvider } from './mock.js';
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

export function createProvider(config: Record<string, any> = {}) {
  const providerName = String(config.provider || '').toLowerCase();

  const getOptions = (key: string) => {
    const provCfg = config.providers?.[key] || {};
    return {
      ...provCfg,
      ...config,
      ...(config.model ? { model: config.model } : {}),
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      ...(config.contextLength ? { contextLength: config.contextLength } : {})
    };
  };

  if (providerName in OPENAI_COMPAT_PROVIDERS) {
    const spec = OPENAI_COMPAT_PROVIDERS[providerName];
    const provCfg = config.providers?.[spec.canonical] || config.providers?.[providerName] || {};
    const apiKeyEnv = provCfg.apiKeyEnv || spec.apiKeyEnvs[0];
    return new OpenAIProvider({
      ...getOptions(spec.canonical),
      name: spec.canonical,
      apiKeyEnv,
      baseUrl: config.baseUrl || provCfg.baseUrl || firstEnv(spec.baseUrlEnvs) || spec.defaultBaseUrl,
      apiKey: config.apiKey || provCfg.apiKey || firstEnv(spec.apiKeyEnvs) || spec.fallbackApiKey,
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
