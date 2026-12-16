import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OM,
  createProvider,
  parseModelSpec,
  formatProviderError,
  listSupportedProviders,
  testProviderConnection
} from '../dist/index.js';
import { runDoctor } from '../dist/cli/doctor.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('parseModelSpec parses provider/model shorthand, multi-slash specs, and infers providers from bare model IDs', () => {
  assert.deepEqual(parseModelSpec('openai/gpt-4o-mini'), { provider: 'openai', model: 'gpt-4o-mini', explicitProvider: true });
  assert.deepEqual(parseModelSpec('anthropic/claude-sonnet-4-5'), { provider: 'anthropic', model: 'claude-sonnet-4-5', explicitProvider: true });
  assert.deepEqual(parseModelSpec('mistral/mistral-large-latest'), { provider: 'mistral', model: 'mistral-large-latest', explicitProvider: true });
  assert.deepEqual(parseModelSpec('openrouter/openai/gpt-4o-mini'), { provider: 'openrouter', model: 'openai/gpt-4o-mini', explicitProvider: true });
  assert.deepEqual(parseModelSpec('hf:google/gemma-3-4b-it'), { provider: 'huggingface', model: 'google/gemma-3-4b-it', explicitProvider: true });
  assert.deepEqual(parseModelSpec('ollama/qwen3:8b'), { provider: 'ollama', model: 'qwen3:8b', explicitProvider: true });

  // Automatic provider inference from bare model names
  assert.equal(parseModelSpec('gpt-4o-mini').provider, 'openai');
  assert.equal(parseModelSpec('claude-sonnet-4-5').provider, 'anthropic');
  assert.equal(parseModelSpec('mistral-small-latest').provider, 'mistral');
  assert.equal(parseModelSpec('grok-3-mini').provider, 'xai');
  assert.equal(parseModelSpec('deepseek-chat').provider, 'deepseek');

  // Bare provider name fills in sensible default model
  const bareMistral = parseModelSpec('mistral');
  assert.equal(bareMistral.provider, 'mistral');
  assert.ok(bareMistral.model.includes('mistral'));
});

test('createProvider supports extended providers (xai, together, fireworks, perplexity, cohere, nvidia) and suggests typos', () => {
  const providers = listSupportedProviders();
  assert.ok(providers.length >= 22);

  for (const spec of [
    'mistral/mistral-small-latest',
    'xai/grok-3-mini',
    'together/meta-llama/Llama-3.3-70B-Instruct-Turbo',
    'fireworks/accounts/fireworks/models/llama-v3p3-70b-instruct',
    'perplexity/sonar',
    'cohere/command-a-03-2025',
    'nvidia/meta/llama-3.3-70b-instruct'
  ]) {
    const p = createProvider({ model: spec, apiKey: 'test-key' });
    assert.ok(p.name);
    assert.ok(p.baseUrl?.startsWith('https://'));
  }

  assert.throws(
    () => createProvider({ provider: 'antrhopic' }),
    /Did you mean "anthropic"\?/
  );
});

test('formatProviderError returns plain-language actionable fix instructions for every failure mode', () => {
  const missing = formatProviderError({ provider: 'mistral', code: 'MISSING_API_KEY' });
  assert.match(missing, /MISTRAL_API_KEY/);
  assert.match(missing, /om keys set mistral/);

  const unauth = formatProviderError({ provider: 'openai', status: 401, rawMessage: 'Invalid API key' });
  assert.match(unauth, /rejected your API key/i);
  assert.match(unauth, /OPENAI_API_KEY/);

  const notFound = formatProviderError({ provider: 'anthropic', model: 'claude-bad', status: 404 });
  assert.match(notFound, /could not find model 'claude-bad'/i);
  assert.match(notFound, /om models anthropic/);

  const localDown = formatProviderError({ provider: 'ollama', code: 'ECONNREFUSED', baseUrl: 'http://127.0.0.1:11434' });
  assert.match(localDown, /ollama serve/i);
  assert.match(localDown, /om doctor/);

  const rateLimit = formatProviderError({ provider: 'groq', model: 'llama-3.3-70b-versatile', status: 429 });
  assert.match(rateLimit, /rate limit/i);
});

test('One-line programmatic API (new OM(spec), agent.use(spec), OM.ask, testProviderConnection) works seamlessly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-dx-test-'));
  try {
    const agent = new OM('mock/mock-alpha', { workspaceDir: tmp, memoryDir: path.join(tmp, 'mem') });
    assert.equal(agent.config.provider, 'mock');
    assert.equal(agent.config.model, 'mock-alpha');

    agent.use('mock/mock-beta');
    assert.equal(agent.config.model, 'mock-beta');
    await agent.close();

    const answer = await OM.ask('mock/mock-one-liner', 'Say hello', {
      workspaceDir: tmp,
      memoryDir: path.join(tmp, 'mem2')
    });
    assert.equal(answer.success, true);
    assert.equal(typeof answer.content, 'string');
    assert.ok(answer.content.length > 0);

    const probe = await testProviderConnection('mock/mock-probe');
    assert.equal(probe.ok, true);
    assert.equal(probe.provider, 'mock');
    assert.ok(probe.latencyMs >= 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('om doctor and om eval CLI commands run cleanly end-to-end', async () => {
  const report = await runDoctor({ targetSpec: 'mock/mock-eval', liveTest: true });
  assert.equal(report.ok, true);
  assert.ok(report.checks.some((c) => c.id === 'live_connection' && c.status === 'ok'));

  const cliPath = path.join(ROOT_DIR, 'bin', 'om.js');
  const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { cwd: ROOT_DIR, encoding: 'utf8' });
  assert.match(helpOut, /om doctor/);
  assert.match(helpOut, /om connect/);
  assert.match(helpOut, /om eval/);
  assert.match(helpOut, /-m, --model/);

  const doctorJson = JSON.parse(
    execFileSync(process.execPath, [cliPath, 'doctor', '--live', '--json', 'mock/mock-eval'], {
      cwd: ROOT_DIR,
      encoding: 'utf8'
    })
  );
  assert.equal(doctorJson.ok, true);
  assert.equal(doctorJson.activeProvider, 'mock');

  const evalJson = JSON.parse(
    execFileSync(process.execPath, [cliPath, 'eval', '--json'], {
      cwd: ROOT_DIR,
      encoding: 'utf8'
    })
  );
  assert.equal(evalJson.passed, evalJson.total);
  assert.equal(evalJson.passRate, 100);
});
