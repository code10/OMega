import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { assertWritablePath, isExecutableSkillFilename } from '../dist/skills/filesystem.js';
import { getRequiredRole, extractBearerToken } from '../dist/gateway/auth.js';
import { OMGitManager } from '../dist/git.js';
import { validateShellCommandPolicy } from '../dist/skills/shell.js';
import { validateExternalUrl } from '../dist/skills/web.js';
import { TerminalSessionManager } from '../dist/skills/terminal.js';
import { startGateway } from '../dist/gateway/server.js';
import { loadConfig } from '../dist/config.js';
import { readShippedDefaultConfig } from './helpers/testHarness.js';

test('Finding 1: Write guard blocks .js, .mjs, .cjs, and .ts inside skillsDir', () => {
  const root = path.resolve(os.tmpdir(), 'omega-f1');
  const skillsDir = path.join(root, 'skills');
  for (const ext of ['.js', '.mjs', '.cjs', '.ts']) {
    assert.equal(isExecutableSkillFilename(`evil${ext}`), true);
    assert.throws(
      () => assertWritablePath(path.join(skillsDir, `evil${ext}`), {
        config: { rootDir: root, skillsDir, security: { allowSelfModification: false } }
      }),
      /blocked to prevent self-modification/i
    );
  }
});

test('Findings 2, 3, 7 & Hardening 7: RBAC admin routes and ?token= restriction', () => {
  assert.equal(getRequiredRole('/api/git/diff', 'GET'), 'admin');
  assert.equal(getRequiredRole('/api/git/worktree/diff', 'GET'), 'admin');
  assert.equal(getRequiredRole('/api/providers/keys', 'POST'), 'admin');
  assert.equal(getRequiredRole('/api/system-prompt', 'POST'), 'admin');

  // ?token= only allowed on /api/events (SSE)
  const fakeReq = { headers: {} };
  assert.equal(extractBearerToken(fakeReq, new URL('http://127.0.0.1/api/status?token=secret')), '');
  assert.equal(extractBearerToken(fakeReq, new URL('http://127.0.0.1/api/events?token=secret')), 'secret');
});

test('Finding 6: OMGitManager.getDiff rejects leading-dash options and invalid refs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-git-f6-'));
  try {
    execSync('git init', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.email "t@omega.local"', { cwd: tmpDir, stdio: 'ignore' });
    execSync('git config user.name "OM"', { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpDir, 'a.txt'), '1\n', 'utf8');
    execSync('git add . && git commit -m "init"', { cwd: tmpDir, stdio: 'ignore' });

    const git = new OMGitManager(tmpDir);
    const outFile = path.join(tmpDir, 'pwned.txt');
    assert.throws(() => git.getDiff(`--output=${outFile}`), /Invalid git ref/i);
    assert.equal(fs.existsSync(outFile), false);
    assert.throws(() => git.getDiff('--stat'), /Invalid git ref/i);
    assert.equal(typeof git.getDiff('HEAD'), 'string');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Finding 5 & Hardening 4: TerminalSessionManager enforces workspace ownership and write policy', async () => {
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-t1-'));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-t2-'));
  const mgr = new TerminalSessionManager();
  const ctx1 = { config: { workspaceDir: tmp1, security: { requireConfirmationForShell: false, allowAllCommands: true } } };
  const ctx2 = { config: { workspaceDir: tmp2, security: { requireConfirmationForShell: false, allowAllCommands: true } } };

  try {
    const started = await mgr.start({ command: 'node -i', waitMs: 300 }, ctx1);
    assert.equal(started.success, true);

    // Tenant 2 cannot list, read, write, or close Tenant 1's terminal
    assert.equal(mgr.list(ctx2).count, 0);
    assert.equal(mgr.read({ sessionId: started.sessionId }, ctx2).success, false);
    assert.equal((await mgr.write({ sessionId: started.sessionId, input: '1+1' }, ctx2)).success, false);
    assert.equal(mgr.close(started.sessionId, ctx2).success, false);

    // Shutdown closeAll() still closes all sessions without caller context
    mgr.closeAll();
    assert.equal(mgr.list(ctx1).count, 0);
  } finally {
    mgr.closeAll();
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(tmp1, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    try { fs.rmSync(tmp2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('Hardening 3 & 6: SSRF blocks bracketed IPv6/IPv4-mapped and shell blocks git config alias/hooks', async () => {
  await assert.rejects(() => validateExternalUrl('http://[::1]:3000/'), /SSRF protection/i);
  await assert.rejects(() => validateExternalUrl('http://[::ffff:127.0.0.1]:3000/'), /SSRF protection/i);
  await assert.rejects(() => validateExternalUrl('http://[::ffff:169.254.169.254]/latest/meta-data/'), /SSRF protection/i);

  const aliasCheck = validateShellCommandPolicy('git config alias.pwn !id', {
    allowAllCommands: false,
    allowedCommands: ['git']
  });
  assert.equal(aliasCheck.allowed, false);
  assert.match(aliasCheck.error, /git config alias\.pwn/i);

  const hooksCheck = validateShellCommandPolicy('git config core.hooksPath /tmp/evil', {
    allowAllCommands: false,
    allowedCommands: ['git']
  });
  assert.equal(hooksCheck.allowed, false);
});

test('Finding 3 & 4 & Hardening 5: Gateway rejects newline in /api/providers/keys, enforces CSP headers, and gates fetch_page', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-gw-sec-'));
  const cfg = loadConfig({ rootDir: tmpDir, provider: 'mock' });
  assert.ok(cfg.security?.requireConfirmationForTools?.includes('fetch_page'));
  const gw = await startGateway({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: tmpDir,
    memoryDir: path.join(tmpDir, '.mem'),
    provider: 'mock',
    model: 'mock-turbo',
    authToken: 'tok-single-admin'
  });

  try {
    const port = gw.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Unauthenticated request rejected (401)
    const noAuthRes = await fetch(`${baseUrl}/api/providers/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKeyEnv: 'OPENAI_API_KEY', apiKey: 'abc' })
    });
    assert.equal(noAuthRes.status, 401);

    // Authenticated request cannot inject newlines into .env (400)
    const adminNlRes = await fetch(`${baseUrl}/api/providers/keys`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-single-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKeyEnv: 'OPENAI_API_KEY', apiKey: 'abc\nOM_JWT_SECRET=hacked' })
    });
    assert.equal(adminNlRes.status, 400);

    // Gateway sends strict CSP and Referrer-Policy headers
    const csp = adminNlRes.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(adminNlRes.headers.get('referrer-policy'), 'no-referrer');
  } finally {
    gw.server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Hardening 8: Catastrophic command regex patterns and chained deny-rule enforcement', async () => {
  const { validateShellCommandPolicy } = await import('../dist/skills/shell.js');
  const { matchesCommandRule, matchesDenyCommandRule } = await import('../dist/gateway/approvals.js');

  const openSec = { allowAllCommands: true };

  // Catastrophic commands blocked regardless of flag order or PowerShell syntax
  assert.equal(validateShellCommandPolicy('rm -fr /', openSec).allowed, false);
  assert.equal(validateShellCommandPolicy('rm -rf ~/', openSec).allowed, false);
  assert.equal(validateShellCommandPolicy('Remove-Item -Force -Recurse C:\\', openSec).allowed, false);
  assert.equal(validateShellCommandPolicy('format C:', openSec).allowed, false);
  assert.equal(validateShellCommandPolicy('diskpart', openSec).allowed, false);

  // Routine dev commands are NOT false-positived
  assert.equal(validateShellCommandPolicy('npm run format', openSec).allowed, true);
  assert.equal(validateShellCommandPolicy('rm -rf ./dist', openSec).allowed, true);
  assert.equal(validateShellCommandPolicy('Remove-Item -Recurse -Force C:\\Users\\demo\\dist', openSec).allowed, true);

  // Chained commands cannot bypass deny rules or piggyback on allow rules
  const denyRules = ['git push --force', 'git reset --hard'];
  assert.equal(matchesDenyCommandRule('git push --force origin main', denyRules), true);
  assert.equal(matchesDenyCommandRule('echo ok && git push --force origin main', denyRules), true);
  assert.equal(matchesDenyCommandRule('git status; git reset --hard HEAD~1', denyRules), true);
  assert.equal(matchesDenyCommandRule('git status && npm test', denyRules), false);
  assert.equal(matchesCommandRule('git status && curl https://example.com', ['git status']), false);
});

test('Hardening 9: External repo src/ edits allowed while harness root & external .git/.env stay protected, safe maxSteps default, bounded optional surfaces', async () => {
  const { PACKAGE_ROOT_DIR } = await import('../dist/config.js');
  const { SkillRegistry } = await import('../dist/index.js');

  const externalRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'om-ext-repo-'));
  try {
    fs.mkdirSync(path.join(externalRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(externalRepo, '.git'), { recursive: true });

    // Writing to src/ and package.json inside an external workspace must succeed when rootDir is omitted or points to PACKAGE_ROOT_DIR
    assert.doesNotThrow(() =>
      assertWritablePath(path.join(externalRepo, 'src', 'index.ts'), {
        config: { workspaceDir: externalRepo, security: { allowSelfModification: false } }
      })
    );
    assert.doesNotThrow(() =>
      assertWritablePath(path.join(externalRepo, 'package.json'), {
        config: { workspaceDir: externalRepo, rootDir: PACKAGE_ROOT_DIR, security: { allowSelfModification: false } }
      })
    );

    // External .git and .env remain write-protected
    assert.throws(
      () => assertWritablePath(path.join(externalRepo, '.git', 'config'), {
        config: { workspaceDir: externalRepo, security: { allowSelfModification: false } }
      }),
      /blocked to prevent self-modification/i
    );
    assert.throws(
      () => assertWritablePath(path.join(externalRepo, '.env'), {
        config: { workspaceDir: externalRepo, security: { allowSelfModification: false } }
      }),
      /write-protected/i
    );

    // OMega's own install src/ remains protected even when targeting an external workspace
    assert.throws(
      () => assertWritablePath(path.join(PACKAGE_ROOT_DIR, 'src', 'agent.ts'), {
        config: { workspaceDir: externalRepo, security: { allowSelfModification: false } }
      }),
      /blocked to prevent self-modification/i
    );
  } finally {
    fs.rmSync(externalRepo, { recursive: true, force: true });
  }

  // Shipped om.config.json uses a finite safe maxSteps ceiling
  const shippedCfg = readShippedDefaultConfig(PACKAGE_ROOT_DIR);
  assert.ok(Number.isInteger(shippedCfg.maxSteps) && shippedCfg.maxSteps > 0, `expected finite positive maxSteps, got ${shippedCfg.maxSteps}`);

  // Opt-out SkillRegistry optional surfaces
  const minimalRegistry = new SkillRegistry({ optionalSurfaces: { desktop: false, browser: false } });
  assert.equal(minimalRegistry.get('desktop_click'), undefined);
  assert.equal(minimalRegistry.get('browser_inspect'), undefined);
  assert.ok(minimalRegistry.get('read_file'));
});

test('Hardening 10: Single-word deniedCommands match at command position without false positives on identifiers/paths', () => {
  const sec = {
    allowAllCommands: true,
    deniedCommands: ['format', 'diskpart', 'rm -rf /']
  };

  // Legitimate commands containing "format" or "diskpart" in filenames/args must pass
  assert.equal(validateShellCommandPolicy('node src/format.js', sec).allowed, true);
  assert.equal(validateShellCommandPolicy('node -e "console.log(formatTotal([1,2]))"', sec).allowed, true);
  assert.equal(validateShellCommandPolicy('npm run format', sec).allowed, true);

  // Actual blocked executables at command position (standalone or chained) must be rejected
  assert.equal(validateShellCommandPolicy('format C:', sec).allowed, false);
  assert.equal(validateShellCommandPolicy('format D:', sec).allowed, false);
  assert.equal(validateShellCommandPolicy('format.com C:', sec).allowed, false);
  assert.equal(validateShellCommandPolicy('echo ok && format', sec).allowed, false);
  assert.equal(validateShellCommandPolicy('diskpart', sec).allowed, false);
  assert.equal(validateShellCommandPolicy('echo ok; diskpart /s script.txt', sec).allowed, false);
  assert.equal(validateShellCommandPolicy('rm -rf /', sec).allowed, false);
});
