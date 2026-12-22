import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { detectSystemHardware, type HardwareProfile } from '../deviceSpecs.js';
import { normalizeProviderUsage } from './base.js';
import {
  estimateMessagesTokens,
  formatOpenAIToolsForLlamaServer,
  parseExpectedSha256,
  parseLlamaServerToolCalls,
  resolveDefaultCtxSize,
  trimMessagesToTokenBudget,
  type RuntimeStatusCallback
} from './llamaCppRuntime.js';
import type { ProviderChatResult } from '../types.js';

export interface MistralRsAssetPlan {
  variant: string;
  assetPattern: RegExp | null;
  fallbackAssetPattern?: RegExp | null;
  archiveType: 'zip' | 'tar.gz';
  gpuOffload: boolean;
  reason: string;
}

const LINUX_X64_CUDA_SMS = new Set(['80', '86', '89', '90', '100', '120']);
const LINUX_ARM64_CUDA_SMS = new Set(['90', '100', '121']);

export function normalizeCudaSmCode(raw?: string | number | null): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim();
  if (!cleaned) return null;
  const dotMatch = cleaned.match(/^(\d+)\.(\d+)$/);
  if (dotMatch) return `${dotMatch[1]}${dotMatch[2]}`;
  const bareMatch = cleaned.match(/^sm[_-]?(\d{2,3})$/i) || cleaned.match(/^(\d{2,3})$/);
  return bareMatch ? bareMatch[1] : null;
}

function detectHostCudaSm(): string | null {
  if (process.platform !== 'linux' && process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=compute_cap', '--format=csv,noheader'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, windowsHide: true }
    );
    const first = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return normalizeCudaSmCode(first);
  } catch {
    return null;
  }
}

/**
 * Pure, deterministic selector for official `EricLBuehler/mistral.rs` release binaries.
 * Runs native `.safetensors` (including `GPTQ`, `AWQ`, `FP8`, `MXFP4`), `.uqff`, and `.ggml`
 * weights directly in compiled Rust with zero Python or PyTorch dependencies.
 */
export function selectMistralRsAssetPlan(params: {
  platform?: string;
  arch?: string;
  hasGpu?: boolean;
  accelerator?: string;
  cudaComputeCap?: string | number | null;
} = {}): MistralRsAssetPlan {
  const platform = params.platform || process.platform;
  const arch = params.arch || process.arch;
  const hasGpu = Boolean(params.hasGpu);
  const accel = (params.accelerator || '').toLowerCase();
  const sm = normalizeCudaSmCode(params.cudaComputeCap);

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return {
        variant: 'metal-macos-arm64',
        assetPattern: /^mistralrs-metal-aarch64-apple-darwin\.tar\.gz$/i,
        archiveType: 'tar.gz',
        gpuOffload: true,
        reason: 'Apple Silicon macOS -> official Rust mistral.rs Metal GPU binary'
      };
    }
    return {
      variant: 'unsupported-macos-x64',
      assetPattern: null,
      archiveType: 'tar.gz',
      gpuOffload: false,
      reason: 'Intel macOS has no official mistral.rs prebuilt binary; use .gguf (llama.cpp) or set OM_MISTRALRS_BIN'
    };
  }

  if (platform === 'win32') {
    if (arch === 'x64') {
      return {
        variant: 'cpu-win-x64',
        assetPattern: /^mistralrs-cpu-x86_64-pc-windows-msvc\.zip$/i,
        archiveType: 'zip',
        gpuOffload: false,
        reason: 'Windows x64 -> official Rust mistral.rs native binary (SIMD + In-Situ Quantization, zero Python)'
      };
    }
    return {
      variant: `unsupported-win-${arch}`,
      assetPattern: null,
      archiveType: 'zip',
      gpuOffload: false,
      reason: `Windows ${arch} has no official mistral.rs prebuilt binary; use .gguf (llama.cpp) or set OM_MISTRALRS_BIN`
    };
  }

  // Linux
  const isArm64 = arch === 'arm64';
  const triple = isArm64 ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu';
  const supportedSms = isArm64 ? LINUX_ARM64_CUDA_SMS : LINUX_X64_CUDA_SMS;
  const cpuPattern = new RegExp(`^mistralrs-cpu-${triple}\\.tar\\.gz$`, 'i');

  if (hasGpu && accel === 'cuda' && sm && supportedSms.has(sm)) {
    return {
      variant: `cuda-sm${sm}-linux-${arch}`,
      assetPattern: new RegExp(`^mistralrs-cuda(?:12[89]|13[0-3])-sm${sm}-${triple}\\.tar\\.gz$`, 'i'),
      fallbackAssetPattern: cpuPattern,
      archiveType: 'tar.gz',
      gpuOffload: true,
      reason: `Linux ${arch} NVIDIA SM${sm} -> official Rust mistral.rs CUDA binary (with CPU fallback)`
    };
  }

  return {
    variant: `cpu-linux-${arch}`,
    assetPattern: cpuPattern,
    archiveType: 'tar.gz',
    gpuOffload: false,
    reason: `Linux ${arch} -> official Rust mistral.rs native CPU binary`
  };
}

/**
 * Compute hardware-optimal `mistralrs serve` model & In-Situ Quantization (`--isq`) CLI flags
 * for `.safetensors`, `.uqff`, `.ggml`, or `pytorch_model.bin` directories without double-quantizing
 * pre-quantized (`GPTQ`, `AWQ`, `FP8`, `MXFP4`) checkpoints.
 */
export function resolveMistralRsModelArgs(
  modelPath: string,
  hw?: Partial<Pick<HardwareProfile, 'hasGpu' | 'maxGpuVramGb' | 'freeRamGb' | 'totalRamGb'>>,
  gpuOffload = false
): string[] {
  const stat = fs.existsSync(modelPath) ? fs.statSync(modelPath) : null;
  if (stat?.isFile()) {
    const low = path.basename(modelPath).toLowerCase();
    if (low.endsWith('.uqff')) {
      return ['-m', path.dirname(modelPath), '--from-uqff', path.basename(modelPath)];
    }
    if (low.endsWith('.ggml')) {
      return ['--format', 'ggml', '-f', modelPath];
    }
    return ['-m', path.dirname(modelPath), '--isq', 'q4k'];
  }

  const files = stat?.isDirectory()
    ? fs
        .readdirSync(modelPath, { withFileTypes: true })
        .filter((d) => d.isFile())
        .map((d) => d.name)
    : [];
  const uqffFiles = files.filter((f) => f.toLowerCase().endsWith('.uqff')).sort();
  if (uqffFiles.length > 0) {
    return ['-m', modelPath, '--from-uqff', uqffFiles.join(';')];
  }

  const ggmlFiles = files.filter((f) => f.toLowerCase().endsWith('.ggml')).sort();
  if (ggmlFiles.length > 0) {
    return ['-m', modelPath, '--format', 'ggml', '-f', ggmlFiles[0]];
  }

  let hasPreQuant = false;
  const cfgPath = path.join(modelPath, 'config.json');
  if (files.includes('config.json') && fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (
        (cfg?.quantization_config && typeof cfg.quantization_config === 'object') ||
        (cfg?.quantization && typeof cfg.quantization === 'object')
      ) {
        hasPreQuant = true;
      }
    } catch {}
  }

  const envIsq = String(process.env.OM_LOCAL_ISQ || '').trim();
  if (envIsq) {
    if (/^(?:0|off|false|none)$/i.test(envIsq)) {
      return ['-m', modelPath, '--dtype', 'auto'];
    }
    return ['-m', modelPath, '--isq', envIsq];
  }

  if (hasPreQuant) {
    return ['-m', modelPath, '--dtype', 'auto'];
  }

  let totalWeightBytes = 0;
  for (const f of files) {
    if (f.toLowerCase().endsWith('.safetensors') || f.toLowerCase().endsWith('.bin')) {
      try {
        totalWeightBytes += fs.statSync(path.join(modelPath, f)).size;
      } catch {}
    }
  }
  const weightGb = totalWeightBytes / (1024 ** 3);
  const vramGb = Number(hw?.maxGpuVramGb || 0);
  const ramGb = Number(hw?.freeRamGb || hw?.totalRamGb || 8);
  const budgetGb = gpuOffload && vramGb > 0 ? vramGb : ramGb;

  if (weightGb > 0 && gpuOffload && budgetGb >= weightGb * 1.35) {
    return ['-m', modelPath, '--dtype', 'auto'];
  }
  if (weightGb > 0 && gpuOffload && budgetGb >= weightGb * 0.75) {
    return ['-m', modelPath, '--isq', 'q8_0'];
  }
  return ['-m', modelPath, '--isq', 'q4k'];
}

function getMistralRsCacheRoot(): string {
  return path.join(os.homedir(), '.cache', 'omega', 'runtime', 'mistralrs');
}

function findMistralRsBinaryRecursive(rootDir: string, depth = 0): string | null {
  if (!fs.existsSync(rootDir) || depth > 3) return null;
  const binName = process.platform === 'win32' ? 'mistralrs.exe' : 'mistralrs';
  const direct = path.join(rootDir, binName);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const found = findMistralRsBinaryRecursive(path.join(rootDir, entry.name), depth + 1);
        if (found) return found;
      }
    }
  } catch {}
  return null;
}

function findHostInstalledMistralRs(): string | null {
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'mistralrs.exe' : 'mistralrs';
  const candidates = [
    path.join(home, '.mistralrs', exe),
    path.join(process.env.CARGO_HOME || path.join(home, '.cargo'), 'bin', exe),
    path.join(home, '.local', 'bin', exe)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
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
      options.onStatus?.('Verifying mistral.rs runtime SHA-256 checksum...');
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
      const tarRes = spawnSync('tar', ['-xf', archivePath, '-C', destDir], {
        stdio: 'pipe',
        windowsHide: true,
        timeout: 120000
      });
      if (tarRes.status === 0) return;
      const psRes = spawnSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`
        ],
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
 * Python-free native Rust inference runtime (`mistral.rs`) for `.safetensors`, `GPTQ`, `AWQ`,
 * `FP8`, `MXFP4`, `.uqff`, `.ggml`, and Hugging Face `pytorch_model.bin` model directories.
 * Auto-downloads + verifies prebuilt binaries into `~/.cache/omega/runtime/mistralrs/`.
 */
export class MistralRsRuntimeManager {
  private proc: ChildProcess | null = null;
  private activeModelPath = '';
  private activePort = 0;
  private activeCtxSize = 0;
  private startPromise: Promise<number> | null = null;
  private installPromise: Promise<string> | null = null;
  private lastStderr = '';

  async ensureBinary(
    hw: HardwareProfile,
    onStatus?: RuntimeStatusCallback
  ): Promise<{ binPath: string; plan: MistralRsAssetPlan }> {
    const cudaSm = hw.hasGpu && hw.accelerator === 'cuda' ? detectHostCudaSm() : null;
    const plan = selectMistralRsAssetPlan({
      platform: process.platform,
      arch: process.arch,
      hasGpu: hw.hasGpu,
      accelerator: hw.accelerator,
      cudaComputeCap: cudaSm
    });

    // 1. Explicit override (OM_MISTRALRS_BIN)
    const envBin = process.env.OM_MISTRALRS_BIN;
    if (envBin && fs.existsSync(envBin)) {
      return {
        binPath: envBin,
        plan: { ...plan, gpuOffload: hw.hasGpu }
      };
    }

    // 2. Host-installed mistralrs (e.g. ~/.mistralrs/mistralrs or ~/.cargo/bin/mistralrs with CUDA/Metal)
    const hostBin = findHostInstalledMistralRs();
    if (hostBin) {
      return {
        binPath: hostBin,
        plan: { ...plan, gpuOffload: hw.hasGpu }
      };
    }

    if (!plan.assetPattern) {
      throw new Error(plan.reason);
    }

    // 3. Reuse cached OMega runtime binary
    const cacheRoot = getMistralRsCacheRoot();
    const variantDir = path.join(cacheRoot, plan.variant);
    const existing = findMistralRsBinaryRecursive(variantDir);
    if (existing) {
      return { binPath: existing, plan };
    }

    // 4. Download latest official EricLBuehler/mistral.rs release for this platform/GPU
    if (!this.installPromise) {
      const primaryPattern = plan.assetPattern;
      const fallbackPattern = plan.fallbackAssetPattern || null;
      this.installPromise = (async () => {
        fs.mkdirSync(cacheRoot, { recursive: true });
        onStatus?.(`Preparing native Rust mistral.rs runtime (${plan.variant})...`);
        const relRes = await fetch('https://api.github.com/repos/EricLBuehler/mistral.rs/releases?per_page=5', {
          headers: {
            'User-Agent': 'OMega-Harness-Runtime/1.2',
            Accept: 'application/vnd.github+json'
          }
        });
        if (!relRes.ok) {
          throw new Error(`Unable to query mistral.rs releases (HTTP ${relRes.status})`);
        }
        const releases = (await relRes.json()) as Array<{
          tag_name: string;
          assets?: Array<{ name: string; browser_download_url: string; digest?: string | null }>;
        }>;

        let matchedAsset: { name: string; browser_download_url: string; digest?: string | null } | null = null;
        let shaAssetUrl: string | null = null;
        for (const rel of releases) {
          const assets = rel.assets || [];
          const hit =
            assets.find((a) => primaryPattern.test(a.name)) ||
            (fallbackPattern ? assets.find((a) => fallbackPattern.test(a.name)) : undefined);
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
          throw new Error(`No official mistral.rs release asset matched '${plan.variant}'.`);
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
          } catch {}
        }

        const archivePath = path.join(cacheRoot, matchedAsset.name);
        const stagingDir = path.join(cacheRoot, `${plan.variant}.staging-${Date.now()}`);
        try {
          await downloadFileWithProgress(matchedAsset.browser_download_url, archivePath, {
            label: `mistral.rs runtime (${plan.variant})`,
            expectedSha256,
            onStatus
          });
          onStatus?.(`Extracting mistral.rs runtime (${plan.variant})...`);
          extractArchive(archivePath, stagingDir, plan.archiveType);
          if (fs.existsSync(variantDir)) {
            fs.rmSync(variantDir, { recursive: true, force: true });
          }
          fs.renameSync(stagingDir, variantDir);
        } finally {
          try { fs.unlinkSync(archivePath); } catch {}
          try { if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
        }

        const bin = findMistralRsBinaryRecursive(variantDir);
        if (!bin) {
          throw new Error(`Downloaded mistral.rs archive '${matchedAsset.name}' did not contain mistralrs binary.`);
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
    modelPath: string,
    hw: HardwareProfile,
    plan: MistralRsAssetPlan,
    onStatus?: RuntimeStatusCallback
  ): Promise<number> {
    const port = await findFreeLoopbackPort();
    const ctxSize = resolveDefaultCtxSize(hw);
    const modelArgs = resolveMistralRsModelArgs(modelPath, hw, plan.gpuOffload);

    const args = [
      'serve',
      '--host', '127.0.0.1',
      '--port', String(port),
      '--no-ui',
      '--disable-access-log',
      ...(!plan.gpuOffload ? ['--cpu'] : []),
      ...modelArgs
    ];

    const isqIdx = modelArgs.indexOf('--isq');
    const quantSuffix = isqIdx !== -1 && modelArgs[isqIdx + 1] ? ` (ISQ ${modelArgs[isqIdx + 1].toUpperCase()})` : '';
    onStatus?.(`Loading ${path.basename(modelPath)} via native Rust mistral.rs${quantSuffix}...`);

    this.lastStderr = '';
    const lowerBin = binPath.toLowerCase();
    const isNodeScript = lowerBin.endsWith('.mjs') || lowerBin.endsWith('.js');
    const isWinBatch = process.platform === 'win32' && (lowerBin.endsWith('.cmd') || lowerBin.endsWith('.bat'));
    const spawnBin = isNodeScript
      ? process.execPath
      : isWinBatch
        ? process.env.ComSpec || 'cmd.exe'
        : binPath;
    const spawnArgs = isNodeScript
      ? [binPath, ...args]
      : isWinBatch
        ? ['/d', '/c', binPath, ...args]
        : args;
    const proc = spawn(spawnBin, spawnArgs, {
      cwd: isNodeScript ? os.tmpdir() : path.dirname(binPath),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.proc = proc;
    this.activeModelPath = modelPath;
    this.activePort = port;
    this.activeCtxSize = ctxSize;

    const appendOutput = (chunk: Buffer) => {
      this.lastStderr += chunk.toString('utf8');
      if (this.lastStderr.length > 4000) this.lastStderr = this.lastStderr.slice(-4000);
    };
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

    // Allow up to 180s on initial cold start for multi-GB safetensors in-situ quantization
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      if (!this.proc || this.proc.exitCode !== null) {
        throw new Error(`mistralrs exited prematurely (code ${proc.exitCode}): ${this.lastStderr.trim().slice(-350)}`);
      }
      for (const probePath of ['/health', '/v1/models']) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}${probePath}`, { signal: AbortSignal.timeout(1500) });
          if (r.ok) {
            return port;
          }
        } catch {
          // still loading / quantizing weights
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    this.shutdown();
    throw new Error(`Timed out waiting for mistral.rs to load '${path.basename(modelPath)}'.`);
  }

  private async ensureServerRunning(
    modelPath: string,
    hw: HardwareProfile,
    onStatus?: RuntimeStatusCallback
  ): Promise<number> {
    const resolvedPath = path.resolve(modelPath);
    if (
      this.activeModelPath === resolvedPath &&
      this.startPromise &&
      (!this.proc || (!this.proc.killed && this.proc.exitCode === null))
    ) {
      return this.startPromise;
    }

    this.shutdown();
    this.activeModelPath = resolvedPath;
    const pending = (async () => {
      const { binPath, plan } = await this.ensureBinary(hw, onStatus);
      return this.spawnAndWait(binPath, resolvedPath, hw, plan, onStatus);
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
    const port = await this.ensureServerRunning(params.modelPath, hw, params.onStatus);
    const wantStream = Boolean(params.stream && params.onDelta);
    const maxTokens = params.maxTokens ?? 2048;
    const formattedTools = formatOpenAIToolsForLlamaServer(params.tools);

    const effectiveCtxSize = this.activeCtxSize || resolveDefaultCtxSize(hw);
    const maxPromptBudget = Math.max(
      512,
      effectiveCtxSize - Math.min(maxTokens, Math.floor(effectiveCtxSize * 0.25))
    );
    let activeMessages = params.messages;
    const estimatedMsgTokens = estimateMessagesTokens(activeMessages);
    const estimatedToolsTokens =
      formattedTools.length > 0 ? Math.ceil(JSON.stringify(formattedTools).length / 3.2) : 0;
    let includeTools =
      formattedTools.length > 0 && estimatedMsgTokens + estimatedToolsTokens <= maxPromptBudget;
    if (estimatedMsgTokens > maxPromptBudget) {
      activeMessages = trimMessagesToTokenBudget(activeMessages, Math.max(512, Math.floor(maxPromptBudget * 0.9)));
    }

    const sendRequest = (
      msgs: Array<{ role: string; content: string | Array<Record<string, any>> }>,
      withTools: boolean
    ) =>
      fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: params.signal,
        body: JSON.stringify({
          model: 'default',
          messages: msgs,
          ...(withTools && formattedTools.length > 0 ? { tools: formattedTools, tool_choice: 'auto' } : {}),
          temperature: params.temperature ?? 0.2,
          max_tokens: maxTokens,
          stream: wantStream
        })
      });

    let res = await sendRequest(activeMessages, includeTools);
    if (!res.ok && includeTools && (res.status === 400 || res.status === 422 || res.status === 500)) {
      includeTools = false;
      res = await sendRequest(activeMessages, false);
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`mistral.rs request failed (HTTP ${res.status}): ${errText.slice(0, 300)}`);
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
                  id: String(tcDelta?.id || `mistralrs_tc_${Date.now()}_${idx}`),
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
    await this.ensureServerRunning(modelPath, hw, onStatus);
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
        try {
          this.proc.kill();
        } catch {}
      }
    }
    this.proc = null;
    this.activePort = 0;
    this.activeCtxSize = 0;
    this.activeModelPath = '';
    this.startPromise = null;
  }
}

export const sharedMistralRsRuntime = new MistralRsRuntimeManager();
process.once('exit', () => sharedMistralRsRuntime.shutdown());
