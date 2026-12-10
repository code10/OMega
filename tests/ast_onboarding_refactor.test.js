import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractAstSymbolsAndImports } from '../dist/skills/astParser.js';
import { buildIncrementalRepoMap, clearRepoMapMemoryCache } from '../dist/skills/codeIntel.js';
import {
  needsFirstRunOnboarding,
  runOnboardingWizard
} from '../dist/cli/onboarding.js';
import { resolveProviderApiKeys, clearKeyVaultCache } from '../dist/providers/index.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Real AST Repo Maps & First-Run Onboarding Wizard', () => {
  it('1. Parses TypeScript with real Compiler API AST and ignores comments/strings', () => {
    const sampleTs = `
      import { Router } from './router.js';
      import type { Config } from './types.js';
      // export function fakeCommentedFunction() {}
      /*
        export class FakeBlockCommentClass {}
        import { fake } from './fake.js';
      */
      const fakeStr = "export function insideString() {}";

      export interface AuthOptions<T extends Record<string, unknown>> {
        token: T;
      }

      export type Role = 'admin' | 'viewer';
      export enum Mode { Fast, Safe }

      export class AuthService {
        verifyToken(token: string): boolean {
          return Boolean(token);
        }
        _privateHelper() {}
      }

      export const createAuth = (opts: AuthOptions<Record<string, unknown>>) => new AuthService();
    `;

    const res = extractAstSymbolsAndImports(sampleTs, '.ts');
    assert.ok(res.parser === 'ts-ast' || res.parser === 'structural-ast');
    assert.deepEqual(res.imports, ['./router.js', './types.js']);
    assert.ok(res.symbols.includes('interface AuthOptions'));
    assert.ok(res.symbols.includes('type Role'));
    assert.ok(res.symbols.includes('enum Mode'));
    assert.ok(res.symbols.includes('class AuthService'));
    assert.ok(res.symbols.includes('method AuthService.verifyToken'));
    assert.ok(res.symbols.includes('function createAuth'));
    assert.ok(!res.symbols.some((s) => s.includes('fakeCommentedFunction')));
    assert.ok(!res.symbols.some((s) => s.includes('FakeBlockCommentClass')));
    assert.ok(!res.symbols.some((s) => s.includes('insideString')));
    assert.ok(!res.symbols.some((s) => s.includes('_privateHelper')));
  });

  it('2. Parses Python, Go, and Rust structurally while ignoring comments', () => {
    const py = `
# def commented_py():
from app.auth import verify
class UserService:
    async def fetch_user(self):
        pass
`;
    const pyRes = extractAstSymbolsAndImports(py, '.py');
    assert.ok(pyRes.symbols.includes('class UserService'));
    assert.ok(pyRes.symbols.includes('def fetch_user'));
    assert.ok(!pyRes.symbols.some((s) => s.includes('commented_py')));
    assert.ok(pyRes.imports.includes('app.auth'));

    const rs = `
// pub fn ignored_rust() {}
use crate::engine::Runner;
pub struct Engine {}
pub async fn start_engine() {}
`;
    const rsRes = extractAstSymbolsAndImports(rs, '.rs');
    assert.ok(rsRes.symbols.includes('struct Engine'));
    assert.ok(rsRes.symbols.includes('fn start_engine'));
    assert.ok(!rsRes.symbols.some((s) => s.includes('ignored_rust')));
    assert.ok(rsRes.imports.includes('crate::engine::Runner'));
  });

  it('3. buildIncrementalRepoMap ranks files by real AST inbound import references', async () => {
    const tmp = makeTempDir('om-ast-map-');
    try {
      clearRepoMapMemoryCache();
      fs.writeFileSync(path.join(tmp, 'core.ts'), 'export class CoreEngine { run() {} }\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'a.ts'), "import { CoreEngine } from './core.js';\nexport function runA() { return new CoreEngine(); }\n", 'utf8');
      fs.writeFileSync(path.join(tmp, 'b.ts'), "import { CoreEngine } from './core.js';\nexport function runB() { return new CoreEngine(); }\n", 'utf8');

      const mapRes = await buildIncrementalRepoMap(tmp, undefined, { persistCache: false });
      assert.equal(mapRes.files.length, 3);
      assert.equal(mapRes.files[0].file, 'core.ts');
      assert.ok(mapRes.files[0].inboundRefs >= 2);
      assert.ok(mapRes.files[0].inboundRefs > mapRes.files[1].inboundRefs);
      assert.ok(mapRes.files[0].symbols.includes('CoreEngine'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. Onboarding wizard detects local runtimes, saves encrypted key to vault, and writes global config', async () => {
    const tmp = makeTempDir('om-onboard-');
    try {
      const cfgPath = path.join(tmp, 'config.json');
      const vaultPath = path.join(tmp, 'keys.enc.json');
      const passphrase = 'onboard-test-passphrase';

      // Pick option 4 (Groq), accept default model, paste key
      const answers = ['4', '', 'gsk_onboarding_test_key'];
      let idx = 0;

      const result = await runOnboardingWizard({
        globalConfigPath: cfgPath,
        keyVaultPath: vaultPath,
        keyVaultPassphrase: passphrase,
        probe: async () => ({
          ollama: { available: false, models: [] },
          lmstudio: { available: false, models: [] }
        }),
        ask: async () => answers[idx++] ?? '',
        log: () => {}
      });

      assert.equal(result.provider, 'groq');
      assert.equal(result.model, 'llama-3.3-70b-versatile');
      assert.equal(result.savedToVault, true);

      const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      assert.equal(savedCfg.provider, 'groq');
      assert.equal(savedCfg.model, 'llama-3.3-70b-versatile');
      assert.equal(needsFirstRunOnboarding({ globalConfigPath: cfgPath }), false);

      // Verify key is encrypted on disk and auto-resolved via resolveProviderApiKeys
      const rawVault = fs.readFileSync(vaultPath, 'utf8');
      assert.ok(!rawVault.includes('gsk_onboarding_test_key'));
      clearKeyVaultCache();
      const resolved = resolveProviderApiKeys('groq', { keyVaultPath: vaultPath, keyVaultPassphrase: passphrase });
      assert.ok(resolved.includes('gsk_onboarding_test_key'));
    } finally {
      clearKeyVaultCache();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
