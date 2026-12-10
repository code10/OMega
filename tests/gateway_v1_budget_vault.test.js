import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeAdaptiveContextBudget,
  ageOlderToolOutputs,
  getOutputStyleDirective,
  compactHistoryIfNeeded
} from '../dist/agent/compaction.js';
import { createProvider } from '../dist/providers/index.js';
import { SessionBudgetLedger } from '../dist/providers/router/budgetLedger.js';
import { EncryptedKeyVault } from '../dist/utils/keyVault.js';
import { startGateway } from '../dist/gateway/server.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('OMega #4 (/v1 Gateway), #5 (Adaptive Context Budget), #6 (Free Presets, Rolling Budgets & Key Vault)', () => {
  it('1. Computes reserve-output adaptive context budget and supports output style directives', () => {
    const budget = computeAdaptiveContextBudget({
      config: { provider: 'openai', model: 'gpt-5-mini', contextLength: 100_000, reserveOutputTokens: 10_000 }
    });
    assert.equal(budget.modelLimit, 100_000);
    assert.equal(budget.reserveOutputTokens, 10_000);
    assert.equal(budget.usableBudget, 90_000);
    assert.equal(budget.tier1Threshold, 45_000);
    assert.equal(budget.tier2Threshold, 63_000);
    assert.equal(budget.tier3Threshold, 76_500);

    assert.ok(getOutputStyleDirective('terse')?.includes('Omit filler'));
    assert.ok(getOutputStyleDirective('less-code')?.includes('smallest working diff'));
    assert.ok(getOutputStyleDirective('action-first')?.includes('numbered steps'));
    assert.equal(getOutputStyleDirective('default'), null);
  });

  it('2. Tier-2 progressive tool aging shrinks older tool outputs and avoids lossy Tier-3 summarization', () => {
    const history = [];
    // 6 older turns with bulky tool outputs
    for (let i = 0; i < 6; i++) {
      history.push({ role: 'user', content: `step ${i}` });
      history.push({ role: 'assistant', content: '', toolCalls: [{ id: `t${i}`, name: 'exec_command', args: { command: `echo ${i}` } }] });
      history.push({ role: 'tool', name: 'exec_command', toolCallId: `t${i}`, content: `OUTPUT_${i}_` + 'z'.repeat(4000) });
    }
    // 12 recent messages that must stay untouched
    for (let i = 0; i < 6; i++) {
      history.push({ role: 'user', content: `recent ${i}` });
      history.push({ role: 'assistant', content: `reply ${i}` });
    }

    const aged = ageOlderToolOutputs(history, { keepRecent: 12, maxAgedChars: 400 });
    assert.equal(aged.agedCount, 6);
    assert.ok(aged.savedChars > 15_000);
    assert.ok(history[2].content.includes('"aged":true'));

    // Full compactHistoryIfNeeded at Tier 2 (between 70% and 85% of a small budget) ages without summarizing
    const bigHistory = [];
    for (let i = 0; i < 6; i++) {
      bigHistory.push({ role: 'user', content: `q ${i}` });
      bigHistory.push({ role: 'tool', name: 'exec_command', toolCallId: `x${i}`, content: `LOG_${i}:` + 'a'.repeat(4000) });
    }
    for (let i = 0; i < 12; i++) {
      bigHistory.push({ role: 'user', content: `recent ${i}` });
    }
    const fakeAgent = {
      config: { provider: 'local', model: 'gemma', contextLength: 10_000, reserveOutputTokens: 2000 },
      history: bigHistory,
      lastContextUsage: null
    };
    const origLen = fakeAgent.history.length;
    compactHistoryIfNeeded(fakeAgent);
    // Tier 2 aged the 6 older tool outputs, bringing total tokens below Tier 3 so length stays intact
    assert.equal(fakeAgent.history.length, origLen);
    assert.ok(fakeAgent.history[1].content.includes('"aged":true'));
  });

  it('3. Supports curated free-tier provider presets (Groq, Cerebras, Mistral, SambaNova, GitHub Models)', () => {
    const groq = createProvider({ provider: 'groq', apiKey: 'gsk_test' });
    assert.equal(groq.name, 'groq');
    assert.equal(groq.baseUrl, 'https://api.groq.com/openai/v1');

    const cerebras = createProvider({ provider: 'cerebras', apiKey: 'csk_test' });
    assert.equal(cerebras.name, 'cerebras');
    assert.equal(cerebras.baseUrl, 'https://api.cerebras.ai/v1');

    const mistral = createProvider({ provider: 'mistral', apiKey: 'msk_test' });
    assert.equal(mistral.name, 'mistral');
    assert.equal(mistral.baseUrl, 'https://api.mistral.ai/v1');

    const sambanova = createProvider({ provider: 'sambanova', apiKey: 'sn_test' });
    assert.equal(sambanova.name, 'sambanova');
    assert.equal(sambanova.baseUrl, 'https://api.sambanova.ai/v1');

    const gh = createProvider({ provider: 'github-models', apiKey: 'ghp_test' });
    assert.equal(gh.name, 'github');
    assert.equal(gh.baseUrl, 'https://models.inference.ai.azure.com');
  });

  it('4. Enforces rolling hourly, daily, and custom time-window budget caps', () => {
    const ledger = new SessionBudgetLedger();
    const t0 = 1_700_000_000_000;
    ledger.recordUsage('alice', 5000, 0.50, t0);
    ledger.recordUsage('alice', 5000, 0.60, t0 + 10_000);

    // Within the same hour: $1.10 >= $1.00 hourly cap -> exceeded
    const checkNow = ledger.checkBudget('alice', { maxHourlyCostUsd: 1.00 }, t0 + 20_000);
    assert.equal(checkNow.exceeded, true);
    assert.equal(checkNow.exceededWindow, 'hourly');

    // 2 hours later: hourly window cleared, daily window still tracks $1.10
    const checkLater = ledger.checkBudget('alice', { maxHourlyCostUsd: 1.00, maxDailyCostUsd: 1.00 }, t0 + 2 * 3_600_000);
    assert.equal(checkLater.exceeded, true);
    assert.equal(checkLater.exceededWindow, 'daily');

    // 25 hours later: both hourly and daily windows have rolled over
    const checkNextDay = ledger.checkBudget('alice', { maxHourlyCostUsd: 1.00, maxDailyCostUsd: 1.00 }, t0 + 25 * 3_600_000);
    assert.equal(checkNextDay.exceeded, false);
  });

  it('5. Encrypts and decrypts API keys with AES-256-GCM in EncryptedKeyVault', () => {
    const tmp = makeTempDir('om-vault-');
    try {
      const vaultPath = path.join(tmp, 'keys.enc.json');
      const vault = new EncryptedKeyVault({ filePath: vaultPath, passphrase: 'test-passphrase-123' });
      vault.setKeys('openai', ['sk-secret-1', 'sk-secret-2']);
      vault.setKeys('groq', 'gsk-secret-3');
      vault.save();

      // Raw file on disk must NOT contain plaintext keys
      const rawDisk = fs.readFileSync(vaultPath, 'utf8');
      assert.ok(!rawDisk.includes('sk-secret-1'));
      assert.ok(!rawDisk.includes('gsk-secret-3'));

      // Reload with correct passphrase
      const reloaded = new EncryptedKeyVault({ filePath: vaultPath, passphrase: 'test-passphrase-123' });
      reloaded.load();
      assert.deepEqual(reloaded.getKeys('openai'), ['sk-secret-1', 'sk-secret-2']);
      assert.deepEqual(reloaded.getKeys('groq'), ['gsk-secret-3']);
      assert.deepEqual(reloaded.listProviders(), ['groq', 'openai']);

      // Wrong passphrase must fail decryption
      const wrong = new EncryptedKeyVault({ filePath: vaultPath, passphrase: 'wrong-passphrase' });
      assert.throws(() => wrong.load());
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('6. Exposes OpenAI-compatible /v1/models and /v1/chat/completions (JSON + SSE stream) on om gateway', async () => {
    const tmp = makeTempDir('om-v1-gw-');
    let gw;
    try {
      const token = 'test-v1-bearer-token';
      gw = await startGateway({
        port: 0,
        host: '127.0.0.1',
        provider: 'mock',
        model: 'mock-reasoning',
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem'),
        authToken: token,
        persistConfig: false
      });

      const addr = gw.server.address();
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Unauthenticated request is rejected
      const unauthRes = await fetch(`${baseUrl}/v1/models`);
      assert.equal(unauthRes.status, 401);

      // GET /v1/models
      const modelsRes = await fetch(`${baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      assert.equal(modelsRes.status, 200);
      const modelsBody = await modelsRes.json();
      assert.equal(modelsBody.object, 'list');
      assert.ok(modelsBody.data.some((m) => m.id === 'omega/agent'));
      assert.ok(modelsBody.data.some((m) => m.id === 'auto'));

      // POST /v1/chat/completions (non-streaming)
      const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: 'Hello from external OpenAI client' }]
        })
      });
      assert.equal(chatRes.status, 200);
      const chatBody = await chatRes.json();
      assert.equal(chatBody.object, 'chat.completion');
      assert.equal(chatBody.choices[0].message.role, 'assistant');
      assert.ok(typeof chatBody.choices[0].message.content === 'string');
      assert.ok(chatBody.omega.routedProvider);

      // POST /v1/chat/completions (streaming SSE)
      const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: 'auto',
          stream: true,
          messages: [{ role: 'user', content: 'Stream test' }]
        })
      });
      assert.equal(streamRes.status, 200);
      assert.ok(streamRes.headers.get('content-type')?.includes('text/event-stream'));
      const sseText = await streamRes.text();
      assert.ok(sseText.includes('chat.completion.chunk'));
      assert.ok(sseText.includes('data: [DONE]'));
    } finally {
      if (gw) {
        gw.daemon?.stop?.();
        await new Promise((resolve) => gw.server.close(resolve));
        await gw.agent.close();
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
