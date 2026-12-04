import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createProvider, OllamaProvider, OpenAIProvider } from '../dist/providers/index.js';
import { normalizeOllamaBaseUrl } from '../dist/providers/ollama.js';
import { loadConfig, getGlobalConfigPath } from '../dist/config.js';
import { getModelContextLimit } from '../dist/tokenizer.js';
import { ModelService } from '../dist/modelService.js';

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

describe('Launcher-Friendly Readiness (Step 1)', () => {
  const serversToClose = [];
  after(async () => {
    for (const s of serversToClose) await s.close();
  });

  it('normalizeOllamaBaseUrl handles bare host:port, trailing slash, and /v1', () => {
    assert.equal(normalizeOllamaBaseUrl('127.0.0.1:11434'), 'http://127.0.0.1:11434');
    assert.equal(normalizeOllamaBaseUrl('http://localhost:11434/v1/'), 'http://localhost:11434');
    assert.equal(normalizeOllamaBaseUrl('https://ollama.example.com/v1'), 'https://ollama.example.com');
    assert.equal(normalizeOllamaBaseUrl(''), 'http://127.0.0.1:11434');
  });

  it('OllamaProvider sends native /api/chat with num_ctx, tools, and parses non-streaming response', async () => {
    let capturedBody = null;
    let capturedPath = null;
    const mock = await startMockServer(async (req, res) => {
      capturedPath = req.url;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'qwen3:8b',
        message: {
          role: 'assistant',
          content: 'Checking file.',
          tool_calls: [
            { function: { name: 'read_file', arguments: { path: 'README.md' } } }
          ]
        },
        done: true,
        prompt_eval_count: 120,
        eval_count: 30
      }));
    });
    serversToClose.push(mock);

    const provider = createProvider({
      provider: 'ollama',
      model: 'qwen3:8b',
      baseUrl: `${mock.url}/v1`,
      contextLength: 65536
    });
    assert.ok(provider instanceof OllamaProvider);

    const result = await provider.chat({
      systemPrompt: 'You are OMega.',
      dynamicContext: 'Recent file: README.md',
      messages: [{ role: 'user', content: 'Read README.md' }],
      tools: [{ type: 'function', function: { name: 'read_file', description: 'Read', parameters: { type: 'object', properties: {} } } }]
    });

    assert.equal(capturedPath, '/api/chat');
    assert.equal(capturedBody.stream, false);
    assert.equal(capturedBody.options.num_ctx, 65536);
    assert.equal(capturedBody.tools.length, 1);
    assert.match(capturedBody.messages[1].content, /\[Dynamic Context\]/);
    assert.equal(result.content, 'Checking file.');
    assert.equal(result.toolCalls.length, 1);
    assert.equal(result.toolCalls[0].name, 'read_file');
    assert.deepEqual(result.toolCalls[0].args, { path: 'README.md' });
    assert.deepEqual(result.usage, { promptTokens: 120, completionTokens: 30, totalTokens: 150 });
  });

  it('OllamaProvider streams NDJSON tokens and tool calls cleanly', async () => {
    const mock = await startMockServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { role: 'assistant', content: 'Hello ' }, done: false }) + '\n');
      res.write(JSON.stringify({ message: { role: 'assistant', content: 'world!' }, done: false }) + '\n');
      res.write(JSON.stringify({
        message: { role: 'assistant', content: '' },
        done: true,
        prompt_eval_count: 40,
        eval_count: 10
      }) + '\n');
      res.end();
    });
    serversToClose.push(mock);

    const provider = new OllamaProvider({ baseUrl: mock.url, model: 'qwen3:8b' });
    const streamed = [];
    const result = await provider.chat({
      messages: [{ role: 'user', content: 'Hi' }],
      onToken: (t) => streamed.push(t)
    });

    assert.deepEqual(streamed, ['Hello ', 'world!']);
    assert.equal(result.content, 'Hello world!');
    assert.deepEqual(result.usage, { promptTokens: 40, completionTokens: 10, totalTokens: 50 });
  });

  it('ModelService.listOllamaModels discovers tags and enriches context_length + capabilities via /api/show', async () => {
    const mock = await startMockServer(async (req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: [
            { name: 'qwen3:8b', details: { parameter_size: '8B', quantization_level: 'Q4_K_M' } },
            { name: 'nomic-embed-text:latest', details: { parameter_size: '137M' } }
          ]
        }));
        return;
      }
      if (req.url === '/api/show') {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (body.model === 'qwen3:8b') {
          res.end(JSON.stringify({
            capabilities: ['completion', 'tools'],
            model_info: { 'qwen3.context_length': 131072 }
          }));
        } else {
          res.end(JSON.stringify({
            capabilities: ['embedding'],
            model_info: { 'nomic-bert.context_length': 8192 }
          }));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    serversToClose.push(mock);

    const models = await ModelService.listOllamaModels({ baseUrl: mock.url, onlyGenerative: true });
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'qwen3:8b');
    assert.equal(models[0].inputTokenLimit, 131072);
    assert.deepEqual(models[0].capabilities, ['completion', 'tools']);
  });

  it('OpenAI-compatible provider works keyless on localhost and OpenRouter attaches attribution headers', async () => {
    let capturedHeaders = null;
    const mock = await startMockServer((req, res) => {
      capturedHeaders = req.headers;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }
      }));
    });
    serversToClose.push(mock);

    const localCompat = createProvider({
      provider: 'openai-compatible',
      baseUrl: `${mock.url}/v1/`,
      model: 'local-coder'
    });
    assert.ok(localCompat instanceof OpenAIProvider);
    assert.equal(localCompat.baseUrl, `${mock.url}/v1`);
    const res1 = await localCompat.chat({ messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(res1.content, 'ok');
    assert.equal(capturedHeaders.authorization, undefined);

    const openrouter = createProvider({
      provider: 'openrouter',
      baseUrl: `${mock.url}/v1`,
      apiKey: 'or-test-key',
      model: 'openai/gpt-4o-mini'
    });
    await openrouter.chat({ messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(capturedHeaders['x-title'], 'OMega');
    assert.equal(capturedHeaders['http-referer'], 'https://github.com/code10/OMega');
    assert.equal(capturedHeaders.authorization, 'Bearer or-test-key');
  });

  it('loadConfig deterministically layers configPath, env vars, and CLI overrides', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-launcher-cfg-'));
    const customCfgPath = path.join(tmpDir, 'launcher.json');
    fs.writeFileSync(
      customCfgPath,
      JSON.stringify({
        provider: 'ollama',
        model: 'qwen3:8b',
        contextLength: 65536,
        providers: {
          ollama: { baseUrl: 'http://127.0.0.1:11434' }
        }
      }),
      'utf8'
    );

    const prevEnv = {
      OM_PROVIDER: process.env.OM_PROVIDER,
      OM_MODEL: process.env.OM_MODEL,
      OM_BASE_URL: process.env.OM_BASE_URL,
      OM_CONTEXT_LENGTH: process.env.OM_CONTEXT_LENGTH,
      OM_CONFIG_PATH: process.env.OM_CONFIG_PATH
    };

    try {
      delete process.env.OM_PROVIDER;
      delete process.env.OM_MODEL;
      delete process.env.OM_BASE_URL;
      delete process.env.OM_CONTEXT_LENGTH;
      process.env.OM_CONFIG_PATH = customCfgPath;

      assert.equal(getGlobalConfigPath(), path.resolve(customCfgPath));

      const fromFile = loadConfig({ rootDir: tmpDir });
      assert.equal(fromFile.provider, 'ollama');
      assert.equal(fromFile.model, 'qwen3:8b');
      assert.equal(fromFile.contextLength, 65536);

      process.env.OM_BASE_URL = 'http://127.0.0.1:22434';
      process.env.OM_CONTEXT_LENGTH = '98304';
      const fromEnv = loadConfig({ rootDir: tmpDir });
      assert.equal(fromEnv.baseUrl, 'http://127.0.0.1:22434');
      assert.equal(fromEnv.contextLength, 98304);

      const fromOverride = loadConfig({
        rootDir: tmpDir,
        provider: 'openrouter',
        model: 'anthropic/claude-3.5-sonnet',
        baseUrl: 'https://openrouter.ai/api/v1',
        contextLength: 131072
      });
      assert.equal(fromOverride.provider, 'openrouter');
      assert.equal(fromOverride.model, 'anthropic/claude-3.5-sonnet');
      assert.equal(fromOverride.baseUrl, 'https://openrouter.ai/api/v1');
      assert.equal(fromOverride.contextLength, 131072);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('getModelContextLimit supports 32k-128k+ local models and explicit overrides', () => {
    assert.equal(getModelContextLimit('ollama', 'qwen3:8b'), 131072);
    assert.equal(getModelContextLimit('ollama', 'gemma3:12b'), 131072);
    assert.equal(getModelContextLimit('ollama', 'unknown-custom-model'), 65536);
    assert.equal(getModelContextLimit('lmstudio', 'unknown-local'), 32768);
    assert.equal(getModelContextLimit('ollama', 'qwen3:8b', 49152), 49152);
  });

  it('CLI supports --version, --help, and --json single-prompt execution', () => {
    const binPath = path.resolve('bin/om.js');
    const verOut = execFileSync(process.execPath, [binPath, '--version'], { encoding: 'utf8' }).trim();
    assert.match(verOut, /^\d+\.\d+\.\d+/);

    const helpOut = execFileSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' });
    assert.match(helpOut, /--base-url/);
    assert.match(helpOut, /--context-length/);
    assert.match(helpOut, /--config/);
    assert.match(helpOut, /--json/);

    const jsonOut = execFileSync(
      process.execPath,
      [binPath, '--provider', 'mock', '--model', 'mock-turbo', '--json', 'hello'],
      { encoding: 'utf8' }
    ).trim();
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.success, true);
    assert.equal(parsed.provider, 'mock');
    assert.equal(parsed.model, 'mock-turbo');
    assert.equal(typeof parsed.content, 'string');
  });
});
