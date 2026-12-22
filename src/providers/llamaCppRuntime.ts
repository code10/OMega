import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { detectSystemHardware, type HardwareProfile } from '../deviceSpecs.js';
import { isGgufWeightFile } from '../modelService/localScanner.js';
import { normalizeProviderUsage } from './base.js';
import type { ProviderChatResult } from '../types.js';

export interface LlamaCppAssetPlan {
  variant: string;
  assetPattern: RegExp;
  archiveType: 'zip' | 'tar.gz';
  gpuOffload: boolean;
  reason: string;
}

export type RuntimeStatusCallback = (message: string) => void;

/**
 * Pure, deterministic selector for official `ggml-org/llama.cpp` release binaries.
 * Official llama.cpp releases ship dynamic CPU-dispatched backends (SSE4.2 / AVX2 / AVX-512 / NEON)
 * plus Vulkan/Metal GPU backends, so they run natively on both old CPUs (e.g. Zen 1 / Haswell)
 * and modern GPUs/CPUs without requiring Python, compilers, or the CUDA Toolkit.
 */
export function selectLlamaCppAssetPlan(params: {
  platform?: string;
  arch?: string;
  hasGpu?: boolean;
  accelerator?: string;
} = {}): LlamaCppAssetPlan {
  const platform = params.platform || process.platform;
  const arch = params.arch || process.arch;
  const hasGpu = Boolean(params.hasGpu);
  const accel = (params.accelerator || '').toLowerCase();

  if (platform === 'win32') {
    if (arch === 'arm64') {
      return hasGpu
        ? {
            variant: 'win-vulkan-arm64',
            assetPattern: /^llama-[^-]+-bin-win-vulkan-arm64\.zip$/i,
            archiveType: 'zip',
            gpuOffload: true,
            reason: 'Windows ARM64 with GPU -> official Vulkan + dynamic CPU-dispatched binary'
          }
        : {
            variant: 'win-cpu-arm64',
            assetPattern: /^llama-[^-]+-bin-win-cpu-arm64\.zip$/i,
            archiveType: 'zip',
            gpuOffload: false,
            reason: 'Windows ARM64 CPU -> official dynamic CPU-dispatched binary'
          };
    }
    return hasGpu
      ? {
          variant: 'win-vulkan-x64',
          assetPattern: /^llama-[^-]+-bin-win-vulkan-x64\.zip$/i,
          archiveType: 'zip',
          gpuOffload: true,
          reason: 'Windows x64 with GPU -> official Vulkan (NVIDIA/AMD/Intel) + dynamic CPU-dispatched binary (no CUDA Toolkit required)'
        }
      : {
          variant: 'win-cpu-x64',
          assetPattern: /^llama-[^-]+-bin-win-cpu-x64\.zip$/i,
          archiveType: 'zip',
          gpuOffload: false,
          reason: 'Windows x64 CPU-only -> official dynamic CPU-dispatched binary (SSE4.2/AVX2/AVX-512)'
        };
  }

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return {
        variant: 'macos-arm64',
        assetPattern: /^llama-[^-]+-bin-macos-arm64\.tar\.gz$/i,
        archiveType: 'tar.gz',
        gpuOffload: true,
        reason: 'Apple Silicon macOS -> official Metal GPU + NEON binary'
      };
    }
    return {
      variant: 'macos-x64',
      assetPattern: /^llama-[^-]+-bin-macos-x64\.tar\.gz$/i,
      archiveType: 'tar.gz',
      gpuOffload: false,
      reason: 'Intel macOS -> official dynamic CPU-dispatched binary'
    };
  }

  // Linux
  if (arch === 'arm64') {
    return hasGpu
      ? {
          variant: 'ubuntu-vulkan-arm64',
          assetPattern: /^llama-[^-]+-bin-ubuntu-vulkan-arm64\.tar\.gz$/i,
          archiveType: 'tar.gz',
          gpuOffload: true,
          reason: 'Linux ARM64 with GPU -> official Vulkan + NEON binary'
        }
      : {
          variant: 'ubuntu-arm64',
          assetPattern: /^llama-[^-]+-bin-ubuntu-arm64\.tar\.gz$/i,
          archiveType: 'tar.gz',
          gpuOffload: false,
          reason: 'Linux ARM64 CPU -> official dynamic CPU binary'
        };
  }

  return hasGpu && accel !== 'cpu'
    ? {
        variant: 'ubuntu-vulkan-x64',
        assetPattern: /^llama-[^-]+-bin-ubuntu-vulkan-x64\.tar\.gz$/i,
        archiveType: 'tar.gz',
        gpuOffload: true,
        reason: 'Linux x64 with GPU -> official Vulkan + dynamic CPU-dispatched binary'
      }
    : {
        variant: 'ubuntu-x64',
        assetPattern: /^llama-[^-]+-bin-ubuntu-x64\.tar\.gz$/i,
        archiveType: 'tar.gz',
        gpuOffload: false,
        reason: 'Linux x64 CPU-only -> official dynamic CPU-dispatched binary'
      };
}

/**
 * Check if a local model path is a GGUF file or directory containing non-mmproj `.gguf` weights.
 */
export function hasGgufWeights(modelPath: string): boolean {
  if (!modelPath || !fs.existsSync(modelPath)) return false;
  try {
    const stat = fs.statSync(modelPath);
    if (stat.isFile()) {
      return isGgufWeightFile(modelPath);
    }
    if (stat.isDirectory()) {
      return fs.readdirSync(modelPath, { withFileTypes: true }).some((d) => {
        if (!d.isFile()) return false;
        const low = d.name.toLowerCase();
        return low.endsWith('.gguf') && !low.includes('mmproj');
      });
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Locate a companion vision projector (`mmproj*.gguf`) in the same folder as the GGUF model,
 * preferring F16 > BF16 > Q8_0 > F32 so multimodal GGUFs (e.g. LFM3-Omni, Gemma 4) accept images.
 */
export function findMmprojFile(modelPath: string): string | null {
  if (!modelPath || !fs.existsSync(modelPath)) return null;
  try {
    const stat = fs.statSync(modelPath);
    const dir = stat.isDirectory() ? modelPath : path.dirname(modelPath);
    const candidates = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((d) => {
        if (!d.isFile()) return false;
        const low = d.name.toLowerCase();
        return low.endsWith('.gguf') && low.includes('mmproj');
      })
      .map((d) => d.name);
    if (candidates.length === 0) return null;
    const rank = (name: string): number => {
      const up = name.toUpperCase();
      if (up.includes('F16') && !up.includes('BF16')) return 0;
      if (up.includes('BF16')) return 1;
      if (up.includes('Q8_0')) return 2;
      if (up.includes('F32')) return 3;
      return 4;
    };
    candidates.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    return path.join(dir, candidates[0]);
  } catch {
    return null;
  }
}

/**
 * Hardware-aware GGUF quant selector for folders with multiple quantizations.
 * - High-VRAM GPUs (>= 8 GB): picks highest precision (BF16/Q8_0/Q6_K/Q5_K_M/Q4_K_M) fitting within ~72% VRAM.
 * - Entry/mid GPUs (< 8 GB, e.g. 4 GB GTX 1050 Ti) & CPU-only PCs: prefers Q4_K_M for speed, fit, and ~98-99% quality.
 */
export function selectBestGgufFile(
  modelPath: string,
  hw?: Partial<Pick<HardwareProfile, 'hasGpu' | 'maxGpuVramGb' | 'freeRamGb' | 'totalRamGb' | 'accelerator'>>
): string | null {
  if (!modelPath || !fs.existsSync(modelPath)) return null;
  try {
    const stat = fs.statSync(modelPath);
    if (stat.isFile()) {
      return isGgufWeightFile(modelPath) ? modelPath : null;
    }
    if (!stat.isDirectory()) return null;

    const candidates = fs
      .readdirSync(modelPath, { withFileTypes: true })
      .filter((d) => {
        if (!d.isFile()) return false;
        const low = d.name.toLowerCase();
        return low.endsWith('.gguf') && !low.includes('mmproj');
      })
      .map((d) => d.name)
      .sort();

    if (candidates.length === 0) return null;
    if (candidates.length === 1) return path.join(modelPath, candidates[0]);

    const hasGpu = Boolean(hw?.hasGpu);
    const vramGb = Number(hw?.maxGpuVramGb || 0);
    const ramGb = Number(hw?.freeRamGb || hw?.totalRamGb || 8);
    const highVramGpu = hasGpu && vramGb >= 8;
    const budgetGb = hasGpu && vramGb > 0 ? vramGb * 0.72 : Math.max(2, ramGb * 0.65);

    const rank = (name: string): number => {
      const up = name.toUpperCase();
      if (highVramGpu) {
        if (up.includes('BF16') || up.includes('F16')) return 0;
        if (up.includes('Q8_0')) return 1;
        if (up.includes('Q6_K')) return 2;
        if (up.includes('Q5_K_M')) return 3;
        if (up.includes('Q4_K_M')) return 4;
        if (up.includes('Q4_K_S')) return 5;
        return 6;
      }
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

    const scored = candidates.map((fname) => {
      const full = path.join(modelPath, fname);
      const sizeGb = fs.statSync(full).size / (1024 ** 3);
      return { full, fits: sizeGb <= budgetGb ? 0 : 1, rank: rank(fname), sizeGb };
    });
    scored.sort((a, b) => a.fits - b.fits || a.rank - b.rank || a.sizeGb - b.sizeGb);
    return scored[0].full;
  } catch {
    return null;
  }
}

/**
 * Extract a normalized 64-char lowercase hex SHA-256 hash from either GitHub's `asset.digest`
 * (`"sha256:..."`) or a `.sha256` / `SHA256SUMS` text file.
 */
export function parseExpectedSha256(input: string | null | undefined, assetName?: string): string | null {
  if (!input) return null;
  const trimmed = String(input).trim();
  const digestMatch = trimmed.match(/^sha256:([a-f0-9]{64})$/i);
  if (digestMatch) return digestMatch[1].toLowerCase();

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (assetName && !line.includes(assetName)) continue;
    const hexMatch = line.match(/\b([a-f0-9]{64})\b/i);
    if (hexMatch) return hexMatch[1].toLowerCase();
  }
  const bareMatch = trimmed.match(/^([a-f0-9]{64})\b/i);
  return bareMatch ? bareMatch[1].toLowerCase() : null;
}

/**
 * Verify a file's SHA-256 digest against an expected 64-char hex string.
 */
export function verifyFileSha256(filePath: string, expectedHex: string): { ok: boolean; actual: string; expected: string } {
  const expected = expectedHex.trim().toLowerCase();
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  const actual = hash.digest('hex').toLowerCase();
  return { ok: actual === expected, actual, expected };
}

/**
 * Choose a safe default context window (`--ctx-size`) based on available GPU VRAM / system RAM.
 * Uses Q8_0 KV-cache quantization on llama-server (~50% lower KV memory), so 16K fits comfortably
 * even on 4 GB GPUs while 12 GB+ GPUs get 32K out of the box.
 */
export function resolveDefaultCtxSize(
  hw?: Partial<Pick<HardwareProfile, 'hasGpu' | 'maxGpuVramGb' | 'totalRamGb'>>
): number {
  const envCtx = Number(process.env.OM_LOCAL_CTX || 0);
  if (Number.isFinite(envCtx) && envCtx >= 1024) return Math.floor(envCtx);
  const vramGb = Number(hw?.maxGpuVramGb || 0);
  const ramGb = Number(hw?.totalRamGb || 0);
  if (hw?.hasGpu && vramGb >= 12) return 32768;
  // 16 GB RAM systems commonly report 15.5–15.9 GB usable RAM after BIOS/hardware reservation.
  if ((hw?.hasGpu && vramGb >= 4) || ramGb >= 15) return 16384;
  return 8192;
}

export function estimateMessageTokens(m: { content: string | Array<Record<string, any>> }): number {
  if (typeof m.content === 'string') return Math.ceil(m.content.length / 3.5) + 8;
  if (Array.isArray(m.content)) {
    return m.content.reduce((sum, part) => {
      if (part?.type === 'text' && typeof part.text === 'string') return sum + Math.ceil(part.text.length / 3.5);
      if (part?.type === 'image_url') return sum + 512;
      return sum + 32;
    }, 8);
  }
  return 16;
}

export function estimateMessagesTokens(
  messages: Array<{ role: string; content: string | Array<Record<string, any>> }>
): number {
  return messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

function truncateStringToTokenBudget(text: string, tokenBudget: number): string {
  const maxChars = Math.max(64, Math.floor(tokenBudget * 3.2));
  if (text.length <= maxChars) return text;
  const suffix = '\n...[truncated to fit local context window]';
  const keep = Math.max(32, maxChars - suffix.length);
  return `${text.slice(0, keep)}${suffix}`;
}

/**
 * Trim oldest non-system turns to fit within a target token budget while preserving
 * the system prompt and the latest user turn. If system + latest alone still exceed
 * the budget (e.g. first turn with a large system prompt), truncates oversized system
 * content first, then latest user content as a last resort.
 */
export function trimMessagesToTokenBudget(
  messages: Array<{ role: string; content: string | Array<Record<string, any>> }>,
  maxPromptTokens: number
): Array<{ role: string; content: string | Array<Record<string, any>> }> {
  if (messages.length === 0) return messages;
  const budget = Math.max(128, Math.floor(maxPromptTokens));

  const sys = messages.filter((m) => m.role === 'system').map((m) => ({ ...m }));
  const rest = messages.filter((m) => m.role !== 'system');
  if (rest.length === 0) {
    const perSys = Math.max(64, Math.floor(budget / sys.length));
    return sys.map((m) =>
      typeof m.content === 'string' && estimateMessageTokens(m) > perSys
        ? { ...m, content: truncateStringToTokenBudget(m.content, perSys) }
        : m
    );
  }

  let latest = { ...rest[rest.length - 1] };
  const history = rest.slice(0, -1);
  let used = [...sys, latest].reduce((s, m) => s + estimateMessageTokens(m), 0);

  if (used > budget) {
    // Drop all prior history and trim oversized system prompt(s) first so the latest user turn stays intact
    const latestCost = estimateMessageTokens(latest);
    const sysBudget = Math.max(64, budget - Math.min(latestCost, Math.floor(budget * 0.5)));
    if (sys.length > 0) {
      const perSys = Math.max(64, Math.floor(sysBudget / sys.length));
      for (let i = 0; i < sys.length; i++) {
        if (typeof sys[i].content === 'string' && estimateMessageTokens(sys[i]) > perSys) {
          sys[i] = { ...sys[i], content: truncateStringToTokenBudget(sys[i].content as string, perSys) };
        }
      }
    }
    const afterSys = [...sys, latest].reduce((s, m) => s + estimateMessageTokens(m), 0);
    if (afterSys > budget && typeof latest.content === 'string') {
      const sysUsed = sys.reduce((s, m) => s + estimateMessageTokens(m), 0);
      const latestBudget = Math.max(64, budget - sysUsed);
      latest = { ...latest, content: truncateStringToTokenBudget(latest.content, latestBudget) };
    }
    return [...sys, latest];
  }

  const kept: typeof rest = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const cost = estimateMessageTokens(history[i]);
    if (used + cost > budget) break;
    kept.unshift(history[i]);
    used += cost;
  }
  return [...sys, ...kept, latest];
}

function getRuntimeCacheRoot(): string {
  return path.join(os.homedir(), '.cache', 'omega', 'runtime', 'llama-cpp');
}

function findServerBinaryRecursive(rootDir: string, depth = 0): string | null {
  if (!fs.existsSync(rootDir) || depth > 3) return null;
  const binName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const direct = path.join(rootDir, binName);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const found = findServerBinaryRecursive(path.join(rootDir, entry.name), depth + 1);
        if (found) return found;
      }
    }
  } catch {}
  return null;
}

function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function downloadFileWithProgress(
  url: string,
  destPath: string,
  options: {
    label?: string;
    expectedSha256?: string | null;
    onStatus?: RuntimeStatusCallback;
  } = {}
): Promise<string> {
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'User-Agent': 'OMega-Harness-Runtime/1.2' }
  });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download ${url} (HTTP ${res.status})`);
  }
  const totalBytes = Number(res.headers.get('content-length') || 0);
  const tmpPath = `${destPath}.part`;
  const ws = fs.createWriteStream(tmpPath);
  const hash = crypto.createHash('sha256');
  const reader = res.body.getReader();

  let downloaded = 0;
  let lastEmitAt = 0;
  const label = options.label || path.basename(destPath);

  const emitProgress = (force = false) => {
    if (!options.onStatus) return;
    const now = Date.now();
    if (!force && now - lastEmitAt < 250) return;
    lastEmitAt = now;
    const dlMb = (downloaded / (1024 * 1024)).toFixed(1);
    if (totalBytes > 0) {
      const pct = Math.min(100, Math.round((downloaded / totalBytes) * 100));
      const totMb = (totalBytes / (1024 * 1024)).toFixed(1);
      options.onStatus(`Downloading ${label}... ${pct}% (${dlMb} / ${totMb} MB)`);
    } else {
      options.onStatus(`Downloading ${label}... ${dlMb} MB`);
    }
  };

  try {
    emitProgress(true);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const buf = Buffer.from(value);
        hash.update(buf);
        downloaded += buf.byteLength;
        if (!ws.write(buf)) {
          await new Promise<void>((r) => ws.once('drain', r));
        }
        emitProgress(false);
      }
    }
    await new Promise<void>((resolve, reject) => {
      ws.end(() => resolve());
      ws.on('error', reject);
    });
    emitProgress(true);

    const actualSha256 = hash.digest('hex').toLowerCase();
    if (options.expectedSha256) {
      options.onStatus?.('Verifying runtime SHA-256 checksum...');
      const expected = options.expectedSha256.trim().toLowerCase();
      if (actualSha256 !== expected) {
        try { fs.unlinkSync(tmpPath); } catch {}
        throw new Error(
          `SHA-256 checksum mismatch for ${path.basename(destPath)}: expected ${expected}, got ${actualSha256}`
        );
      }
    }

    fs.renameSync(tmpPath, destPath);
    return actualSha256;
  } catch (err) {
    ws.destroy();
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function extractArchive(archivePath: string, destDir: string, archiveType: 'zip' | 'tar.gz'): void {
  fs.mkdirSync(destDir, { recursive: true });
  if (archiveType === 'zip') {
    if (process.platform === 'win32') {
      // Windows 10/11 ships bsdtar (`tar.exe`) which handles .zip 5-10x faster than Expand-Archive
      const tarRes = spawnSync('tar', ['-xf', archivePath, '-C', destDir], {
        stdio: 'pipe',
        windowsHide: true,
        timeout: 120000
      });
      if (tarRes.status === 0) return;
      const psRes = spawnSync(
        'powershell',
        ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
        { stdio: 'pipe', windowsHide: true, timeout: 120000 }
      );
      if (psRes.status !== 0) {
        throw new Error(`Failed to extract ${path.basename(archivePath)}: ${psRes.stderr?.toString() || 'unknown error'}`);
      }
      return;
    }
    const unzipRes = spawnSync('unzip', ['-o', archivePath, '-d', destDir], { stdio: 'pipe', timeout: 120000 });
    if (unzipRes.status !== 0) {
      throw new Error(`Failed to unzip ${path.basename(archivePath)}`);
    }
    return;
  }

  const tarRes = spawnSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'pipe', timeout: 120000 });
  if (tarRes.status !== 0) {
    throw new Error(`Failed to extract ${path.basename(archivePath)}: ${tarRes.stderr?.toString() || 'unknown error'}`);
  }
}

/**
 * Manages OMega's native, dynamic CPU-dispatched `llama.cpp` runtime binary (`llama-server`).
 * Auto-downloads + SHA-256 verifies the right official release for the user's OS/CPU/GPU once into
 * `~/.cache/omega/runtime/llama-cpp/`, forwards vision `mmproj` projectors when present, emits live
 * download/load status progress, and cleans up automatically on process exit.
 */
/**
 * Normalize OMega tool definitions into OpenAI-compatible function tool schemas
 * for llama-server's `--jinja` GBNF grammar-constrained tool calling.
 */
export function formatOpenAIToolsForLlamaServer(tools?: any[]): Array<Record<string, any>> {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const formatted: Array<Record<string, any>> = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'function' && t.function?.name) {
      formatted.push({
        type: 'function',
        function: {
          name: String(t.function.name),
          description: String(t.function.description || ''),
          parameters: t.function.parameters && typeof t.function.parameters === 'object'
            ? t.function.parameters
            : { type: 'object', properties: {} }
        }
      });
    } else if (t.name) {
      formatted.push({
        type: 'function',
        function: {
          name: String(t.name),
          description: String(t.description || ''),
          parameters: t.parameters && typeof t.parameters === 'object'
            ? t.parameters
            : { type: 'object', properties: {} }
        }
      });
    }
  }
  return formatted;
}

/**
 * Parse OpenAI-format `tool_calls` returned by llama-server's `--jinja` grammar-constrained
 * endpoint (either non-streaming `message.tool_calls` or accumulated streaming deltas).
 */
export function parseLlamaServerToolCalls(
  rawToolCalls: any
): Array<{ id: string; name: string; args: Record<string, any> }> {
  if (!Array.isArray(rawToolCalls) || rawToolCalls.length === 0) return [];
  const out: Array<{ id: string; name: string; args: Record<string, any> }> = [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const tc = rawToolCalls[i];
    const fn = tc?.function;
    const name = String(fn?.name || tc?.name || '').trim();
    if (!name) continue;
    let args: Record<string, any> = {};
    const rawArgs = fn?.arguments ?? tc?.arguments;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed;
        }
      } catch {
        args = {};
      }
    } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      args = rawArgs;
    }
    out.push({
      id: String(tc?.id || `llama_tc_${Date.now()}_${i}`),
      name,
      args
    });
  }
  return out;
}

export class LlamaCppRuntimeManager {
  private proc: ChildProcess | null = null;
  private activeGgufPath = '';
  private activeMmprojPath: string | null = null;
  private activePort = 0;
  private activeCtxSize = 0;
  private jinjaEnabled = false;
  private startPromise: Promise<number> | null = null;
  private installPromise: Promise<string> | null = null;
  private lastStderr = '';

  async ensureBinary(
    hw: HardwareProfile,
    onStatus?: RuntimeStatusCallback
  ): Promise<{ binPath: string; plan: LlamaCppAssetPlan }> {
    const plan = selectLlamaCppAssetPlan({
      platform: process.platform,
      arch: process.arch,
      hasGpu: hw.hasGpu,
      accelerator: hw.accelerator
    });

    // 1. Honor explicit override (OM_LLAMA_SERVER_BIN)
    const envBin = process.env.OM_LLAMA_SERVER_BIN;
    if (envBin && fs.existsSync(envBin)) {
      return { binPath: envBin, plan };
    }

    // 2. Reuse cached binary for this variant if already installed
    const cacheRoot = getRuntimeCacheRoot();
    const variantDir = path.join(cacheRoot, plan.variant);
    const existing = findServerBinaryRecursive(variantDir);
    if (existing) {
      return { binPath: existing, plan };
    }

    // 3. Download latest official ggml-org/llama.cpp release for this platform/GPU + verify SHA-256
    if (!this.installPromise) {
      this.installPromise = (async () => {
        fs.mkdirSync(cacheRoot, { recursive: true });
        onStatus?.(`Preparing native llama.cpp runtime (${plan.variant})...`);
        const relRes = await fetch('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=8', {
          headers: {
            'User-Agent': 'OMega-Harness-Runtime/1.2',
            Accept: 'application/vnd.github+json'
          }
        });
        if (!relRes.ok) {
          throw new Error(`Unable to query llama.cpp releases (HTTP ${relRes.status})`);
        }
        const releases = (await relRes.json()) as Array<{
          tag_name: string;
          assets?: Array<{ name: string; browser_download_url: string; digest?: string | null }>;
        }>;

        let matchedAsset: { name: string; browser_download_url: string; digest?: string | null } | null = null;
        let shaAssetUrl: string | null = null;
        for (const rel of releases) {
          const assets = rel.assets || [];
          const hit = assets.find((a) => plan.assetPattern.test(a.name));
          if (hit) {
            matchedAsset = hit;
            const companion = assets.find(
              (a) => a.name === `${hit.name}.sha256` || /^sha256sums/i.test(a.name)
            );
            shaAssetUrl = companion?.browser_download_url || null;
            break;
          }
        }
        if (!matchedAsset) {
          throw new Error(`No official llama.cpp release asset matched '${plan.variant}'.`);
        }

        let expectedSha256 = parseExpectedSha256(matchedAsset.digest, matchedAsset.name);
        if (!expectedSha256 && shaAssetUrl) {
          try {
            const shaRes = await fetch(shaAssetUrl, {
              headers: { 'User-Agent': 'OMega-Harness-Runtime/1.2' }
            });
            if (shaRes.ok) {
              expectedSha256 = parseExpectedSha256(await shaRes.text(), matchedAsset.name);
            }
          } catch {
            // proceed if companion checksum file is temporarily unreachable
          }
        }

        const archivePath = path.join(cacheRoot, matchedAsset.name);
        const stagingDir = path.join(cacheRoot, `${plan.variant}.staging-${Date.now()}`);
        try {
          await downloadFileWithProgress(matchedAsset.browser_download_url, archivePath, {
            label: `llama.cpp runtime (${plan.variant})`,
            expectedSha256,
            onStatus
          });
          onStatus?.(`Extracting llama.cpp runtime (${plan.variant})...`);
          extractArchive(archivePath, stagingDir, plan.archiveType);
          if (fs.existsSync(variantDir)) {
            fs.rmSync(variantDir, { recursive: true, force: true });
          }
          fs.renameSync(stagingDir, variantDir);
        } finally {
          try { fs.unlinkSync(archivePath); } catch {}
          try { if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
        }

        const bin = findServerBinaryRecursive(variantDir);
        if (!bin) {
          throw new Error(`Downloaded llama.cpp archive '${matchedAsset.name}' did not contain llama-server.`);
        }
        if (process.platform !== 'win32') {
          try { fs.chmodSync(bin, 0o755); } catch {}
        }
        return bin;
      })().finally(() => {
        this.installPromise = null;
      });
    }

    const binPath = await this.installPromise;
    return { binPath, plan };
  }

  private async spawnAndWait(
    binPath: string,
    ggufPath: string,
    mmprojPath: string | null,
    hw: HardwareProfile,
    plan: LlamaCppAssetPlan,
    onStatus?: RuntimeStatusCallback,
    enableJinja = true
  ): Promise<number> {
    const port = await findFreeLoopbackPort();
    const ctxSize = resolveDefaultCtxSize(hw);
    const threads = Math.max(1, Math.floor((hw.logicalCores || os.cpus().length || 4) / 2));
    const gpuLayers = plan.gpuOffload ? '99' : '0';

    const args = [
      '--model', ggufPath,
      '--host', '127.0.0.1',
      '--port', String(port),
      '--ctx-size', String(ctxSize),
      '--cache-type-k', 'q8_0',
      '--cache-type-v', 'q8_0',
      '--threads', String(threads),
      '--n-gpu-layers', gpuLayers,
      '--flash-attn', 'auto',
      ...(enableJinja ? ['--jinja'] : []),
      ...(mmprojPath ? ['--mmproj', mmprojPath] : [])
    ];

    const visionTag = mmprojPath ? ' (+ vision mmproj)' : '';
    onStatus?.(`Loading ${path.basename(ggufPath)}${visionTag}...`);

    this.lastStderr = '';
    const proc = spawn(binPath, args, {
      cwd: path.dirname(binPath),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.proc = proc;
    this.activeGgufPath = ggufPath;
    this.activeMmprojPath = mmprojPath;
    this.activePort = port;
    this.activeCtxSize = ctxSize;
    this.jinjaEnabled = enableJinja;

    const appendOutput = (chunk: Buffer) => {
      this.lastStderr += chunk.toString('utf8');
      if (this.lastStderr.length > 4000) this.lastStderr = this.lastStderr.slice(-4000);
    };
    // Drain BOTH stdout and stderr so llama-server never deadlocks on a full 64 KB OS pipe buffer
    proc.stderr?.on('data', appendOutput);
    proc.stdout?.on('data', appendOutput);
    proc.on('error', (err) => {
      this.lastStderr += `\n[spawn error: ${err.message}]`;
    });
    proc.on('exit', () => {
      if (this.proc === proc) {
        this.proc = null;
        this.activePort = 0;
        this.activeCtxSize = 0;
        this.startPromise = null;
      }
    });

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      if (!this.proc || this.proc.exitCode !== null) {
        const errLines = this.lastStderr
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const detail = errLines.slice(-6).join(' | ') || this.lastStderr.trim().slice(-600);
        throw new Error(`llama-server exited prematurely (code ${proc.exitCode}): ${detail}`);
      }
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
        if (r.ok) {
          const body: any = await r.json().catch(() => ({}));
          if (body?.status === 'ok' || body?.status === undefined) {
            return port;
          }
        }
      } catch {
        // still loading model
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    this.shutdown();
    throw new Error(`Timed out waiting for llama-server to load '${path.basename(ggufPath)}'.`);
  }

  private async ensureServerRunning(
    ggufPath: string,
    mmprojPath: string | null,
    hw: HardwareProfile,
    onStatus?: RuntimeStatusCallback
  ): Promise<number> {
    if (
      this.activeGgufPath === ggufPath &&
      this.startPromise &&
      (!this.proc || (!this.proc.killed && this.proc.exitCode === null))
    ) {
      return this.startPromise;
    }

    this.shutdown();
    this.activeGgufPath = ggufPath;

    let pending!: Promise<number>;
    pending = (async () => {
      const { binPath, plan } = await this.ensureBinary(hw, onStatus);
      try {
        return await this.spawnAndWait(binPath, ggufPath, mmprojPath, hw, plan, onStatus, true);
      } catch (err) {
        // Retry without --mmproj if vision projector failed, or without --jinja if binary/template rejected it
        if (mmprojPath) {
          this.shutdown();
          this.activeGgufPath = ggufPath;
          this.startPromise = pending;
          onStatus?.(`Retrying ${path.basename(ggufPath)} without vision projector...`);
          try {
            return await this.spawnAndWait(binPath, ggufPath, null, hw, plan, onStatus, true);
          } catch {
            this.shutdown();
            this.activeGgufPath = ggufPath;
            this.startPromise = pending;
            return await this.spawnAndWait(binPath, ggufPath, null, hw, plan, onStatus, false);
          }
        }
        if (/jinja|chat template|unknown argument/i.test(String((err as Error)?.message || ''))) {
          this.shutdown();
          this.activeGgufPath = ggufPath;
          this.startPromise = pending;
          return await this.spawnAndWait(binPath, ggufPath, null, hw, plan, onStatus, false);
        }
        throw err;
      }
    })();
    this.startPromise = pending;

    try {
      return await pending;
    } catch (err) {
      if (this.startPromise === pending) {
        this.startPromise = null;
      }
      throw err;
    }
  }

  async chat(params: {
    modelPath: string;
    mmprojPath?: string | null;
    modelId: string;
    messages: Array<{ role: string; content: string | Array<Record<string, any>> }>;
    tools?: any[];
    temperature?: number;
    maxTokens?: number;
    stream?: boolean;
    onDelta?: (text: string) => void;
    onStatus?: RuntimeStatusCallback;
    signal?: AbortSignal;
  }): Promise<ProviderChatResult> {
    const hw = await detectSystemHardware();
    const ggufPath = selectBestGgufFile(params.modelPath, hw);
    if (!ggufPath) {
      throw new Error(`No runnable .gguf model file found at '${params.modelPath}'.`);
    }
    const mmprojPath =
      params.mmprojPath && fs.existsSync(params.mmprojPath)
        ? params.mmprojPath
        : findMmprojFile(params.modelPath);

    const port = await this.ensureServerRunning(ggufPath, mmprojPath, hw, params.onStatus);
    const wantStream = Boolean(params.stream && params.onDelta);
    const maxTokens = params.maxTokens ?? 2048;
    const formattedTools = this.jinjaEnabled ? formatOpenAIToolsForLlamaServer(params.tools) : [];

    const sendRequest = (
      msgs: Array<{ role: string; content: string | Array<Record<string, any>> }>,
      includeTools = formattedTools.length > 0
    ) =>
      fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: params.signal,
        body: JSON.stringify({
          model: params.modelId,
          messages: msgs,
          ...(includeTools && formattedTools.length > 0 ? { tools: formattedTools, tool_choice: 'auto' } : {}),
          temperature: params.temperature ?? 0.2,
          max_tokens: maxTokens,
          repeat_penalty: 1.15,
          repeat_last_n: 64,
          presence_penalty: 0.1,
          stream: wantStream,
          ...(wantStream ? { stream_options: { include_usage: true } } : {})
        })
      });

    let activeMessages = params.messages;
    const effectiveCtxSize = this.activeCtxSize || resolveDefaultCtxSize(hw);
    const maxPromptBudget = Math.max(
      512,
      effectiveCtxSize - Math.min(maxTokens, Math.floor(effectiveCtxSize * 0.25))
    );
    const estimatedMsgTokens = estimateMessagesTokens(activeMessages);
    const estimatedToolsTokens =
      formattedTools.length > 0 ? Math.ceil(JSON.stringify(formattedTools).length / 3.2) : 0;

    // Avoid blowing llama-server's context window with full JSON schemas when tools + prompt
    // won't fit; LocalDirectProvider already provides compact <tool_call> prompt instructions.
    let useGrammarTools =
      formattedTools.length > 0 && estimatedMsgTokens + estimatedToolsTokens <= maxPromptBudget;
    if (estimatedMsgTokens > maxPromptBudget) {
      activeMessages = trimMessagesToTokenBudget(activeMessages, Math.max(512, Math.floor(maxPromptBudget * 0.9)));
    }

    let res = await sendRequest(activeMessages, useGrammarTools);

    if (!res.ok) {
      let errText = await res.text().catch(() => '');
      const isExceedCtx = (status: number, body: string) =>
        status === 400 && body.includes('exceed_context_size_error');
      const parseServerCtx = (body: string): number => {
        try {
          const parsedErr = JSON.parse(body);
          if (typeof parsedErr?.error?.n_ctx === 'number' && parsedErr.error.n_ctx > 512) {
            return parsedErr.error.n_ctx;
          }
        } catch {}
        return effectiveCtxSize;
      };

      if (isExceedCtx(res.status, errText)) {
        const nCtx = parseServerCtx(errText);
        this.activeCtxSize = nCtx;
        const safeBudget = Math.max(512, Math.floor(nCtx * 0.7));
        if (useGrammarTools) {
          useGrammarTools = false;
          activeMessages = trimMessagesToTokenBudget(activeMessages, safeBudget);
          params.onStatus?.('Compacting local context and switching to compact tool mode...');
          res = await sendRequest(activeMessages, false);
          if (!res.ok) {
            errText = await res.text().catch(() => '');
          }
        }
        if (!res.ok && isExceedCtx(res.status, errText)) {
          const tighterBudget = Math.max(512, Math.floor(nCtx * 0.55));
          activeMessages = trimMessagesToTokenBudget(activeMessages, tighterBudget);
          params.onStatus?.('Compacting conversation context to fit local window...');
          res = await sendRequest(activeMessages, false);
          if (!res.ok) {
            errText = await res.text().catch(() => '');
          }
        }
      } else if (useGrammarTools && (res.status === 400 || res.status === 500)) {
        // If the model's GGUF template does not support Jinja grammar tool calling, fall back cleanly to prompt-based tools
        useGrammarTools = false;
        res = await sendRequest(activeMessages, false);
        if (!res.ok) {
          errText = await res.text().catch(() => '');
        }
      }

      if (!res.ok) {
        throw new Error(`llama-server request failed (HTTP ${res.status}): ${errText.slice(0, 300)}`);
      }
    }

    if (!wantStream || !res.body) {
      const data: any = await res.json();
      const msg = data?.choices?.[0]?.message;
      const content = String(msg?.content || '').trim();
      const toolCalls = parseLlamaServerToolCalls(msg?.tool_calls);
      return {
        content,
        toolCalls,
        usage: normalizeProviderUsage(data?.usage)
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const chunks: string[] = [];
    const streamedToolCalls = new Map<number, { id: string; function: { name: string; arguments: string } }>();
    let usage: any = undefined;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const raw of lines) {
          const line = raw.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload);
            const deltaObj = parsed?.choices?.[0]?.delta;
            const delta = deltaObj?.content;
            if (typeof delta === 'string' && delta.length > 0) {
              chunks.push(delta);
              params.onDelta?.(delta);
            }
            if (Array.isArray(deltaObj?.tool_calls)) {
              for (const tcDelta of deltaObj.tool_calls) {
                const idx = typeof tcDelta?.index === 'number' ? tcDelta.index : 0;
                const entry = streamedToolCalls.get(idx) || {
                  id: String(tcDelta?.id || `llama_tc_${Date.now()}_${idx}`),
                  function: { name: '', arguments: '' }
                };
                if (tcDelta?.id) entry.id = String(tcDelta.id);
                if (tcDelta?.function?.name) entry.function.name += String(tcDelta.function.name);
                if (tcDelta?.function?.arguments) entry.function.arguments += String(tcDelta.function.arguments);
                streamedToolCalls.set(idx, entry);
              }
            }
            if (parsed?.usage) {
              usage = parsed.usage;
            }
          } catch {}
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }

    const toolCalls = parseLlamaServerToolCalls(
      Array.from(streamedToolCalls.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([, entry]) => entry)
    );

    return {
      content: chunks.join('').trim(),
      toolCalls,
      usage: normalizeProviderUsage(usage)
    };
  }

  async warmup(modelPath: string, onStatus?: RuntimeStatusCallback): Promise<void> {
    const hw = await detectSystemHardware();
    const ggufPath = selectBestGgufFile(modelPath, hw);
    if (!ggufPath) return;
    const mmprojPath = findMmprojFile(modelPath);
    await this.ensureServerRunning(ggufPath, mmprojPath, hw, onStatus);
  }

  getActiveMmprojPath(): string | null {
    return this.activeMmprojPath;
  }

  getActivePort(): number {
    return this.activePort;
  }

  shutdown(): void {
    if (this.proc && !this.proc.killed) {
      const pid = this.proc.pid;
      if (process.platform === 'win32' && pid) {
        try {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 2500 });
        } catch {
          try { this.proc.kill(); } catch {}
        }
      } else {
        try { this.proc.kill(); } catch {}
      }
    }
    this.proc = null;
    this.activeGgufPath = '';
    this.activeMmprojPath = null;
    this.activePort = 0;
    this.activeCtxSize = 0;
    this.startPromise = null;
  }
}

export const sharedLlamaCppRuntime = new LlamaCppRuntimeManager();
process.once('exit', () => sharedLlamaCppRuntime.shutdown());
