import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ModelService } from './modelService.js';
import { PACKAGE_VERSION } from './config.js';

export interface HuggingFaceModelRef {
  repoId: string;
  owner: string;
  modelName: string;
  revision: string;
  localId: string;
  isExplicitHf: boolean;
}

export interface HuggingFacePullProgress {
  file: string;
  index: number;
  totalFiles: number;
  bytesDownloaded: number;
  totalBytes: number;
  skipped?: boolean;
}

export interface HuggingFacePullResult {
  repoId: string;
  id: string;
  dir: string;
  downloadedFiles: string[];
  skippedFiles: string[];
  reusedExisting: boolean;
}

/**
 * Parse a Hugging Face model reference such as:
 * - hf:google/gemma-3-4b-it
 * - hf://google/gemma-3-4b-it@main
 * - huggingface:Qwen/Qwen2.5-3B-Instruct
 * - https://huggingface.co/google/gemma-3-4b-it
 * - google/gemma-3-4b-it (when allowBareRepoId is true)
 */
export function parseHuggingFaceModelRef(
  raw: string,
  options: { allowBareRepoId?: boolean } = {}
): HuggingFaceModelRef | null {
  const input = String(raw || '').trim();
  if (!input) return null;

  let isExplicitHf = false;
  let cleaned = input;

  const urlMatch = cleaned.match(/^https?:\/\/(?:www\.)?huggingface\.co\/([^/?#]+\/[^/?#]+)(?:\/tree\/([^/?#]+))?/i);
  if (urlMatch) {
    isExplicitHf = true;
    cleaned = urlMatch[2] ? `${urlMatch[1]}@${urlMatch[2]}` : urlMatch[1];
  } else if (/^(?:hf|huggingface):\/\//i.test(cleaned)) {
    isExplicitHf = true;
    cleaned = cleaned.replace(/^(?:hf|huggingface):\/\//i, '');
  } else if (/^(?:hf|huggingface):/i.test(cleaned)) {
    isExplicitHf = true;
    cleaned = cleaned.replace(/^(?:hf|huggingface):/i, '');
  } else if (!options.allowBareRepoId) {
    return null;
  }

  let revision = 'main';
  const atIdx = cleaned.indexOf('@');
  if (atIdx !== -1) {
    revision = cleaned.slice(atIdx + 1).trim() || 'main';
    cleaned = cleaned.slice(0, atIdx).trim();
  }

  // Strip any trailing :quant or query fragment
  cleaned = cleaned.split(':')[0].split('?')[0].replace(/^\/+|\/+$/g, '');

  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length !== 2) return null;
  const [owner, modelName] = parts;
  if (
    owner === '.' ||
    owner === '..' ||
    modelName === '.' ||
    modelName === '..' ||
    revision === '.' ||
    revision === '..' ||
    revision.includes('..') ||
    !/^[a-zA-Z0-9._-]+$/.test(owner) ||
    !/^[a-zA-Z0-9._-]+$/.test(modelName)
  ) {
    return null;
  }

  const repoId = `${owner}/${modelName}`;
  const localId = modelName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return {
    repoId,
    owner,
    modelName,
    revision,
    localId,
    isExplicitHf
  };
}

/**
 * Resolve a Hugging Face access token from env vars or the standard ~/.cache/huggingface/token file.
 */
export function getHuggingFaceToken(explicitToken?: string): string | undefined {
  if (explicitToken && explicitToken.trim()) return explicitToken.trim();
  const fromEnv =
    process.env.HF_TOKEN ||
    process.env.HUGGINGFACE_API_KEY ||
    process.env.HUGGINGFACEHUB_API_TOKEN;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();

  const tokenFile = path.join(os.homedir(), '.cache', 'huggingface', 'token');
  try {
    if (fs.existsSync(tokenFile)) {
      const content = fs.readFileSync(tokenFile, 'utf8').trim();
      if (content) return content;
    }
  } catch {
    // ignore unreadable token cache
  }
  return undefined;
}

/**
 * Default local directory where OMega caches pulled Hugging Face models.
 * Automatically scanned by ModelService.listLocalSafetensorsModels().
 */
export function getOmegaHfModelsRoot(): string {
  const custom = process.env.OMEGA_HF_MODELS_DIR || process.env.LOCAL_MODELS_DIR;
  if (custom && custom.trim()) return path.resolve(custom.trim());
  return path.join(os.homedir(), '.cache', 'omega', 'models');
}

function compactName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * Check if a Hugging Face model is already installed locally anywhere OMega scans.
 */
export function findExistingLocalHfModel(ref: HuggingFaceModelRef): { id: string; dir: string } | null {
  const targetDir = path.join(getOmegaHfModelsRoot(), ref.modelName);
  const installed = ModelService.listLocalSafetensorsModels({ autoScanHost: true });
  const targetCompact = compactName(ref.modelName);
  const repoCompact = compactName(ref.repoId);

  for (const m of installed) {
    if (!m.localPath || !fs.existsSync(m.localPath)) continue;
    if (path.resolve(m.localPath).toLowerCase() === path.resolve(targetDir).toLowerCase()) {
      return { id: m.id, dir: m.localPath };
    }
  }
  for (const m of installed) {
    if (!m.localPath || !fs.existsSync(m.localPath)) continue;
    const mc = compactName(m.id);
    if (mc === targetCompact || mc === repoCompact) {
      return { id: m.id, dir: m.localPath };
    }
  }
  return null;
}

interface HfTreeItem {
  type?: string;
  path?: string;
  size?: number;
  lfs?: { size?: number };
}

function scoreGgufFilename(filePath: string): number {
  const low = path.basename(filePath).toLowerCase();
  if (low.includes('q4_k_m')) return 100;
  if (low.includes('q4_k_l')) return 95;
  if (low.includes('q5_k_m')) return 90;
  if (low.includes('q4_k_s') || low.includes('iq4_xs')) return 85;
  if (low.includes('q6_k')) return 80;
  if (low.includes('q8_0')) return 75;
  if (low.includes('q3_k')) return 65;
  if (low.includes('f16') || low.includes('bf16')) return 30;
  return 50;
}

function selectEssentialRepoFiles(items: HfTreeItem[]): Array<{ path: string; size: number }> {
  const files = items
    .filter(
      (i) =>
        i.type === 'file' &&
        typeof i.path === 'string' &&
        i.path.length > 0 &&
        !i.path.split('/').some((seg) => seg === '..' || seg === '.')
    )
    .map((i) => ({
      path: i.path!,
      size: Number(i.lfs?.size ?? i.size ?? 0)
    }));

  const ggufMain = files.filter(
    (f) => f.path.toLowerCase().endsWith('.gguf') && !path.basename(f.path).toLowerCase().includes('mmproj')
  );
  const ggufMmproj = files.filter(
    (f) => f.path.toLowerCase().endsWith('.gguf') && path.basename(f.path).toLowerCase().includes('mmproj')
  );
  const uqffFiles = files.filter((f) => f.path.toLowerCase().endsWith('.uqff'));
  const hasSafetensors = files.some((f) => f.path.endsWith('.safetensors'));
  const hasOnnx = files.some((f) => f.path.endsWith('.onnx'));

  const metadataPattern =
    /^(?:config\.json|generation_config\.json|tokenizer\.json|tokenizer_config\.json|tokenizer\.model|special_tokens_map\.json|added_tokens\.json|chat_template\.(?:json|jinja)|preprocessor_config\.json|processor_config\.json|README\.md|model\.safetensors\.index\.json)$/i;

  if (ggufMain.length > 0) {
    // Pick the single best GGUF quantization (plus any split shards of that same quant and optional mmproj)
    const ranked = [...ggufMain].sort((a, b) => scoreGgufFilename(b.path) - scoreGgufFilename(a.path));
    const chosen = ranked[0];
    const shardStemMatch = chosen.path.match(/^(.*)-\d{5}-of-\d{5}\.gguf$/i);
    const chosenGgufs = shardStemMatch
      ? ggufMain.filter((f) => f.path.toLowerCase().startsWith(shardStemMatch[1].toLowerCase() + '-'))
      : [chosen];
    const chosenSet = new Set([...chosenGgufs.map((f) => f.path), ...(ggufMmproj[0] ? [ggufMmproj[0].path] : [])]);
    return files.filter((f) => {
      const base = path.basename(f.path);
      if (!f.path.includes('/') && metadataPattern.test(base)) return true;
      return chosenSet.has(f.path);
    });
  }

  return files.filter((f) => {
    const base = path.basename(f.path);
    if (!f.path.includes('/') && metadataPattern.test(base)) return true;
    if (uqffFiles.length > 0) {
      return f.path.toLowerCase().endsWith('.uqff');
    }
    if (hasSafetensors) {
      if (f.path.endsWith('.safetensors') || f.path.endsWith('.safetensors.index.json')) return true;
      return false;
    }
    if (hasOnnx) {
      if (f.path.endsWith('.onnx') || f.path.endsWith('.onnx_data')) return true;
      return false;
    }
    // Fallback for repos that only ship pytorch .bin weights
    if (f.path.endsWith('.bin') || f.path.endsWith('.bin.index.json')) return true;
    return false;
  });
}

async function fetchRepoTree(
  repoId: string,
  revision: string,
  token?: string,
  subdir = ''
): Promise<HfTreeItem[]> {
  const suffix = subdir ? `/${subdir.split('/').map(encodeURIComponent).join('/')}` : '';
  const url = `https://huggingface.co/api/models/${repoId}/tree/${encodeURIComponent(revision)}${suffix}`;
  const headers: Record<string, string> = { 'User-Agent': `omega-harness/${PACKAGE_VERSION}` };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { headers });
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      `Access denied for Hugging Face repo '${repoId}' (HTTP ${res.status}). ` +
      `If this is a gated model, accept its license at https://huggingface.co/${repoId} ` +
      `and set HF_TOKEN=hf_... in your environment or .env.`
    );
  }
  if (res.status === 404) {
    throw new Error(`Hugging Face model repo '${repoId}' (revision '${revision}') was not found.`);
  }
  if (!res.ok) {
    throw new Error(`Hugging Face Hub API error (${res.status}) for '${repoId}': ${res.statusText}`);
  }
  const data = (await res.json()) as HfTreeItem[];
  if (!Array.isArray(data)) return [];

  // Also inspect `onnx/` subdirectory if present (for ONNX models)
  const items = [...data];
  if (!subdir) {
    const onnxDir = data.find((d) => d.type === 'directory' && d.path === 'onnx');
    if (onnxDir) {
      try {
        const subItems = await fetchRepoTree(repoId, revision, token, 'onnx');
        items.push(...subItems);
      } catch {
        // ignore optional onnx subfolder error
      }
    }
  }
  return items;
}

/**
 * Pull a Hugging Face model repository into OMega's local model cache (~/.cache/omega/models/<modelName>).
 * Reuses already-installed local copies automatically unless `force` is true.
 */
export async function pullHuggingFaceModel(
  rawRef: string,
  options: {
    token?: string;
    destRoot?: string;
    force?: boolean;
    onProgress?: (progress: HuggingFacePullProgress) => void;
  } = {}
): Promise<HuggingFacePullResult> {
  const ref = parseHuggingFaceModelRef(rawRef, { allowBareRepoId: true });
  if (!ref) {
    throw new Error(`Invalid Hugging Face model reference '${rawRef}'. Expected format: hf:<org>/<model> (e.g. hf:google/gemma-3-4b-it).`);
  }

  if (!options.force && !options.destRoot) {
    const existing = findExistingLocalHfModel(ref);
    if (existing) {
      return {
        repoId: ref.repoId,
        id: existing.id,
        dir: existing.dir,
        downloadedFiles: [],
        skippedFiles: [],
        reusedExisting: true
      };
    }
  }

  const token = getHuggingFaceToken(options.token);
  const tree = await fetchRepoTree(ref.repoId, ref.revision, token);
  const selected = selectEssentialRepoFiles(tree);
  if (selected.length === 0) {
    throw new Error(
      `No supported local weights (.gguf, .safetensors, .uqff, .onnx, or .bin) found in Hugging Face repo '${ref.repoId}'. ` +
      `You can still run it via Hugging Face Inference Router using --cloud (requires HF_TOKEN).`
    );
  }

  const destRoot = options.destRoot ? path.resolve(options.destRoot) : getOmegaHfModelsRoot();
  const modelDir = path.resolve(destRoot, ref.modelName);
  const rootRel = path.relative(destRoot, modelDir);
  if (rootRel.startsWith('..') || path.isAbsolute(rootRel)) {
    throw new Error(`Security violation: model destination '${modelDir}' escapes root '${destRoot}'.`);
  }
  fs.mkdirSync(modelDir, { recursive: true });

  const downloadedFiles: string[] = [];
  const skippedFiles: string[] = [];
  const headers: Record<string, string> = { 'User-Agent': `omega-harness/${PACKAGE_VERSION}` };
  if (token) headers.Authorization = `Bearer ${token}`;

  for (let idx = 0; idx < selected.length; idx++) {
    const item = selected[idx];
    const destPath = path.resolve(modelDir, ...item.path.split('/'));
    const itemRel = path.relative(modelDir, destPath);
    if (itemRel.startsWith('..') || path.isAbsolute(itemRel)) {
      throw new Error(`Security violation: repo file path '${item.path}' escapes model directory.`);
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });

    if (!options.force && fs.existsSync(destPath)) {
      try {
        const stat = fs.statSync(destPath);
        if (item.size > 0 && stat.size === item.size) {
          skippedFiles.push(item.path);
          options.onProgress?.({
            file: item.path,
            index: idx + 1,
            totalFiles: selected.length,
            bytesDownloaded: item.size,
            totalBytes: item.size,
            skipped: true
          });
          continue;
        }
      } catch {
        // re-download if stat fails
      }
    }

    const encodedFile = item.path.split('/').map(encodeURIComponent).join('/');
    const fileUrl = `https://huggingface.co/${ref.repoId}/resolve/${encodeURIComponent(ref.revision)}/${encodedFile}?download=true`;
    const res = await fetch(fileUrl, { headers, redirect: 'follow' });
    if (!res.ok || !res.body) {
      throw new Error(`Failed to download '${item.path}' from '${ref.repoId}' (HTTP ${res.status}).`);
    }

    const totalBytes = Number(res.headers.get('content-length') || item.size || 0);
    const partPath = `${destPath}.part`;
    let bytesDownloaded = 0;

    const webStream = res.body as any;
    const nodeReadable = Readable.fromWeb(webStream);
    nodeReadable.on('data', (chunk: Buffer) => {
      bytesDownloaded += chunk.length;
      options.onProgress?.({
        file: item.path,
        index: idx + 1,
        totalFiles: selected.length,
        bytesDownloaded,
        totalBytes
      });
    });

    try {
      await pipeline(nodeReadable, fs.createWriteStream(partPath));
      fs.renameSync(partPath, destPath);
    } catch (dlErr) {
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        // ignore partial file cleanup failure
      }
      throw dlErr;
    }
    downloadedFiles.push(item.path);
  }

  return {
    repoId: ref.repoId,
    id: ref.localId,
    dir: modelDir,
    downloadedFiles,
    skippedFiles,
    reusedExisting: false
  };
}
