import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { classifyHardwareProfile } from '../dist/deviceSpecs.js';
import {
  parseModelFilename,
  scoreModelFileForHardware,
  buildLocalRecommendationReport,
  inspectHuggingFaceRepoForHardware
} from '../dist/modelAdvisor.js';
import { startGateway } from '../dist/gateway/server.js';
import { OMAgent } from '../dist/agent.js';

const execFileAsync = promisify(execFile);

test('classifyHardwareProfile recommends MLX on Apple Silicon unified memory', () => {
  const hw = classifyHardwareProfile({
    system: { platform: 'darwin', arch: 'arm64' },
    cpu: { model: 'Apple M4 Max', logicalCores: 16 },
    ram: { totalGb: 64, freeGb: 40 },
    gpus: [
      {
        name: 'Apple M4 Max',
        vendor: 'Apple',
        vramTotalMb: 48 * 1024,
        vramUsedMb: null,
        vramFreeMb: null,
        utilizationPct: null,
        temperatureC: null,
        driverVersion: null,
        cudaCapable: false,
        unifiedMemory: true
      }
    ]
  });

  assert.equal(hw.accelerator, 'metal');
  assert.equal(hw.recommendedFormat, 'mlx');
  assert.equal(hw.nvfp4Capable, false);
  assert.ok(hw.recommendedApps.includes('LM Studio'));
  assert.ok(hw.recommendedApps.includes('oMLX'));
  assert.ok(hw.safeModelBudgetGb < hw.totalVramGb, 'Should reserve KV cache headroom');
  assert.ok(hw.contextHeadroomGb >= 3);
});

test('classifyHardwareProfile recommends NVFP4 on NVIDIA RTX 50-series / Blackwell', () => {
  const hw = classifyHardwareProfile({
    system: { platform: 'win32', arch: 'x64' },
    cpu: { model: 'AMD Ryzen 9 9950X', logicalCores: 32 },
    ram: { totalGb: 64, freeGb: 48 },
    gpus: [
      {
        name: 'NVIDIA GeForce RTX 5090',
        vendor: 'NVIDIA',
        vramTotalMb: 32 * 1024,
        vramUsedMb: 1024,
        vramFreeMb: 31 * 1024,
        utilizationPct: 5,
        temperatureC: 42,
        driverVersion: '572.16',
        cudaCapable: true,
        computeCapability: '12.0'
      }
    ]
  });

  assert.equal(hw.accelerator, 'cuda');
  assert.equal(hw.nvfp4Capable, true);
  assert.equal(hw.recommendedFormat, 'nvfp4');
  assert.ok(hw.fallbackFormats.includes('gguf'));
  assert.equal(hw.safeModelBudgetGb, 29);
});

test('classifyHardwareProfile recommends GGUF on standard RTX 40-series GPU', () => {
  const hw = classifyHardwareProfile({
    system: { platform: 'win32', arch: 'x64' },
    cpu: { model: 'Intel Core i7-14700K', logicalCores: 28 },
    ram: { totalGb: 32, freeGb: 20 },
    gpus: [
      {
        name: 'NVIDIA GeForce RTX 4070',
        vendor: 'NVIDIA',
        vramTotalMb: 12 * 1024,
        vramUsedMb: 800,
        vramFreeMb: 11488,
        utilizationPct: 4,
        temperatureC: 39,
        driverVersion: '566.14',
        cudaCapable: true,
        computeCapability: '8.9'
      }
    ]
  });

  assert.equal(hw.accelerator, 'cuda');
  assert.equal(hw.nvfp4Capable, false);
  assert.equal(hw.recommendedFormat, 'gguf');
  assert.equal(hw.contextHeadroomGb, 2);
  assert.equal(hw.safeModelBudgetGb, 10);
});

test('parseModelFilename extracts format, quant, recipe, and trusted uploader', () => {
  const q4 = parseModelFilename('Qwen3-8B-Q4_K_M.gguf', 5.2 * 1024 ** 3, 'unsloth/Qwen3-8B-GGUF');
  assert.equal(q4.format, 'gguf');
  assert.equal(q4.quant, 'Q4_K_M');
  assert.equal(q4.quantFamily, 'q4');
  assert.equal(q4.recipe, 'K_M');
  assert.equal(q4.isTrustedUploader, true);
  assert.equal(q4.sizeGb, 5.2);

  const mlx = parseModelFilename('model.safetensors', 4.6 * 1024 ** 3, 'mlx-community/Qwen3-8B-4bit');
  assert.equal(mlx.format, 'mlx');
  assert.equal(mlx.quant, '4-bit MLX');
  assert.equal(mlx.quantFamily, 'q4');
  assert.equal(mlx.isTrustedUploader, true);

  const nvfp4 = parseModelFilename('model.safetensors', 18.0 * 1024 ** 3, 'nvidia/Qwen3-32B-NVFP4');
  assert.equal(nvfp4.format, 'nvfp4');
  assert.equal(nvfp4.quant, 'NVFP4');
  assert.equal(nvfp4.isTrustedUploader, true);

  const raw = parseModelFilename('model.safetensors', 16.0 * 1024 ** 3, 'Qwen/Qwen3-8B');
  assert.equal(raw.format, 'safetensors');
  assert.equal(raw.quantFamily, 'fp16_bf16');
});

test('scoreModelFileForHardware prefers Q4_K_M over Q8_0, Q2_K, and incompatible formats on RTX 4070', () => {
  const hw = classifyHardwareProfile({
    system: { platform: 'win32', arch: 'x64' },
    cpu: { model: 'Intel Core i7', logicalCores: 16 },
    ram: { totalGb: 32, freeGb: 20 },
    gpus: [
      {
        name: 'NVIDIA GeForce RTX 4070',
        vendor: 'NVIDIA',
        vramTotalMb: 12 * 1024,
        vramUsedMb: 500,
        vramFreeMb: 11788,
        utilizationPct: 2,
        temperatureC: 40,
        driverVersion: '566.0',
        cudaCapable: true,
        computeCapability: '8.9'
      }
    ]
  });

  const q4 = scoreModelFileForHardware(
    parseModelFilename('Qwen3-8B-Q4_K_M.gguf', 5.2 * 1024 ** 3, 'unsloth/Qwen3-8B-GGUF'),
    hw
  );
  const q8 = scoreModelFileForHardware(
    parseModelFilename('Qwen3-8B-Q8_0.gguf', 8.9 * 1024 ** 3, 'unsloth/Qwen3-8B-GGUF'),
    hw
  );
  const q2 = scoreModelFileForHardware(
    parseModelFilename('Qwen3-8B-Q2_K.gguf', 3.1 * 1024 ** 3, 'unsloth/Qwen3-8B-GGUF'),
    hw
  );
  const mlx = scoreModelFileForHardware(
    parseModelFilename('model.safetensors', 4.6 * 1024 ** 3, 'mlx-community/Qwen3-8B-4bit'),
    hw
  );

  assert.equal(q4.verdict, 'best');
  assert.ok(q4.score > q8.score);
  assert.ok(q4.score > q2.score);
  assert.equal(mlx.verdict, 'incompatible');
  assert.ok(q2.warnings.some((w) => /degrades/i.test(w)));
});

test('inspectHuggingFaceRepoForHardware groups split shards, skips mmproj, and picks Q4_K_M', async () => {
  const hw = classifyHardwareProfile({
    system: { platform: 'linux', arch: 'x64' },
    cpu: { model: 'AMD Ryzen 7', logicalCores: 16 },
    ram: { totalGb: 32, freeGb: 24 },
    gpus: [
      {
        name: 'NVIDIA GeForce RTX 4070',
        vendor: 'NVIDIA',
        vramTotalMb: 12 * 1024,
        vramUsedMb: 400,
        vramFreeMb: 11888,
        utilizationPct: 1,
        temperatureC: 35,
        driverVersion: '566.0',
        cudaCapable: true,
        computeCapability: '8.9'
      }
    ]
  });

  const mockEntries = [
    { type: 'file', path: 'README.md', size: 2048 },
    { type: 'file', path: 'mmproj-BF16.gguf', size: 600 * 1024 ** 2 },
    { type: 'file', path: 'Qwen3-8B-Q2_K.gguf', lfs: { size: Math.round(3.1 * 1024 ** 3) } },
    { type: 'file', path: 'Qwen3-8B-Q4_K_M.gguf', lfs: { size: Math.round(5.2 * 1024 ** 3) } },
    { type: 'file', path: 'Qwen3-8B-Q8_0-00001-of-00002.gguf', lfs: { size: Math.round(4.5 * 1024 ** 3) } },
    { type: 'file', path: 'Qwen3-8B-Q8_0-00002-of-00002.gguf', lfs: { size: Math.round(4.5 * 1024 ** 3) } },
    { type: 'file', path: 'Qwen3-8B-BF16.gguf', lfs: { size: Math.round(16.4 * 1024 ** 3) } }
  ];

  const mockFetch = async () =>
    new Response(JSON.stringify(mockEntries), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

  const result = await inspectHuggingFaceRepoForHardware('unsloth/Qwen3-8B-GGUF', hw, {
    fetchImpl: mockFetch
  });

  assert.equal(result.repoId, 'unsloth/Qwen3-8B-GGUF');
  assert.equal(result.isTrustedUploader, true);
  assert.equal(result.totalCandidates, 4, 'Should exclude mmproj and merge 2 Q8 shards into 1');
  assert.equal(result.topPick?.quant, 'Q4_K_M');
  assert.equal(result.topPick?.verdict, 'best');

  const q8Candidate = result.candidates.find((c) => c.quant === 'Q8_0');
  assert.equal(q8Candidate?.shardCount, 2);
  assert.equal(q8Candidate?.sizeGb, 9);
});

test('inspectHuggingFaceRepoForHardware advises on raw Safetensors repos without blocking them', async () => {
  const hw = classifyHardwareProfile({
    system: { platform: 'win32', arch: 'x64' },
    cpu: { model: 'Intel Core i5', logicalCores: 12 },
    ram: { totalGb: 16, freeGb: 10 },
    gpus: []
  });

  const mockFetch = async () =>
    new Response(
      JSON.stringify([
        { type: 'file', path: 'model-00001-of-00002.safetensors', lfs: { size: Math.round(4.9 * 1024 ** 3) } },
        { type: 'file', path: 'model-00002-of-00002.safetensors', lfs: { size: Math.round(4.9 * 1024 ** 3) } }
      ]),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );

  const result = await inspectHuggingFaceRepoForHardware('google/gemma-3-4b-it', hw, {
    fetchImpl: mockFetch
  });

  assert.equal(result.totalCandidates, 1);
  assert.equal(result.candidates[0].format, 'safetensors');
  assert.equal(result.candidates[0].shardCount, 2);
  assert.ok(result.advisories.some((a) => /om run hf:google\/gemma-3-4b-it/i.test(a)));
});

test('buildLocalRecommendationReport returns curated recommendations and practical tips', () => {
  const hw = classifyHardwareProfile({
    system: { platform: 'darwin', arch: 'arm64' },
    cpu: { model: 'Apple M3 Pro', logicalCores: 12 },
    ram: { totalGb: 36, freeGb: 24 },
    gpus: [
      {
        name: 'Apple M3 Pro',
        vendor: 'Apple',
        vramTotalMb: 27 * 1024,
        vramUsedMb: null,
        vramFreeMb: null,
        utilizationPct: null,
        temperatureC: null,
        driverVersion: null,
        cudaCapable: false,
        unifiedMemory: true
      }
    ]
  });

  const report = buildLocalRecommendationReport(hw);
  assert.equal(report.recommendedFormat, 'mlx');
  assert.ok(report.recommendations.length >= 1);
  assert.ok(report.recommendations.every((r) => r.format === 'mlx'));
  assert.ok(report.tips.length >= 3);
});

test('Gateway GET /api/models/recommend and CLI `om recommend --json` work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-model-advisor-'));
  const gw = await startGateway({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: tmpDir,
    memoryDir: path.join(tmpDir, '.mem'),
    provider: 'mock',
    model: 'mock-turbo'
  });

  try {
    const port = gw.server.address().port;
    const headers = gw.authToken ? { Authorization: `Bearer ${gw.authToken}` } : {};
    const res = await fetch(`http://127.0.0.1:${port}/api/models/recommend`, { headers });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.mode, 'machine');
    assert.ok(['gguf', 'mlx', 'nvfp4'].includes(data.recommendedFormat));
    assert.ok(Array.isArray(data.recommendations) && data.recommendations.length > 0);

    // POST /api/models/pull validates repo input cleanly
    const badPull = await fetch(`http://127.0.0.1:${port}/api/models/pull`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: 'not-a-valid-repo' })
    });
    assert.equal(badPull.status, 400);
    const badPullData = await badPull.json();
    assert.equal(badPullData.success, false);
  } finally {
    await gw.agent?.close?.();
    gw.server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  const { stdout } = await execFileAsync(process.execPath, ['bin/om.js', 'recommend', '--json'], {
    cwd: process.cwd(),
    timeout: 15000
  });
  const cliReport = JSON.parse(stdout);
  assert.ok(['gguf', 'mlx', 'nvfp4'].includes(cliReport.recommendedFormat));
  assert.ok(Array.isArray(cliReport.recommendations) && cliReport.recommendations.length > 0);
});

test('In-chat /recommend and om recommend slash commands run locally with 0 LLM steps', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-slash-recommend-'));
  const agent = new OMAgent({
    provider: 'mock',
    model: 'mock-turbo',
    workspaceDir: tmpDir,
    memoryDir: path.join(tmpDir, '.mem')
  });
  await agent.init();
  try {
    const res1 = await agent.run('/recommend');
    assert.equal(res1.success, true);
    assert.equal(res1.steps.length, 0);
    assert.match(res1.content, /OMega Local Model Advisor/);
    assert.match(res1.content, /Safe Model Budget/);

    const res2 = await agent.run('om recommend');
    assert.equal(res2.success, true);
    assert.equal(res2.steps.length, 0);
    assert.match(res2.content, /OMega Local Model Advisor/);
  } finally {
    await agent.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
