import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectLocalModelRuntimeFormat,
  detectModelFileMagic,
  discoverLocalModelsOnDisk,
  inspectLocalModelPath,
  isGgufWeightFile,
  scanHuggingFaceHubCache,
  scanOfflineOllamaModels,
  selectMistralRsAssetPlan,
  resolveMistralRsModelArgs,
  normalizeCudaSmCode
} from '../dist/index.js';
import { hasGgufWeights, selectBestGgufFile } from '../dist/providers/llamaCppRuntime.js';
import { LocalDirectProvider, selectBestInstalledDiskModel } from '../dist/providers/localDirect.js';

function writeRealSafetensorsHeader(filePath) {
  const jsonBuf = Buffer.from('{"__metadata__":{"format":"pt"}}', 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(jsonBuf.length), 0);
  fs.writeFileSync(filePath, Buffer.concat([lenBuf, jsonBuf, Buffer.alloc(16)]));
}

function writeGgufMagicBlob(filePath, extraBytes = 128) {
  const header = Buffer.from([0x47, 0x47, 0x55, 0x46, 0x03, 0x00, 0x00, 0x00]);
  fs.writeFileSync(filePath, Buffer.concat([header, Buffer.alloc(extraBytes)]));
}

test('detectModelFileMagic identifies GGUF blobs, safetensors headers, GGML, UQFF, ONNX, and PyTorch pickles', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-magic-test-'));
  try {
    // 1. Extensionless Ollama sha256-* GGUF blob
    const ollamaBlob = path.join(tmp, 'sha256-9a8b7c6d5e4f3a2b1c0d');
    writeGgufMagicBlob(ollamaBlob);
    assert.equal(detectModelFileMagic(ollamaBlob), 'gguf');
    assert.equal(isGgufWeightFile(ollamaBlob), true);
    assert.equal(hasGgufWeights(ollamaBlob), true);
    assert.equal(selectBestGgufFile(ollamaBlob), ollamaBlob);

    // mmproj GGUF sidecars are excluded from main LLM weights
    const mmprojFile = path.join(tmp, 'mmproj-vision-F16.gguf');
    writeGgufMagicBlob(mmprojFile);
    assert.equal(detectModelFileMagic(mmprojFile), 'gguf');
    assert.equal(isGgufWeightFile(mmprojFile), false);

    // 2. Binary safetensors header (even without .safetensors extension)
    const rawSt = path.join(tmp, 'weights.raw');
    writeRealSafetensorsHeader(rawSt);
    assert.equal(detectModelFileMagic(rawSt), 'safetensors');

    // 3. Legacy GGJT / GGML magic
    const ggmlFile = path.join(tmp, 'legacy.bin');
    fs.writeFileSync(ggmlFile, Buffer.from('ggjt\x03\x00\x00\x00extra'));
    assert.equal(detectModelFileMagic(ggmlFile), 'ggml');

    // 4. UQFF quantized shard
    const uqffFile = path.join(tmp, 'qwen3-q4k-0.uqff');
    fs.writeFileSync(uqffFile, Buffer.from('UQFF\x01\x00\x00\x00payload'));
    assert.equal(detectModelFileMagic(uqffFile), 'uqff');

    // 5. Legacy PyTorch pickle (.pt / .pth)
    const picklePt = path.join(tmp, 'unsafe.pt');
    fs.writeFileSync(picklePt, Buffer.from([0x80, 0x04, 0x95, 0x10, 0x00, 0x00]));
    assert.equal(detectModelFileMagic(picklePt), 'pytorch-pickle');

    const zipPt = path.join(tmp, 'checkpoint.pth');
    fs.writeFileSync(zipPt, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('archive/data.pkl')]));
    assert.equal(detectModelFileMagic(zipPt), 'pytorch-pickle');

    // 6. ONNX protobuf ModelProto header
    const onnxFile = path.join(tmp, 'decoder.onnx');
    fs.writeFileSync(onnxFile, Buffer.concat([Buffer.from([0x08, 0x09, 0x12, 0x07]), Buffer.from('pytorch-onnx')]));
    assert.equal(detectModelFileMagic(onnxFile), 'onnx');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('discoverLocalModelsOnDisk finds nested LM Studio GGUFs, Safetensors, ONNX, UQFF, HF Cache, and offline Ollama blobs while skipping non-generative models', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-universal-scan-'));
  try {
    const modelsRoot = path.join(tmp, 'models');
    const hfHubRoot = path.join(tmp, 'hf-hub');
    const ollamaRoot = path.join(tmp, 'ollama-models');

    // 1. 3-level nested LM Studio layout: <publisher>/<repo>/<file>.gguf
    const lmNestedDir = path.join(modelsRoot, 'bartowski', 'Qwen2.5-Coder-7B-Instruct-GGUF');
    fs.mkdirSync(lmNestedDir, { recursive: true });
    writeGgufMagicBlob(path.join(lmNestedDir, 'Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf'));

    // 2. Pre-quantized AWQ Safetensors directory
    const stDir = path.join(modelsRoot, 'Mistral-7B-AWQ');
    fs.mkdirSync(stDir, { recursive: true });
    writeRealSafetensorsHeader(path.join(stDir, 'model.safetensors'));
    fs.writeFileSync(
      path.join(stDir, 'config.json'),
      JSON.stringify({
        model_type: 'mistral',
        architectures: ['MistralForCausalLM'],
        quantization_config: { quant_method: 'awq', bits: 4 }
      })
    );

    // 3. ONNX model with nested onnx/ subfolder
    const onnxDir = path.join(modelsRoot, 'Phi-3-Mini-ONNX', 'onnx');
    fs.mkdirSync(onnxDir, { recursive: true });
    fs.writeFileSync(path.join(onnxDir, 'model_q4.onnx'), Buffer.from([0x08, 0x07, 0x12, 0x04, 0x6f, 0x6e, 0x6e, 0x78]));

    // 4. UQFF directory (mistral.rs universal quantized format)
    const uqffDir = path.join(modelsRoot, 'Gemma-3-4B-UQFF');
    fs.mkdirSync(uqffDir, { recursive: true });
    fs.writeFileSync(path.join(uqffDir, 'residual-0.uqff'), Buffer.from('UQFF0000'));
    fs.writeFileSync(path.join(uqffDir, 'config.json'), JSON.stringify({ model_type: 'gemma3', architectures: ['Gemma3ForCausalLM'] }));

    // 5. Ignored node_modules & non-generative BERT / RL classifier folders (must NOT be listed!)
    const ignoredNm = path.join(modelsRoot, 'node_modules', 'fake-model');
    fs.mkdirSync(ignoredNm, { recursive: true });
    writeGgufMagicBlob(path.join(ignoredNm, 'fake.gguf'));

    const bertEmbedDir = path.join(modelsRoot, 'bge-small-en-v1.5');
    fs.mkdirSync(bertEmbedDir, { recursive: true });
    writeRealSafetensorsHeader(path.join(bertEmbedDir, 'model.safetensors'));
    fs.writeFileSync(path.join(bertEmbedDir, 'config.json'), JSON.stringify({ model_type: 'bert', architectures: ['BertModel'] }));

    // 6. Hugging Face Hub cache (`models--<owner>--<repo>/snapshots/<sha>`)
    const hfSnap = path.join(hfHubRoot, 'models--google--gemma-3-1b-it', 'snapshots', 'abc123def456');
    const hfRefs = path.join(hfHubRoot, 'models--google--gemma-3-1b-it', 'refs');
    fs.mkdirSync(hfSnap, { recursive: true });
    fs.mkdirSync(hfRefs, { recursive: true });
    fs.writeFileSync(path.join(hfRefs, 'main'), 'abc123def456');
    writeRealSafetensorsHeader(path.join(hfSnap, 'model.safetensors'));
    fs.writeFileSync(path.join(hfSnap, 'config.json'), JSON.stringify({ model_type: 'gemma3', architectures: ['Gemma3ForCausalLM'] }));

    // Non-generative RL classifier in HF Hub cache (e.g. LayaTypedDecisions) -> must be skipped
    const hfNonGenSnap = path.join(hfHubRoot, 'models--convai--laya', 'snapshots', '999999');
    fs.mkdirSync(hfNonGenSnap, { recursive: true });
    writeRealSafetensorsHeader(path.join(hfNonGenSnap, 'model.safetensors'));
    fs.writeFileSync(path.join(hfNonGenSnap, 'config.json'), JSON.stringify({ model_type: 'laya', architectures: ['LayaTypedDecisions'] }));

    // 7. Offline Ollama store (`manifests` + `blobs/sha256-*` with GGUF magic bytes + cloud proxy skipped)
    const ollamaBlobs = path.join(ollamaRoot, 'blobs');
    const ollamaManifestDir = path.join(ollamaRoot, 'manifests', 'registry.ollama.ai', 'library', 'qwen3');
    const ollamaCloudDir = path.join(ollamaRoot, 'manifests-v2', 'ollama.com', 'library', 'deepseek-v4');
    fs.mkdirSync(ollamaBlobs, { recursive: true });
    fs.mkdirSync(ollamaManifestDir, { recursive: true });
    fs.mkdirSync(ollamaCloudDir, { recursive: true });

    const weightDigest = 'sha256:1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff';
    const projDigest = 'sha256:ffffeeeeddddccccbbbbaaaa0000999988887777666655554444333322221111';
    writeGgufMagicBlob(path.join(ollamaBlobs, weightDigest.replace(':', '-')), 4096);
    writeGgufMagicBlob(path.join(ollamaBlobs, projDigest.replace(':', '-')), 1024);

    fs.writeFileSync(
      path.join(ollamaManifestDir, '8b'),
      JSON.stringify({
        schemaVersion: 2,
        layers: [
          { mediaType: 'application/vnd.ollama.image.model', digest: weightDigest, size: 4_500_000_000 },
          { mediaType: 'application/vnd.ollama.image.projector', digest: projDigest, size: 600_000_000 }
        ]
      })
    );
    fs.writeFileSync(
      path.join(ollamaCloudDir, 'cloud'),
      JSON.stringify({ schemaVersion: 2, layers: [] })
    );

    const hfFound = scanHuggingFaceHubCache(hfHubRoot);
    assert.equal(hfFound.length, 1);
    assert.equal(hfFound[0].id, 'gemma-3-1b-it');
    assert.equal(hfFound[0].format, 'safetensors');

    const ollamaFound = scanOfflineOllamaModels(ollamaRoot);
    assert.equal(ollamaFound.length, 1);
    assert.equal(ollamaFound[0].id, 'qwen3:8b');
    assert.equal(ollamaFound[0].format, 'gguf');
    assert.ok(ollamaFound[0].mmprojPath && fs.existsSync(ollamaFound[0].mmprojPath));

    const allDiscovered = discoverLocalModelsOnDisk({
      localModelsDir: modelsRoot,
      hfHubCacheDir: hfHubRoot,
      ollamaModelsDir: ollamaRoot
    });
    const byId = new Map(allDiscovered.map((m) => [m.id, m]));

    assert.equal(byId.get('qwen2.5-coder-7b-instruct-gguf')?.format, 'gguf');
    assert.equal(byId.get('mistral-7b-awq')?.format, 'safetensors');
    assert.equal(byId.get('mistral-7b-awq')?.quantization, 'AWQ');
    assert.equal(byId.get('phi-3-mini-onnx')?.format, 'onnx');
    assert.equal(byId.get('gemma-3-4b-uqff')?.format, 'uqff');
    assert.equal(byId.get('gemma-3-1b-it')?.format, 'safetensors');
    assert.equal(byId.get('qwen3:8b')?.format, 'gguf');

    // Non-generative and node_modules entries must never leak into discovered chat models
    assert.equal(byId.has('fake'), false);
    assert.equal(byId.has('bge-small-en-v1.5'), false);
    assert.equal(byId.has('laya'), false);
    assert.equal(byId.has('deepseek-v4:cloud'), false);

    // 8. Regression: a Desktop root containing a DIRECTORY whose folder name ends in `.gguf`
    //    (e.g. `Desktop/LFM3 omni-2b-uncensored-abliterated.gguf/*.gguf`) plus loose `.gguf` files
    //    must NEVER register `"desktop"` as a model or pass the directory path to llama-server.
    const desktopRoot = path.join(tmp, 'Desktop');
    const ggufNamedDir = path.join(desktopRoot, 'LFM3 omni-2b-uncensored-abliterated.gguf');
    fs.mkdirSync(ggufNamedDir, { recursive: true });
    writeGgufMagicBlob(path.join(ggufNamedDir, 'LFM3-Omni-2B-Uncensored-abliterated-Q4_K_M.gguf'), 512);
    writeGgufMagicBlob(path.join(ggufNamedDir, 'LFM3-Omni-2B-Uncensored-abliterated-BF16.gguf'), 2048);
    writeGgufMagicBlob(path.join(ggufNamedDir, 'mmproj-LFM3-Omni-2B-Uncensored-abliterated-F16.gguf'), 256);

    assert.equal(hasGgufWeights(path.join(tmp, 'EmptyDesktopWithGgufFolder')), false);
    const desktopModels = discoverLocalModelsOnDisk({ localModelsDir: desktopRoot });
    const desktopIds = new Map(desktopModels.map((m) => [m.id, m]));
    assert.equal(desktopIds.has('desktop'), false, 'Desktop folder itself must never be registered as a model');
    assert.equal(desktopIds.has('lfm3-omni-2b-uncensored-abliterated'), true);
    const lfmEntry = desktopIds.get('lfm3-omni-2b-uncensored-abliterated');
    assert.equal(lfmEntry?.localPath, ggufNamedDir);
    assert.ok(
      selectBestGgufFile(lfmEntry.localPath, { hasGpu: false, freeRamGb: 16 })?.endsWith(
        'LFM3-Omni-2B-Uncensored-abliterated-Q4_K_M.gguf'
      )
    );

    // Also add two loose .gguf files directly on Desktop and confirm both register by filename, never "desktop"
    writeGgufMagicBlob(path.join(desktopRoot, 'alpha-chat.gguf'), 256);
    writeGgufMagicBlob(path.join(desktopRoot, 'beta-chat.gguf'), 256);
    const desktopWithLoose = discoverLocalModelsOnDisk({ localModelsDir: desktopRoot });
    const looseIds = new Set(desktopWithLoose.map((m) => m.id));
    assert.equal(looseIds.has('desktop'), false);
    assert.equal(looseIds.has('alpha-chat'), true);
    assert.equal(looseIds.has('beta-chat'), true);
    assert.equal(looseIds.has('lfm3-omni-2b-uncensored-abliterated'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('selectMistralRsAssetPlan & resolveMistralRsModelArgs choose Python-free Rust binaries and smart ISQ flags', () => {
  assert.equal(normalizeCudaSmCode('8.9'), '89');
  assert.equal(normalizeCudaSmCode('12.0'), '120');
  assert.equal(normalizeCudaSmCode('sm_86'), '86');

  const winPlan = selectMistralRsAssetPlan({ platform: 'win32', arch: 'x64', hasGpu: true, accelerator: 'cuda' });
  assert.equal(winPlan.variant, 'cpu-win-x64');
  assert.ok(winPlan.assetPattern?.test('mistralrs-cpu-x86_64-pc-windows-msvc.zip'));

  const macPlan = selectMistralRsAssetPlan({ platform: 'darwin', arch: 'arm64', hasGpu: true, accelerator: 'metal' });
  assert.equal(macPlan.variant, 'metal-macos-arm64');
  assert.equal(macPlan.gpuOffload, true);
  assert.ok(macPlan.assetPattern?.test('mistralrs-metal-aarch64-apple-darwin.tar.gz'));

  const linuxCuda = selectMistralRsAssetPlan({
    platform: 'linux',
    arch: 'x64',
    hasGpu: true,
    accelerator: 'cuda',
    cudaComputeCap: '8.9'
  });
  assert.equal(linuxCuda.variant, 'cuda-sm89-linux-x64');
  assert.equal(linuxCuda.gpuOffload, true);
  assert.ok(linuxCuda.assetPattern?.test('mistralrs-cuda128-sm89-x86_64-unknown-linux-gnu.tar.gz'));
  assert.ok(linuxCuda.fallbackAssetPattern?.test('mistralrs-cpu-x86_64-unknown-linux-gnu.tar.gz'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-mistralrs-args-'));
  try {
    // 1. Raw safetensors on modest RAM/CPU -> automatic 4-bit In-Situ Quantization (--isq q4k)
    const rawDir = path.join(tmp, 'raw-st');
    fs.mkdirSync(rawDir, { recursive: true });
    writeRealSafetensorsHeader(path.join(rawDir, 'model.safetensors'));
    fs.writeFileSync(path.join(rawDir, 'config.json'), JSON.stringify({ model_type: 'gemma3' }));
    const cpuArgs = resolveMistralRsModelArgs(rawDir, { hasGpu: false, freeRamGb: 8 }, false);
    assert.deepEqual(cpuArgs, ['-m', rawDir, '--isq', 'q4k']);

    // 2. High-VRAM GPU that easily fits weights -> native precision (--dtype auto)
    const bigGpuArgs = resolveMistralRsModelArgs(rawDir, { hasGpu: true, maxGpuVramGb: 24 }, true);
    assert.deepEqual(bigGpuArgs, ['-m', rawDir, '--dtype', 'auto']);

    // 3. Pre-quantized GPTQ/AWQ safetensors -> never double-quantized with --isq
    const awqDir = path.join(tmp, 'awq-st');
    fs.mkdirSync(awqDir, { recursive: true });
    writeRealSafetensorsHeader(path.join(awqDir, 'model.safetensors'));
    fs.writeFileSync(
      path.join(awqDir, 'config.json'),
      JSON.stringify({ model_type: 'qwen2', quantization_config: { quant_method: 'awq' } })
    );
    const awqArgs = resolveMistralRsModelArgs(awqDir, { hasGpu: false, freeRamGb: 8 }, false);
    assert.deepEqual(awqArgs, ['-m', awqDir, '--dtype', 'auto']);

    // 4. UQFF shards -> --from-uqff
    const uqffDir = path.join(tmp, 'uqff-model');
    fs.mkdirSync(uqffDir, { recursive: true });
    fs.writeFileSync(path.join(uqffDir, 'shard-0.uqff'), 'UQFF');
    fs.writeFileSync(path.join(uqffDir, 'shard-1.uqff'), 'UQFF');
    const uqffArgs = resolveMistralRsModelArgs(uqffDir, { hasGpu: false }, false);
    assert.deepEqual(uqffArgs, ['-m', uqffDir, '--from-uqff', 'shard-0.uqff;shard-1.uqff']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('LocalDirectProvider auto-selects best format, blocks unsafe .pt pickles, and routes safetensors without Python', async () => {
  const candidates = [
    {
      id: 'gemma-safetensors',
      name: 'gemma-safetensors',
      displayName: 'Gemma Safetensors',
      description: '',
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      provider: 'local',
      target: 'local',
      format: 'safetensors',
      hardwareFit: { status: 'optimal', mode: 'gpu', paramsB: 4, reason: 'ok' }
    },
    {
      id: 'qwen-gguf',
      name: 'qwen-gguf',
      displayName: 'Qwen GGUF',
      description: '',
      supportedGenerationMethods: ['generateContent'],
      canGenerate: true,
      provider: 'local',
      target: 'local',
      format: 'gguf',
      hardwareFit: { status: 'optimal', mode: 'gpu', paramsB: 4, reason: 'ok' }
    }
  ];
  // When hardware fit is tied, prefers fast pre-quantized GGUF over raw safetensors
  const best = selectBestInstalledDiskModel(candidates);
  assert.equal(best.id, 'qwen-gguf');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-localdirect-route-'));
  try {
    // Standalone legacy PyTorch pickle file is detected and safely refused without Python
    const badPt = path.join(tmp, 'legacy-weights.pt');
    fs.writeFileSync(badPt, Buffer.from([0x80, 0x04, 0x95, 0x08, 0x00]));
    assert.equal(detectLocalModelRuntimeFormat(badPt), 'pytorch-pickle');
    const inspectedPt = inspectLocalModelPath(badPt);
    assert.equal(inspectedPt?.format, 'pytorch-pickle');
    assert.equal(inspectedPt?.canGenerate, false);

    const pickleProv = new LocalDirectProvider({ model: badPt });
    await assert.rejects(
      () => pickleProv.chat({ messages: [{ role: 'user', content: 'hello' }] }),
      /legacy Python pickle weights/i
    );

    // Direct path resolution for a .safetensors folder works without scanning
    const stFolder = path.join(tmp, 'Direct-Qwen-Safetensors');
    fs.mkdirSync(stFolder, { recursive: true });
    writeRealSafetensorsHeader(path.join(stFolder, 'model.safetensors'));
    fs.writeFileSync(path.join(stFolder, 'config.json'), JSON.stringify({ model_type: 'qwen2' }));
    assert.equal(detectLocalModelRuntimeFormat(stFolder), 'safetensors');

    // End-to-end streaming + tool-call execution through LocalDirectProvider -> MistralRsRuntimeManager (zero Python)
    const mockServerJs = path.join(tmp, 'mock-mistralrs.mjs');
    fs.writeFileSync(
      mockServerJs,
      `import http from 'node:http';
const args = process.argv.slice(2);
const pIdx = args.indexOf('--port');
const port = pIdx !== -1 ? Number(args[pIdx + 1]) : 0;
const srv = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.url === '/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"Native "}}]}\\n\\n');
        res.write('data: {"choices":[{"delta":{"content":"Rust OK"}}],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}\\n\\n');
        res.write('data: [DONE]\\n\\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: 'Native Rust reply', tool_calls: [{ id: 'tc_1', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }] } }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
      }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, '127.0.0.1');
`
    );

    const prevBin = process.env.OM_MISTRALRS_BIN;
    process.env.OM_MISTRALRS_BIN = mockServerJs;
    const { sharedMistralRsRuntime } = await import('../dist/providers/mistralRsRuntime.js');
    try {
      const stProv = new LocalDirectProvider({ model: stFolder });
      const streamedChunks = [];
      const streamRes = await stProv.chat({
        messages: [{ role: 'user', content: 'Test stream' }],
        onToken: (tok) => streamedChunks.push(tok)
      });
      assert.equal(streamRes.content, 'Native Rust OK');
      assert.equal(streamedChunks.join(''), 'Native Rust OK');
      assert.equal(streamRes.usage?.total_tokens, 13);

      const nonStreamRes = await stProv.chat({
        messages: [{ role: 'user', content: 'Read README' }],
        tools: [{ name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } }]
      });
      assert.equal(nonStreamRes.content, 'Native Rust reply');
      assert.equal(nonStreamRes.toolCalls.length, 1);
      assert.equal(nonStreamRes.toolCalls[0].name, 'read_file');
      assert.deepEqual(nonStreamRes.toolCalls[0].args, { path: 'README.md' });
    } finally {
      sharedMistralRsRuntime.shutdown();
      await new Promise((r) => setTimeout(r, 120));
      if (prevBin === undefined) delete process.env.OM_MISTRALRS_BIN;
      else process.env.OM_MISTRALRS_BIN = prevBin;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
