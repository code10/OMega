import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  selectLlamaCppAssetPlan,
  selectBestGgufFile,
  hasGgufWeights,
  findMmprojFile,
  parseExpectedSha256,
  verifyFileSha256,
  resolveDefaultCtxSize,
  trimMessagesToTokenBudget
} from '../dist/providers/llamaCppRuntime.js';
import { parseLocalToolCalls } from '../dist/providers/localDirect.js';

test('selectLlamaCppAssetPlan picks dynamic CPU-dispatched + Vulkan/Metal binaries across platforms', () => {
  const winGpu = selectLlamaCppAssetPlan({ platform: 'win32', arch: 'x64', hasGpu: true, accelerator: 'cuda' });
  assert.equal(winGpu.variant, 'win-vulkan-x64');
  assert.equal(winGpu.gpuOffload, true);
  assert.ok(winGpu.assetPattern.test('llama-b13171-bin-win-vulkan-x64.zip'));

  const winCpu = selectLlamaCppAssetPlan({ platform: 'win32', arch: 'x64', hasGpu: false, accelerator: 'cpu' });
  assert.equal(winCpu.variant, 'win-cpu-x64');
  assert.equal(winCpu.gpuOffload, false);
  assert.ok(winCpu.assetPattern.test('llama-b13171-bin-win-cpu-x64.zip'));

  const macArm = selectLlamaCppAssetPlan({ platform: 'darwin', arch: 'arm64', hasGpu: true, accelerator: 'metal' });
  assert.equal(macArm.variant, 'macos-arm64');
  assert.equal(macArm.gpuOffload, true);
  assert.ok(macArm.assetPattern.test('llama-b13171-bin-macos-arm64.tar.gz'));

  const linuxGpu = selectLlamaCppAssetPlan({ platform: 'linux', arch: 'x64', hasGpu: true, accelerator: 'cuda' });
  assert.equal(linuxGpu.variant, 'ubuntu-vulkan-x64');
  assert.equal(linuxGpu.gpuOffload, true);

  const linuxCpu = selectLlamaCppAssetPlan({ platform: 'linux', arch: 'x64', hasGpu: false, accelerator: 'cpu' });
  assert.equal(linuxCpu.variant, 'ubuntu-x64');
  assert.equal(linuxCpu.gpuOffload, false);
});

test('selectBestGgufFile chooses hardware-appropriate quant and skips mmproj', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-gguf-test-'));
  try {
    fs.writeFileSync(path.join(tmp, 'mmproj-model-F16.gguf'), Buffer.alloc(1024));
    fs.writeFileSync(path.join(tmp, 'model-BF16.gguf'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(tmp, 'model-Q8_0.gguf'), Buffer.alloc(2048));
    fs.writeFileSync(path.join(tmp, 'model-Q4_K_M.gguf'), Buffer.alloc(1024));

    assert.equal(hasGgufWeights(tmp), true);

    const entryGpu = selectBestGgufFile(tmp, { hasGpu: true, maxGpuVramGb: 4, freeRamGb: 10 });
    assert.equal(path.basename(entryGpu || ''), 'model-Q4_K_M.gguf');

    const cpuOnly = selectBestGgufFile(tmp, { hasGpu: false, maxGpuVramGb: 0, freeRamGb: 12 });
    assert.equal(path.basename(cpuOnly || ''), 'model-Q4_K_M.gguf');

    const highVram = selectBestGgufFile(tmp, { hasGpu: true, maxGpuVramGb: 24, freeRamGb: 24 });
    assert.equal(path.basename(highVram || ''), 'model-BF16.gguf');

    // Vision mmproj detection
    assert.equal(path.basename(findMmprojFile(tmp) || ''), 'mmproj-model-F16.gguf');
    assert.equal(path.basename(findMmprojFile(path.join(tmp, 'model-Q4_K_M.gguf')) || ''), 'mmproj-model-F16.gguf');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('parseExpectedSha256 and verifyFileSha256 validate release checksums accurately', () => {
  const sampleHex = '71436f810fce3195ce5f90603184cc14da31f5401c60d1624ef8c723ff74a0cd';
  assert.equal(parseExpectedSha256(`sha256:${sampleHex}`), sampleHex);
  assert.equal(
    parseExpectedSha256(`aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  other.zip\n${sampleHex}  llama-b13171-bin-win-vulkan-x64.zip`, 'llama-b13171-bin-win-vulkan-x64.zip'),
    sampleHex
  );
  assert.equal(parseExpectedSha256('not-a-hash'), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-sha-test-'));
  try {
    const file = path.join(tmp, 'sample.bin');
    const payload = Buffer.from('omega-llama-cpp-runtime-check');
    fs.writeFileSync(file, payload);
    const expected = crypto.createHash('sha256').update(payload).digest('hex');

    const okRes = verifyFileSha256(file, expected);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.actual, expected);

    const badRes = verifyFileSha256(file, '0'.repeat(64));
    assert.equal(badRes.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveDefaultCtxSize scales with hardware and trimMessagesToTokenBudget preserves system + latest turn', () => {
  assert.equal(resolveDefaultCtxSize({ hasGpu: true, maxGpuVramGb: 24, totalRamGb: 32 }), 32768);
  assert.equal(resolveDefaultCtxSize({ hasGpu: true, maxGpuVramGb: 4, totalRamGb: 16 }), 16384);
  assert.equal(resolveDefaultCtxSize({ hasGpu: false, maxGpuVramGb: 0, totalRamGb: 8 }), 8192);

  const longText = 'word '.repeat(600);
  const msgs = [
    { role: 'system', content: 'You are OMega.' },
    { role: 'user', content: longText },
    { role: 'assistant', content: longText },
    { role: 'user', content: 'Latest short question?' }
  ];
  const trimmed = trimMessagesToTokenBudget(msgs, 500);
  assert.equal(trimmed[0].role, 'system');
  assert.equal(trimmed[trimmed.length - 1].content, 'Latest short question?');
  assert.ok(trimmed.length < msgs.length);
});

test('parseLocalToolCalls parses both JSON and XML (<function=...><parameter=...>) tool calls', () => {
  const xmlCall = `<tool_call>
<function=search_files>
<parameter=path>
C:\\Users\\Saad Abbas\\Desktop\\OMega
</parameter>
<parameter=pattern>
president|United States
</parameter>
<parameter=maxResults>
10
</parameter>
</function>
</tool_call>`;
  const parsedXml = parseLocalToolCalls(xmlCall);
  assert.equal(parsedXml.content, '');
  assert.equal(parsedXml.toolCalls.length, 1);
  assert.equal(parsedXml.toolCalls[0].name, 'search_files');
  assert.equal(parsedXml.toolCalls[0].args.path, 'C:\\Users\\Saad Abbas\\Desktop\\OMega');
  assert.equal(parsedXml.toolCalls[0].args.pattern, 'president|United States');
  assert.equal(parsedXml.toolCalls[0].args.maxResults, 10);

  const jsonCall = `Checking now.\n<tool_call>{"name":"read_file","args":{"path":"package.json"}}</tool_call>`;
  const parsedJson = parseLocalToolCalls(jsonCall);
  assert.equal(parsedJson.content, 'Checking now.');
  assert.equal(parsedJson.toolCalls.length, 1);
  assert.equal(parsedJson.toolCalls[0].name, 'read_file');
  assert.equal(parsedJson.toolCalls[0].args.path, 'package.json');

  const truncated = `Let me search.\n<tool_call>\n<function=search_files>\n<parameter=pattern>\n(root|root|root`;
  const parsedTrunc = parseLocalToolCalls(truncated);
  assert.equal(parsedTrunc.content, 'Let me search.');
  assert.equal(parsedTrunc.toolCalls.length, 0);
});
