/**
 * Unified provider metadata, `provider/model` spec parsing, and plain-language
 * actionable connection error formatting.
 */

export interface ProviderHelpInfo {
  id: string;
  displayName: string;
  envVar: string;
  altEnvVars?: string[];
  defaultModel: string;
  defaultBaseUrl?: string;
  keyUrl?: string;
  isLocal?: boolean;
  startHint?: string;
}

export const PROVIDER_CATALOG: Record<string, ProviderHelpInfo> = {
  openai: {
    id: 'openai',
    displayName: 'OpenAI',
    envVar: 'OPENAI_API_KEY',
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://api.openai.com/v1',
    keyUrl: 'https://platform.openai.com/api-keys'
  },
  anthropic: {
    id: 'anthropic',
    displayName: 'Anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4-5',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    keyUrl: 'https://console.anthropic.com/settings/keys'
  },
  gemini: {
    id: 'gemini',
    displayName: 'Google Gemini',
    envVar: 'GEMINI_API_KEY',
    defaultModel: 'gemini-3.5-flash',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    keyUrl: 'https://aistudio.google.com/apikey'
  },
  mistral: {
    id: 'mistral',
    displayName: 'Mistral AI',
    envVar: 'MISTRAL_API_KEY',
    defaultModel: 'mistral-small-latest',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    keyUrl: 'https://console.mistral.ai/api-keys'
  },
  deepseek: {
    id: 'deepseek',
    displayName: 'DeepSeek',
    envVar: 'DEEPSEEK_API_KEY',
    defaultModel: 'deepseek-chat',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    keyUrl: 'https://platform.deepseek.com/api_keys'
  },
  groq: {
    id: 'groq',
    displayName: 'Groq',
    envVar: 'GROQ_API_KEY',
    defaultModel: 'llama-3.3-70b-versatile',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys'
  },
  openrouter: {
    id: 'openrouter',
    displayName: 'OpenRouter',
    envVar: 'OPENROUTER_API_KEY',
    defaultModel: 'openai/gpt-4o-mini',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys'
  },
  xai: {
    id: 'xai',
    displayName: 'xAI (Grok)',
    envVar: 'XAI_API_KEY',
    defaultModel: 'grok-3-mini',
    defaultBaseUrl: 'https://api.x.ai/v1',
    keyUrl: 'https://console.x.ai'
  },
  together: {
    id: 'together',
    displayName: 'Together AI',
    envVar: 'TOGETHER_API_KEY',
    defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    keyUrl: 'https://api.together.xyz/settings/api-keys'
  },
  fireworks: {
    id: 'fireworks',
    displayName: 'Fireworks AI',
    envVar: 'FIREWORKS_API_KEY',
    defaultModel: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    defaultBaseUrl: 'https://api.fireworks.ai/inference/v1',
    keyUrl: 'https://fireworks.ai/account/api-keys'
  },
  perplexity: {
    id: 'perplexity',
    displayName: 'Perplexity',
    envVar: 'PERPLEXITY_API_KEY',
    defaultModel: 'sonar',
    defaultBaseUrl: 'https://api.perplexity.ai',
    keyUrl: 'https://www.perplexity.ai/settings/api'
  },
  cohere: {
    id: 'cohere',
    displayName: 'Cohere',
    envVar: 'COHERE_API_KEY',
    defaultModel: 'command-a-03-2025',
    defaultBaseUrl: 'https://api.cohere.ai/compatibility/v1',
    keyUrl: 'https://dashboard.cohere.com/api-keys'
  },
  nvidia: {
    id: 'nvidia',
    displayName: 'NVIDIA NIM',
    envVar: 'NVIDIA_API_KEY',
    defaultModel: 'meta/llama-3.3-70b-instruct',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    keyUrl: 'https://build.nvidia.com'
  },
  cerebras: {
    id: 'cerebras',
    displayName: 'Cerebras',
    envVar: 'CEREBRAS_API_KEY',
    defaultModel: 'llama-3.3-70b',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    keyUrl: 'https://cloud.cerebras.ai'
  },
  sambanova: {
    id: 'sambanova',
    displayName: 'SambaNova',
    envVar: 'SAMBANOVA_API_KEY',
    defaultModel: 'Meta-Llama-3.3-70B-Instruct',
    defaultBaseUrl: 'https://api.sambanova.ai/v1',
    keyUrl: 'https://cloud.sambanova.ai/apis'
  },
  kimi: {
    id: 'kimi',
    displayName: 'Kimi (Moonshot)',
    envVar: 'KIMI_API_KEY',
    altEnvVars: ['MOONSHOT_API_KEY'],
    defaultModel: 'kimi-k2-0711-preview',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    keyUrl: 'https://platform.moonshot.ai'
  },
  qwen: {
    id: 'qwen',
    displayName: 'Qwen (DashScope)',
    envVar: 'QWEN_API_KEY',
    altEnvVars: ['DASHSCOPE_API_KEY'],
    defaultModel: 'qwen-plus',
    defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    keyUrl: 'https://dashscope.console.aliyun.com'
  },
  glm: {
    id: 'glm',
    displayName: 'GLM (Zhipu)',
    envVar: 'GLM_API_KEY',
    altEnvVars: ['ZHIPU_API_KEY'],
    defaultModel: 'glm-4.5-flash',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    keyUrl: 'https://open.bigmodel.cn'
  },
  huggingface: {
    id: 'huggingface',
    displayName: 'Hugging Face Router',
    envVar: 'HF_TOKEN',
    altEnvVars: ['HUGGINGFACE_API_KEY', 'HUGGINGFACEHUB_API_TOKEN'],
    defaultModel: 'google/gemma-3-4b-it',
    defaultBaseUrl: 'https://router.huggingface.co/v1',
    keyUrl: 'https://huggingface.co/settings/tokens'
  },
  github: {
    id: 'github',
    displayName: 'GitHub Models',
    envVar: 'GITHUB_MODELS_API_KEY',
    altEnvVars: ['GITHUB_TOKEN'],
    defaultModel: 'gpt-4o-mini',
    defaultBaseUrl: 'https://models.inference.ai.azure.com',
    keyUrl: 'https://github.com/settings/tokens'
  },
  ollama: {
    id: 'ollama',
    displayName: 'Ollama (Local)',
    envVar: 'OLLAMA_API_KEY',
    defaultModel: 'qwen3:8b',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    isLocal: true,
    startHint: 'Start Ollama (`ollama serve`) and pull a model (`ollama pull qwen3:8b`).'
  },
  lmstudio: {
    id: 'lmstudio',
    displayName: 'LM Studio (Local)',
    envVar: 'LMSTUDIO_API_KEY',
    defaultModel: 'local-model',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    isLocal: true,
    startHint: 'Open LM Studio, load a model, and start the Local Server (default port 1234).'
  },
  vllm: {
    id: 'vllm',
    displayName: 'vLLM (Local)',
    envVar: 'VLLM_API_KEY',
    defaultModel: 'default',
    defaultBaseUrl: 'http://127.0.0.1:8000/v1',
    isLocal: true,
    startHint: 'Start your vLLM server on port 8000 or set VLLM_BASE_URL.'
  },
  local: {
    id: 'local',
    displayName: 'Local Direct (GGUF/ONNX/Safetensors)',
    envVar: '',
    defaultModel: 'auto',
    isLocal: true,
    startHint: 'Pull a local GGUF model with `om pull hf:<org>/<model>` or place a .gguf file in ~/models.'
  },
  'openai-compatible': {
    id: 'openai-compatible',
    displayName: 'OpenAI-Compatible Endpoint',
    envVar: 'OM_API_KEY',
    altEnvVars: ['OPENAI_API_KEY'],
    defaultModel: 'default',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    startHint: 'Set OM_BASE_URL (and OM_API_KEY if required) for your OpenAI-compatible server.'
  },
  mock: {
    id: 'mock',
    displayName: 'Mock (Offline Testing)',
    envVar: '',
    defaultModel: 'mock-model',
    isLocal: true
  }
};

export const PROVIDER_ALIAS_MAP: Record<string, string> = {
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

export function canonicalizeProviderName(raw?: string): string {
  const key = String(raw || '').trim().toLowerCase();
  if (!key) return '';
  return PROVIDER_ALIAS_MAP[key] || key;
}

export function isKnownProvider(raw?: string): boolean {
  const c = canonicalizeProviderName(raw);
  return Boolean(c && c in PROVIDER_CATALOG);
}

export function listSupportedProviders(): ProviderHelpInfo[] {
  return Object.values(PROVIDER_CATALOG);
}

/**
 * Infer a provider from a bare model ID when the user did not specify one
 * (e.g. `claude-sonnet-4-5` -> `anthropic`, `gpt-4o-mini` -> `openai`, `mistral-large-latest` -> `mistral`).
 */
export function inferProviderFromModel(modelId?: string): string | null {
  const m = String(modelId || '').trim().toLowerCase();
  if (!m) return null;
  if (/^(gpt-|o1(?:$|[-_])|o3(?:$|[-_])|o4(?:$|[-_])|chatgpt-)/.test(m)) return 'openai';
  if (m.startsWith('claude-')) return 'anthropic';
  if (m.startsWith('gemini-')) return 'gemini';
  if (/^(mistral-|codestral|pixtral|ministral|devstral|magistral)/.test(m)) return 'mistral';
  if (m.startsWith('deepseek-')) return 'deepseek';
  if (m.startsWith('grok-')) return 'xai';
  if (/^(kimi-|moonshot-)/.test(m)) return 'kimi';
  if (/^qwen\d*[-.]/.test(m) && !m.includes(':')) return 'qwen';
  if (m.startsWith('glm-')) return 'glm';
  if (/^(sonar|sonar-pro|sonar-reasoning)/.test(m)) return 'perplexity';
  if (/^command-(a|r)/.test(m)) return 'cohere';
  return null;
}

/**
 * Parse a unified model specifier such as:
 * - `"openai/gpt-4o-mini"` -> `{ provider: 'openai', model: 'gpt-4o-mini' }`
 * - `"anthropic/claude-sonnet-4-5"` -> `{ provider: 'anthropic', model: 'claude-sonnet-4-5' }`
 * - `"mistral/mistral-small-latest"` -> `{ provider: 'mistral', model: 'mistral-small-latest' }`
 * - `"openrouter/openai/gpt-4o-mini"` -> `{ provider: 'openrouter', model: 'openai/gpt-4o-mini' }`
 * - `"hf:google/gemma-3-4b-it"` -> `{ provider: 'huggingface', model: 'google/gemma-3-4b-it' }`
 * - `"claude-sonnet-4-5"` -> `{ provider: 'anthropic', model: 'claude-sonnet-4-5' }`
 * - `"ollama"` (bare known provider) -> `{ provider: 'ollama', model: 'qwen3:8b' }`
 */
export function parseModelSpec(
  spec: string,
  fallbackProvider?: string
): { provider: string; model: string; explicitProvider: boolean } {
  const trimmed = String(spec || '').trim();
  const fallback = canonicalizeProviderName(fallbackProvider);

  if (!trimmed) {
    const p = fallback || 'auto';
    return {
      provider: p,
      model: PROVIDER_CATALOG[p]?.defaultModel || 'auto',
      explicitProvider: false
    };
  }

  // Handle `hf:<org>/<model>` shorthand
  if (/^hf:/i.test(trimmed)) {
    return {
      provider: 'huggingface',
      model: trimmed.slice(3).trim() || PROVIDER_CATALOG.huggingface.defaultModel,
      explicitProvider: true
    };
  }

  // Handle `<provider>/<model>` or `<provider>:<model>` (careful with Ollama `qwen3:8b` tags!)
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) {
    const prefix = canonicalizeProviderName(trimmed.slice(0, slashIdx));
    const rest = trimmed.slice(slashIdx + 1).trim();
    if (isKnownProvider(prefix) && rest) {
      return { provider: prefix, model: rest, explicitProvider: true };
    }
  }

  // Bare known provider name (e.g. `new OM('mistral')` or `agent.use('anthropic')`)
  const asProvider = canonicalizeProviderName(trimmed);
  if (isKnownProvider(asProvider)) {
    return {
      provider: asProvider,
      model: PROVIDER_CATALOG[asProvider].defaultModel,
      explicitProvider: true
    };
  }

  // Bare model name with inferable provider (e.g. `claude-sonnet-4-5`, `gpt-4o-mini`, `mistral-large-latest`)
  if (!fallback || fallback === 'auto') {
    const inferred = inferProviderFromModel(trimmed);
    if (inferred) {
      return { provider: inferred, model: trimmed, explicitProvider: false };
    }
  }

  return {
    provider: fallback || 'auto',
    model: trimmed,
    explicitProvider: false
  };
}

/**
 * Find the closest known provider name for a typo (Levenshtein distance <= 3).
 */
export function suggestClosestProvider(input: string): string | null {
  const target = String(input || '').trim().toLowerCase();
  if (!target) return null;
  const candidates = [...Object.keys(PROVIDER_CATALOG), ...Object.keys(PROVIDER_ALIAS_MAP)];
  let best: string | null = null;
  let bestDist = 4;

  for (const cand of candidates) {
    const m = target.length;
    const n = cand.length;
    const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        const cost = target[i - 1] === cand[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    if (dp[m][n] < bestDist) {
      bestDist = dp[m][n];
      best = PROVIDER_ALIAS_MAP[cand] || cand;
    }
  }
  return best;
}

export interface ProviderErrorContext {
  provider: string;
  model?: string;
  status?: number;
  apiKeyEnv?: string;
  baseUrl?: string;
  rawMessage?: string;
  code?: string;
}

/**
 * Turn raw HTTP / network / missing-key provider failures into plain-language,
 * actionable error messages telling the user what went wrong and exactly how to fix it.
 */
export function formatProviderError(ctx: ProviderErrorContext): string {
  const canonical = canonicalizeProviderName(ctx.provider) || ctx.provider || 'provider';
  const info = PROVIDER_CATALOG[canonical];
  const label = info?.displayName || canonical;
  const envVar = ctx.apiKeyEnv || info?.envVar || `${canonical.toUpperCase()}_API_KEY`;
  const raw = String(ctx.rawMessage || '').trim();
  const compactRaw = raw.replace(/\s+/g, ' ').slice(0, 260);
  const status = ctx.status;

  // Missing API key
  if (ctx.code === 'MISSING_API_KEY') {
    const keyLink = info?.keyUrl ? ` Get a key at ${info.keyUrl}.` : '';
    return (
      `Missing API key for ${label} (${envVar} is not set). ` +
      `Fix: run \`om keys set ${canonical} <YOUR_KEY>\`, run \`om setup\`, or add \`${envVar}=...\` to .env.${keyLink}`
    );
  }

  // Network / connection refused / DNS errors
  if (
    ctx.code === 'ECONNREFUSED' ||
    ctx.code === 'ENOTFOUND' ||
    /ECONNREFUSED|fetch failed|connect ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(raw)
  ) {
    if (info?.isLocal) {
      return (
        `Could not connect to ${label} at ${ctx.baseUrl || info.defaultBaseUrl || 'localhost'}. ` +
        `Fix: ${info.startHint || `make sure ${label} is running`} Then verify with \`om doctor\`.`
      );
    }
    return (
      `Network error connecting to ${label}${ctx.baseUrl ? ` (${ctx.baseUrl})` : ''}: ${compactRaw || 'connection failed'}. ` +
      `Fix: check your internet connection, proxy settings, or baseUrl, then run \`om doctor\`.`
    );
  }

  // Authentication / permission errors
  if (status === 401) {
    return (
      `${label} rejected your API key (HTTP 401). ` +
      `Fix: check that \`${envVar}\` is valid and has no extra quotes/spaces, or update it with \`om keys set ${canonical} <YOUR_KEY>\`.` +
      (compactRaw ? ` Details: ${compactRaw}` : '')
    );
  }
  if (status === 402 || (status === 403 && /credit|billing|quota|balance|plan/i.test(raw))) {
    return (
      `${label} account has insufficient credits or billing is not enabled (HTTP ${status}). ` +
      `Fix: add credits/billing in your ${label} dashboard, or switch models with \`/provider\` or \`--model\`.` +
      (compactRaw ? ` Details: ${compactRaw}` : '')
    );
  }
  if (status === 403) {
    return (
      `${label} denied access (HTTP 403) for model '${ctx.model || 'unknown'}'. ` +
      `Fix: verify your \`${envVar}\` permissions and region/model access.` +
      (compactRaw ? ` Details: ${compactRaw}` : '')
    );
  }

  // Model not found
  if (status === 404) {
    return (
      `${label} could not find model '${ctx.model || 'unknown'}' (HTTP 404). ` +
      `Fix: run \`om models ${canonical}\` to see available model IDs, or switch with \`--model ${canonical}/${info?.defaultModel || 'auto'}\`.` +
      (compactRaw ? ` Details: ${compactRaw}` : '')
    );
  }

  // Rate limit
  if (status === 429) {
    return (
      `${label} rate limit or quota exceeded (HTTP 429) for '${ctx.model || 'unknown'}'. ` +
      `Fix: wait a moment and retry, add another key (\`om keys set ${canonical} k1,k2\`), or configure a fallback in om.config.json.` +
      (compactRaw ? ` Details: ${compactRaw}` : '')
    );
  }

  // Timeout
  if (status === 408 || /timeout|timed out/i.test(raw)) {
    return (
      `${label} request timed out${ctx.model ? ` for '${ctx.model}'` : ''}. ` +
      `Fix: check network/server load, try a faster model, or increase timeoutMs in om.config.json.`
    );
  }

  // Server errors
  if (status && status >= 500) {
    return (
      `${label} server error (HTTP ${status}). This is on ${label}'s side — retry shortly or switch models with \`--model\`.` +
      (compactRaw ? ` Details: ${compactRaw}` : '')
    );
  }

  return `${label} API error${status ? ` (HTTP ${status})` : ''}: ${compactRaw || 'Unexpected failure'}`;
}
