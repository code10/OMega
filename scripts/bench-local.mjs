#!/usr/bin/env node
/**
 * Real-world Local Inference Throughput Benchmark (`scripts/bench-local.mjs`)
 * Measures live performance directly over OMega's zero-port stdio `local_worker.py`:
 *   1. Model load / warmup latency + detected hardware accelerator
 *   2. Cold Turn-1 TTFT (ms) & decode speed (tok/s)
 *   3. Warm Turn-2 KV-Cache hit TTFT (ms), `cached_tokens`, & speedup ratio
 *   4. Concurrent 2-request micro-batch throughput (tok/s)
 *
 * Usage:
 *   npm run benchmark:local
 *   node scripts/bench-local.mjs --model-dir="C:/path/to/model" --max-tokens=24 --write
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {
    modelDir: '',
    modelId: '',
    maxTokens: 24,
    batchSize: 2,
    write: false,
    skipBatch: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--model-dir=')) out.modelDir = arg.slice('--model-dir='.length);
    else if (arg.startsWith('--model-id=')) out.modelId = arg.slice('--model-id='.length);
    else if (arg.startsWith('--max-tokens=')) out.maxTokens = Math.max(4, Number(arg.slice('--max-tokens='.length)) || 24);
    else if (arg.startsWith('--batch=')) out.batchSize = Math.max(1, Number(arg.slice('--batch='.length)) || 2);
    else if (arg === '--write') out.write = true;
    else if (arg === '--skip-batch') out.skipBatch = true;
  }
  return out;
}

function findPython() {
  if (process.env.OMEGA_PYTHON && fs.existsSync(process.env.OMEGA_PYTHON)) {
    return process.env.OMEGA_PYTHON;
  }
  const candidates = process.platform === 'win32'
    ? [path.join(ROOT, '.venv', 'Scripts', 'python.exe'), 'python']
    : [path.join(ROOT, '.venv', 'bin', 'python'), 'python3', 'python'];
  for (const c of candidates) {
    if (c !== 'python' && c !== 'python3' && !fs.existsSync(c)) continue;
    try {
      const probe = spawnSync(c, ['-c', 'import sys'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
      if (probe.status === 0) return c;
    } catch {}
  }
  return 'python';
}

async function resolveTargetModel(args) {
  if (args.modelDir) {
    return {
      id: args.modelId || path.basename(args.modelDir),
      dir: path.resolve(args.modelDir),
    };
  }
  const { ModelService } = await import(pathToFileURL(path.join(ROOT, 'dist', 'modelService.js')).href);
  const installed = ModelService.listLocalSafetensorsModels();
  if (!installed.length) {
    throw new Error('No local models found. Pass --model-dir=/path/to/model or download a local model first.');
  }
  // Prefer the smallest installed local model by default so benchmarks finish promptly
  const sorted = [...installed].sort((a, b) => {
    const sa = fs.existsSync(a.localPath) ? fs.readdirSync(a.localPath).reduce((acc, f) => {
      try { return acc + fs.statSync(path.join(a.localPath, f)).size; } catch { return acc; }
    }, 0) : Infinity;
    const sb = fs.existsSync(b.localPath) ? fs.readdirSync(b.localPath).reduce((acc, f) => {
      try { return acc + fs.statSync(path.join(b.localPath, f)).size; } catch { return acc; }
    }, 0) : Infinity;
    return sa - sb;
  });
  const pick = args.modelId
    ? sorted.find((m) => m.id.toLowerCase() === args.modelId.toLowerCase()) || sorted[0]
    : sorted[0];
  return { id: pick.id, dir: pick.localPath };
}

function createWorkerClient() {
  const py = findPython();
  const script = path.join(ROOT, 'scripts', 'local_worker.py');
  const proc = spawn(py, ['-u', script], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const pending = new Map();
  let seq = 0;
  let stderrBuf = '';
  proc.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
    if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
  });

  const rl = readline.createInterface({ input: proc.stdout });
  let settledReady = false;
  let readyResolve;
  let readyReject;
  const ready = new Promise((res, rej) => { readyResolve = res; readyReject = rej; });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.id === 'init') {
      settledReady = true;
      if (msg.type === 'ready') readyResolve(msg.hardware || {});
      else readyReject(new Error(msg.error || 'Worker init failed'));
      return;
    }
    const req = pending.get(String(msg.id || ''));
    if (!req) return;
    if (msg.type === 'status' && msg.message) {
      console.log(`[worker] ${msg.message}`);
    } else if (msg.type === 'delta') {
      if (req.firstTokenAt === null) req.firstTokenAt = performance.now();
    } else if (msg.type === 'done') {
      pending.delete(String(msg.id));
      req.resolve({
        ...msg,
        elapsedMs: performance.now() - req.startedAt,
        ttftMs: req.firstTokenAt !== null ? req.firstTokenAt - req.startedAt : performance.now() - req.startedAt,
      });
    } else if (msg.type === 'error') {
      pending.delete(String(msg.id));
      req.reject(new Error(msg.error || 'Worker error'));
    }
  });

  proc.on('exit', (code) => {
    const err = new Error(`Worker (${py}) exited unexpectedly (${code})${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`);
    if (!settledReady) {
      settledReady = true;
      readyReject(err);
    }
    for (const req of pending.values()) {
      req.reject(err);
    }
    pending.clear();
  });

  function send(payload) {
    const id = `bench_${++seq}`;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, startedAt: performance.now(), firstTokenAt: null });
      proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, 'utf8');
    });
  }

  async function shutdown() {
    try {
      proc.stdin.write(`${JSON.stringify({ id: 'bye', cmd: 'shutdown' })}\n`, 'utf8');
    } catch {}
    setTimeout(() => { try { proc.kill(); } catch {} }, 500).unref();
  }

  return { ready, send, shutdown };
}

function updateBenchmarksDoc(row) {
  const docPath = path.join(ROOT, 'docs', 'BENCHMARKS.md');
  if (!fs.existsSync(docPath)) return;
  let content = fs.readFileSync(docPath, 'utf8');
  const startMarker = '<!-- LOCAL_THROUGHPUT_SCORECARD_START -->';
  const endMarker = '<!-- LOCAL_THROUGHPUT_SCORECARD_END -->';

  const section = [
    startMarker,
    '## Local Inference Throughput Scorecard (`scripts/local_worker.py`)',
    '',
    'Reproducible hardware throughput measurements generated directly by `npm run benchmark:local -- --write`:',
    '',
    '| Date | Host / Hardware | Model & Backend | Load Time | Turn-1 Cold TTFT | Turn-2 KV-Cache TTFT | KV Speedup | Decode Speed | Batch (2x) Throughput |',
    '| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |',
    row,
    '| _Pending_ | NVIDIA CUDA GPU (RTX 30/40/50 / A100) | Safetensors (FA2/SDPA + bf16/NF4) or GGUF | — | — | — | — | — | Run `npm run benchmark:local -- --write` |',
    '| _Pending_ | Apple Silicon (M1–M4) | `mlx-lm` Metal or Metal GGUF | — | — | — | — | — | Run `npm run benchmark:local -- --write` |',
    '',
    '> **How to add your hardware row:** Run `npm run benchmark:local -- --write` (or `--model-dir=/path/to/model --write`).',
    endMarker,
  ].join('\n');

  if (content.includes(startMarker) && content.includes(endMarker)) {
    const re = new RegExp(`${startMarker}[\\s\\S]*?${endMarker}`);
    content = content.replace(re, section);
  } else {
    content = `${content.trimEnd()}\n\n${section}\n`;
  }
  fs.writeFileSync(docPath, content, 'utf8');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = await resolveTargetModel(args);
  const worker = createWorkerClient();
  const hw = await worker.ready;

  console.log(`\n[OMega Local Bench] Model: ${target.id} (${target.dir})`);
  console.log(`[OMega Local Bench] Hardware: ${JSON.stringify(hw)}`);

  // 1. Warmup / Load
  const warm = await worker.send({ cmd: 'warmup', model_dir: target.dir, model_id: target.id });
  const loadMs = Math.round(warm.elapsedMs);
  const deviceDesc = warm.device || hw.backend || 'cpu';
  console.log(`[1/4] Warmup complete in ${(loadMs / 1000).toFixed(2)}s on ${deviceDesc}`);

  // 2. Turn 1 (Cold Prefill)
  const sysPrompt = 'You are OMega, a concise systems engineering assistant. Keep every answer to one short sentence.';
  const turn1Msgs = [
    { role: 'system', content: sysPrompt },
    { role: 'user', content: 'Explain what a KV cache does in transformer inference in one sentence.' },
  ];
  const t1 = await worker.send({
    cmd: 'chat',
    model_dir: target.dir,
    model_id: target.id,
    session_id: 'bench_kv',
    messages: turn1Msgs,
    max_tokens: args.maxTokens,
    temperature: 0.1,
    stream: true,
  });
  const t1Comp = Math.max(1, Number(t1.usage?.completion_tokens || 1));
  const t1DecodeMs = Math.max(1, t1.elapsedMs - t1.ttftMs);
  const t1TokPerSec = t1Comp / (t1DecodeMs / 1000);
  console.log(
    `[2/4] Turn 1 (Cold): TTFT=${Math.round(t1.ttftMs)}ms | Total=${Math.round(t1.elapsedMs)}ms | ` +
    `Tokens=${t1Comp} | Decode=${t1TokPerSec.toFixed(2)} tok/s`
  );

  // 3. Turn 2 (Warm KV-Cache Hit)
  const turn2Msgs = [
    ...turn1Msgs,
    { role: 'assistant', content: t1.content || 'A KV cache stores past attention keys and values.' },
    { role: 'user', content: 'Now explain why prefix stability matters for it in one sentence.' },
  ];
  const t2 = await worker.send({
    cmd: 'chat',
    model_dir: target.dir,
    model_id: target.id,
    session_id: 'bench_kv',
    messages: turn2Msgs,
    max_tokens: args.maxTokens,
    temperature: 0.1,
    stream: true,
  });
  const t2Comp = Math.max(1, Number(t2.usage?.completion_tokens || 1));
  const t2Cached = Number(t2.usage?.cached_tokens || 0);
  const t2DecodeMs = Math.max(1, t2.elapsedMs - t2.ttftMs);
  const t2TokPerSec = t2Comp / (t2DecodeMs / 1000);
  const kvSpeedup = t1.ttftMs / Math.max(1, t2.ttftMs);
  console.log(
    `[3/4] Turn 2 (KV-Hit): TTFT=${Math.round(t2.ttftMs)}ms (${kvSpeedup.toFixed(2)}x speedup, ` +
    `cached=${t2Cached} tok) | Total=${Math.round(t2.elapsedMs)}ms | Decode=${t2TokPerSec.toFixed(2)} tok/s`
  );

  // 4. Concurrent Micro-Batch (2 parallel non-streaming requests)
  let batchSummary = 'skipped';
  if (!args.skipBatch && args.batchSize >= 2) {
    const bStart = performance.now();
    const batchResults = await Promise.all(
      Array.from({ length: args.batchSize }, (_, i) =>
        worker.send({
          cmd: 'chat',
          model_dir: target.dir,
          model_id: target.id,
          session_id: `bench_batch_${i}`,
          messages: [{ role: 'user', content: `Reply with the number ${i + 1} in one word.` }],
          max_tokens: Math.min(12, args.maxTokens),
          temperature: 0.0,
          stream: false,
        })
      )
    );
    const bElapsedMs = performance.now() - bStart;
    const totalBatchToks = batchResults.reduce((s, r) => s + Math.max(1, Number(r.usage?.completion_tokens || 1)), 0);
    const batchTokPerSec = totalBatchToks / (bElapsedMs / 1000);
    batchSummary = `${batchTokPerSec.toFixed(2)} tok/s (${Math.round(bElapsedMs)}ms)`;
    console.log(`[4/4] Concurrent Batch (${args.batchSize}x): ${totalBatchToks} tok in ${Math.round(bElapsedMs)}ms (${batchTokPerSec.toFixed(2)} tok/s)`);
  }

  const cpuModel = (os.cpus()[0]?.model || os.arch()).trim().replace(/\s+/g, ' ');
  const hostDesc = hw.cuda
    ? `${hw.gpu_name} (${hw.vram_gb} GB VRAM)`
    : hw.mps
      ? `Apple Silicon (${cpuModel})`
      : `${cpuModel} (${hw.cpu_threads}C/${hw.logical_cores}T, CPU-only)`;
  const dateStr = new Date().toISOString().slice(0, 10);
  const avgTokSec = ((t1TokPerSec + t2TokPerSec) / 2).toFixed(2);
  const row = `| ${dateStr} | ${hostDesc} | \`${target.id}\` (${deviceDesc}) | ${(loadMs / 1000).toFixed(1)}s | ${Math.round(t1.ttftMs)}ms | ${Math.round(t2.ttftMs)}ms (${t2Cached} cached) | **${kvSpeedup.toFixed(2)}x** | **${avgTokSec} tok/s** | ${batchSummary} |`;

  console.log('\nMarkdown Scorecard Row:\n' + row + '\n');
  if (args.write) {
    updateBenchmarksDoc(row);
    console.log('Updated docs/BENCHMARKS.md with measured local throughput.');
  }

  await worker.shutdown();
}

main().catch((err) => {
  console.error('[OMega Local Bench] Failed:', err.message);
  process.exit(1);
});
