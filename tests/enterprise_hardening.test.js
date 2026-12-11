import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTempWorkspace, createScriptedProvider } from './helpers/testHarness.js';
import { SkillRegistry } from '../dist/skills/index.js';
import { EncryptedKeyVault } from '../dist/utils/keyVault.js';
import { VectorStore } from '../dist/vectorStore.js';
import { RouterStateDb } from '../dist/storage/stateDb.js';
import { SessionManager } from '../dist/gateway/sessionManager.js';
import { OMAgent } from '../dist/agent.js';
import { compactHistoryIfNeeded } from '../dist/agent/compaction.js';

describe('Enterprise Hardening Invariants (Adversarial Security, Corrupt State, Concurrency & Compaction)', () => {
  it('1. Blocks adversarial SSRF vectors (IPv6 loopback, mapped IPv4, cloud metadata) and path traversal', async () => {
    const { dir, cleanup } = createTempWorkspace('om-sec-fuzz-');
    try {
      const reg = new SkillRegistry();
      const ctx = {
        config: {
          workspaceDir: dir,
          security: { allowExternalPaths: false, allowPrivateNetwork: false }
        }
      };

      const ssrfUrls = [
        'http://127.0.0.1:3000/api/status',
        'http://[::1]:3000/api/status',
        'http://[::ffff:127.0.0.1]/secret',
        'http://169.254.169.254/latest/meta-data/',
        'http://0.0.0.0:8080/'
      ];
      for (const url of ssrfUrls) {
        const res = await reg.execute('fetch_page', { url }, ctx);
        assert.equal(res.success, false, `Expected SSRF block for ${url}`);
      }

      const traversalPaths = [
        '../../etc/passwd',
        '..\\..\\Windows\\System32\\drivers\\etc\\hosts',
        'safe.txt\0.png'
      ];
      for (const p of traversalPaths) {
        const res = await reg.execute('read_file', { path: p }, ctx);
        assert.equal(res.success, false, `Expected path traversal block for ${JSON.stringify(p)}`);
      }
    } finally {
      cleanup();
    }
  });

  it('2. Recovers gracefully from corrupt vectors.json, tampered EncryptedKeyVault, and bad SQLite paths', () => {
    const { dir, cleanup } = createTempWorkspace('om-corrupt-');
    try {
      // Corrupt vectors.json -> loads empty without crashing
      const badVecPath = path.join(dir, 'vectors.json');
      fs.writeFileSync(badVecPath, '{not valid json!!!', 'utf8');
      const store = new VectorStore(badVecPath, { storageBackend: 'json' });
      const hits = store.search('anything');
      assert.deepEqual(hits, []);

      // Tampered EncryptedKeyVault ciphertext -> fails authentication cleanly
      const vaultPath = path.join(dir, 'keys.enc.json');
      const vault = new EncryptedKeyVault({ filePath: vaultPath, passphrase: 'correct-horse-battery' });
      vault.setKeys('openai', ['sk-top-secret-1234']);
      vault.save();

      // Wrong passphrase must throw
      const wrongVault = new EncryptedKeyVault({ filePath: vaultPath, passphrase: 'wrong-passphrase' });
      assert.throws(() => wrongVault.load());

      // Tampered ciphertext must throw GCM auth error
      const rawVault = JSON.parse(fs.readFileSync(vaultPath, 'utf8'));
      const tampered = Buffer.from(rawVault.ciphertext, 'base64');
      tampered[0] ^= 0xff;
      rawVault.ciphertext = tampered.toString('base64');
      fs.writeFileSync(vaultPath, JSON.stringify(rawVault), 'utf8');
      const tamperedVault = new EncryptedKeyVault({ filePath: vaultPath, passphrase: 'correct-horse-battery' });
      assert.throws(() => tamperedVault.load());

      // Corrupt/directory-occupied SQLite path -> RouterStateDb degrades cleanly without crashing
      const blockedDir = path.join(dir, 'occupied_as_dir.sqlite');
      fs.mkdirSync(blockedDir);
      const badDb = new RouterStateDb(blockedDir);
      assert.equal(badDb.available, false);
      assert.deepEqual(badDb.loadKeyQuarantines(), []);
      badDb.close();
    } finally {
      cleanup();
    }
  });

  it('3. Isolates 10 concurrent SessionManager sessions with zero cross-contamination or SQLite lock errors', async () => {
    const { dir, cleanup } = createTempWorkspace('om-concurrent-');
    const provider = createScriptedProvider([
      (params) => {
        const lastUser = [...params.messages].reverse().find((m) => m.role === 'user');
        return { content: `ACK:${lastUser?.content || ''}`, toolCalls: [], usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 } };
      }
    ]);
    const rootAgent = new OMAgent({
      provider: 'mock',
      providerInstance: provider,
      workspaceDir: dir,
      memoryDir: path.join(dir, '.mem')
    });
    await rootAgent.init();
    const sm = new SessionManager(rootAgent);

    try {
      const runs = Array.from({ length: 10 }, (_, i) => {
        const sid = `stress_session_${i + 1}`;
        const token = `UNIQUE_TOKEN_${i + 1}_END`;
        const agent = sm.getAgent(sid);
        return agent.run(`Echo ${token}`).then((res) => ({ sid, token, res }));
      });

      const outcomes = await Promise.all(runs);
      for (const { sid, token, res } of outcomes) {
        assert.equal(res.success, true, `Session ${sid} failed`);
        assert.ok(String(res.content).includes(token), `Session ${sid} returned wrong content: ${res.content}`);
        const otherToken = `UNIQUE_TOKEN_${sid === 'stress_session_1' ? 2 : 1}_END`;
        assert.ok(!String(res.content).includes(otherToken), `Cross-session leak detected in ${sid}`);
      }
    } finally {
      for (const a of sm.sessions.values()) {
        await a.close();
      }
      await rootAgent.close();
      cleanup();
    }
  });

  it('4. Progressive compaction never orphans role=tool messages across any cut boundary', () => {
    const history = [];
    for (let i = 0; i < 24; i++) {
      const tcId = `call_${i}`;
      history.push({ role: 'user', content: `Inspect step ${i} ${'x'.repeat(250)}` });
      history.push({
        role: 'assistant',
        content: `Checking file ${i}`,
        toolCalls: [{ id: tcId, name: 'read_file', args: { path: `src/file_${i % 4}.ts` } }]
      });
      history.push({
        role: 'tool',
        toolCallId: tcId,
        name: 'read_file',
        content: JSON.stringify({ success: true, content: `line 1\n${'code '.repeat(120)}` })
      });
      history.push({ role: 'assistant', content: `Done step ${i}` });
    }

    const fakeAgent = {
      config: {
        provider: 'mock',
        model: 'mock-small',
        contextLength: 6000,
        workspaceDir: process.cwd(),
        maxHistoryMessages: 16
      },
      history,
      lastContextUsage: null
    };

    compactHistoryIfNeeded(fakeAgent);
    assert.ok(fakeAgent.history.length < 96, 'Expected compaction to shrink oversized history');

    // Invariant: every role='tool' message MUST have a preceding assistant toolCall with matching id
    const seenToolCallIds = new Set();
    for (const msg of fakeAgent.history) {
      if (msg.role === 'assistant' && Array.isArray(msg.toolCalls)) {
        for (const tc of msg.toolCalls) {
          if (tc.id) seenToolCallIds.add(tc.id);
        }
      }
      if (msg.role === 'tool') {
        assert.ok(
          msg.toolCallId && seenToolCallIds.has(msg.toolCallId),
          `Orphaned tool message detected for toolCallId=${msg.toolCallId}`
        );
      }
    }
  });

  it('5. Enforces zero tests/tmp_* directory pollution inside the repository', () => {
    const testsDir = path.resolve('./tests');
    const leftover = fs.readdirSync(testsDir).filter((name) => name.startsWith('tmp_'));
    assert.deepEqual(leftover, [], `Found leftover temp directories inside ./tests: ${leftover.join(', ')}`);
  });
});
