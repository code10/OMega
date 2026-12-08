import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../dist/utils/redact.js';
import { matchesDenyCommandRule } from '../dist/gateway/approvals.js';
import { buildSandboxedCommand } from '../dist/skills/sandbox.js';
import { renderSystemdUnit } from '../dist/service.js';
import { readResponseTextBounded } from '../dist/skills/web.js';
import { signJwtHs256, verifyJwtHs256, FixedWindowRateLimiter } from '../dist/gateway/auth.js';

describe('OMega Security Hardening Audit Fixes', () => {
  it('1. redactSecrets masks GitHub, AWS, Slack, HF, PEM, URL credentials, JWTs, and pattern-matched env vars', () => {
    const prevCustom = process.env.CUSTOM_MY_SECRET_TOKEN;
    process.env.CUSTOM_MY_SECRET_TOKEN = 'super_secret_env_val_9988';
    try {
      const sample = [
        'env=super_secret_env_val_9988',
        'gh=ghp_1234567890abcdefghijklmnop',
        'aws=AKIAIOSFODNN7EXAMPLE',
        'slack=xoxb-1234567890-abcdefghijk',
        'hf=hf_abcdefghijklmnopqrstuvwxyz1234',
        'db=postgres://admin:topsecret@db.internal:5432/prod',
        'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.signature1234567890',
        '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'
      ].join('\n');

      const out = redactSecrets(sample);
      assert.ok(!out.includes('super_secret_env_val_9988'));
      assert.ok(!out.includes('ghp_1234567890'));
      assert.ok(!out.includes('AKIAIOSFODNN7EXAMPLE'));
      assert.ok(!out.includes('xoxb-1234567890'));
      assert.ok(!out.includes('hf_abcdefghij'));
      assert.ok(!out.includes('admin:topsecret@'));
      assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'));
      assert.ok(!out.includes('MIIEowIBAAKCAQEA'));
      assert.ok(out.includes('[REDACTED:CUSTOM_MY_SECRET_TOKEN]'));
    } finally {
      if (prevCustom === undefined) delete process.env.CUSTOM_MY_SECRET_TOKEN;
      else process.env.CUSTOM_MY_SECRET_TOKEN = prevCustom;
    }
  });

  it('2. matchesDenyCommandRule blocks trailing-slash path prefixes like rm -rf /home and rm -rf /*', () => {
    assert.equal(matchesDenyCommandRule('rm -rf /home/user', ['rm -rf /']), true);
    assert.equal(matchesDenyCommandRule('rm -rf /*', ['rm -rf /']), true);
    assert.equal(matchesDenyCommandRule('echo ok && rm -rf /var/lib', ['rm -rf /']), true);
    assert.equal(matchesDenyCommandRule('git status', ['rm -rf /']), false);
  });

  it('3. Sandbox profiles harden bwrap /etc binds, macOS read jail, Docker flags, and systemd unit', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-sb-hard-'));
    try {
      const bwrapSpec = buildSandboxedCommand('echo', ['hi'], tmp, { mode: 'os' }, {
        platform: 'linux',
        probe: (c) => c === 'bwrap'
      });
      assert.equal(bwrapSpec.backend, 'bwrap');
      assert.ok(bwrapSpec.args.includes('/etc/resolv.conf'));
      // Should NOT bind entire /etc
      const etcBindIdx = bwrapSpec.args.findIndex((a, i) => a === '/etc' && bwrapSpec.args[i - 1] === '--ro-bind-try');
      assert.equal(etcBindIdx, -1);

      const macSpec = buildSandboxedCommand('echo', ['hi'], tmp, { mode: 'os' }, {
        platform: 'darwin',
        probe: (c) => c.includes('sandbox-exec')
      });
      assert.equal(macSpec.backend, 'sandbox-exec');
      const sbProfile = fs.readFileSync(macSpec.args[1], 'utf8');
      assert.ok(sbProfile.includes('(deny file-read*'));
      assert.ok(sbProfile.includes('.ssh'));
      assert.ok(sbProfile.includes('.aws'));
      macSpec.cleanup();

      const dockerSpec = buildSandboxedCommand('echo', ['hi'], tmp, { mode: 'container' }, {
        platform: 'linux',
        probe: (c) => c === 'docker'
      });
      assert.equal(dockerSpec.backend, 'docker');
      assert.ok(dockerSpec.args.includes('--cap-drop=ALL'));
      assert.ok(dockerSpec.args.includes('--security-opt=no-new-privileges'));
      assert.ok(dockerSpec.args.includes('--pids-limit=256'));

      const unit = renderSystemdUnit({
        serviceName: 'omega-gateway',
        nodePath: '/usr/bin/node',
        cliPath: '/opt/omega/bin/om.js',
        mode: 'gateway',
        workspaceDir: '/home/user/proj',
        memoryDir: '/home/user/proj/memory'
      });
      assert.match(unit, /NoNewPrivileges=yes/);
      assert.match(unit, /ProtectSystem=strict/);
      assert.match(unit, /MemoryMax=2G/);
      assert.match(unit, /ReadWritePaths=\/home\/user\/proj \/home\/user\/proj\/memory/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. readResponseTextBounded rejects oversized responses, JWT defaults iat/exp & checks nbf, and rate limiter enforces caps', async () => {
    const bigRes = new Response('x'.repeat(2048), { status: 200 });
    await assert.rejects(() => readResponseTextBounded(bigRes, 512), /exceed/i);

    const okRes = new Response('hello world', { status: 200 });
    assert.equal(await readResponseTextBounded(okRes, 512), 'hello world');

    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const tok = signJwtHs256({ sub: 'alice', role: 'admin' }, secret);
    const decoded = verifyJwtHs256(tok, secret);
    assert.deepEqual(decoded, { id: 'alice', role: 'admin' });

    const futureTok = signJwtHs256({ sub: 'bob', role: 'operator', nbf: Math.floor(Date.now() / 1000) + 3600 }, secret);
    assert.equal(verifyJwtHs256(futureTok, secret), null);

    const limiter = new FixedWindowRateLimiter(2, 60_000);
    assert.equal(limiter.check('127.0.0.1', 1000).allowed, true);
    assert.equal(limiter.check('127.0.0.1', 1001).allowed, true);
    const blocked = limiter.check('127.0.0.1', 1002);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSec >= 1);
  });
});
