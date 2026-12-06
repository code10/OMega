import {
  detectSystemHardware,
  type HardwareProfile,
  type RecommendedModelFormat
} from './deviceSpecs.js';
import { getHuggingFaceToken, parseHuggingFaceModelRef } from './huggingface.js';
import { PACKAGE_VERSION } from './config.js';

export type ModelFileFormat = 'gguf' | 'mlx' | 'nvfp4' | 'safetensors' | 'other';
export type QuantFamily = 'q4' | 'q5' | 'q6' | 'q8' | 'q2_q3' | 'fp4' | 'fp8' | 'fp16_bf16' | 'unknown';
export type ModelFitVerdict = 'best' | 'fits' | 'tight' | 'cpu-offload' | 'too-large' | 'incompatible';

export interface ParsedModelFile {
  filename: string;
  displayName: string;
  format: ModelFileFormat;
  quant: string;
  quantFamily: QuantFamily;
  recipe: string | null;
  sizeBytes: number;
  sizeGb: number;
  shardCount: number;
  uploader: string | null;
  isTrustedUploader: boolean;
}

export interface ScoredModelFile extends ParsedModelFile {
  score: number;
  verdict: ModelFitVerdict;
  verdictLabel: string;
  estimatedTotalMemoryGb: number;
  remainingHeadroomGb: number;
  reasons: string[];
  warnings: string[];
}

export interface CuratedLocalRecommendation {
  id: string;
  name: string;
  paramsB: number;
  role: string;
  format: RecommendedModelFormat;
  quant: string;
  estimatedSizeGb: number;
  recommendedRepo: string;
  ollamaTag: string;
  runCommand: string;
  fit: 'ideal' | 'fits' | 'tight';
  note: string;
}

export interface LocalRecommendationReport {
  hardware: HardwareProfile;
  recommendedFormat: RecommendedModelFormat;
  fallbackFormats: Array<RecommendedModelFormat | 'safetensors'>;
  recommendedQuant: string;
  recommendedApps: string[];
  safeModelBudgetGb: number;
  contextHeadroomGb: number;
  formatReason: string;
  recommendations: CuratedLocalRecommendation[];
  tips: string[];
}

export interface HfRepoRecommendation {
  repoId: string;
  revision: string;
  uploader: string;
  isTrustedUploader: boolean;
  hardware: HardwareProfile;
  totalCandidates: number;
  topPick: ScoredModelFile | null;
  candidates: ScoredModelFile[];
  advisories: string[];
}

const TRUSTED_UPLOADERS = new Set([
  'unsloth',
  'bartowski',
  'mlx-community',
  'nvidia',
  'qwen',
  'google',
  'meta-llama',
  'mistralai',
  'deepseek-ai',
  'microsoft',
  'lmstudio-community',
  'ggml-org',
  'maziyarpanahi',
  'mradermacher'
]);

const round1 = (n: number) => Math.round(n * 10) / 10;

function extractOwner(repoId?: string): string | null {
  if (!repoId) return null;
  const idx = repoId.indexOf('/');
  if (idx <= 0) return null;
  return repoId.slice(0, idx).trim();
}

export function isTrustedModelUploader(uploader?: string | null): boolean {
  if (!uploader) return false;
  return TRUSTED_UPLOADERS.has(uploader.trim().toLowerCase());
}

/**
 * Strip split-shard suffixes like `-00001-of-00003.gguf` to produce a logical model group key.
 */
function stripShardSuffix(filePath: string): { baseKey: string; isShard: boolean } {
  const ggufShard = filePath.match(/^(.+?)-(\d{5})-of-(\d{5})\.gguf$/i);
  if (ggufShard) {
    return { baseKey: `${ggufShard[1]}.gguf`, isShard: true };
  }
  const stShard = filePath.match(/^(.*?)model-(\d{5})-of-(\d{5})\.safetensors$/i);
  if (stShard) {
    return { baseKey: `${stShard[1]}model.safetensors`, isShard: true };
  }
  return { baseKey: filePath, isShard: false };
}

/**
 * Break a Hugging Face filename (and optional repoId) into format, quantization,
 * compression recipe, and uploader metadata.
 */
export function parseModelFilename(
  filename: string,
  sizeBytes = 0,
  repoId?: string,
  shardCount = 1
): ParsedModelFile {
  const cleanName = String(filename || '').trim();
  const baseName = cleanName.split('/').pop() || cleanName;
  const lower = cleanName.toLowerCase();
  const repoLower = String(repoId || '').toLowerCase();
  const combined = `${repoLower} ${lower}`;
  const uploader = extractOwner(repoId);

  let format: ModelFileFormat = 'other';
  if (lower.endsWith('.gguf')) {
    format = 'gguf';
  } else if (lower.endsWith('.safetensors') || lower === 'safetensors-weights') {
    if (/(^|[/_-])mlx([/_-]|$)|mlx-community/i.test(combined)) {
      format = 'mlx';
    } else if (/\bnvfp4\b|[_-]nvfp4\b/i.test(combined)) {
      format = 'nvfp4';
    } else {
      format = 'safetensors';
    }
  } else if (/\bnvfp4\b/i.test(combined)) {
    format = 'nvfp4';
  } else if (/(^|[/_-])mlx([/_-]|$)|mlx-community/i.test(combined)) {
    format = 'mlx';
  }

  let quant = 'Unknown';
  let quantFamily: QuantFamily = 'unknown';
  let recipe: string | null = null;

  if (format === 'gguf') {
    const ggufMatch = cleanName.match(
      /(?:^|[._\-/\s])(IQ[1-4]_(?:XXS|XS|S|M|NL)|Q[2-8]_K_(?:XL|L|M|S)|Q[2-8]_(?:0|1|K)|BF16|F16|F32)(?:[._\-/\s]|$)/i
    );
    if (ggufMatch) {
      quant = ggufMatch[1].toUpperCase();
      if (quant.startsWith('IQ4') || quant.startsWith('Q4')) quantFamily = 'q4';
      else if (quant.startsWith('Q5')) quantFamily = 'q5';
      else if (quant.startsWith('Q6')) quantFamily = 'q6';
      else if (quant.startsWith('Q8')) quantFamily = 'q8';
      else if (quant.startsWith('Q2') || quant.startsWith('Q3') || quant.startsWith('IQ2') || quant.startsWith('IQ3') || quant.startsWith('IQ1')) {
        quantFamily = 'q2_q3';
      } else if (quant === 'BF16' || quant === 'F16' || quant === 'F32') {
        quantFamily = 'fp16_bf16';
      }

      if (quant.startsWith('IQ')) recipe = 'IQ';
      else if (quant.endsWith('_K_XL')) recipe = 'K_XL';
      else if (quant.endsWith('_K_L')) recipe = 'K_L';
      else if (quant.endsWith('_K_M')) recipe = 'K_M';
      else if (quant.endsWith('_K_S')) recipe = 'K_S';
      else if (quant.endsWith('_K')) recipe = 'K';
      else if (quant.endsWith('_0') || quant.endsWith('_1')) recipe = quant.slice(-1);
    }
  } else if (format === 'mlx') {
    recipe = 'MLX';
    const bitMatch = combined.match(/(?:^|[._\-/\s])([2-8])\s*-?bit(?:[._\-/\s]|$)/i);
    if (bitMatch) {
      const bits = Number(bitMatch[1]);
      quant = `${bits}-bit MLX`;
      if (bits === 4) quantFamily = 'q4';
      else if (bits === 5) quantFamily = 'q5';
      else if (bits === 6) quantFamily = 'q6';
      else if (bits === 8) quantFamily = 'q8';
      else if (bits <= 3) quantFamily = 'q2_q3';
    } else if (/bf16|fp16/i.test(combined)) {
      quant = 'BF16 MLX';
      quantFamily = 'fp16_bf16';
    } else {
      quant = 'MLX';
    }
  } else if (format === 'nvfp4') {
    quant = 'NVFP4';
    quantFamily = 'fp4';
    recipe = 'NVFP4';
  } else if (format === 'safetensors') {
    recipe = 'RAW';
    if (/\bfp8\b/i.test(combined)) {
      quant = 'FP8 Safetensors';
      quantFamily = 'fp8';
    } else if (/\bfp4\b/i.test(combined)) {
      quant = 'FP4 Safetensors';
      quantFamily = 'fp4';
    } else if (/\b(?:awq|gptq|int4|4bit)\b/i.test(combined)) {
      quant = '4-bit Safetensors';
      quantFamily = 'q4';
    } else if (/\b(?:int8|8bit)\b/i.test(combined)) {
      quant = '8-bit Safetensors';
      quantFamily = 'q8';
    } else {
      quant = 'BF16/FP16 Safetensors';
      quantFamily = 'fp16_bf16';
    }
  }

  const sizeGb = sizeBytes > 0 ? round1(sizeBytes / (1024 ** 3)) : 0;
  return {
    filename: cleanName,
    displayName: shardCount > 1 ? `${baseName} (${shardCount} shards)` : baseName,
    format,
    quant,
    quantFamily,
    recipe,
    sizeBytes,
    sizeGb,
    shardCount,
    uploader,
    isTrustedUploader: isTrustedModelUploader(uploader)
  };
}

/**
 * Score a parsed model file against the detected machine's hardware profile.
 */
export function scoreModelFileForHardware(
  file: ParsedModelFile,
  hardware: HardwareProfile
): ScoredModelFile {
  const reasons: string[] = [];
  const warnings: string[] = [];
  let score = 50;

  const kvHeadroom = hardware.contextHeadroomGb;
  const totalMemoryPoolGb = hardware.hasGpu ? hardware.totalVramGb : hardware.totalRamGb;
  const estimatedTotalMemoryGb = file.sizeGb > 0 ? round1(file.sizeGb + kvHeadroom) : 0;
  const remainingHeadroomGb = file.sizeGb > 0 ? round1(totalMemoryPoolGb - file.sizeGb) : totalMemoryPoolGb;

  // 1. Hardware format compatibility
  let incompatible = false;
  if (file.format === 'mlx') {
    if (hardware.accelerator === 'metal' && hardware.unifiedMemory) {
      score += 24;
      reasons.push('Native MLX format runs fastest on Apple Silicon Metal.');
    } else {
      incompatible = true;
      score = 5;
      warnings.push('MLX models only run on Apple Silicon Macs (use GGUF or NVFP4 on this machine).');
    }
  } else if (file.format === 'nvfp4') {
    if (hardware.nvfp4Capable) {
      score += 24;
      reasons.push('Native NVFP4 gets hardware FP4 acceleration on Blackwell / RTX 50-series GPUs.');
    } else {
      incompatible = true;
      score = 10;
      warnings.push('NVFP4 requires an NVIDIA RTX 50-series / Blackwell or DGX Spark GPU (use GGUF instead).');
    }
  } else if (file.format === 'gguf') {
    if (hardware.recommendedFormat === 'gguf') {
      score += 20;
      reasons.push('GGUF is the ideal local format for this hardware (works with LM Studio & Ollama).');
    } else {
      score += 10;
      reasons.push(`GGUF works as a solid fallback (native ${hardware.recommendedFormat.toUpperCase()} is faster on this machine).`);
    }
  } else if (file.format === 'safetensors') {
    if (file.quantFamily === 'fp16_bf16') {
      score -= 18;
      warnings.push('Full-precision Safetensors uses much more memory than quantized GGUF/MLX/NVFP4 (OMega still supports it via `om run hf:...` if you have enough VRAM).');
    } else {
      score -= 4;
      reasons.push('Quantized Safetensors weights (supported directly by OMega).');
    }
  }

  // 2. Quantization & compression recipe quality
  if (!incompatible) {
    if (file.quant === 'Q4_K_M' || file.quant === 'Q4_K_L' || file.quant === 'Q4_K_XL') {
      score += 18;
      reasons.push(`${file.quant} is the sweet spot of speed, size, and accuracy.`);
    } else if (file.quant === 'IQ4_XS' || file.quant === 'IQ4_NL') {
      score += 14;
      reasons.push(`${file.quant} uses importance-matrix quantization for strong quality at slightly smaller size.`);
    } else if (file.quantFamily === 'fp4' && file.format === 'nvfp4') {
      score += 18;
      reasons.push('NVFP4 delivers 4-bit footprint with Blackwell FP4 speed.');
    } else if (file.quantFamily === 'q4') {
      score += 14;
      reasons.push(`${file.quant} offers the ideal 4-bit speed-to-quality balance.`);
    } else if (file.quantFamily === 'q5' || file.quantFamily === 'q6') {
      score += 11;
      reasons.push(`${file.quant} provides higher accuracy if you have spare memory headroom.`);
    } else if (file.quantFamily === 'q8') {
      score += 3;
      warnings.push('Q8 is nearly double the size of Q4 for minimal real-world quality gain.');
    } else if (file.quantFamily === 'q2_q3') {
      score -= 14;
      warnings.push(`${file.quant} heavily compresses weights and noticeably degrades coding/reasoning quality.`);
    } else if (file.quantFamily === 'fp16_bf16' && file.format === 'gguf') {
      score -= 16;
      warnings.push('Unquantized FP16/BF16 GGUF is unnecessarily large; pick Q4_K_M or Q4_K_L instead.');
    }
  }

  // 3. Trusted uploader bonus
  if (!incompatible && file.isTrustedUploader && file.uploader) {
    score += 6;
    reasons.push(`Published by trusted uploader (${file.uploader}).`);
  }

  // 4. Memory fit & KV-cache headroom check
  let verdict: ModelFitVerdict = 'fits';
  let verdictLabel = 'Fits';

  if (incompatible) {
    verdict = 'incompatible';
    verdictLabel = 'Incompatible Format';
  } else if (file.sizeGb > 0) {
    if (file.sizeGb <= hardware.safeModelBudgetGb) {
      score += 14;
      const leftover = round1(totalMemoryPoolGb - file.sizeGb);
      reasons.push(`Fits within your ${hardware.safeModelBudgetGb} GB safe budget (~${leftover} GB left for active conversation context).`);
      if (score >= 88) {
        verdict = 'best';
        verdictLabel = 'Best Pick';
      } else {
        verdict = 'fits';
        verdictLabel = 'Fits Comfortably';
      }
    } else if (file.sizeGb <= totalMemoryPoolGb * 0.96) {
      score -= 6;
      verdict = 'tight';
      verdictLabel = 'Tight Fit';
      warnings.push(`Leaves only ~${Math.max(0, remainingHeadroomGb)} GB for KV cache; reduce context length or pick a smaller quant.`);
    } else if (hardware.hasGpu && !hardware.unifiedMemory && file.sizeGb <= Math.max(1, hardware.totalRamGb - 4)) {
      score -= 22;
      verdict = 'cpu-offload';
      verdictLabel = 'CPU Offload (Slow)';
      warnings.push(`Exceeds ${hardware.totalVramGb} GB VRAM; layers will spill into system RAM and run significantly slower.`);
    } else {
      score -= 40;
      verdict = 'too-large';
      verdictLabel = 'Too Large';
      warnings.push(`Requires ~${file.sizeGb} GB weights (+ ${kvHeadroom} GB context), exceeding your ${totalMemoryPoolGb} GB memory pool.`);
    }
  } else {
    verdict = score >= 80 ? 'best' : 'fits';
    verdictLabel = verdict === 'best' ? 'Best Pick' : 'Fits';
  }

  const clampedScore = Math.max(0, Math.min(100, Math.round(score)));
  return {
    ...file,
    score: clampedScore,
    verdict,
    verdictLabel,
    estimatedTotalMemoryGb,
    remainingHeadroomGb,
    reasons,
    warnings
  };
}

interface CuratedModelSpec {
  id: string;
  name: string;
  paramsB: number;
  role: string;
  q4SizeGb: number;
  ggufRepo: string;
  mlxRepo: string;
  nvfp4Repo?: string;
  ollamaTag: string;
  note: string;
}

const CURATED_MODELS: CuratedModelSpec[] = [
  {
    id: 'qwen3-4b',
    name: 'Qwen3 4B',
    paramsB: 4,
    role: 'Fast everyday & lightweight coding agent',
    q4SizeGb: 2.7,
    ggufRepo: 'unsloth/Qwen3-4B-GGUF',
    mlxRepo: 'mlx-community/Qwen3-4B-4bit',
    ollamaTag: 'qwen3:4b',
    note: 'Snappy tool calling with generous context headroom on 4-8 GB setups.'
  },
  {
    id: 'gemma-3-4b',
    name: 'Gemma 3 4B Instruct',
    paramsB: 4,
    role: 'Compact general assistant',
    q4SizeGb: 2.8,
    ggufRepo: 'unsloth/gemma-3-4b-it-GGUF',
    mlxRepo: 'mlx-community/gemma-3-4b-it-4bit',
    ollamaTag: 'gemma3:4b',
    note: 'Great low-memory option for laptops and CPU-only machines.'
  },
  {
    id: 'qwen3-8b',
    name: 'Qwen3 8B',
    paramsB: 8,
    role: 'Balanced coding & reasoning agent',
    q4SizeGb: 5.2,
    ggufRepo: 'unsloth/Qwen3-8B-GGUF',
    mlxRepo: 'mlx-community/Qwen3-8B-4bit',
    ollamaTag: 'qwen3:8b',
    note: 'Best all-around 8B pick for 8-12 GB VRAM with room for 32k+ context.'
  },
  {
    id: 'qwen2.5-coder-7b',
    name: 'Qwen2.5-Coder 7B Instruct',
    paramsB: 7,
    role: 'Dedicated code editing & tool use',
    q4SizeGb: 4.7,
    ggufRepo: 'bartowski/Qwen2.5-Coder-7B-Instruct-GGUF',
    mlxRepo: 'mlx-community/Qwen2.5-Coder-7B-Instruct-4bit',
    ollamaTag: 'qwen2.5-coder:7b',
    note: 'Strong code accuracy at Q4_K_M without starving KV cache.'
  },
  {
    id: 'qwen3-14b',
    name: 'Qwen3 14B',
    paramsB: 14,
    role: 'High-accuracy coding & multi-step agent',
    q4SizeGb: 9.0,
    ggufRepo: 'unsloth/Qwen3-14B-GGUF',
    mlxRepo: 'mlx-community/Qwen3-14B-4bit',
    ollamaTag: 'qwen3:14b',
    note: 'Sweet spot for 12-16 GB VRAM or 16-24 GB Apple Silicon.'
  },
  {
    id: 'gemma-3-12b',
    name: 'Gemma 3 12B Instruct',
    paramsB: 12,
    role: 'Strong general & reasoning assistant',
    q4SizeGb: 7.5,
    ggufRepo: 'bartowski/google_gemma-3-12b-it-GGUF',
    mlxRepo: 'mlx-community/gemma-3-12b-it-4bit',
    ollamaTag: 'gemma3:12b',
    note: 'Leaves ample context memory on 12-16 GB GPUs.'
  },
  {
    id: 'qwen3-32b',
    name: 'Qwen3 32B',
    paramsB: 32,
    role: 'Workstation-grade coding & planning',
    q4SizeGb: 19.8,
    ggufRepo: 'unsloth/Qwen3-32B-GGUF',
    mlxRepo: 'mlx-community/Qwen3-32B-4bit',
    nvfp4Repo: 'nvidia/Qwen3-32B-NVFP4',
    ollamaTag: 'qwen3:32b',
    note: 'Ideal for 24-32 GB VRAM (RTX 4090 / 5090) or 36 GB+ Apple Silicon.'
  },
  {
    id: 'qwen2.5-coder-32b',
    name: 'Qwen2.5-Coder 32B Instruct',
    paramsB: 32,
    role: 'Heavyweight local coding specialist',
    q4SizeGb: 19.9,
    ggufRepo: 'bartowski/Qwen2.5-Coder-32B-Instruct-GGUF',
    mlxRepo: 'mlx-community/Qwen2.5-Coder-32B-Instruct-4bit',
    ollamaTag: 'qwen2.5-coder:32b',
    note: 'Top local coding accuracy on 24 GB+ GPUs and high-RAM Macs.'
  },
  {
    id: 'llama-3.3-70b',
    name: 'Llama 3.3 70B Instruct',
    paramsB: 70,
    role: 'Frontier-class local reasoning',
    q4SizeGb: 42.5,
    ggufRepo: 'bartowski/Llama-3.3-70B-Instruct-GGUF',
    mlxRepo: 'mlx-community/Llama-3.3-70B-Instruct-4bit',
    nvfp4Repo: 'nvidia/Llama-3.3-70B-Instruct-NVFP4',
    ollamaTag: 'llama3.3:70b',
    note: 'Best suited for 48-64 GB+ workstations, multi-GPU rigs, or 64 GB+ Apple Silicon.'
  }
];

/**
 * Build a complete local model recommendation report for a given HardwareProfile.
 */
export function buildLocalRecommendationReport(hardware: HardwareProfile): LocalRecommendationReport {
  const budget = hardware.safeModelBudgetGb;
  const totalPool = hardware.hasGpu ? hardware.totalVramGb : hardware.totalRamGb;
  const fmt = hardware.recommendedFormat;

  const matching: CuratedLocalRecommendation[] = [];
  for (const spec of CURATED_MODELS) {
    // Allow models that fit within safe budget or up to 94% of total pool (marked tight)
    if (spec.q4SizeGb > totalPool * 0.94) continue;
    const fit: 'ideal' | 'fits' | 'tight' =
      spec.q4SizeGb <= budget * 0.85
        ? 'ideal'
        : spec.q4SizeGb <= budget
          ? 'fits'
          : 'tight';

    const useNvfp4 = fmt === 'nvfp4' && Boolean(spec.nvfp4Repo);
    const actualFmt: RecommendedModelFormat = useNvfp4 ? 'nvfp4' : fmt === 'mlx' ? 'mlx' : 'gguf';
    const recommendedRepo =
      actualFmt === 'mlx'
        ? spec.mlxRepo
        : actualFmt === 'nvfp4'
          ? (spec.nvfp4Repo || spec.ggufRepo)
          : spec.ggufRepo;
    const quant =
      actualFmt === 'mlx'
        ? '4-bit MLX'
        : actualFmt === 'nvfp4'
          ? 'NVFP4'
          : 'Q4_K_M';

    const runCommand =
      actualFmt === 'mlx'
        ? `om --provider lmstudio --model ${spec.mlxRepo}`
        : `om --provider ollama --model ${spec.ollamaTag}`;

    matching.push({
      id: spec.id,
      name: spec.name,
      paramsB: spec.paramsB,
      role: spec.role,
      format: actualFmt,
      quant,
      estimatedSizeGb: spec.q4SizeGb,
      recommendedRepo,
      ollamaTag: spec.ollamaTag,
      runCommand,
      fit,
      note: spec.note
    });
  }

  // Prefer the largest comfortable models first (most capable that still fit well)
  matching.sort((a, b) => {
    const fitRank = { ideal: 0, fits: 1, tight: 2 };
    if (fitRank[a.fit] !== fitRank[b.fit]) return fitRank[a.fit] - fitRank[b.fit];
    return b.paramsB - a.paramsB;
  });

  // Ensure even ultra-low-memory machines get at least 1 ultra-compact pick
  if (matching.length === 0) {
    matching.push({
      id: 'qwen3-1.7b',
      name: 'Qwen3 1.7B',
      paramsB: 1.7,
      role: 'Ultra-compact local fallback',
      format: fmt === 'mlx' ? 'mlx' : 'gguf',
      quant: fmt === 'mlx' ? '4-bit MLX' : 'Q4_K_M',
      estimatedSizeGb: 1.2,
      recommendedRepo: fmt === 'mlx' ? 'mlx-community/Qwen3-1.7B-4bit' : 'unsloth/Qwen3-1.7B-GGUF',
      ollamaTag: 'qwen3:1.7b',
      runCommand: 'om --provider ollama --model qwen3:1.7b',
      fit: 'fits',
      note: 'Ultra-lightweight model for constrained RAM/VRAM environments.'
    });
  }

  const tips: string[] = [
    `Keep ~${hardware.contextHeadroomGb} GB of memory free for the active conversation KV cache instead of maxing out ${hardware.hasGpu ? 'VRAM' : 'RAM'}.`,
    `Target ${hardware.recommendedFormat.toUpperCase()} (${hardware.recommendedQuant}) from trusted uploaders like Unsloth, bartowski, or mlx-community; avoid Q2/Q3 unless memory is severely constrained.`,
    'Skip massive full-precision Safetensors downloads when VRAM is limited—though OMega continues to support raw Safetensors natively via `om run hf:<repo>` whenever you want them.',
    `If a brand-new model fails to load on release day, update your local runtime (${hardware.recommendedApps.join(' / ')}) so it has the latest architecture support.`
  ];

  return {
    hardware,
    recommendedFormat: hardware.recommendedFormat,
    fallbackFormats: hardware.fallbackFormats,
    recommendedQuant: hardware.recommendedQuant,
    recommendedApps: hardware.recommendedApps,
    safeModelBudgetGb: hardware.safeModelBudgetGb,
    contextHeadroomGb: hardware.contextHeadroomGb,
    formatReason: hardware.formatReason,
    recommendations: matching.slice(0, 5),
    tips
  };
}

/**
 * Inspect a Hugging Face repository's files and score every model weight file
 * against the user's hardware profile.
 */
export async function inspectHuggingFaceRepoForHardware(
  repoInput: string,
  hardware?: HardwareProfile,
  options: { token?: string; fetchImpl?: typeof fetch } = {}
): Promise<HfRepoRecommendation> {
  const ref = parseHuggingFaceModelRef(repoInput, { allowBareRepoId: true });
  if (!ref) {
    throw new Error(`Invalid Hugging Face repository reference: '${repoInput}'. Expected 'owner/model' or 'hf:owner/model'.`);
  }

  const hw = hardware || (await detectSystemHardware());
  const fetchFn = options.fetchImpl || fetch;
  const token = getHuggingFaceToken(options.token);
  const headers: Record<string, string> = {
    'User-Agent': `omega-harness/${PACKAGE_VERSION}`
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const treeUrl = `https://huggingface.co/api/models/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.modelName)}/tree/${encodeURIComponent(ref.revision)}?recursive=true`;
  const res = await fetchFn(treeUrl, { headers });
  if (!res.ok) {
    const hint =
      res.status === 401 || res.status === 403
        ? ' (gated or private repo — set HF_TOKEN to inspect it)'
        : res.status === 404
          ? ' (repository or revision not found)'
          : '';
    throw new Error(`Hugging Face API returned HTTP ${res.status} for ${ref.repoId}${hint}`);
  }

  const rawEntries = (await res.json()) as Array<{
    type?: string;
    path?: string;
    size?: number;
    lfs?: { size?: number };
  }>;

  // Group files into logical model candidates (collapsing split GGUF shards and multi-shard Safetensors)
  const grouped = new Map<string, { filename: string; sizeBytes: number; shardCount: number }>();

  for (const entry of Array.isArray(rawEntries) ? rawEntries : []) {
    if (entry.type !== 'file' || !entry.path) continue;
    const p = entry.path;
    const lower = p.toLowerCase();
    const bytes = Number(entry.lfs?.size ?? entry.size ?? 0) || 0;

    if (lower.endsWith('.gguf')) {
      // Skip tiny mmproj vision projector files from main LLM scoring
      if (/mmproj/i.test(lower)) continue;
      const { baseKey } = stripShardSuffix(p);
      const prev = grouped.get(baseKey);
      if (prev) {
        prev.sizeBytes += bytes;
        prev.shardCount += 1;
      } else {
        grouped.set(baseKey, { filename: baseKey, sizeBytes: bytes, shardCount: 1 });
      }
    } else if (lower.endsWith('.safetensors')) {
      // Group safetensors weights in the same directory into one logical candidate
      const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
      const key = dir ? `${dir}/model.safetensors` : 'model.safetensors';
      const prev = grouped.get(key);
      if (prev) {
        prev.sizeBytes += bytes;
        prev.shardCount += 1;
      } else {
        grouped.set(key, { filename: key, sizeBytes: bytes, shardCount: 1 });
      }
    }
  }

  const candidates: ScoredModelFile[] = [];
  for (const item of grouped.values()) {
    const parsed = parseModelFilename(item.filename, item.sizeBytes, ref.repoId, item.shardCount);
    candidates.push(scoreModelFileForHardware(parsed, hw));
  }

  // Sort best fit first
  const verdictOrder: Record<ModelFitVerdict, number> = {
    best: 0,
    fits: 1,
    tight: 2,
    'cpu-offload': 3,
    'too-large': 4,
    incompatible: 5
  };
  candidates.sort((a, b) => {
    if (verdictOrder[a.verdict] !== verdictOrder[b.verdict]) {
      return verdictOrder[a.verdict] - verdictOrder[b.verdict];
    }
    if (b.score !== a.score) return b.score - a.score;
    return a.sizeGb - b.sizeGb;
  });

  const topPick =
    candidates.find((c) => c.verdict === 'best' || c.verdict === 'fits' || c.verdict === 'tight') ||
    candidates[0] ||
    null;

  const advisories: string[] = [];
  if (candidates.length === 0) {
    advisories.push('No GGUF, MLX, NVFP4, or Safetensors weight files were found in this repository.');
  } else if (candidates.every((c) => c.format === 'safetensors')) {
    const targetFmt = hw.recommendedFormat.toUpperCase();
    const suggestion =
      hw.recommendedFormat === 'mlx'
        ? `mlx-community/${ref.modelName}-4bit`
        : `unsloth/${ref.modelName}-GGUF (or bartowski/${ref.modelName}-GGUF)`;
    advisories.push(
      `This repo only contains raw Safetensors weights. For faster local inference on your machine, look for a ${targetFmt} build such as ${suggestion}. You can still run raw Safetensors directly with \`om run hf:${ref.repoId}\`.`
    );
  } else if (topPick && (topPick.verdict === 'too-large' || topPick.verdict === 'cpu-offload')) {
    advisories.push(
      `Even the smallest viable file (${topPick.displayName}, ${topPick.sizeGb} GB) exceeds your ${hw.safeModelBudgetGb} GB safe budget. Consider a smaller parameter count (~${hw.recommendedMaxParamsB}B max).`
    );
  } else if (topPick && topPick.verdict === 'incompatible') {
    advisories.push(
      `This repository's format (${topPick.format.toUpperCase()}) does not match your hardware. Look for a ${hw.recommendedFormat.toUpperCase()} version instead.`
    );
  }

  return {
    repoId: ref.repoId,
    revision: ref.revision,
    uploader: ref.owner,
    isTrustedUploader: isTrustedModelUploader(ref.owner),
    hardware: hw,
    totalCandidates: candidates.length,
    topPick,
    candidates,
    advisories
  };
}
