#!/usr/bin/env node
/**
 * OMega Local Python Inference Environment Setup
 * ----------------------------------------------
 * Detects the host's GPU, compute capability, and NVIDIA driver version,
 * creates `.venv` if missing, and installs the matching PyTorch wheel
 * (CUDA 12.8 / 12.6 / 12.4 / 12.1, Apple Silicon MPS + MLX, ROCm, or CPU)
 * along with the dependencies required by `scripts/local_worker.py`.
 *
 * Usage:
 *   node scripts/setup-local-python.mjs [--dry-run] [--venv .venv] [--python python]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CORE_PACKAGES = [
  'transformers',
  'accelerate',
  'safetensors',
  'huggingface_hub',
  'psutil'
];

/**
 * Parse major.minor version numbers safely.
 * @param {string | number | null | undefined} value
 * @returns {{ major: number, minor: number } | null}
 */
function parseMajorMinor(value) {
  if (value === null || value === undefined) return null;
  const match = String(value).trim().match(/^(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2] || 0) };
}

/**
 * Detect NVIDIA GPUs via `nvidia-smi`.
 * @returns {Array<{ name: string, driverVersion: string, computeCap: string | null }>}
 */
export function detectNvidiaGpus() {
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=name,driver_version,compute_cap', '--format=csv,noheader'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true }
    );
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [name = '', driverVersion = '', computeCap = ''] = line.split(',').map((s) => s.trim());
        return {
          name,
          driverVersion,
          computeCap: computeCap && computeCap !== '[N/A]' ? computeCap : null
        };
      })
      .filter((g) => g.name.length > 0);
  } catch {
    return [];
  }
}

/**
 * Pure, deterministic PyTorch wheel & package selector for any hardware profile.
 *
 * @param {{
 *   platform?: string,
 *   arch?: string,
 *   nvidiaGpus?: Array<{ name: string, driverVersion?: string | null, computeCap?: string | null }>,
 *   hasRocm?: boolean
 * }} hw
 */
export function selectTorchInstallPlan(hw = {}) {
  const platform = hw.platform || process.platform;
  const arch = hw.arch || process.arch;
  const nvidiaGpus = Array.isArray(hw.nvidiaGpus) ? hw.nvidiaGpus : [];
  const hasRocm = Boolean(hw.hasRocm);

  // 1. NVIDIA CUDA GPUs (Windows / Linux)
  if (nvidiaGpus.length > 0 && (platform === 'win32' || platform === 'linux')) {
    const gpu0 = nvidiaGpus[0];
    const driver = parseMajorMinor(gpu0.driverVersion);
    const cc = parseMajorMinor(gpu0.computeCap);
    const driverMajor = driver ? driver.major : 0;
    const isBlackwell = (cc && cc.major >= 10) || /\b(RTX\s*50\d\d|B[12]00|GB\d+)\b/i.test(gpu0.name);
    const isLegacyPascal = (cc && cc.major <= 6) || /\bGTX\s*10\d\d\b/i.test(gpu0.name);

    let cudaTag = null;
    let reason = '';

    if (isBlackwell) {
      if (driverMajor >= 570 || driverMajor === 0) {
        cudaTag = 'cu128';
        reason = `${gpu0.name} (Blackwell) requires CUDA 12.8+`;
      } else {
        cudaTag = 'cu126';
        reason = `${gpu0.name} detected with older driver ${gpu0.driverVersion}; update driver to 570+ for full cu128 support`;
      }
    } else if (isLegacyPascal) {
      // Pascal (sm_61, e.g. GTX 1050 Ti / 1060 / 1070 / 1080) works best on cu126 / cu124; cu128 dropped sm_61
      if (driverMajor >= 560 || driverMajor === 0) {
        cudaTag = 'cu126';
        reason = `${gpu0.name} (Pascal) with driver ${gpu0.driverVersion || 'unknown'} -> CUDA 12.6 (preserves sm_61 & forward-compatible with RTX 30/40)`;
      } else if (driverMajor >= 550) {
        cudaTag = 'cu124';
        reason = `${gpu0.name} (Pascal) with driver ${gpu0.driverVersion} -> CUDA 12.4`;
      } else if (driverMajor >= 530) {
        cudaTag = 'cu121';
        reason = `${gpu0.name} (Pascal) with driver ${gpu0.driverVersion} -> CUDA 12.1`;
      }
    } else {
      // Turing / Ampere / Ada / Hopper (RTX 20/30/40, T4, A100, H100, etc.)
      if (driverMajor >= 570) {
        cudaTag = 'cu128';
        reason = `${gpu0.name} with driver ${gpu0.driverVersion} -> CUDA 12.8`;
      } else if (driverMajor >= 560 || driverMajor === 0) {
        cudaTag = 'cu126';
        reason = `${gpu0.name} with driver ${gpu0.driverVersion || 'unknown'} -> CUDA 12.6`;
      } else if (driverMajor >= 550) {
        cudaTag = 'cu124';
        reason = `${gpu0.name} with driver ${gpu0.driverVersion} -> CUDA 12.4`;
      } else if (driverMajor >= 530) {
        cudaTag = 'cu121';
        reason = `${gpu0.name} with driver ${gpu0.driverVersion} -> CUDA 12.1`;
      }
    }

    if (cudaTag) {
      return {
        backend: 'cuda',
        cudaTag,
        gpuName: gpu0.name,
        driverVersion: gpu0.driverVersion || null,
        torchIndexUrl: `https://download.pytorch.org/whl/${cudaTag}`,
        torchPackages: ['torch'],
        extraPackages: [...CORE_PACKAGES, 'bitsandbytes'],
        optionalPackages: [],
        reason
      };
    }

    return {
      backend: 'cpu',
      cudaTag: null,
      gpuName: gpu0.name,
      driverVersion: gpu0.driverVersion || null,
      torchIndexUrl: 'https://download.pytorch.org/whl/cpu',
      torchPackages: ['torch'],
      extraPackages: [...CORE_PACKAGES],
      optionalPackages: [],
      reason: `${gpu0.name} driver (${gpu0.driverVersion}) is too old for CUDA 12.x; update NVIDIA driver or use CPU fallback`
    };
  }

  // 2. Apple Silicon (Metal MPS + optional mlx-lm)
  if (platform === 'darwin' && arch === 'arm64') {
    return {
      backend: 'mps',
      cudaTag: null,
      gpuName: 'Apple Silicon (Metal)',
      driverVersion: null,
      torchIndexUrl: null,
      torchPackages: ['torch'],
      extraPackages: [...CORE_PACKAGES],
      optionalPackages: ['mlx-lm'],
      reason: 'Apple Silicon detected -> standard PyTorch (Metal MPS) + optional mlx-lm fast-path'
    };
  }

  // 3. Linux AMD ROCm
  if (platform === 'linux' && hasRocm) {
    return {
      backend: 'rocm',
      cudaTag: 'rocm6.2',
      gpuName: 'AMD ROCm GPU',
      driverVersion: null,
      torchIndexUrl: 'https://download.pytorch.org/whl/rocm6.2',
      torchPackages: ['torch'],
      extraPackages: [...CORE_PACKAGES],
      optionalPackages: [],
      reason: 'AMD ROCm detected on Linux -> PyTorch ROCm 6.2'
    };
  }

  // 4. CPU-only fallback
  return {
    backend: 'cpu',
    cudaTag: null,
    gpuName: null,
    driverVersion: null,
    torchIndexUrl: platform === 'darwin' ? null : 'https://download.pytorch.org/whl/cpu',
    torchPackages: ['torch'],
    extraPackages: [...CORE_PACKAGES],
    optionalPackages: [],
    reason: 'No supported CUDA/MPS/ROCm GPU detected -> PyTorch CPU'
  };
}

function findBasePython(overridePython) {
  const candidates = overridePython
    ? [overridePython]
    : process.platform === 'win32'
      ? ['python', 'py']
      : ['python3', 'python'];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { stdio: 'ignore', timeout: 4000, windowsHide: true });
    if (res.status === 0) return bin;
  }
  return null;
}

function runStep(bin, args, label) {
  console.log(`\n[OMega Setup] ${label}`);
  console.log(`  > ${bin} ${args.join(' ')}`);
  const res = spawnSync(bin, args, { stdio: 'inherit', windowsHide: false });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 1}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const venvIdx = args.indexOf('--venv');
  const venvDir = path.resolve(venvIdx !== -1 && args[venvIdx + 1] ? args[venvIdx + 1] : '.venv');
  const pyIdx = args.indexOf('--python');
  const overridePython = pyIdx !== -1 && args[pyIdx + 1] ? args[pyIdx + 1] : '';

  const nvidiaGpus = detectNvidiaGpus();
  const hasRocm = process.platform === 'linux' && fs.existsSync('/dev/kfd');
  const plan = selectTorchInstallPlan({
    platform: process.platform,
    arch: process.arch,
    nvidiaGpus,
    hasRocm
  });

  console.log('[OMega Setup] Local Python Inference Hardware Plan');
  console.log(`  OS/Arch  : ${os.platform()} (${os.arch()})`);
  console.log(`  Backend  : ${plan.backend}${plan.cudaTag ? ` (${plan.cudaTag})` : ''}`);
  console.log(`  GPU      : ${plan.gpuName || 'None'}${plan.driverVersion ? ` (driver ${plan.driverVersion})` : ''}`);
  console.log(`  Reason   : ${plan.reason}`);
  console.log(`  Venv Dir : ${venvDir}`);

  const venvPip = process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'pip.exe')
    : path.join(venvDir, 'bin', 'pip');
  const venvPython = process.platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');

  const torchArgs = [
    'install',
    '--upgrade',
    ...plan.torchPackages,
    ...(plan.torchIndexUrl ? ['--index-url', plan.torchIndexUrl] : [])
  ];
  const coreArgs = ['install', '--upgrade', ...plan.extraPackages];

  if (dryRun) {
    console.log('\n[Dry Run] Commands that would be executed:');
    if (!fs.existsSync(venvPython)) {
      console.log(`  python -m venv "${venvDir}"`);
    }
    console.log(`  "${venvPip}" ${torchArgs.join(' ')}`);
    console.log(`  "${venvPip}" ${coreArgs.join(' ')}`);
    for (const opt of plan.optionalPackages) {
      console.log(`  "${venvPip}" install --upgrade ${opt}  # optional`);
    }
    return;
  }

  if (!fs.existsSync(venvPython)) {
    const basePython = findBasePython(overridePython);
    if (!basePython) {
      throw new Error('Python 3 not found on PATH. Install Python 3.10+ and re-run.');
    }
    runStep(basePython, ['-m', 'venv', venvDir], `Creating virtual environment at ${venvDir}`);
  }

  runStep(venvPip, torchArgs, `Installing PyTorch (${plan.backend}${plan.cudaTag ? `/${plan.cudaTag}` : ''})`);
  runStep(venvPip, coreArgs, 'Installing local inference dependencies');

  for (const opt of plan.optionalPackages) {
    console.log(`\n[OMega Setup] Installing optional accelerator package: ${opt}`);
    spawnSync(venvPip, ['install', '--upgrade', opt], { stdio: 'inherit', windowsHide: false });
  }

  // Post-install smoke check
  runStep(
    venvPython,
    [
      '-c',
      'import torch; print("PyTorch:", torch.__version__, "| CUDA:", torch.cuda.is_available(), "| MPS:", bool(getattr(torch.backends, "mps", None) and torch.backends.mps.is_available()))'
    ],
    'Verifying PyTorch installation'
  );
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  main().catch((err) => {
    console.error(`\n[OMega Setup] Error: ${err?.message || err}`);
    process.exit(1);
  });
}
