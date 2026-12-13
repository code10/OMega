import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTempWorkspace, createScriptedProvider } from './helpers/testHarness.js';
import { startGateway } from '../dist/gateway/server.js';
import {
  validateProductionPreflight,
  formatPrometheusMetrics
} from '../dist/gateway/production.js';
import {
  verifyJwtAsymmetric,
  resolveClientIp,
  JwksKeyCache,
  FixedWindowRateLimiter
} from '../dist/gateway/auth.js';
import { sanitizeTenantId } from '../dist/gateway/tenantManager.js';
import {
  RedisRateLimitStore,
  RedisLockStore
} from '../dist/gateway/distributedState.js';
import {
  DirSecretProvider,
  VaultSecretProvider,
  CompositeSecretProvider
} from '../dist/utils/secretProvider.js';
import { formatLogLine } from '../dist/utils/logger.js';
import { OMAuditLedger } from '../dist/audit.js';

function signRsaJwt(payload, privateKey, headerExtra = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...headerExtra })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${header}.${body}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url');
  return `${signingInput}.${sig}`;
}

function signEcJwt(payload, privateKey, headerExtra = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', ...headerExtra })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signingInput = `${header}.${body}`;
  const sig = crypto
    .sign('SHA256', Buffer.from(signingInput, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    .toString('base64url');
  return `${signingInput}.${sig}`;
}

describe('Enterprise Production Readiness (Preflight, Probes, Shutdown, JWKS, Tenants, Metrics)', () => {
  it('1. Production preflight rejects insecure defaults and passes hardened config', () => {
    const bad = validateProductionPreflight({
      host: '0.0.0.0',
      isEphemeralToken: true,
      sandboxBackend: 'none',
      config: {
        maxSteps: 0,
        security: {
          allowAllCommands: true,
          allowExternalPaths: true,
          allowPrivateNetwork: true,
          sandbox: { mode: 'auto', strict: false }
        }
      }
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.length >= 6, `Expected >=6 preflight errors, got ${bad.errors.length}`);

    const good = validateProductionPreflight({
      host: '0.0.0.0',
      isEphemeralToken: false,
      sandboxBackend: 'bwrap',
      authConfig: { mode: 'multiuser', jwksUri: 'https://idp.example.com/.well-known/jwks.json' },
      config: {
        maxSteps: 20,
        routing: { budget: { maxDailyCostUsd: 25 } },
        security: {
          allowAllCommands: false,
          allowExternalPaths: false,
          allowPrivateNetwork: false,
          sandbox: { mode: 'os', strict: true }
        }
      }
    });
    assert.equal(good.ok, true, `Unexpected preflight errors: ${good.errors.join('; ')}`);
    assert.deepEqual(good.errors, []);
  });

  it('2. Structured JSON logger emits valid single-line JSON with top-level metadata', () => {
    const line = formatLogLine('info', 'Gateway', 'http_request', { requestId: 'req-123', status: 200 }, 'json');
    const parsed = JSON.parse(line);
    assert.equal(parsed.level, 'info');
    assert.equal(parsed.scope, 'Gateway');
    assert.equal(parsed.msg, 'http_request');
    assert.equal(parsed.requestId, 'req-123');
    assert.equal(parsed.status, 200);
    assert.ok(typeof parsed.ts === 'string' && parsed.ts.length > 0);
  });

  it('3. Audit ledger supports mirrorToStdout without breaking hash chain', () => {
    const { dir, cleanup } = createTempWorkspace('om-audit-stdout-');
    const chunks = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    try {
      const ledger = new OMAuditLedger(dir, { ownerId: 'alice', mirrorToStdout: true });
      ledger.append('security_event', { action: 'login_ok' });
      assert.equal(chunks.length, 1);
      const emitted = JSON.parse(chunks[0]);
      assert.equal(emitted._stream, 'omega_audit');
      assert.equal(emitted.ownerId, 'alice');
      assert.equal(ledger.verifyChain().valid, true);
    } finally {
      process.stdout.write = origWrite;
      cleanup();
    }
  });

  it('4. Verifies RS256 and ES256 JWTs against JWKS with iss/aud/exp and group roles', () => {
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const rsaJwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'rsa-1', alg: 'RS256', use: 'sig' };
    const ecJwk = { ...ec.publicKey.export({ format: 'jwk' }), kid: 'ec-1', alg: 'ES256', use: 'sig' };
    const jwks = { keys: [rsaJwk, ecJwk] };
    const now = Math.floor(Date.now() / 1000);

    const rsaToken = signRsaJwt(
      { sub: 'alice@corp.io', groups: ['omega-admin'], iss: 'https://idp.corp.io', aud: 'omega-gw', exp: now + 300 },
      rsa.privateKey,
      { kid: 'rsa-1' }
    );
    const alice = verifyJwtAsymmetric(rsaToken, jwks, { issuer: 'https://idp.corp.io', audience: 'omega-gw' });
    assert.deepEqual(alice, { id: 'alice@corp.io', role: 'admin' });

    const ecToken = signEcJwt(
      { sub: 'bob@corp.io', role: 'operator', iss: 'https://idp.corp.io', aud: ['omega-gw'], exp: now + 300 },
      ec.privateKey,
      { kid: 'ec-1' }
    );
    const bob = verifyJwtAsymmetric(ecToken, jwks, { issuer: 'https://idp.corp.io', audience: 'omega-gw' });
    assert.deepEqual(bob, { id: 'bob@corp.io', role: 'operator' });

    // Wrong audience must fail
    assert.equal(verifyJwtAsymmetric(rsaToken, jwks, { issuer: 'https://idp.corp.io', audience: 'other-app' }), null);

    // Expired token must fail
    const expiredToken = signRsaJwt({ sub: 'alice@corp.io', role: 'admin', exp: now - 10 }, rsa.privateKey, { kid: 'rsa-1' });
    assert.equal(verifyJwtAsymmetric(expiredToken, jwks), null);
  });

  it('5. Proxy-aware IP resolution and tenant slug sanitization', () => {
    const fakeReq = {
      headers: { 'x-forwarded-for': '203.0.113.42, 10.0.0.1' },
      socket: { remoteAddress: '10.0.0.1' }
    };
    assert.equal(resolveClientIp(fakeReq, false), '10.0.0.1');
    assert.equal(resolveClientIp(fakeReq, true), '203.0.113.42');

    const safeA = sanitizeTenantId('../../etc/passwd');
    const safeB = sanitizeTenantId('alice@corp.io');
    assert.ok(!safeA.includes('..') && !safeA.includes('/'));
    assert.notEqual(safeA, safeB);
  });

  it('6. Gateway serves /healthz, /readyz, /metrics, X-Request-Id, JWKS auth, per-tenant isolation & graceful shutdown', async () => {
    const { dir, cleanup } = createTempWorkspace('om-prod-gw-');
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaJwk = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

    // Spin up tiny local JWKS server to verify remote OIDC JWKS fetching end-to-end
    const jwksServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ keys: [rsaJwk] }));
    });
    await new Promise((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const jwksPort = jwksServer.address().port;

    const provider = createScriptedProvider([
      () => ({ content: 'ok', toolCalls: [], usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 } })
    ]);

    const gw = await startGateway({
      port: 0,
      host: '127.0.0.1',
      provider: 'mock',
      providerInstance: provider,
      workspaceDir: dir,
      memoryDir: path.join(dir, '.mem'),
      publicMetrics: true,
      trustProxy: true,
      rateLimitPerMinute: 2,
      registerSignalHandlers: false,
      auth: {
        mode: 'multiuser',
        jwksUri: `http://127.0.0.1:${jwksPort}/.well-known/jwks.json`,
        jwtIssuer: 'https://corp.idp',
        jwtAudience: 'omega'
      }
    });

    try {
      // Unauthenticated /healthz & /readyz with X-Request-Id propagation
      const healthRes = await fetch(`${gw.url}/healthz`, { headers: { 'X-Request-Id': 'trace-abc-1' } });
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get('x-request-id'), 'trace-abc-1');
      const healthJson = await healthRes.json();
      assert.equal(healthJson.status, 'ok');

      const readyRes = await fetch(`${gw.url}/readyz`);
      assert.equal(readyRes.status, 200);
      const readyJson = await readyRes.json();
      assert.equal(readyJson.status, 'ready');

      // JWKS-authenticated requests for two distinct tenants behind the same proxy IP
      const now = Math.floor(Date.now() / 1000);
      const tokenAlice = signRsaJwt(
        { sub: 'alice@corp.io', role: 'viewer', iss: 'https://corp.idp', aud: 'omega', exp: now + 300 },
        rsa.privateKey,
        { kid: 'k1' }
      );
      const tokenBob = signRsaJwt(
        { sub: 'bob@corp.io', role: 'viewer', iss: 'https://corp.idp', aud: 'omega', exp: now + 300 },
        rsa.privateKey,
        { kid: 'k1' }
      );

      // Exhaust Alice's 2 req/min rate limit
      const sAlice1 = await fetch(`${gw.url}/api/status`, {
        headers: { Authorization: `Bearer ${tokenAlice}`, 'X-Forwarded-For': '198.51.100.10' }
      });
      assert.equal(sAlice1.status, 200);
      const aliceStatus = await sAlice1.json();

      const sAlice2 = await fetch(`${gw.url}/api/status`, {
        headers: { Authorization: `Bearer ${tokenAlice}`, 'X-Forwarded-For': '198.51.100.10' }
      });
      assert.equal(sAlice2.status, 200);

      const sAlice3 = await fetch(`${gw.url}/api/status`, {
        headers: { Authorization: `Bearer ${tokenAlice}`, 'X-Forwarded-For': '198.51.100.10' }
      });
      assert.equal(sAlice3.status, 429, 'Alice should be rate limited on 3rd request');

      // Bob from the SAME proxy IP must NOT be rate limited because rate limiting is keyed per user
      const sBob1 = await fetch(`${gw.url}/api/status`, {
        headers: { Authorization: `Bearer ${tokenBob}`, 'X-Forwarded-For': '198.51.100.10' }
      });
      assert.equal(sBob1.status, 200);
      const bobStatus = await sBob1.json();

      // Verify strict per-tenant directory isolation
      assert.notEqual(aliceStatus.memoryDir, bobStatus.memoryDir);
      assert.notEqual(aliceStatus.workspaceDir, bobStatus.workspaceDir);
      assert.ok(aliceStatus.memoryDir.includes('tenants'));
      assert.ok(bobStatus.memoryDir.includes('tenants'));

      // Verify Prometheus /metrics exposition format
      const metricsRes = await fetch(`${gw.url}/metrics`);
      assert.equal(metricsRes.status, 200);
      const metricsText = await metricsRes.text();
      assert.ok(metricsText.includes('omega_up 1'));
      assert.ok(metricsText.includes('omega_active_tenants 2'));
      assert.ok(metricsText.includes('omega_http_requests_total'));

      // Verify JwksKeyCache returns cached keys
      const cache = new JwksKeyCache(`http://127.0.0.1:${jwksPort}/.well-known/jwks.json`);
      const doc = await cache.getKeys();
      assert.equal(doc?.keys?.length, 1);

      // Verify Prometheus helper directly
      const prom = formatPrometheusMetrics({
        uptimeSec: 42,
        shuttingDown: false,
        activeSessions: 3,
        activeTenants: 2,
        sseClients: 1,
        httpRequests: new Map([['GET:200', 10]]),
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, calls: 4 },
        costUsdTotal: 0.0125
      });
      assert.ok(prom.includes('omega_cost_usd_total 0.0125'));

      // Graceful shutdown drains cleanly
      await gw.shutdown('test', 2000);
    } finally {
      await gw.shutdown('cleanup', 1000).catch(() => {});
      await new Promise((resolve) => jwksServer.close(resolve));
      cleanup();
    }
  });

  it('7. Distributed Redis RESP2 client supports multi-node rate limiting and session locks over TCP', async () => {
    // Minimal in-process RESP2 TCP mock server supporting INCR, PEXPIRE, SET NX PX, GET, DEL
    const kv = new Map();
    const counters = new Map();
    const redisServer = net.createServer((socket) => {
      let buf = '';
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        while (buf.startsWith('*')) {
          const lines = buf.split('\r\n');
          const argc = parseInt(lines[0].slice(1), 10);
          if (!Number.isFinite(argc) || lines.length < 1 + argc * 2 + 1) break;
          const args = [];
          let idx = 1;
          for (let i = 0; i < argc; i++) {
            args.push(lines[idx + 1]);
            idx += 2;
          }
          const consumed = lines.slice(0, idx).join('\r\n') + '\r\n';
          buf = buf.slice(consumed.length);

          const cmd = String(args[0] || '').toUpperCase();
          if (cmd === 'INCR') {
            const next = (counters.get(args[1]) || 0) + 1;
            counters.set(args[1], next);
            socket.write(`:${next}\r\n`);
          } else if (cmd === 'PEXPIRE') {
            socket.write(':1\r\n');
          } else if (cmd === 'SET') {
            const key = args[1];
            const val = args[2];
            const hasNx = args.map((a) => a.toUpperCase()).includes('NX');
            if (hasNx && kv.has(key)) {
              socket.write('$-1\r\n');
            } else {
              kv.set(key, val);
              socket.write('+OK\r\n');
            }
          } else if (cmd === 'GET') {
            if (!kv.has(args[1])) {
              socket.write('$-1\r\n');
            } else {
              const v = kv.get(args[1]);
              socket.write(`$${Buffer.byteLength(v, 'utf8')}\r\n${v}\r\n`);
            }
          } else if (cmd === 'DEL') {
            const deleted = kv.delete(args[1]) ? 1 : 0;
            socket.write(`:${deleted}\r\n`);
          } else {
            socket.write('+OK\r\n');
          }
        }
      });
    });

    await new Promise((resolve) => redisServer.listen(0, '127.0.0.1', resolve));
    const redisPort = redisServer.address().port;
    const redisUrl = `redis://127.0.0.1:${redisPort}`;

    try {
      // Two independent gateway rate limiters sharing the same Redis store
      const storeA = new RedisRateLimitStore(redisUrl);
      const storeB = new RedisRateLimitStore(redisUrl);
      const limiterA = new FixedWindowRateLimiter(2, 60_000, storeA);
      const limiterB = new FixedWindowRateLimiter(2, 60_000, storeB);

      assert.equal((await limiterA.checkAsync('user:shared')).allowed, true);
      assert.equal((await limiterB.checkAsync('user:shared')).allowed, true);
      assert.equal((await limiterA.checkAsync('user:shared')).allowed, false);

      // Distributed lock mutual exclusion across replicas
      const lockA = new RedisLockStore(redisUrl);
      const lockB = new RedisLockStore(redisUrl);
      const tokA = await lockA.acquire('session:s1', 5000);
      assert.ok(tokA);
      assert.equal(await lockB.acquire('session:s1', 5000), null);
      assert.equal(await lockB.release('session:s1', 'wrong-token'), false);
      assert.equal(await lockA.release('session:s1', tokA), true);
      assert.ok(await lockB.acquire('session:s1', 5000));
    } finally {
      await new Promise((resolve) => redisServer.close(resolve));
    }
  });

  it('8. SecretProvider supports Vault KV v2, mounted K8s dirs, and admin-only hot reload endpoint', async () => {
    const { dir, cleanup } = createTempWorkspace('om-secrets-');
    const secretsDir = path.join(dir, 'run-secrets');
    fs.mkdirSync(secretsDir, { recursive: true });
    fs.writeFileSync(path.join(secretsDir, 'OPENAI_API_KEY'), 'sk-from-dir-v1\n', 'utf8');

    let vaultVersion = 1;
    const vaultServer = http.createServer((req, res) => {
      if (req.headers['x-vault-token'] !== 'vault-tok-123') {
        res.writeHead(403);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: {
            data: {
              ANTHROPIC_API_KEY: `sk-ant-vault-v${vaultVersion}`
            }
          }
        })
      );
    });
    await new Promise((resolve) => vaultServer.listen(0, '127.0.0.1', resolve));
    const vaultPort = vaultServer.address().port;

    const prevOpenAI = process.env.OPENAI_API_KEY;
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;

    const secretProvider = new CompositeSecretProvider([
      new VaultSecretProvider({
        address: `http://127.0.0.1:${vaultPort}`,
        token: 'vault-tok-123',
        secretPath: 'secret/data/omega'
      }),
      new DirSecretProvider(secretsDir)
    ]);

    const provider = createScriptedProvider([
      () => ({ content: 'ok', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
    ]);

    const gw = await startGateway({
      port: 0,
      host: '127.0.0.1',
      provider: 'mock',
      providerInstance: provider,
      workspaceDir: dir,
      memoryDir: path.join(dir, '.mem'),
      registerSignalHandlers: false,
      secretProvider,
      auth: {
        mode: 'multiuser',
        users: [
          { id: 'admin1', role: 'admin', token: 'tok-admin' },
          { id: 'viewer1', role: 'viewer', token: 'tok-viewer' }
        ]
      }
    });

    try {
      // Startup reload populated both keys
      assert.equal(process.env.OPENAI_API_KEY, 'sk-from-dir-v1');
      assert.equal(process.env.ANTHROPIC_API_KEY, 'sk-ant-vault-v1');

      // Viewer must be rejected (403)
      const denyRes = await fetch(`${gw.url}/api/admin/secrets/reload`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-viewer' }
      });
      assert.equal(denyRes.status, 403);

      // Rotate both secrets without restarting gateway
      vaultVersion = 2;
      fs.writeFileSync(path.join(secretsDir, 'OPENAI_API_KEY'), 'sk-from-dir-v2\n', 'utf8');

      const reloadRes = await fetch(`${gw.url}/api/admin/secrets/reload`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-admin' }
      });
      assert.equal(reloadRes.status, 200);
      const reloadJson = await reloadRes.json();
      assert.equal(reloadJson.success, true);
      assert.ok(reloadJson.updated.includes('OPENAI_API_KEY'));
      assert.ok(reloadJson.updated.includes('ANTHROPIC_API_KEY'));
      assert.equal(process.env.OPENAI_API_KEY, 'sk-from-dir-v2');
      assert.equal(process.env.ANTHROPIC_API_KEY, 'sk-ant-vault-v2');
    } finally {
      if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAI;
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      await gw.shutdown('cleanup', 1000).catch(() => {});
      await new Promise((resolve) => vaultServer.close(resolve));
      cleanup();
    }
  });

  it('9. Native TLS/HSTS support serves HTTPS when cert/key are provided and sets HSTS behind TLS proxies', async () => {
    const { dir, cleanup } = createTempWorkspace('om-tls-');
    const provider = createScriptedProvider([
      () => ({ content: 'ok', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
    ]);

    // 9a. HSTS header emitted when trustProxy=true and X-Forwarded-Proto: https
    const httpGw = await startGateway({
      port: 0,
      host: '127.0.0.1',
      provider: 'mock',
      providerInstance: provider,
      workspaceDir: dir,
      memoryDir: path.join(dir, '.mem-http'),
      trustProxy: true,
      registerSignalHandlers: false
    });
    try {
      const res = await fetch(`${httpGw.url}/healthz`, {
        headers: { 'X-Forwarded-Proto': 'https' }
      });
      assert.equal(res.status, 200);
      assert.ok((res.headers.get('strict-transport-security') || '').includes('max-age=31536000'));
    } finally {
      await httpGw.shutdown('cleanup', 1000).catch(() => {});
    }

    // 9b. Real native HTTPS server handshake if openssl is available in the environment
    const keyPath = path.join(dir, 'server.key');
    const certPath = path.join(dir, 'server.crt');
    let hasOpenssl = false;
    try {
      execFileSync(
        'openssl',
        [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
          '-keyout', keyPath, '-out', certPath,
          '-days', '1', '-subj', '/CN=127.0.0.1'
        ],
        { stdio: 'ignore', timeout: 5000 }
      );
      hasOpenssl = fs.existsSync(keyPath) && fs.existsSync(certPath);
    } catch {
      hasOpenssl = false;
    }

    if (hasOpenssl) {
      const httpsGw = await startGateway({
        port: 0,
        host: '127.0.0.1',
        provider: 'mock',
        providerInstance: provider,
        workspaceDir: dir,
        memoryDir: path.join(dir, '.mem-https'),
        registerSignalHandlers: false,
        tls: { key: keyPath, cert: certPath }
      });
      try {
        assert.ok(httpsGw.url.startsWith('https://'));
        const { status, hsts, body } = await new Promise((resolve, reject) => {
          const req = https.get(
            `${httpsGw.url}/healthz`,
            { rejectUnauthorized: false },
            (res) => {
              let data = '';
              res.on('data', (c) => (data += c));
              res.on('end', () =>
                resolve({
                  status: res.statusCode,
                  hsts: res.headers['strict-transport-security'],
                  body: JSON.parse(data)
                })
              );
            }
          );
          req.on('error', reject);
        });
        assert.equal(status, 200);
        assert.equal(body.status, 'ok');
        assert.ok(String(hsts || '').includes('max-age=31536000'));
      } finally {
        await httpsGw.shutdown('cleanup', 1000).catch(() => {});
      }
    }

    cleanup();
  });
});
