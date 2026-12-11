import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelRouter } from '../dist/providers/router.js';
import { resolveProviderApiKeys, hashApiKeyId, clearKeyVaultCache } from '../dist/providers/index.js';
import { EncryptedKeyVault } from '../dist/utils/keyVault.js';
import { isTerminalKeyError } from '../dist/providers/router/classifiers.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Persistence (SQLite), EncryptedKeyVault Wiring & Secure Defaults', () => {
  it('1. Persists rolling budgets, terminal key quarantines, and session pins across ModelRouter restarts', (t) => {
    const tmp = makeTempDir('om-sqlite-');
    const dbPath = path.join(tmp, 'router-state.sqlite');
    try {
      const r1 = new ModelRouter({ stateDbPath: dbPath });
      const [major, minor] = process.versions.node.split('.').map(Number);
      const expectsSqlite = major > 22 || (major === 22 && minor >= 5);
      if (!expectsSqlite && !r1.stateDb?.available) {
        // Node 20 graceful fallback: in-memory tracking must still work cleanly without crashing
        const now = Date.now();
        r1.budgetLedger.recordUsage('alice', 4000, 0.75, now);
        assert.equal(r1.budgetLedger.checkBudget('alice', { maxHourlyCostUsd: 0.50 }, now + 1000).exceeded, true);
        r1.close();
        t.skip('node:sqlite requires Node >= 22.5 (verified graceful in-memory fallback)');
        return;
      }
      assert.equal(r1.stateDb?.available, true);

      const now = Date.now();
      r1.budgetLedger.recordUsage('alice', 4000, 0.75, now);
      r1.health.markKeyTerminal('openai', hashApiKeyId('sk-dead'), 402, 'Credits exhausted', now);
      r1.selector.recordLastKnownGood('sess-1', 'anthropic', 'claude-fable-5-2', now);
      r1.close();

      // Re-instantiate a brand-new ModelRouter pointing at the same SQLite DB
      const r2 = new ModelRouter({ stateDbPath: dbPath });
      try {
        const budgetCheck = r2.budgetLedger.checkBudget('alice', { maxHourlyCostUsd: 0.50 }, now + 1000);
        assert.equal(budgetCheck.exceeded, true);
        assert.equal(budgetCheck.exceededWindow, 'hourly');
        assert.equal(r2.health.isKeyTerminal('openai', hashApiKeyId('sk-dead')), true);

        const pin = r2.selector.getSessionPin('sess-1', now + 1000);
        assert.deepEqual(
          { provider: pin?.provider, model: pin?.model },
          { provider: 'anthropic', model: 'claude-fable-5-2' }
        );
      } finally {
        r2.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. resolveProviderApiKeys automatically loads keys from EncryptedKeyVault', () => {
    const tmp = makeTempDir('om-vault-wire-');
    try {
      const vaultPath = path.join(tmp, 'keys.enc.json');
      const vault = new EncryptedKeyVault({ filePath: vaultPath, passphrase: 'wire-test-passphrase' });
      vault.setKeys('groq', ['gsk_vault_1', 'gsk_vault_2']);
      vault.save();
      clearKeyVaultCache();

      const keys = resolveProviderApiKeys('groq', {
        keyVaultPath: vaultPath,
        keyVaultPassphrase: 'wire-test-passphrase'
      });
      assert.ok(keys.includes('gsk_vault_1'));
      assert.ok(keys.includes('gsk_vault_2'));
    } finally {
      clearKeyVaultCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. Classifies live out-of-credits 429/402 errors as terminal key errors', () => {
    const openaiOutOfCredits = Object.assign(new Error('You have no credits remaining on your account'), { status: 429 });
    const deepseekNoBalance = Object.assign(new Error('Insufficient Balance'), { status: 402 });
    const normalRateLimit = Object.assign(new Error('Too many requests, retry in 5s'), { status: 429 });

    assert.equal(isTerminalKeyError(openaiOutOfCredits), true);
    assert.equal(isTerminalKeyError(deepseekNoBalance), true);
    assert.equal(isTerminalKeyError(normalRateLimit), false);
  });

  it('4. Ships om.config.json with locked-down security defaults', async () => {
    let raw = fs.readFileSync(path.resolve('./om.config.json'), 'utf8');
    // In a local developer workspace where om.config.json has uncommitted runtime UI tweaks,
    // verify the committed shipped defaults in HEAD so local gateway usage doesn't false-fail CI tests.
    if (!process.env.CI) {
      try {
        const { execFileSync } = await import('node:child_process');
        const diff = execFileSync('git', ['diff', '--name-only', '--', 'om.config.json'], { encoding: 'utf8' }).trim();
        if (diff === 'om.config.json') {
          raw = execFileSync('git', ['show', 'HEAD:om.config.json'], { encoding: 'utf8' });
        }
      } catch {
        // non-git tarball or git unavailable — use disk file directly
      }
    }
    const cfg = JSON.parse(raw);
    assert.equal(cfg.security.allowAllCommands, false);
    assert.equal(cfg.security.allowExternalPaths, false);
    assert.equal(cfg.security.allowPrivateNetwork, false);
    assert.equal(cfg.security.allowSelfModification, false);
  });
});
