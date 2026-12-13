import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.js';
import type { HardwareProfile } from '../deviceSpecs.js';

export interface ModelHardwareFit {
  status: 'optimal' | 'fits' | 'tight' | 'unsupported';
  mode: 'gpu' | 'cpu' | 'unified' | 'simulator' | 'cloud';
  estimatedVramGb?: number;
  estimatedRamGb?: number;
  paramsB?: number;
  quantization?: string;
  reason: string;
}

export interface ModelCatalogEntry {
  id: string;
  name: string;
  displayName: string;
  description: string;
  supportedGenerationMethods: string[];
  canGenerate: boolean;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  thinking?: boolean;
  provider: string;
  target: 'cloud' | 'local';
  localPath?: string;
  format?: string;
  quantization?: string;
  capabilities?: string[];
  hardwareFit?: ModelHardwareFit;
  recommended?: boolean;
  installed?: boolean;
}

const COMPAT_SPECS: Record<
  'deepseek' | 'kimi' | 'qwen' | 'glm' | 'huggingface',
  {
    baseUrl: string;
    apiKeyEnvs: string[];
    baseUrlEnvs: string[];
    fallback: Array<{ id: string; displayName: string; description: string }>;
  }
> = {
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnvs: ['DEEPSEEK_API_KEY'],
    baseUrlEnvs: ['DEEPSEEK_BASE_URL'],
    fallback: [
      { id: 'deepseek-chat', displayName: 'DeepSeek Chat (V3)', description: 'General-purpose chat & coding model by DeepSeek' },
      { id: 'deepseek-reasoner', displayName: 'DeepSeek Reasoner (R1)', description: 'Step-by-step reasoning model by DeepSeek' }
    ]
  },
  kimi: {
    baseUrl: 'https://api.moonshot.ai/v1',
    apiKeyEnvs: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
    baseUrlEnvs: ['KIMI_BASE_URL', 'MOONSHOT_BASE_URL'],
    fallback: [
      { id: 'kimi-k2.5', displayName: 'Kimi K2.5', description: 'Flagship agentic & coding model by Moonshot AI' },
      { id: 'kimi-latest', displayName: 'Kimi Latest', description: 'Latest auto-routed Kimi model by Moonshot AI' }
    ]
  },
  qwen: {
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    apiKeyEnvs: ['QWEN_API_KEY', 'DASHSCOPE_API_KEY'],
    baseUrlEnvs: ['QWEN_BASE_URL', 'DASHSCOPE_BASE_URL'],
    fallback: [
      { id: 'qwen-max', displayName: 'Qwen Max', description: 'Flagship Alibaba Cloud Qwen model' },
      { id: 'qwen-plus', displayName: 'Qwen Plus', description: 'Balanced high-performance Qwen model' },
      { id: 'qwq-plus', displayName: 'QwQ Plus (Reasoning)', description: 'Deep reasoning Qwen model' },
      { id: 'qwen3-coder-plus', displayName: 'Qwen3 Coder Plus', description: 'Specialized code generation Qwen3 model' }
    ]
  },
  glm: {
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    apiKeyEnvs: ['GLM_API_KEY', 'ZHIPU_API_KEY'],
    baseUrlEnvs: ['GLM_BASE_URL', 'ZHIPU_BASE_URL'],
    fallback: [
      { id: 'glm-4.5-flash', displayName: 'GLM-4.5 Flash (Free)', description: 'Free high-speed GLM-4.5 model by Zhipu AI' },
      { id: 'glm-4.5-air', displayName: 'GLM-4.5 Air', description: 'Balanced GLM-4.5 model by Zhipu AI' },
      { id: 'glm-4.5', displayName: 'GLM-4.5', description: 'Flagship GLM-4.5 model by Zhipu AI' }
    ]
  },
  huggingface: {
    baseUrl: 'https://router.huggingface.co/v1',
    apiKeyEnvs: ['HF_TOKEN', 'HUGGINGFACE_API_KEY', 'HUGGINGFACEHUB_API_TOKEN'],
    baseUrlEnvs: ['HF_BASE_URL', 'HUGGINGFACE_BASE_URL'],
    fallback: [
      { id: 'google/gemma-4-e4b-it', displayName: 'Gemma 4 E4B IT (HF Router)', description: 'Google Gemma 4 instruction-tuned via Hugging Face Inference Router' },
      { id: 'Qwen/Qwen3-Coder-480B-A35B-Instruct', displayName: 'Qwen3 Coder 480B (HF Router)', description: 'Qwen3 Coder flagship via Hugging Face Inference Router' },
      { id: 'meta-llama/Llama-3.3-70B-Instruct', displayName: 'Llama 3.3 70B Instruct (HF Router)', description: 'Meta Llama 3.3 70B via Hugging Face Inference Router' },
      { id: 'deepseek-ai/DeepSeek-R1', displayName: 'DeepSeek R1 (HF Router)', description: 'DeepSeek R1 reasoning model via Hugging Face Inference Router' }
    ]
  }
};

export async function listGeminiModels({
  apiKey,
  baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
  onlyGenerative: _onlyGenerative = false
}: {
  apiKey?: string;
  baseUrl?: string;
  onlyGenerative?: boolean;
}): Promise<ModelCatalogEntry[]> {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is required to list Gemini models via ModelService.ListModels');
  }

  const cleanBase = baseUrl.replace(/\/+$/, '');
  const allModels: any[] = [];
  let pageToken: string | null = null;

  do {
    let url = `${cleanBase}/models?key=${apiKey}&pageSize=100`;
    if (pageToken) {
      url += `&pageToken=${encodeURIComponent(pageToken)}`;
    }

    let res: Response;
    try {
      res = await fetch(url);
    } catch (err: any) {
      throw new Error(`Failed to connect to Gemini ModelService (${url}): ${err.message}`);
    }

    if (!res.ok) {
      const text = await res.text();
      let errMsg = text;
      try {
        const parsed = JSON.parse(text);
        if (parsed.error?.message) errMsg = parsed.error.message;
      } catch {}
      throw new Error(`Gemini ModelService.ListModels error [${res.status}]: ${errMsg}`);
    }

    const data: any = await res.json();
    if (Array.isArray(data.models)) {
      allModels.push(...data.models);
    }
    pageToken = data.nextPageToken || null;
  } while (pageToken);

  const priorityList = [
    'gemini-3.8-flash',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
    'gemini-pro-latest',
    'gemini-4-hydrogen',
    'gemini-4-carbon',
    'gemini-4-neon'
  ];

  return allModels
    .map((m: any): ModelCatalogEntry => {
      const id = m.name?.replace(/^models\//, '') || m.name;
      const methods: string[] = m.supportedGenerationMethods || [];
      return {
        id,
        name: m.name,
        displayName: m.displayName || id,
        description: m.description || '',
        supportedGenerationMethods: methods,
        canGenerate: methods.includes('generateContent'),
        inputTokenLimit: m.inputTokenLimit,
        outputTokenLimit: m.outputTokenLimit,
        temperature: m.temperature,
        topP: m.topP,
        topK: m.topK,
        thinking: m.thinking,
        provider: 'gemini',
        target: 'cloud'
      };
    })
    .filter((m) => {
      if (!m.canGenerate) return false;
      const id = m.id.toLowerCase();
      const desc = (m.description || '').toLowerCase();
      const disp = (m.displayName || '').toLowerCase();
      if (/^(?:models\/)?(?:gemini-[12]\.|gemini-3\.0|gemini-3\.1|gemini-3-flash-preview|gemini-4-argon$|gemini-omni-1\.1|gemma|lyria|aqa|deep-research|antigravity-preview)/i.test(m.name)) {
        return false;
      }
      if (
        id === 'gemini-4-argon' ||
        id.startsWith('antigravity-preview') ||
        id.startsWith('deep-research') ||
        id.includes('tts') ||
        id.includes('transcribe') ||
        id.includes('embedding') ||
        id.includes('robotics') ||
        id.includes('live-translate') ||
        id.includes('image') ||
        id.includes('banana') ||
        desc.includes('deprecated') ||
        desc.includes('discontinued') ||
        desc.includes('no longer available') ||
        desc.includes('rerouted') ||
        disp.includes('tts') ||
        disp.includes('transcribe') ||
        disp.includes('embedding')
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const idxA = priorityList.indexOf(a.id);
      const idxB = priorityList.indexOf(b.id);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.id.localeCompare(b.id);
    });
}

export async function listOpenAIModels({
  apiKey,
  baseUrl = 'https://api.openai.com/v1',
  onlyGenerative = false,
  provider = 'openai',
  apiKeyEnv = 'OPENAI_API_KEY',
  allowEmptyApiKey = false
}: Record<string, any>): Promise<ModelCatalogEntry[]> {
  const cleanBase = String(baseUrl).trim().replace(/\/+$/, '');
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(cleanBase);
  if (!apiKey && !allowEmptyApiKey && !isLocal) {
    throw new Error(`${apiKeyEnv} is required to list ${provider} models`);
  }
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  let res: Response;
  try {
    res = await fetch(`${cleanBase}/models`, { headers });
  } catch (err: any) {
    throw new Error(`Failed to connect to ${provider} API (${cleanBase}): ${err.message}`);
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${provider} ListModels error [${res.status}]: ${text}`);
  }

  const data: any = await res.json();
  const list: any[] = data.data || [];
  return list
    .map((m: any): ModelCatalogEntry => {
      const id = String(m.id || '');
      const isLegacyOpenAI =
        provider === 'openai' &&
        (/^(gpt-3\.5|gpt-4(?!\.1|o)|o1-preview|o1-mini|babbage|davinci|curie|ada)/i.test(id) ||
          /realtime|audio|transcribe|tts|whisper|embedding|moderation|dall-e|search-preview/i.test(id));
      const isChat = provider !== 'openai'
        ? !/embedding|rerank|tts|whisper|audio|image/i.test(id)
        : !isLegacyOpenAI && /^(gpt-5|gpt-4\.1|gpt-4o|o3|o4|codex)/i.test(id);
      return {
        id,
        name: id,
        displayName: id,
        description: `${provider} model owned by ${m.owned_by || provider}`,
        supportedGenerationMethods: isChat ? ['generateContent', 'chat'] : ['embed'],
        canGenerate: isChat,
        provider,
        target: 'cloud'
      };
    })
    .filter((m) => (!onlyGenerative ? true : m.canGenerate))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export async function listAnthropicModels({
  apiKey,
  baseUrl = 'https://api.anthropic.com/v1'
}: {
  apiKey?: string;
  baseUrl?: string;
}): Promise<ModelCatalogEntry[]> {
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY is required to list Anthropic models');
  }
  const cleanBase = baseUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${cleanBase}/models`, {
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      }
    });
    if (res.ok) {
      const data: any = await res.json();
      if (Array.isArray(data.data) && data.data.length > 0) {
        return data.data
          .filter((m: any) => !/^claude-(?:2|instant|3-(?:opus|sonnet|haiku)-2024)/i.test(String(m.id || '')))
          .map((m: any): ModelCatalogEntry => ({
            id: m.id,
            name: m.id,
            displayName: m.display_name || m.id,
            description: m.description || 'Anthropic Claude model',
            supportedGenerationMethods: ['generateContent'],
            canGenerate: true,
            provider: 'anthropic',
            target: 'cloud'
          }));
      }
    }
  } catch {}

  const known = [
    { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', description: 'Flagship balanced reasoning and coding model by Anthropic' },
    { id: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', description: 'Frontier deep-reasoning model by Anthropic' },
    { id: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5', description: 'Fast, low-latency Claude model for rapid iteration' }
  ];
  return known.map((m) => ({
    ...m,
    name: m.id,
    supportedGenerationMethods: ['generateContent'],
    canGenerate: true,
    provider: 'anthropic',
    target: 'cloud' as const
  }));
}

async function listLocalOpenAICompatModels(
  provider: 'lmstudio' | 'vllm',
  baseUrl: string,
  label: string
): Promise<ModelCatalogEntry[]> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  try {
    const res = await fetch(`${cleanBase}/models`, { signal: AbortSignal.timeout(600) });
    if (!res.ok) return [];
    const data: any = await res.json();
    return (data.data || []).map((m: any): ModelCatalogEntry => ({
      id: m.id,
      name: m.id,
      displayName: m.id,
      description: `${label} (${m.owned_by || provider})`,
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      provider,
      target: 'local'
    }));
  } catch {
    return [];
  }
}

export async function listLMStudioModels({ baseUrl = 'http://127.0.0.1:1234/v1' } = {}) {
  return listLocalOpenAICompatModels('lmstudio', baseUrl, 'Local LM Studio model');
}

export async function listVLLMModels({ baseUrl = 'http://127.0.0.1:8000/v1' } = {}) {
  return listLocalOpenAICompatModels('vllm', baseUrl, 'Local vLLM server model');
}

export async function listOllamaModels({
  baseUrl = process.env.OLLAMA_BASE_URL || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
  apiKey = process.env.OLLAMA_API_KEY,
  onlyGenerative = false,
  inspectDetails = true
}: {
  baseUrl?: string;
  apiKey?: string;
  onlyGenerative?: boolean;
  inspectDetails?: boolean;
} = {}): Promise<ModelCatalogEntry[]> {
  const raw = String(baseUrl || 'http://127.0.0.1:11434').trim();
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  const cleanBase = withScheme.replace(/\/+$/, '').replace(/\/v1$/i, '');
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let tagsData: any;
  try {
    const res = await fetch(`${cleanBase}/api/tags`, {
      headers,
      signal: AbortSignal.timeout(1500)
    });
    if (!res.ok) return [];
    tagsData = await res.json();
  } catch {
    return [];
  }

  const rawModels: any[] = Array.isArray(tagsData?.models) ? tagsData.models : [];
  const entries = await Promise.all(
    rawModels.map(async (m: any): Promise<ModelCatalogEntry> => {
      const id = String(m.name || m.model || '').trim();
      let inputTokenLimit: number | undefined;
      let capabilities: string[] | undefined;

      if (inspectDetails && id) {
        try {
          const showRes = await fetch(`${cleanBase}/api/show`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify({ model: id }),
            signal: AbortSignal.timeout(800)
          });
          if (showRes.ok) {
            const showData: any = await showRes.json();
            if (Array.isArray(showData?.capabilities)) {
              capabilities = showData.capabilities.map(String);
            }
            if (showData?.model_info && typeof showData.model_info === 'object') {
              for (const [k, v] of Object.entries(showData.model_info)) {
                if (k.endsWith('.context_length') && typeof v === 'number' && v > 0) {
                  inputTokenLimit = v;
                  break;
                }
              }
            }
          }
        } catch {
          // Best-effort metadata lookup
        }
      }

      const isCloudProxy = Boolean(
        m.remote_host ||
        m.remote_model ||
        /:cloud$/i.test(id) ||
        (/-cloud$/i.test(id) && Number(m.size || 0) < 1024 * 1024)
      );
      const isEmbedOnly =
        (Array.isArray(capabilities) && capabilities.length > 0 && !capabilities.includes('completion') && capabilities.includes('embedding')) ||
        /embed|bge-|e5-|nomic-embed|mxbai-embed/i.test(id);
      const paramSize = m.details?.parameter_size ? `${m.details.parameter_size}` : '';
      const quant = m.details?.quantization_level ? ` ${m.details.quantization_level}` : '';
      const capSuffix = capabilities?.length ? ` [${capabilities.join(', ')}]` : '';

      return {
        id,
        name: id,
        displayName: id,
        description: `${isCloudProxy ? 'Ollama Cloud proxy model' : 'Ollama model'}${paramSize ? ` (${paramSize}${quant})` : ''}${capSuffix}`,
        supportedGenerationMethods: isEmbedOnly ? ['embed'] : ['generateContent', 'chat'],
        canGenerate: !isEmbedOnly,
        ...(inputTokenLimit ? { inputTokenLimit } : {}),
        ...(capabilities ? { capabilities } : {}),
        provider: 'ollama',
        target: isCloudProxy ? 'cloud' : 'local',
        installed: !isCloudProxy
      };
    })
  );

  return entries
    .filter((m) => Boolean(m.id) && (!onlyGenerative || m.canGenerate))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function normalizeLocalModelId(folderName: string): string {
  return folderName
    .trim()
    .replace(/\.gguf$/i, '')
    .toLowerCase()
    .replace(/\s+/g, '-');
}

function pickPreferredGgufFile(dirPath: string, ggufFiles: string[]): string {
  const rank = (name: string): number => {
    const up = name.toUpperCase();
    if (up.includes('Q4_K_M')) return 0;
    if (up.includes('Q4_K_S')) return 1;
    if (up.includes('Q5_K_M')) return 2;
    if (up.includes('Q6_K')) return 3;
    if (up.includes('Q8_0')) return 4;
    if (up.includes('Q3_K')) return 5;
    if (up.includes('Q2_K')) return 6;
    if (up.includes('BF16') || up.includes('F16')) return 8;
    return 7;
  };
  return [...ggufFiles].sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    try {
      return fs.statSync(path.join(dirPath, a)).size - fs.statSync(path.join(dirPath, b)).size;
    } catch {
      return a.localeCompare(b);
    }
  })[0];
}

function detectSafetensorsQuantization(cfg: Record<string, any>, folderName: string): string | undefined {
  const qcfg = cfg?.quantization_config;
  const qStr = qcfg && typeof qcfg === 'object' ? JSON.stringify(qcfg).toLowerCase() : '';
  const nameLower = String(folderName || '').toLowerCase();

  if (qStr.includes('nvfp4') || (qStr.includes('modelopt') && qStr.includes('fp4')) || nameLower.includes('nvfp4')) {
    return 'NVFP4';
  }
  if (qStr.includes('mxfp4') || nameLower.includes('mxfp4')) {
    return 'MXFP4';
  }
  if (qStr.includes('fp8') || qStr.includes('fbgemm_fp8') || qStr.includes('float8') || /(?:^|[-_])fp8(?:$|[-_])/.test(nameLower)) {
    return 'FP8';
  }
  if (qStr.includes('"awq"') || /(?:^|[-_])awq(?:$|[-_])/.test(nameLower)) {
    return 'AWQ';
  }
  if (qStr.includes('"gptq"') || /(?:^|[-_])gptq(?:$|[-_])/.test(nameLower)) {
    return 'GPTQ';
  }
  if (qStr.includes('bitsandbytes')) {
    return 'BNB4';
  }
  return undefined;
}

function inspectSafetensorsDir(dirPath: string): ModelCatalogEntry | null {
  if (!dirPath || !fs.existsSync(dirPath)) return null;
  try {
    const stat = fs.statSync(dirPath);

    // Support standalone .gguf files directly inside scan roots (skip mmproj vision projectors)
    if (stat.isFile()) {
      const baseName = path.basename(dirPath);
      const lower = baseName.toLowerCase();
      if (!lower.endsWith('.gguf') || lower.includes('mmproj')) return null;
      const cleanName = baseName.replace(/\.gguf$/i, '');
      const id = normalizeLocalModelId(cleanName);
      const weightGb = stat.size > 0 ? Math.round((stat.size / (1024 ** 3)) * 10) / 10 : 0;
      const sizeNote = weightGb > 0 ? `, ${weightGb} GB on disk` : '';
      return {
        id,
        name: id,
        displayName: `${cleanName} (Local GGUF)`,
        description: `Installed local model (GGUF llama.cpp${sizeNote}) — direct zero-port execution at ${dirPath}`,
        supportedGenerationMethods: ['generateContent'],
        canGenerate: true,
        inputTokenLimit: 32768,
        outputTokenLimit: 8192,
        provider: 'local',
        target: 'local',
        localPath: dirPath,
        format: 'gguf',
        installed: true
      };
    }

    if (!stat.isDirectory()) return null;
    const files = fs.readdirSync(dirPath);
    const shardFiles = files.filter((f) => f.endsWith('.safetensors'));
    const ggufFiles = files.filter((f) => {
      const low = f.toLowerCase();
      return low.endsWith('.gguf') && !low.includes('mmproj');
    });
    const onnxFiles = files.filter((f) => f.endsWith('.onnx'));
    const onnxSubDir = path.join(dirPath, 'onnx');
    const hasSubOnnx = fs.existsSync(onnxSubDir) && fs.statSync(onnxSubDir).isDirectory()
      && fs.readdirSync(onnxSubDir).some((f) => f.endsWith('.onnx'));
    const isOnnx = onnxFiles.length > 0 || hasSubOnnx;
    const isGguf = ggufFiles.length > 0;
    const shardCount = shardFiles.length;
    if (shardCount === 0 && !isOnnx && !isGguf) return null;

    let totalWeightBytes = 0;
    let preferredGguf = '';
    if (isGguf && shardCount === 0 && !isOnnx) {
      preferredGguf = pickPreferredGgufFile(dirPath, ggufFiles);
      try {
        totalWeightBytes = fs.statSync(path.join(dirPath, preferredGguf)).size;
      } catch {}
    } else {
      for (const f of [...shardFiles, ...onnxFiles]) {
        try {
          totalWeightBytes += fs.statSync(path.join(dirPath, f)).size;
        } catch {}
      }
    }

    let cfg: Record<string, any> = {};
    const cfgPath = path.join(dirPath, 'config.json');
    if (fs.existsSync(cfgPath)) {
      cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    }

    const folderName = path.basename(dirPath);
    const cleanName = folderName.replace(/\.gguf$/i, '');
    const id = normalizeLocalModelId(cleanName);
    const arch = cfg.architectures?.[0] || cfg.model_type || (isGguf && shardCount === 0 ? 'gguf' : isOnnx ? 'onnx' : 'safetensors');
    const maxPos = cfg.text_config?.max_position_embeddings || cfg.max_position_embeddings || (isGguf && shardCount === 0 ? 32768 : 131072);
    const weightGb = totalWeightBytes > 0 ? Math.round((totalWeightBytes / (1024 ** 3)) * 10) / 10 : 0;
    const sizeNote = weightGb > 0 ? `, ${weightGb} GB on disk` : '';
    const quantTag = !isGguf && !isOnnx ? detectSafetensorsQuantization(cfg, folderName) : undefined;
    const formatNote = isGguf && shardCount === 0 && !isOnnx
      ? `GGUF llama.cpp${ggufFiles.length > 1 ? ` (${ggufFiles.length} quants, auto-selected)` : ''}`
      : isOnnx
        ? 'ONNX in-process'
        : `${shardCount} safetensors shard${shardCount === 1 ? '' : 's'}${quantTag ? `, ${quantTag}` : ''}`;

    const isMlx =
      !isOnnx &&
      !isGguf &&
      (files.some((f) => f === 'weights.npz' || f === 'mlx_config.json') ||
        (Boolean(cfg.quantization) && /mlx/i.test(path.basename(dirPath))));
    const localFormat =
      isGguf && shardCount === 0 && !isOnnx
        ? 'gguf'
        : isOnnx
          ? 'onnx'
          : isMlx
            ? 'mlx'
            : quantTag === 'NVFP4'
              ? 'nvfp4'
              : 'safetensors';

    const localBadge =
      isGguf && shardCount === 0 && !isOnnx
        ? ' GGUF'
        : quantTag
          ? ` ${quantTag}`
          : '';

    return {
      id,
      name: id,
      displayName: `${cleanName} (Local${localBadge})`,
      description: `Installed local model (${formatNote}${sizeNote}, ${arch}) — direct zero-port execution at ${dirPath}`,
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      inputTokenLimit: maxPos,
      outputTokenLimit: 8192,
      provider: 'local',
      target: 'local',
      localPath: dirPath,
      format: localFormat,
      ...(quantTag ? { quantization: quantTag } : {}),
      installed: true
    };
  } catch {
    return null;
  }
}

function getDefaultLocalModelScanRoots(): string[] {
  const home = os.homedir();
  const candidates = [
    path.join(home, 'Desktop'),
    path.join(home, 'models'),
    path.join(home, 'Documents', 'models'),
    path.join(home, '.cache', 'omega', 'models'),
    path.join(home, '.lmstudio', 'models'),
    path.join(home, '.cache', 'lm-studio', 'models'),
    path.join(process.cwd(), 'models')
  ];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    const key = resolved.toLowerCase();
    if (!seen.has(key) && fs.existsSync(resolved)) {
      seen.add(key);
      unique.push(resolved);
    }
  }
  return unique;
}

export function listLocalSafetensorsModels(options: Record<string, any> = {}): ModelCatalogEntry[] {
  const seen = new Map<string, ModelCatalogEntry>();
  const addDir = (dirPath?: string, explicitId?: string) => {
    if (!dirPath) return;
    const entry = inspectSafetensorsDir(dirPath);
    if (!entry) return;
    if (explicitId) {
      entry.id = explicitId;
      entry.name = explicitId;
    }
    if (!seen.has(entry.id)) {
      seen.set(entry.id, entry);
    }
  };

  const scanRoot = (rootDir?: string) => {
    if (!rootDir || !fs.existsSync(rootDir)) return;
    try {
      for (const dirent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (dirent.name.startsWith('.') || dirent.name === 'node_modules') continue;
        if (dirent.isDirectory()) {
          addDir(path.join(rootDir, dirent.name));
        } else if (dirent.isFile() && dirent.name.toLowerCase().endsWith('.gguf') && !dirent.name.toLowerCase().includes('mmproj')) {
          addDir(path.join(rootDir, dirent.name));
        }
      }
    } catch {
      // Ignore unreadable parent directories
    }
  };

  // 1. Explicit single model path (LOCAL_MODEL_PATH)
  const singlePath = options.localModelPath || process.env.LOCAL_MODEL_PATH;
  addDir(singlePath);

  // 2. Explicit map in config.providers.vllm.localModels (id -> path)
  const localModelsMap = options.config?.providers?.vllm?.localModels;
  if (localModelsMap && typeof localModelsMap === 'object') {
    for (const [id, dirPath] of Object.entries(localModelsMap)) {
      if (typeof dirPath === 'string') addDir(dirPath, id);
    }
  }

  // 3. Scan configured directory of model folders (LOCAL_MODELS_DIR or options.modelsDir / options.localModelsDir)
  const explicitModelsRoot = options.localModelsDir || options.modelsDir;
  if (explicitModelsRoot) {
    scanRoot(explicitModelsRoot);
  } else {
    scanRoot(process.env.LOCAL_MODELS_DIR);
    // 4. Auto-scan current PC's common model locations unless explicitly disabled
    if (options.autoScanHost !== false) {
      for (const rootDir of getDefaultLocalModelScanRoots()) {
        scanRoot(rootDir);
      }
    }
  }

  return Array.from(seen.values());
}

export function listMockModels(): ModelCatalogEntry[] {
  return [
    {
      id: 'mock-v1',
      name: 'mock-v1',
      displayName: 'Mock v1',
      description: 'Test double with canned, substring-matched responses. Not a real model.',
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      inputTokenLimit: 128000,
      outputTokenLimit: 4096,
      provider: 'mock',
      target: 'local',
      installed: true
    },
    {
      id: 'mock-turbo',
      name: 'mock-turbo',
      displayName: 'Mock Turbo',
      description: 'Ultra-fast local simulation for automated testing.',
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      inputTokenLimit: 128000,
      outputTokenLimit: 4096,
      provider: 'mock',
      target: 'local',
      installed: true
    },
    {
      id: 'mock-reasoning',
      name: 'mock-reasoning',
      displayName: 'Mock Reasoning',
      description: 'Simulates chain-of-thought and multi-step tool calls.',
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      inputTokenLimit: 128000,
      outputTokenLimit: 8192,
      provider: 'mock',
      target: 'local',
      installed: true
    }
  ];
}

interface CuratedLocalModelSpec {
  id: string;
  displayName: string;
  description: string;
  paramsB: number;
  quantization: string;
  estimatedVramGb: number;
  estimatedRamGb: number;
  inputTokenLimit: number;
  outputTokenLimit: number;
  cpuFriendly: boolean;
}

// Compact 1-per-tier reference list used only for hardware-fit recommendations when no live local models are discovered.
const CURATED_LOCAL_MODELS: CuratedLocalModelSpec[] = [
  { id: 'llama-3.2-1b-instruct', displayName: 'Llama 3.2 1B', description: 'Ultra-lightweight 1B local model for CPU-only systems.', paramsB: 1, quantization: 'Q4_K_M', estimatedVramGb: 1.0, estimatedRamGb: 2.0, inputTokenLimit: 131072, outputTokenLimit: 4096, cpuFriendly: true },
  { id: 'qwen2.5-3b-instruct', displayName: 'Qwen 2.5 3B', description: 'Compact 3B local model for 8 GB+ RAM CPUs or entry GPUs.', paramsB: 3, quantization: 'Q4_K_M', estimatedVramGb: 2.3, estimatedRamGb: 4.0, inputTokenLimit: 32768, outputTokenLimit: 4096, cpuFriendly: true },
  { id: 'qwen2.5-coder-7b-instruct', displayName: 'Qwen 2.5 Coder 7B', description: '7B local coding model for 6–8 GB GPUs or 16 GB+ RAM.', paramsB: 7, quantization: 'Q4_K_M', estimatedVramGb: 5.0, estimatedRamGb: 8.0, inputTokenLimit: 131072, outputTokenLimit: 8192, cpuFriendly: true },
  { id: 'qwen2.5-coder-14b-instruct', displayName: 'Qwen 2.5 Coder 14B', description: '14B local coding model for 12–16 GB VRAM GPUs.', paramsB: 14, quantization: 'Q4_K_M', estimatedVramGb: 9.5, estimatedRamGb: 15.0, inputTokenLimit: 131072, outputTokenLimit: 8192, cpuFriendly: false },
  { id: 'qwen2.5-coder-32b-instruct', displayName: 'Qwen 2.5 Coder 32B', description: '32B local coding model for 24 GB+ VRAM GPUs.', paramsB: 32, quantization: 'Q4_K_M', estimatedVramGb: 20.5, estimatedRamGb: 32.0, inputTokenLimit: 131072, outputTokenLimit: 8192, cpuFriendly: false },
  { id: 'llama-3.3-70b-instruct', displayName: 'Llama 3.3 70B', description: '70B workstation local model for 48 GB+ VRAM or 64 GB+ unified memory.', paramsB: 70, quantization: 'Q4_K_M', estimatedVramGb: 42.0, estimatedRamGb: 64.0, inputTokenLimit: 131072, outputTokenLimit: 8192, cpuFriendly: false }
];

export function estimateModelParamsB(idOrName: string): number | null {
  const s = String(idOrName || '').toLowerCase();
  const explicitMatch = s.match(/(?:^|[-_/\s])e?(\d+(?:\.\d+)?)b(?=$|[-_/\s.])/i);
  if (explicitMatch) {
    const val = Number(explicitMatch[1]);
    if (Number.isFinite(val) && val > 0 && val <= 1000) return val;
  }
  if (/\bmini\b/i.test(s)) return 3.8;
  if (/\btiny\b/i.test(s)) return 1.1;
  return null;
}

/**
 * Evaluate how well a local model fits the detected host hardware (CPU-only vs GPU VRAM).
 */
export function evaluateModelHardwareFit(
  model: {
    id: string;
    provider?: string;
    paramsB?: number;
    estimatedVramGb?: number;
    estimatedRamGb?: number;
    quantization?: string;
  },
  hardware: HardwareProfile
): ModelHardwareFit {
  const prov = (model.provider || '').toLowerCase();
  if (prov === 'mock') {
    return {
      status: 'optimal',
      mode: 'simulator',
      estimatedRamGb: 0.1,
      reason: 'Built-in local simulator — runs on any CPU or GPU'
    };
  }

  const paramsB = model.paramsB ?? estimateModelParamsB(model.id) ?? 7;
  const quantization = model.quantization || 'Q4_K_M';
  const estVramGb = model.estimatedVramGb ?? Math.round((paramsB * 0.65 + 0.5) * 10) / 10;
  const estRamGb = model.estimatedRamGb ?? Math.round((paramsB * 0.78 + 1.5) * 10) / 10;

  if (hardware.hasGpu) {
    const mode = hardware.unifiedMemory ? 'unified' : 'gpu';
    const memLabel = hardware.unifiedMemory ? 'unified memory' : 'VRAM';
    const vram = hardware.totalVramGb;

    if (estVramGb <= vram * 0.85) {
      const isSweetSpot = paramsB >= hardware.recommendedMaxParamsB * 0.35 || vram <= 8;
      return {
        status: isSweetSpot ? 'optimal' : 'fits',
        mode,
        estimatedVramGb: estVramGb,
        estimatedRamGb: estRamGb,
        paramsB,
        quantization,
        reason: `${isSweetSpot ? 'Optimal' : 'Fits comfortably'} in ${vram} GB ${memLabel} (~${estVramGb} GB ${quantization})`
      };
    }

    if (estVramGb <= vram * 0.98) {
      return {
        status: 'tight',
        mode,
        estimatedVramGb: estVramGb,
        estimatedRamGb: estRamGb,
        paramsB,
        quantization,
        reason: `Tight fit in ${vram} GB ${memLabel} (~${estVramGb} GB ${quantization}; use shorter context)`
      };
    }

    if (estRamGb <= hardware.totalRamGb * 0.72 && paramsB <= 14) {
      return {
        status: 'tight',
        mode: 'cpu',
        estimatedVramGb: estVramGb,
        estimatedRamGb: estRamGb,
        paramsB,
        quantization,
        reason: `Exceeds ${vram} GB ${memLabel} — requires CPU/RAM offload (~${estRamGb} GB of ${hardware.totalRamGb} GB RAM)`
      };
    }

    return {
      status: 'unsupported',
      mode,
      estimatedVramGb: estVramGb,
      estimatedRamGb: estRamGb,
      paramsB,
      quantization,
      reason: `Requires ~${estVramGb} GB ${memLabel}; detected ${vram} GB`
    };
  }

  // CPU-only path
  const ram = hardware.totalRamGb;
  if (paramsB <= hardware.recommendedMaxParamsB && estRamGb <= ram * 0.65) {
    return {
      status: 'optimal',
      mode: 'cpu',
      estimatedVramGb: estVramGb,
      estimatedRamGb: estRamGb,
      paramsB,
      quantization,
      reason: `Optimal for CPU-only (${ram} GB RAM · ~${estRamGb} GB ${quantization})`
    };
  }

  if (estRamGb <= ram * 0.75 && paramsB <= 14) {
    return {
      status: 'fits',
      mode: 'cpu',
      estimatedVramGb: estVramGb,
      estimatedRamGb: estRamGb,
      paramsB,
      quantization,
      reason: `Runs on CPU (${ram} GB RAM · ~${estRamGb} GB ${quantization})`
    };
  }

  if (estRamGb <= ram * 0.88 && paramsB <= 14) {
    return {
      status: 'tight',
      mode: 'cpu',
      estimatedVramGb: estVramGb,
      estimatedRamGb: estRamGb,
      paramsB,
      quantization,
      reason: `Tight on CPU RAM (~${estRamGb} GB of ${ram} GB RAM; slower token/s)`
    };
  }

  return {
    status: 'unsupported',
    mode: 'cpu',
    estimatedVramGb: estVramGb,
    estimatedRamGb: estRamGb,
    paramsB,
    quantization,
    reason: `Too large for CPU-only ${ram} GB RAM (needs ~${estRamGb} GB RAM or ${estVramGb} GB GPU VRAM)`
  };
}

/**
 * List curated local models matched to the detected system's hardware capabilities.
 */
export function listHardwareMatchedLocalModels(
  hardware: HardwareProfile,
  options: { includeTight?: boolean; includeUnsupported?: boolean } = {}
): ModelCatalogEntry[] {
  const defaultProvider = hardware.recommendedRuntime === 'vllm' ? 'vllm' : 'lmstudio';
  const includeTight = options.includeTight === true;
  const includeUnsupported = options.includeUnsupported === true;

  const entries: ModelCatalogEntry[] = [];
  for (const spec of CURATED_LOCAL_MODELS) {
    const fit = evaluateModelHardwareFit(
      {
        id: spec.id,
        provider: defaultProvider,
        paramsB: spec.paramsB,
        estimatedVramGb: spec.estimatedVramGb,
        estimatedRamGb: spec.estimatedRamGb,
        quantization: spec.quantization
      },
      hardware
    );

    if (fit.status === 'unsupported' && !includeUnsupported) continue;
    if (fit.status === 'tight' && !includeTight && !includeUnsupported) continue;

    entries.push({
      id: spec.id,
      name: spec.id,
      displayName: spec.displayName,
      description: spec.description,
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      inputTokenLimit: spec.inputTokenLimit,
      outputTokenLimit: spec.outputTokenLimit,
      provider: defaultProvider,
      target: 'local',
      hardwareFit: fit,
      recommended: fit.status === 'optimal',
      installed: false
    });
  }

  // Sort: optimal first (larger capable models first for GPUs, or best-sized for CPU), then fits, then tight
  const rankStatus: Record<ModelHardwareFit['status'], number> = {
    optimal: 0,
    fits: 1,
    tight: 2,
    unsupported: 3
  };
  entries.sort((a, b) => {
    const sa = rankStatus[a.hardwareFit?.status || 'unsupported'];
    const sb = rankStatus[b.hardwareFit?.status || 'unsupported'];
    if (sa !== sb) return sa - sb;
    const pa = a.hardwareFit?.paramsB || 0;
    const pb = b.hardwareFit?.paramsB || 0;
    return pb - pa;
  });

  return entries;
}

export async function listCompatCloudModels(
  provider: 'deepseek' | 'kimi' | 'qwen' | 'glm' | 'huggingface',
  options: Record<string, any> = {}
): Promise<ModelCatalogEntry[]> {
  const config = options.config || loadConfig();
  const spec = COMPAT_SPECS[provider];
  const provCfg = config.providers?.[provider] || {};
  const apiKey = options.apiKey || provCfg.apiKey || spec.apiKeyEnvs.map((k) => process.env[k]).find(Boolean);
  const baseUrl = options.baseUrl || provCfg.baseUrl || spec.baseUrlEnvs.map((k) => process.env[k]).find(Boolean) || spec.baseUrl;

  const fallbackModels: ModelCatalogEntry[] = spec.fallback.map((m) => ({
    id: m.id,
    name: m.id,
    displayName: m.displayName,
    description: m.description,
    supportedGenerationMethods: ['generateContent', 'chat'],
    canGenerate: true,
    provider,
    target: 'cloud'
  }));

  if (!apiKey) {
    return fallbackModels;
  }

  try {
    const liveModels = await listOpenAIModels({
      provider,
      apiKeyEnv: spec.apiKeyEnvs[0],
      apiKey,
      baseUrl,
      onlyGenerative: options.onlyGenerative ?? true
    });
    if (liveModels.length === 0) return fallbackModels;
    if (provider === 'glm' && !liveModels.some((m) => m.id === 'glm-4.5-flash')) {
      return [fallbackModels[0], ...liveModels];
    }
    return liveModels;
  } catch {
    return fallbackModels;
  }
}
