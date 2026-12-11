import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startGateway } from '../dist/gateway/server.js';
import { hashToken, signJwtHs256 } from '../dist/gateway/auth.js';
import { TenantManager } from '../dist/gateway/tenantManager.js';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'om-multiuser-auth-'));

test('Multi-User Auth, RBAC, and Per-Tenant Storage Isolation', async (t) => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const jwtSecret = 'test-multiuser-jwt-secret-12345';
  const aliceToken = 'tok-alice-operator';
  const viewerToken = 'tok-viewer-only';
  const adminJwt = signJwtHs256({ sub: 'charlie', role: 'admin' }, jwtSecret);

  const gw = await startGateway({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: TMP_DIR,
    memoryDir: path.join(TMP_DIR, '.mem'),
    provider: 'mock',
    model: 'mock-turbo',
    auth: {
      mode: 'multiuser',
      jwtSecret,
      users: [
        { id: 'alice', role: 'operator', tokenHash: hashToken(aliceToken) },
        { id: 'bob_viewer', role: 'viewer', token: viewerToken }
      ]
    }
  });

  try {
    const baseUrl = gw.url;

    await t.test('1. Does not inject shared ephemeral token into index.html in multiuser mode', async () => {
      const res = await fetch(`${baseUrl}/`);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(!html.includes('name="om-gateway-token"'), 'multiuser index.html must not embed a shared token');
    });

    await t.test('2. Rejects unauthenticated / invalid tokens with 401', async () => {
      const noAuth = await fetch(`${baseUrl}/api/status`);
      assert.equal(noAuth.status, 401);

      const badAuth = await fetch(`${baseUrl}/api/status`, {
        headers: { Authorization: 'Bearer wrong-token' }
      });
      assert.equal(badAuth.status, 401);
    });

    await t.test('3. Enforces RBAC (viewer < operator < admin)', async () => {
      // Viewer can GET /api/status
      const vStatus = await fetch(`${baseUrl}/api/status`, {
        headers: { Authorization: `Bearer ${viewerToken}` }
      });
      assert.equal(vStatus.status, 200);

      // Viewer cannot POST /api/chat (requires operator)
      const vChat = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi' })
      });
      assert.equal(vChat.status, 403);

      // Operator (alice) can POST /api/chat
      const opChat = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'Say ok' })
      });
      assert.equal(opChat.status, 200);

      // Operator cannot POST /api/system-prompt (requires admin)
      const opAdmin = await fetch(`${baseUrl}/api/system-prompt`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ temperature: 0.2 })
      });
      assert.equal(opAdmin.status, 403);

      // Admin JWT can POST /api/system-prompt
      const admRes = await fetch(`${baseUrl}/api/system-prompt`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ temperature: 0.2 })
      });
      assert.equal(admRes.status, 200);
    });

    await t.test('4. Isolates memoryDir and workspaceDir per tenant', async () => {
      const aliceStatus = await (
        await fetch(`${baseUrl}/api/status`, { headers: { Authorization: `Bearer ${aliceToken}` } })
      ).json();
      const charlieStatus = await (
        await fetch(`${baseUrl}/api/status`, { headers: { Authorization: `Bearer ${adminJwt}` } })
      ).json();

      assert.ok(aliceStatus.memoryDir.includes(`${path.sep}tenants${path.sep}alice${path.sep}memory`));
      assert.ok(charlieStatus.memoryDir.includes(`${path.sep}tenants${path.sep}charlie${path.sep}memory`));
      assert.notEqual(aliceStatus.workspaceDir, charlieStatus.workspaceDir);
    });

    await t.test('5. TenantManager evicts idle tenant instances after TTL', async () => {
      const tm = new TenantManager({
        baseConfig: { provider: 'mock', model: 'mock-turbo', workspaceDir: TMP_DIR },
        tenantsRoot: path.join(TMP_DIR, 'evict_tenants'),
        idleTtlMs: 1000
      });
      try {
        const ctx = await tm.getTenant('idle_user');
        assert.equal(tm.tenants.size, 1);
        ctx.lastAccessAt = Date.now() - 5000;
        const evicted = await tm.evictIdle();
        assert.deepEqual(evicted, ['idle_user']);
        assert.equal(tm.tenants.size, 0);
      } finally {
        await tm.closeAll();
      }
    });

    await t.test('6. TenantManager.evictIdle skips tenants with active runs or schedules', async () => {
      const tm = new TenantManager({
        baseConfig: { provider: 'mock', model: 'mock-turbo', workspaceDir: TMP_DIR },
        tenantsRoot: path.join(TMP_DIR, 'active_evict_tenants'),
        idleTtlMs: 1000
      });
      try {
        const runningCtx = await tm.getTenant('busy_runner');
        const scheduledCtx = await tm.getTenant('scheduled_user');
        runningCtx.lastAccessAt = Date.now() - 5000;
        scheduledCtx.lastAccessAt = Date.now() - 5000;

        // Simulate an in-flight session turn on runningCtx
        runningCtx.sessionManager.locks.set('session_1', Promise.resolve());
        // Register an active scheduled trigger on scheduledCtx
        scheduledCtx.agent.runtime.scheduler.register({
          id: 'nightly_job',
          kind: 'interval',
          intervalMs: 60_000,
          handler: async () => {}
        });

        const firstSweep = await tm.evictIdle();
        assert.deepEqual(firstSweep, []);
        assert.equal(tm.tenants.size, 2);

        // Once work clears, both become eligible for eviction
        runningCtx.sessionManager.locks.clear();
        scheduledCtx.agent.runtime.scheduler.unregister('nightly_job');

        const secondSweep = await tm.evictIdle();
        assert.deepEqual(secondSweep.sort(), ['busy_runner', 'scheduled_user']);
        assert.equal(tm.tenants.size, 0);
      } finally {
        await tm.closeAll();
      }
    });

    await t.test('7. Closing one tenant runtime does not kill another tenant terminal or LSP client', async () => {
      const tm = new TenantManager({
        baseConfig: {
          provider: 'mock',
          model: 'mock-turbo',
          workspaceDir: TMP_DIR,
          security: { requireConfirmationForShell: false, allowAllCommands: true }
        },
        tenantsRoot: path.join(TMP_DIR, 'isolated_resources_tenants'),
        idleTtlMs: 1000
      });
      try {
        const ctxA = await tm.getTenant('tenant_a');
        const ctxB = await tm.getTenant('tenant_b');

        assert.notEqual(ctxA.agent.runtime.terminalManager, ctxB.agent.runtime.terminalManager);
        assert.notEqual(ctxA.agent.runtime.lspManager, ctxB.agent.runtime.lspManager);

        // Start a terminal session on tenant A via the terminal_start skill
        const termA = await ctxA.agent.skills.execute(
          'terminal_start',
          { label: 'tenant-a-shell' },
          { agent: ctxA.agent, config: ctxA.agent.config }
        );
        assert.equal(termA.success, true);

        // Seed an LSP client entry on each runtime
        let disposedA = false;
        let disposedB = false;
        ctxA.agent.runtime.lspManager.clients.set('ts:a', { dispose: () => { disposedA = true; } });
        ctxB.agent.runtime.lspManager.clients.set('ts:b', { dispose: () => { disposedB = true; } });

        // Evict tenant B — tenant A's terminal and LSP client must survive
        ctxB.lastAccessAt = Date.now() - 5000;
        const evicted = await tm.evictIdle();
        assert.deepEqual(evicted, ['tenant_b']);
        assert.equal(disposedB, true);
        assert.equal(disposedA, false);
        assert.equal(ctxA.agent.runtime.lspManager.clients.size, 1);

        const listA = await ctxA.agent.skills.execute(
          'terminal_list',
          {},
          { agent: ctxA.agent, config: ctxA.agent.config }
        );
        assert.equal(listA.success, true);
        assert.equal(listA.sessions.some((s) => s.sessionId === termA.sessionId && s.alive === true), true);
      } finally {
        await tm.closeAll();
      }
    });
  } finally {
    gw.server.close();
    try {
      fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch (_) {
      // ignore Windows handle release delay
    }
  }
});
