import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { MCPCredentialStore, normalizeResourceUrl } from '../dist/mcp/credentials.js';
import {
  generatePkcePair,
  verifyOAuthState,
  runInteractiveMcpOAuthFlow
} from '../dist/mcp/oauth.js';
import { MCPClient } from '../dist/mcp/client.js';
import {
  recordRunTelemetry,
  readTelemetryRecords,
  summarizeTelemetry,
  formatTelemetryReport,
  resetTelemetry
} from '../dist/telemetry.js';

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
  });
}

describe('MCP OAuth 2.1 PKCE + External Credential Store (A9) & Local Telemetry', () => {
  it('1. MCPCredentialStore scopes tokens by (serverId, resourceUrl), masks secrets in list(), and enforces POSIX perms', () => {
    const credDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-creds-'));
    try {
      const store = new MCPCredentialStore(credDir);
      store.set({
        serverId: 'linear',
        resourceUrl: 'https://mcp.linear.app/sse/',
        accessToken: 'lin_tok_secret_123',
        refreshToken: 'lin_ref_secret_456',
        expiresAt: Date.now() + 3600_000,
        tokenEndpoint: 'https://api.linear.app/oauth/token',
        clientId: 'cli_1'
      });

      assert.equal(normalizeResourceUrl('https://mcp.linear.app/sse/'), 'https://mcp.linear.app/sse');
      const hit = store.get('linear', 'https://mcp.linear.app/sse');
      assert.equal(hit?.accessToken, 'lin_tok_secret_123');
      // Different serverId or different resourceUrl must NOT match
      assert.equal(store.get('github', 'https://mcp.linear.app/sse'), null);
      assert.equal(store.get('linear', 'https://evil.example.com/sse'), null);

      // list() must not expose raw tokens
      const listed = store.list();
      assert.equal(listed.length, 1);
      assert.equal(listed[0].hasAccessToken, true);
      assert.equal(listed[0].hasRefreshToken, true);
      assert.equal('accessToken' in listed[0], false);
      assert.equal('refreshToken' in listed[0], false);

      if (process.platform !== 'win32') {
        const dirMode = fs.statSync(credDir).mode & 0o777;
        const fileMode = fs.statSync(store.filePath).mode & 0o777;
        assert.equal(dirMode, 0o700);
        assert.equal(fileMode, 0o600);
      }

      assert.equal(store.delete('linear'), true);
      assert.equal(store.get('linear', 'https://mcp.linear.app/sse'), null);
    } finally {
      fs.rmSync(credDir, { recursive: true, force: true });
    }
  });

  it('2. Full interactive OAuth 2.1 PKCE (S256) + Dynamic Registration + automatic refresh in MCPClient', async () => {
    const pkce = generatePkcePair();
    const expectedChallenge = crypto.createHash('sha256').update(pkce.codeVerifier).digest('base64url');
    assert.equal(pkce.codeChallengeMethod, 'S256');
    assert.equal(pkce.codeChallenge, expectedChallenge);
    assert.equal(verifyOAuthState('abc123', 'abc123'), true);
    assert.equal(verifyOAuthState('abc123', 'xyz999'), false);

    const credDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-oauth-e2e-'));
    let issuedChallenge = '';
    let refreshCount = 0;

    const mockServer = http.createServer(async (req, res) => {
      const base = `http://127.0.0.1:${mockServer.address().port}`;
      const u = new URL(req.url || '/', base);

      if (u.pathname === '/.well-known/oauth-protected-resource') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          resource: `${base}/mcp`,
          authorization_servers: [base],
          scopes_supported: ['read', 'write']
        }));
        return;
      }
      if (u.pathname === '/.well-known/oauth-authorization-server') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          code_challenge_methods_supported: ['S256']
        }));
        return;
      }
      if (u.pathname === '/register' && req.method === 'POST') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ client_id: 'dyn_client_42' }));
        return;
      }
      if (u.pathname === '/token' && req.method === 'POST') {
        const body = await readBody(req);
        const form = new URLSearchParams(body);
        const grantType = form.get('grant_type');
        if (grantType === 'authorization_code') {
          const verifier = form.get('code_verifier') || '';
          const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
          if (computed !== issuedChallenge) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'tok_initial_1',
            refresh_token: 'ref_initial_1',
            token_type: 'Bearer',
            expires_in: 3600
          }));
          return;
        }
        if (grantType === 'refresh_token' && form.get('refresh_token') === 'ref_initial_1') {
          refreshCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'tok_refreshed_2',
            refresh_token: 'ref_rotated_2',
            token_type: 'Bearer',
            expires_in: 3600
          }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
        return;
      }
      if (u.pathname === '/mcp' && req.method === 'POST') {
        const auth = req.headers.authorization || '';
        const body = JSON.parse(await readBody(req));
        if (auth !== 'Bearer tok_refreshed_2') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'token_expired' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'list_issues', description: 'List issues', inputSchema: { type: 'object' } }] }
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    const store = new MCPCredentialStore(credDir);

    try {
      const saved = await runInteractiveMcpOAuthFlow({
        serverId: 'demo-remote',
        resourceUrl: `${baseUrl}/mcp`,
        credentialStore: store,
        openBrowser: false,
        onAuthUrl: async (authUrl) => {
          const u = new URL(authUrl);
          assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
          assert.equal(u.searchParams.get('client_id'), 'dyn_client_42');
          issuedChallenge = u.searchParams.get('code_challenge') || '';
          const redirectUri = u.searchParams.get('redirect_uri');
          const state = u.searchParams.get('state');
          // Simulate browser completing login and hitting the local loopback callback
          const cbRes = await fetch(`${redirectUri}?code=auth_code_99&state=${encodeURIComponent(state)}`);
          assert.equal(cbRes.status, 200);
        }
      });

      assert.equal(saved.accessToken, 'tok_initial_1');
      assert.equal(saved.refreshToken, 'ref_initial_1');

      // Force token to appear expired so MCPClient must refresh it automatically before calling /mcp
      store.set({ ...saved, expiresAt: Date.now() - 5000 });

      const client = new MCPClient('demo-remote', {
        url: `${baseUrl}/mcp`,
        credentialStore: store
      });
      const tools = await client.listTools();
      assert.equal(refreshCount, 1);
      assert.equal(tools.length, 1);
      assert.equal(tools[0].name, 'list_issues');
      assert.equal(store.get('demo-remote', `${baseUrl}/mcp`)?.accessToken, 'tok_refreshed_2');
    } finally {
      await new Promise((resolve) => mockServer.close(resolve));
      fs.rmSync(credDir, { recursive: true, force: true });
    }
  });

  it('3. Local telemetry records runs, computes cache/compaction/retry metrics, and generates tuning advice', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-tel-'));
    const telFile = path.join(tmpDir, 'telemetry.jsonl');
    try {
      recordRunTelemetry({
        runId: 'run_1',
        timestamp: new Date().toISOString(),
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        durationMs: 4200,
        steps: 4,
        success: true,
        promptTokens: 12000,
        cachedTokens: 2000,
        cacheCreationTokens: 3000,
        completionTokens: 800,
        totalTokens: 12800,
        cacheHitRate: 2000 / 12000,
        compactionCount: 3,
        staleReadsEvicted: 4,
        peakContextChars: 95000,
        toolCalls: 6,
        toolFailures: 3,
        toolRetries: 5,
        perTool: {
          patch_file: { calls: 4, failures: 3, retries: 0, totalDurationMs: 120 },
          fetch_page: { calls: 2, failures: 0, retries: 5, totalDurationMs: 900 }
        }
      }, telFile);

      const loaded = readTelemetryRecords({ filePath: telFile, sinceDays: 7 });
      assert.equal(loaded.length, 1);

      const summary = summarizeTelemetry(loaded);
      assert.equal(summary.totalRuns, 1);
      assert.equal(summary.totalCompactions, 3);
      assert.equal(summary.totalStaleReadsEvicted, 4);
      assert.equal(summary.totalToolRetries, 5);
      assert.equal(summary.topFailingTools[0].tool, 'patch_file');
      assert.equal(summary.topRetryingTools[0].tool, 'fetch_page');

      // Should warn on low cache hit rate, high compaction frequency, and high tool failure rate
      const areas = new Set(summary.recommendations.map((r) => r.area));
      assert.ok(areas.has('prompt_cache'));
      assert.ok(areas.has('compaction'));
      assert.ok(areas.has('tool_retries'));

      const report = formatTelemetryReport(summary);
      assert.ok(report.includes('OMega Local Dogfooding Telemetry'));
      assert.ok(report.includes('patch_file'));
      assert.ok(report.includes('Tuning Recommendations'));

      assert.equal(resetTelemetry(telFile), true);
      assert.equal(readTelemetryRecords({ filePath: telFile }).length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
