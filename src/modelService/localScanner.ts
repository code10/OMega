import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelCatalogEntry } from './catalog.js';

export type DetectedLocalModelFormat =
  | 'gguf'
  | 'safetensors'
  | 'onnx'
  | 'uqff'
  | 'mlx'
  | 'nvfp4'
  | 'ggml'
  | 'pytorch-bin'
  | 'pytorch-pickle';

export type BinaryMagicFormat =
  | 'gguf'
  | 'ggml'
  | 'safetensors'
  | 'onnx'
  | 'uqff'
  | 'pytorch-pickle';

const IGNORED_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'out',
  'coverage',
  'target',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.om_snapshots',
  '.om-worktrees',
  'offload_cache',
  'appdata',
  'library',
  '$recycle.bin',
  'system volume information',
  '.trash',
  '.locks',
  'blobs'
]);

const NON_GENERATIVE_NAME_RE =
  /(?:^|[-_/\s.])(all-minilm|bge-(?:small|base|large|m3|reranker)|e5-(?:small|base|large|mistral)|gte-(?:small|base|large)|nomic-embed|mxbai-embed|jina-embeddings|jina-reranker|ms-marco-minilm|snowflake-arctic-embed|whisper[-_]|wav2vec2|clip-vit|siglip)(?:$|[-_/\s.])/i;

const GENERATIVE_ARCH_RE =
  /(?:CausalLM|ConditionalGeneration|LMHead|ForMultimodalLM|ForImageTextToText|ForVisualQuestionAnswering|Vision2Seq|ChatModel|GPT|RWKV|Mamba|Falcon|MPT|Bloom|OPT|Llama|Mistral|Mixtral|Qwen|Gemma|Phi|Deepseek|InternLM|Baichuan|Yi|Command|Cohere|Olmo|Granite|Exaone|SmolLM|Starcoder|CodeGen|ChatGLM|GLM|Lfm|Nemotron|Jamba|Minitron)/i;

const NON_GENERATIVE_CONDITIONAL_ARCH_RE =
  /^(?:Whisper|Speech2Text|SeamlessM4T|Musicgen|AudioLDM|TrOCR|Donut)/i;

const NON_GENERATIVE_MODEL_TYPES = new Set([
  'bert',
  'roberta',
  'xlm-roberta',
  'mpnet',
  'deberta',
  'deberta-v2',
  'distilbert',
  'electra',
  'albert',
  'modernbert',
  'nomic_bert',
  'whisper',
  'wav2vec2',
  'hubert',
  'clip',
  'siglip',
  'dino',
  'dinov2',
  'vit',
  'swin',
  'resnet',
  'laya'
]);

/**
 * Inspect the first 64 bytes of a file on disk to identify its true AI weight format
 * independent of filename extensions (e.g., extensionless Ollama `sha256-*` GGUF blobs).
 */
export function detectModelFileMagic(filePath: string): BinaryMagicFormat | null {
  let fd: number | null = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < 4) return null;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(Math.min(64, st.size));
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead < 4) return null;

    // 1. GGUF magic: ASCII "GGUF" (0x47 0x47 0x55 0x46)
    if (buf[0] === 0x47 && buf[1] === 0x47 && buf[2] === 0x55 && buf[3] === 0x46) {
      return 'gguf';
    }

    // 2. Legacy GGML / GGMF / GGJT / GGLA magic headers
    const magic4 = buf.subarray(0, 4).toString('latin1');
    if (
      magic4 === 'ggml' ||
      magic4 === 'ggmf' ||
      magic4 === 'ggjt' ||
      magic4 === 'ggla' ||
      magic4 === 'lmgg' ||
      magic4 === 'fmgg' ||
      magic4 === 'tjgg' ||
      magic4 === 'algg'
    ) {
      return 'ggml';
    }

    // 3. UQFF magic or extension check
    if (magic4 === 'UQFF' || filePath.toLowerCase().endsWith('.uqff')) {
      return 'uqff';
    }

    // 4. Safetensors binary header: 8-byte LE uint64 JSON header length + '{' JSON start
    if (bytesRead >= 10) {
      const headerLen = buf.readBigUInt64LE(0);
      if (headerLen >= 2n && headerLen <= 100_000_000n && buf[8] === 0x7b) {
        const b9 = buf[9];
        if (b9 === 0x22 || b9 === 0x7d || b9 === 0x20 || b9 === 0x0a || b9 === 0x0d || b9 === 0x09) {
          return 'safetensors';
        }
      }
    }

    // 5. Python Pickle opcode (PROTO 2..5) or PyTorch torch.save ZIP container
    if (buf[0] === 0x80 && buf[1] >= 2 && buf[1] <= 5) {
      return 'pytorch-pickle';
    }
    const lowerPath = filePath.toLowerCase();
    if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
      const headerAscii = buf.toString('latin1');
      if (
        lowerPath.endsWith('.pt') ||
        lowerPath.endsWith('.pth') ||
        lowerPath.endsWith('.bin') ||
        lowerPath.endsWith('.ckpt') ||
        headerAscii.includes('data.pkl') ||
        headerAscii.includes('version')
      ) {
        return 'pytorch-pickle';
      }
    }

    // 6. ONNX protobuf ModelProto wire header (field 1 ir_version varint 1..20)
    if (
      buf[0] === 0x08 &&
      buf[1] >= 1 &&
      buf[1] <= 20 &&
      (buf[2] === 0x12 || buf[2] === 0x1a || buf[2] === 0x22 || buf[2] === 0x3a)
    ) {
      if (lowerPath.endsWith('.onnx') || buf.toString('latin1').toLowerCase().includes('onnx')) {
        return 'onnx';
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return null;
}

/**
 * Check whether a file is a runnable GGUF LLM weight file (by `.gguf` extension or `"GGUF"` magic bytes),
 * excluding `mmproj` vision projector sidecars.
 */
export function isGgufWeightFile(filePath: string): boolean {
  if (!filePath) return false;
  const base = path.basename(filePath).toLowerCase();
  if (base.includes('mmproj')) return false;
  if (base.endsWith('.gguf')) return true;
  // Support extensionless GGUF blobs (e.g. Ollama `sha256-...` weight blobs)
  const ext = path.extname(base);
  if (!ext || /^sha256[-_]/i.test(base) || ext === '.bin' || ext === '.blob') {
    return detectModelFileMagic(filePath) === 'gguf';
  }
  return false;
}

/**
 * Determine whether a Hugging Face `config.json` + model name represents a generative chat/text/multimodal LLM
 * (filtering out pure embedding models, rerankers, speech-to-text encoders, and sequence classifiers).
 */
export function isGenerativeModelConfig(cfg: Record<string, any>, nameHint = ''): boolean {
  if (nameHint && NON_GENERATIVE_NAME_RE.test(nameHint)) {
    return false;
  }
  const modelType = String(cfg?.model_type || '').trim().toLowerCase();
  if (modelType && NON_GENERATIVE_MODEL_TYPES.has(modelType)) {
    return false;
  }
  if (Array.isArray(cfg?.architectures) && cfg.architectures.length > 0) {
    const archs = cfg.architectures.map((a: unknown) => String(a || '').trim()).filter(Boolean);
    if (archs.length > 0) {
      const hasNonGenCond = archs.some((a) => NON_GENERATIVE_CONDITIONAL_ARCH_RE.test(a));
      if (hasNonGenCond) return false;
      const hasGenerative = archs.some((a) => GENERATIVE_ARCH_RE.test(a));
      if (!hasGenerative) return false;
    }
  }
  return true;
}

export function normalizeLocalModelId(rawName: string): string {
  return rawName
    .trim()
    .replace(/\.(?:gguf|ggml|onnx|safetensors|uqff|pt|pth|bin)$/i, '')
    .toLowerCase()
    .replace(/\s+/g, '-');
}

export function pickPreferredGgufFile(dirPath: string, ggufFiles: string[]): string {
  const rank = (name: string): number => {
    const up = name.toUpperCase();
    if (up.includes('Q4_K_M')) return 0;
    if (up.includes('Q4_K_S') || up.includes('IQ4_')) return 1;
    if (up.includes('Q5_K_M') || up.includes('Q5_K_S')) return 2;
    if (up.includes('Q6_K')) return 3;
    if (up.includes('Q8_0')) return 4;
    if (up.includes('Q3_K') || up.includes('IQ3_')) return 5;
    if (up.includes('Q2_K') || up.includes('IQ2_')) return 6;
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

export function detectSafetensorsQuantization(cfg: Record<string, any>, folderName: string): string | undefined {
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

function listRegularFileNames(dirPath: string): string[] {
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

const GENERIC_COLLECTION_DIR_RE = /^(?:desktop|downloads|documents|models?|local[_-]?models?|gguf|onnx|safetensors|llm|ai|weights)$/i;

export interface InspectLocalModelOptions {
  explicitId?: string;
  explicitDisplayName?: string;
  sourceLabel?: string;
  mmprojPath?: string;
}

/**
 * Inspect any local file or directory and detect its AI model format (`.gguf`, `.safetensors`,
 * `.onnx`, `.uqff`, `.ggml`, `mlx`, `pytorch-bin`, or extensionless `GGUF` magic-byte blobs).
 */
export function inspectLocalModelPath(
  targetPath: string,
  options: InspectLocalModelOptions = {}
): ModelCatalogEntry | null {
  if (!targetPath || !fs.existsSync(targetPath)) return null;
  try {
    const stat = fs.statSync(targetPath);

    // 1. Standalone model file (.gguf, extensionless GGUF blob, .uqff, .onnx, .ggml, or .pt/.pth)
    if (stat.isFile()) {
      const baseName = path.basename(targetPath);
      const lower = baseName.toLowerCase();
      if (lower.includes('mmproj')) return null;

      let detectedFormat: DetectedLocalModelFormat | null = null;
      if (isGgufWeightFile(targetPath)) {
        detectedFormat = 'gguf';
      } else if (lower.endsWith('.uqff')) {
        detectedFormat = 'uqff';
      } else if (lower.endsWith('.onnx')) {
        detectedFormat = 'onnx';
      } else if (lower.endsWith('.ggml') || detectModelFileMagic(targetPath) === 'ggml') {
        detectedFormat = 'ggml';
      } else if (lower.endsWith('.safetensors') || detectModelFileMagic(targetPath) === 'safetensors') {
        detectedFormat = 'safetensors';
      } else if ((lower.endsWith('.pt') || lower.endsWith('.pth')) && detectModelFileMagic(targetPath) === 'pytorch-pickle') {
        detectedFormat = 'pytorch-pickle';
      }

      if (!detectedFormat) return null;

      const rawLabel = options.explicitDisplayName || baseName.replace(/\.(?:gguf|ggml|onnx|safetensors|uqff|pt|pth)$/i, '');
      if (NON_GENERATIVE_NAME_RE.test(rawLabel)) return null;

      const id = options.explicitId || normalizeLocalModelId(rawLabel);
      const weightGb = stat.size > 0 ? Math.round((stat.size / (1024 ** 3)) * 10) / 10 : 0;
      const sizeNote = weightGb > 0 ? `, ${weightGb} GB on disk` : '';
      const runtimeLabel =
        detectedFormat === 'gguf'
          ? `${options.sourceLabel || 'GGUF'} llama.cpp`
          : detectedFormat === 'onnx'
            ? 'ONNX in-process'
            : detectedFormat === 'pytorch-pickle'
              ? 'Legacy PyTorch pickle (convert to GGUF/Safetensors)'
              : `${detectedFormat.toUpperCase()} mistral.rs`;
      const badge = options.sourceLabel || detectedFormat.toUpperCase();

      return {
        id,
        name: id,
        displayName: `${rawLabel} (Local ${badge})`,
        description: `Installed local model (${runtimeLabel}${sizeNote}) — Python-free native execution at ${targetPath}`,
        supportedGenerationMethods: ['generateContent'],
        canGenerate: detectedFormat !== 'pytorch-pickle',
        inputTokenLimit: 32768,
        outputTokenLimit: 8192,
        provider: 'local',
        target: 'local',
        localPath: targetPath,
        format: detectedFormat,
        ...(options.mmprojPath ? { capabilities: ['vision'], mmprojPath: options.mmprojPath } : {}),
        installed: true
      } as ModelCatalogEntry;
    }

    if (!stat.isDirectory()) return null;

    // 2. Model directory inspection (only inspect regular files, never subdirectories named *.gguf)
    const files = listRegularFileNames(targetPath);
    const safetensorsFiles = files.filter((f) => f.toLowerCase().endsWith('.safetensors'));
    const uqffFiles = files.filter((f) => f.toLowerCase().endsWith('.uqff'));
    const ggufFiles = files.filter((f) => {
      const low = f.toLowerCase();
      return low.endsWith('.gguf') && !low.includes('mmproj');
    });
    const ggmlFiles = files.filter((f) => {
      const low = f.toLowerCase();
      return low.endsWith('.ggml') || (low.endsWith('.bin') && low.includes('ggml'));
    });
    const onnxFiles = files.filter((f) => f.toLowerCase().endsWith('.onnx'));
    const onnxSubDir = path.join(targetPath, 'onnx');
    const subOnnxFiles =
      fs.existsSync(onnxSubDir) && fs.statSync(onnxSubDir).isDirectory()
        ? listRegularFileNames(onnxSubDir).filter((f) => f.toLowerCase().endsWith('.onnx'))
        : [];
    const pytorchBinFiles = files.filter((f) => /^(?:pytorch_model|consolidated|adapter_model).*\.bin$/i.test(f));

    const isOnnx = onnxFiles.length > 0 || subOnnxFiles.length > 0;
    const isGguf = ggufFiles.length > 0;
    const isUqff = uqffFiles.length > 0;
    const isGgml = ggmlFiles.length > 0;
    const shardCount = safetensorsFiles.length;
    const hasConfigJson = files.includes('config.json');
    const isPytorchBin = shardCount === 0 && !isGguf && !isOnnx && !isUqff && !isGgml && hasConfigJson && pytorchBinFiles.length > 0;

    if (shardCount === 0 && !isOnnx && !isGguf && !isUqff && !isGgml && !isPytorchBin) {
      return null;
    }

    let cfg: Record<string, any> = {};
    const cfgPath = path.join(targetPath, 'config.json');
    if (hasConfigJson) {
      try {
        cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      } catch {
        cfg = {};
      }
    }

    const folderName = path.basename(targetPath);
    const displayBase = options.explicitDisplayName || folderName.replace(/\.gguf$/i, '');
    if (!isGenerativeModelConfig(cfg, displayBase)) {
      return null;
    }

    let totalWeightBytes = 0;
    if (isGguf && shardCount === 0 && !isOnnx && !isUqff) {
      const preferredGguf = pickPreferredGgufFile(targetPath, ggufFiles);
      try {
        totalWeightBytes = fs.statSync(path.join(targetPath, preferredGguf)).size;
      } catch {}
    } else {
      for (const f of [...safetensorsFiles, ...uqffFiles, ...onnxFiles, ...ggmlFiles, ...pytorchBinFiles]) {
        try {
          totalWeightBytes += fs.statSync(path.join(targetPath, f)).size;
        } catch {}
      }
      for (const sf of subOnnxFiles) {
        try {
          totalWeightBytes += fs.statSync(path.join(onnxSubDir, sf)).size;
        } catch {}
      }
    }

    const id = options.explicitId || normalizeLocalModelId(displayBase);
    const isPureGguf = isGguf && shardCount === 0 && !isOnnx && !isUqff;
    const isMlx =
      !isOnnx &&
      !isPureGguf &&
      !isUqff &&
      (files.some((f) => f === 'weights.npz' || f === 'mlx_config.json') ||
        (Boolean(cfg.quantization) && /mlx/i.test(folderName)));
    const quantTag = !isPureGguf && !isOnnx ? detectSafetensorsQuantization(cfg, displayBase) : undefined;

    const localFormat: DetectedLocalModelFormat = isPureGguf
      ? 'gguf'
      : isOnnx
        ? 'onnx'
        : isUqff
          ? 'uqff'
          : isGgml
            ? 'ggml'
            : isMlx
              ? 'mlx'
              : quantTag === 'NVFP4'
                ? 'nvfp4'
                : isPytorchBin
                  ? 'pytorch-bin'
                  : 'safetensors';

    const arch =
      cfg.architectures?.[0] ||
      cfg.model_type ||
      localFormat;
    const maxPos =
      cfg.text_config?.max_position_embeddings ||
      cfg.max_position_embeddings ||
      (isPureGguf ? 32768 : 131072);
    const weightGb = totalWeightBytes > 0 ? Math.round((totalWeightBytes / (1024 ** 3)) * 10) / 10 : 0;
    const sizeNote = weightGb > 0 ? `, ${weightGb} GB on disk` : '';

    const formatNote = isPureGguf
      ? `GGUF llama.cpp${ggufFiles.length > 1 ? ` (${ggufFiles.length} quants, auto-selected)` : ''}`
      : isOnnx
        ? 'ONNX in-process'
        : isUqff
          ? `UQFF mistral.rs (${uqffFiles.length} shard${uqffFiles.length === 1 ? '' : 's'})`
          : isGgml
            ? 'GGML mistral.rs'
            : isPytorchBin
              ? `PyTorch HF bin (${pytorchBinFiles.length} shard${pytorchBinFiles.length === 1 ? '' : 's'})`
              : `${shardCount} safetensors shard${shardCount === 1 ? '' : 's'}${quantTag ? `, ${quantTag}` : ''}`;

    const badgeParts: string[] = [];
    if (options.sourceLabel) badgeParts.push(options.sourceLabel);
    if (isPureGguf) badgeParts.push('GGUF');
    else if (isOnnx) badgeParts.push('ONNX');
    else if (isUqff) badgeParts.push('UQFF');
    else if (quantTag) badgeParts.push(quantTag);
    const badgeStr = badgeParts.length > 0 ? ` ${badgeParts.join(' ')}` : '';

    const hasVision =
      files.some((f) => f.toLowerCase().includes('mmproj') && f.toLowerCase().endsWith('.gguf')) ||
      files.includes('processor_config.json') ||
      files.includes('preprocessor_config.json');

    return {
      id,
      name: id,
      displayName: `${displayBase} (Local${badgeStr})`,
      description: `Installed local model (${formatNote}${sizeNote}, ${arch}) — Python-free native execution at ${targetPath}`,
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      inputTokenLimit: maxPos,
      outputTokenLimit: 8192,
      provider: 'local',
      target: 'local',
      localPath: targetPath,
      format: localFormat,
      ...(quantTag ? { quantization: quantTag } : {}),
      ...(hasVision ? { capabilities: ['vision'] } : {}),
      installed: true
    };
  } catch {
    return null;
  }
}

/**
 * Resolve the primary runtime format for any local model file or folder so `LocalDirectProvider`
 * can route it to the matching Python-free native engine.
 */
export function detectLocalModelRuntimeFormat(modelPath: string): DetectedLocalModelFormat {
  if (!modelPath || !fs.existsSync(modelPath)) return 'safetensors';
  try {
    const stat = fs.statSync(modelPath);
    if (stat.isFile()) {
      const lower = path.basename(modelPath).toLowerCase();
      if (isGgufWeightFile(modelPath)) return 'gguf';
      if (lower.endsWith('.onnx') || detectModelFileMagic(modelPath) === 'onnx') return 'onnx';
      if (lower.endsWith('.uqff')) return 'uqff';
      if (lower.endsWith('.ggml') || detectModelFileMagic(modelPath) === 'ggml') return 'ggml';
      if ((lower.endsWith('.pt') || lower.endsWith('.pth')) && detectModelFileMagic(modelPath) === 'pytorch-pickle') {
        return 'pytorch-pickle';
      }
      return 'safetensors';
    }
    if (stat.isDirectory()) {
      const files = listRegularFileNames(modelPath);
      if (files.some((f) => f.toLowerCase().endsWith('.gguf') && !f.toLowerCase().includes('mmproj'))) {
        return 'gguf';
      }
      if (files.some((f) => f.toLowerCase().endsWith('.onnx'))) return 'onnx';
      const onnxSub = path.join(modelPath, 'onnx');
      if (
        fs.existsSync(onnxSub) &&
        fs.statSync(onnxSub).isDirectory() &&
        listRegularFileNames(onnxSub).some((f) => f.toLowerCase().endsWith('.onnx'))
      ) {
        return 'onnx';
      }
      if (files.some((f) => f.toLowerCase().endsWith('.uqff'))) return 'uqff';
      if (files.some((f) => f.toLowerCase().endsWith('.ggml'))) return 'ggml';
      if (files.some((f) => f.toLowerCase().endsWith('.safetensors'))) return 'safetensors';
      if (files.includes('config.json') && files.some((f) => /\.bin$/i.test(f))) return 'pytorch-bin';
      if (files.some((f) => /\.(?:pt|pth)$/i.test(f))) return 'pytorch-pickle';
    }
  } catch {}
  return 'safetensors';
}

interface ScanRootSpec {
  dir: string;
  maxDepth: number;
  sourceLabel?: string;
}

function getDefaultHostScanSpecs(): ScanRootSpec[] {
  if (process.env.OM_DISABLE_HOST_MODEL_SCAN === '1') {
    return [];
  }
  const home = os.homedir();
  const specs: ScanRootSpec[] = [
    { dir: path.join(home, 'Desktop'), maxDepth: 2 },
    { dir: path.join(home, 'Downloads'), maxDepth: 2 },
    { dir: path.join(home, 'models'), maxDepth: 3 },
    { dir: path.join(home, 'Documents', 'models'), maxDepth: 3 },
    { dir: path.join(home, '.cache', 'omega', 'models'), maxDepth: 3 },
    { dir: path.join(home, '.lmstudio', 'models'), maxDepth: 3, sourceLabel: 'LM Studio' },
    { dir: path.join(home, '.cache', 'lm-studio', 'models'), maxDepth: 3, sourceLabel: 'LM Studio' },
    { dir: path.join(home, 'jan', 'models'), maxDepth: 3, sourceLabel: 'Jan' },
    { dir: path.join(home, '.jan', 'models'), maxDepth: 3, sourceLabel: 'Jan' },
    { dir: path.join(process.cwd(), 'models'), maxDepth: 3 }
  ];

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    specs.push({ dir: path.join(localAppData, 'nomic.ai', 'GPT4All'), maxDepth: 2, sourceLabel: 'GPT4All' });
  } else if (process.platform === 'darwin') {
    specs.push({
      dir: path.join(home, 'Library', 'Application Support', 'nomic.ai', 'GPT4All'),
      maxDepth: 2,
      sourceLabel: 'GPT4All'
    });
  } else {
    specs.push({ dir: path.join(home, '.local', 'share', 'nomic.ai', 'GPT4All'), maxDepth: 2, sourceLabel: 'GPT4All' });
  }

  const unique: ScanRootSpec[] = [];
  const seen = new Set<string>();
  for (const s of specs) {
    const resolved = path.resolve(s.dir);
    const key = resolved.toLowerCase();
    if (!seen.has(key) && fs.existsSync(resolved)) {
      seen.add(key);
      unique.push({ ...s, dir: resolved });
    }
  }
  return unique;
}

/**
 * Scan Hugging Face's standard local Hub cache (`~/.cache/huggingface/hub/models--<owner>--<repo>/snapshots/<rev>`).
 */
export function scanHuggingFaceHubCache(hubRootDir?: string): ModelCatalogEntry[] {
  const defaultHub =
    process.env.HF_HUB_CACHE ||
    (process.env.HF_HOME ? path.join(process.env.HF_HOME, 'hub') : path.join(os.homedir(), '.cache', 'huggingface', 'hub'));
  const hubDir = path.resolve(hubRootDir || defaultHub);
  if (!fs.existsSync(hubDir)) return [];

  const found: ModelCatalogEntry[] = [];
  try {
    for (const dirent of fs.readdirSync(hubDir, { withFileTypes: true })) {
      if (!dirent.isDirectory() || !dirent.name.startsWith('models--')) continue;
      const parts = dirent.name.slice('models--'.length).split('--').filter(Boolean);
      if (parts.length < 2) continue;
      const owner = parts[0];
      const repoName = parts.slice(1).join('--');
      const repoRoot = path.join(hubDir, dirent.name);
      const snapshotsRoot = path.join(repoRoot, 'snapshots');
      if (!fs.existsSync(snapshotsRoot)) continue;

      let snapshotDir = '';
      const refMain = path.join(repoRoot, 'refs', 'main');
      if (fs.existsSync(refMain)) {
        try {
          const rev = fs.readFileSync(refMain, 'utf8').trim();
          const candidate = path.join(snapshotsRoot, rev);
          if (rev && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
            snapshotDir = candidate;
          }
        } catch {}
      }
      if (!snapshotDir) {
        try {
          const snaps = fs
            .readdirSync(snapshotsRoot, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => {
              const full = path.join(snapshotsRoot, d.name);
              let mtimeMs = 0;
              try {
                mtimeMs = fs.statSync(full).mtimeMs;
              } catch {}
              return { full, mtimeMs };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
          if (snaps.length > 0) snapshotDir = snaps[0].full;
        } catch {}
      }
      if (!snapshotDir) continue;

      const entry = inspectLocalModelPath(snapshotDir, {
        explicitId: normalizeLocalModelId(repoName),
        explicitDisplayName: `${owner}/${repoName}`,
        sourceLabel: 'HF Cache'
      });
      if (entry) found.push(entry);
    }
  } catch {}
  return found;
}

function collectFilesRecursive(rootDir: string, maxDepth = 5, depth = 0): string[] {
  if (depth > maxDepth || !fs.existsSync(rootDir)) return [];
  const out: string[] = [];
  try {
    for (const d of fs.readdirSync(rootDir, { withFileTypes: true })) {
      const full = path.join(rootDir, d.name);
      if (d.isFile()) out.push(full);
      else if (d.isDirectory()) out.push(...collectFilesRecursive(full, maxDepth, depth + 1));
    }
  } catch {}
  return out;
}

/**
 * Scan Ollama's local disk store (`~/.ollama/models`) by parsing manifest JSON files and verifying
 * `"GGUF"` magic bytes on the underlying `blobs/sha256-*` weight files — allowing OMega to run
 * installed Ollama models directly via C++ `llama-server` even when `ollama serve` is offline.
 */
export function scanOfflineOllamaModels(ollamaModelsRoot?: string): ModelCatalogEntry[] {
  const root = path.resolve(
    ollamaModelsRoot || process.env.OLLAMA_MODELS || path.join(os.homedir(), '.ollama', 'models')
  );
  const blobsDir = path.join(root, 'blobs');
  if (!fs.existsSync(root) || !fs.existsSync(blobsDir)) return [];

  const entries: ModelCatalogEntry[] = [];
  const seenIds = new Set<string>();

  for (const manifestDirName of ['manifests', 'manifests-v2']) {
    const manifestRoot = path.join(root, manifestDirName);
    if (!fs.existsSync(manifestRoot)) continue;

    for (const manifestFile of collectFilesRecursive(manifestRoot, 6)) {
      try {
        const rel = path.relative(manifestRoot, manifestFile).split(path.sep);
        // Typical layout: <registry>/<namespace>/<model>/<tag> (e.g. registry.ollama.ai/library/qwen3/8b)
        if (rel.length < 3) continue;
        const tag = rel[rel.length - 1];
        const modelName = rel[rel.length - 2];
        const namespace = rel.length >= 4 ? rel[rel.length - 3] : 'library';
        if (!tag || !modelName || /^cloud$/i.test(tag) || /-cloud$/i.test(tag)) continue;

        const rawJson = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        const layers: Array<{ mediaType?: string; digest?: string; size?: number }> = Array.isArray(rawJson?.layers)
          ? rawJson.layers
          : [];
        if (layers.length === 0) continue;

        const modelLayer =
          layers.find((l) => l?.mediaType === 'application/vnd.ollama.image.model') ||
          layers.find((l) => typeof l?.digest === 'string' && Number(l?.size || 0) > 1024 * 1024);
        if (!modelLayer?.digest) continue;

        const blobFile = path.join(blobsDir, modelLayer.digest.replace(':', '-'));
        if (!fs.existsSync(blobFile) || detectModelFileMagic(blobFile) !== 'gguf') continue;

        const projLayer = layers.find((l) => l?.mediaType === 'application/vnd.ollama.image.projector');
        const projFile = projLayer?.digest ? path.join(blobsDir, projLayer.digest.replace(':', '-')) : undefined;
        const validProj = projFile && fs.existsSync(projFile) ? projFile : undefined;

        const qualifiedName = namespace === 'library' ? modelName : `${namespace}/${modelName}`;
        const fullTag = tag === 'latest' ? qualifiedName : `${qualifiedName}:${tag}`;
        if (NON_GENERATIVE_NAME_RE.test(fullTag) || /embed/i.test(fullTag)) continue;

        const idKey = fullTag.toLowerCase();
        if (seenIds.has(idKey)) continue;

        const entry = inspectLocalModelPath(blobFile, {
          explicitId: fullTag,
          explicitDisplayName: fullTag,
          sourceLabel: 'Ollama GGUF',
          mmprojPath: validProj
        });
        if (entry) {
          seenIds.add(idKey);
          entries.push(entry);
        }
      } catch {
        // Ignore malformed manifest files
      }
    }
  }

  return entries;
}

/**
 * Recursively discover all runnable local AI models across explicit directories, common user/tool
 * roots (`Desktop`, `Downloads`, `~/models`, `LM Studio`, `Jan`, `GPT4All`), Hugging Face Hub cache,
 * and offline Ollama GGUF blobs.
 */
export function discoverLocalModelsOnDisk(options: Record<string, any> = {}): ModelCatalogEntry[] {
  const seen = new Map<string, ModelCatalogEntry>();

  const registerEntry = (entry: ModelCatalogEntry | null) => {
    if (!entry) return;
    const key = entry.id.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, entry);
    }
  };

  const addPath = (targetPath?: string, inspectOpts: InspectLocalModelOptions = {}) => {
    if (!targetPath) return;
    registerEntry(inspectLocalModelPath(targetPath, inspectOpts));
  };

  const visitedDirs = new Set<string>();

  const scanDirectoryTree = (
    rootDir?: string,
    maxDepth = 3,
    sourceLabel?: string,
    depth = 0,
    isCollectionRoot = false
  ) => {
    if (!rootDir || depth > maxDepth || !fs.existsSync(rootDir)) return;
    try {
      let realKey = path.resolve(rootDir).toLowerCase();
      try {
        realKey = fs.realpathSync(rootDir).toLowerCase();
      } catch {
        // use resolved path if realpath fails
      }
      if (visitedDirs.has(realKey)) return;
      visitedDirs.add(realKey);

      const stat = fs.statSync(rootDir);
      if (stat.isFile()) {
        registerEntry(inspectLocalModelPath(rootDir, { sourceLabel }));
        return;
      }
      if (!stat.isDirectory()) return;

      // Never collapse a top-level collection folder (Desktop, Downloads, ~/models, etc.) into a single
      // model named "desktop" or "models"; only treat depth-0 roots as a model bundle when explicitly
      // pointing at a non-generic model directory (e.g. a Safetensors repo with config.json or a named bundle).
      const folderBase = path.basename(rootDir);
      const hasBundleConfig = fs.existsSync(path.join(rootDir, 'config.json'));
      const treatAsCollection =
        (depth === 0 && isCollectionRoot) ||
        (depth === 0 && !hasBundleConfig && GENERIC_COLLECTION_DIR_RE.test(folderBase));

      if (!treatAsCollection) {
        const direct = inspectLocalModelPath(rootDir, { sourceLabel });
        if (direct) {
          registerEntry(direct);
          return;
        }
      }

      for (const dirent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (dirent.name.startsWith('.')) continue;
        if (IGNORED_SCAN_DIRS.has(dirent.name.toLowerCase())) continue;
        const fullPath = path.join(rootDir, dirent.name);

        if (dirent.isDirectory()) {
          const isChildGenericBucket =
            !fs.existsSync(path.join(fullPath, 'config.json')) && GENERIC_COLLECTION_DIR_RE.test(dirent.name);
          const asModelDir = isChildGenericBucket ? null : inspectLocalModelPath(fullPath, { sourceLabel });
          if (asModelDir) {
            registerEntry(asModelDir);
          } else if (depth + 1 <= maxDepth) {
            scanDirectoryTree(fullPath, maxDepth, sourceLabel, depth + 1, false);
          }
        } else if (dirent.isFile()) {
          const low = dirent.name.toLowerCase();
          if (
            !low.includes('mmproj') &&
            (low.endsWith('.gguf') || low.endsWith('.uqff') || low.endsWith('.onnx') || low.endsWith('.ggml'))
          ) {
            addPath(fullPath, { sourceLabel });
          }
        }
      }
    } catch {
      // Ignore unreadable directories
    }
  };

  // 1. Explicit single model path (LOCAL_MODEL_PATH)
  const singlePath = options.localModelPath || process.env.LOCAL_MODEL_PATH;
  addPath(singlePath);

  // 2. Explicit map in config.providers.vllm.localModels or config.providers.local.models (id -> path)
  for (const mapCandidate of [
    options.config?.providers?.local?.models,
    options.config?.providers?.vllm?.localModels
  ]) {
    if (mapCandidate && typeof mapCandidate === 'object') {
      for (const [id, dirPath] of Object.entries(mapCandidate)) {
        if (typeof dirPath === 'string') addPath(dirPath, { explicitId: id });
      }
    }
  }

  // 3. Explicit models root directory (hermetic for tests when passed explicitly)
  const explicitModelsRoot = options.localModelsDir || options.modelsDir;
  if (explicitModelsRoot) {
    scanDirectoryTree(explicitModelsRoot, Number(options.maxScanDepth ?? 3));
    if (options.hfHubCacheDir) {
      for (const m of scanHuggingFaceHubCache(options.hfHubCacheDir)) registerEntry(m);
    }
    if (options.ollamaModelsDir) {
      for (const m of scanOfflineOllamaModels(options.ollamaModelsDir)) registerEntry(m);
    }
    return Array.from(seen.values());
  }

  // 4. Configured LOCAL_MODELS_DIR + full host auto-discovery
  scanDirectoryTree(process.env.LOCAL_MODELS_DIR, 3, undefined, 0, true);

  if (options.autoScanHost !== false) {
    for (const spec of getDefaultHostScanSpecs()) {
      scanDirectoryTree(spec.dir, spec.maxDepth, spec.sourceLabel, 0, true);
    }
    for (const m of scanHuggingFaceHubCache(options.hfHubCacheDir)) {
      registerEntry(m);
    }
    for (const m of scanOfflineOllamaModels(options.ollamaModelsDir)) {
      registerEntry(m);
    }
  }

  return Array.from(seen.values());
}
