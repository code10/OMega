import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VectorStore } from '../dist/vectorStore.js';
import { isSqliteVectorAvailable } from '../dist/vectorStore/sqliteBackend.js';
import { RouterStateDb } from '../dist/storage/stateDb.js';
import { ProviderHealthTracker } from '../dist/providers/router/healthTracker.js';
import { needsFirstRunOnboarding } from '../dist/cli/onboarding.js';
import { handleConfigRoutes } from '../dist/gateway/routes/config.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockReqRes(method, pathname, bodyObj) {
  let statusCode = 200;
  let responseBody = '';
  const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
  const req = {
    method,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      if (bodyStr) yield Buffer.from(bodyStr, 'utf8');
    },
    on(ev, cb) {
      if (ev === 'data' && bodyStr) cb(Buffer.from(bodyStr, 'utf8'));
      if (ev === 'end') cb();
      return this;
    }
  };
  const res = {
    writeHead(code) { statusCode = code; },
    end(chunk) { if (chunk) responseBody += String(chunk); },
    getStatus: () => statusCode,
    getJson: () => (responseBody ? JSON.parse(responseBody) : null)
  };
  return { req, res, url: new URL(`http://127.0.0.1:3000${pathname}`) };
}

describe('Remaining Gap Closures (Routing/Context Controls, Auto-Onboarding, SQLite VectorStore & EWMA)', () => {
  it('1. GET/POST /api/routing exposes & updates strategy, sessionStickiness, outputStyle, toolCompression', async () => {
    const mockAgent = {
      config: {
        provider: 'mock',
        model: 'mock-1',
        rootDir: os.tmpdir(),
        outputStyle: 'default',
        toolCompression: { enabled: true },
        routing: { enabled: true, strategy: 'priority', sessionStickiness: false, maxRetries: 1 }
      },
      router: {
        routingConfig: { enabled: true, strategy: 'priority', sessionStickiness: false, maxRetries: 1 },
        getStats: () => ({})
      },
      _getTarget: () => 'mock/mock-1'
    };

    // POST valid update
    const post = makeMockReqRes('POST', '/api/routing', {
      strategy: 'cost-optimized',
      sessionStickiness: true,
      outputStyle: 'terse',
      toolCompression: false
    });
    const handled = await handleConfigRoutes({
      req: post.req,
      res: post.res,
      pathname: '/api/routing',
      url: post.url,
      agent: mockAgent,
      sessionManager: {},
      persistConfig: false
    });
    assert.equal(handled, true);
    assert.equal(post.res.getStatus(), 200);
    const data = post.res.getJson();
    assert.equal(data.strategy, 'cost_optimized');
    assert.equal(data.sessionStickiness, true);
    assert.equal(data.outputStyle, 'terse');
    assert.equal(data.toolCompression, false);
    assert.equal(mockAgent.router.routingConfig.strategy, 'cost_optimized');

    // POST invalid strategy -> 400
    const bad = makeMockReqRes('POST', '/api/routing', { strategy: 'bogus_mode' });
    await handleConfigRoutes({
      req: bad.req,
      res: bad.res,
      pathname: '/api/routing',
      url: bad.url,
      agent: mockAgent,
      sessionManager: {},
      persistConfig: false
    });
    assert.equal(bad.res.getStatus(), 400);
  });

  it('2. needsFirstRunOnboarding skips cleanly when non-TTY, CI, or explicit flag is set', () => {
    const missingCfg = path.join(os.tmpdir(), `om-nonexistent-${Date.now()}.json`);
    assert.equal(needsFirstRunOnboarding({ globalConfigPath: missingCfg, isTTY: false }), false);
    assert.equal(needsFirstRunOnboarding({ globalConfigPath: missingCfg, hasExplicitProviderFlag: true, isTTY: true }), false);

    const prevSkip = process.env.OMEGA_SKIP_ONBOARDING;
    try {
      process.env.OMEGA_SKIP_ONBOARDING = '1';
      assert.equal(needsFirstRunOnboarding({ globalConfigPath: missingCfg, isTTY: true }), false);
    } finally {
      if (prevSkip === undefined) delete process.env.OMEGA_SKIP_ONBOARDING;
      else process.env.OMEGA_SKIP_ONBOARDING = prevSkip;
    }
  });

  it('3. VectorStore SQLite backend persists Float32 BLOBs across restarts & auto-migrates legacy vectors.json', { skip: !isSqliteVectorAvailable() }, () => {
    const tmp = makeTempDir('om-vec-sqlite-');
    try {
      // Seed a legacy vectors.json first
      const legacyPath = path.join(tmp, 'vectors.json');
      const legacyStore = new VectorStore(legacyPath, { storageBackend: 'json' });
      legacyStore.upsertDocument({ text: 'OMega SQLite vector migration check', source: 'MEMORY.md', vector: [0.25, 0.5, 0.75, 1.0] }, 'sync');
      assert.equal(fs.existsSync(legacyPath), true);

      // Open SQLite VectorStore pointing at sibling vectors.sqlite -> should auto-migrate
      const sqlitePath = path.join(tmp, 'vectors.sqlite');
      const store1 = new VectorStore(sqlitePath);
      assert.equal(store1.storageBackend, 'sqlite');
      store1._ensureLoaded();
      assert.equal(store1.documents.length, 1);
      assert.equal(store1.documents[0].text, 'OMega SQLite vector migration check');
      assert.equal(fs.existsSync(sqlitePath), true);

      // Add a second doc and reload in a fresh instance
      store1.upsertDocument({ text: 'Fast Float32Array BLOB storage in SQLite', source: 'daily/2026-12-10.md', vector: [0.1, 0.2, 0.3, 0.4] }, 'sync');
      const store2 = new VectorStore(sqlitePath);
      const hits = store2.search('Float32Array BLOB SQLite', { topK: 2 });
      assert.ok(hits.length >= 1);
      assert.equal(store2.documents.length, 2);
      assert.ok(Math.abs(store2.documents[0].vector[0] - 0.25) < 1e-5);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. ProviderHealthTracker persists and hydrates EWMA latency & TTFT metrics via RouterStateDb', () => {
    const tmp = makeTempDir('om-ewma-sqlite-');
    try {
      const dbPath = path.join(tmp, 'router-state.sqlite');
      const db1 = new RouterStateDb(dbPath);
      if (!db1.available) return; // Node < 22.5 fallback

      const tracker1 = new ProviderHealthTracker(() => ({ ewmaAlpha: 0.3 }), db1);
      tracker1.recordTelemetry('openrouter', 'openrouter/free', 820, 210, 1_700_000_000_000);
      tracker1.recordTelemetry('openrouter', 'openrouter/free', 620, 150, 1_700_000_001_000);
      const before = tracker1.providerMetrics.get('openrouter/openrouter/free');
      assert.ok(before && before.ewmaLatencyMs !== null && before.ewmaTtftMs !== null);
      db1.close();

      // Reopen fresh DB & tracker -> EWMA metrics must survive restart
      const db2 = new RouterStateDb(dbPath);
      const tracker2 = new ProviderHealthTracker(() => ({ ewmaAlpha: 0.3 }), db2);
      const hydrated = tracker2.providerMetrics.get('openrouter/openrouter/free');
      assert.ok(hydrated);
      assert.equal(hydrated.calls, 2);
      assert.equal(hydrated.ewmaLatencyMs, before.ewmaLatencyMs);
      assert.equal(hydrated.ewmaTtftMs, before.ewmaTtftMs);
      db2.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
