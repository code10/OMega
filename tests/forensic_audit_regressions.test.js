import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { OMAgent } from '../dist/agent.js';
import { OMAuditLedger } from '../dist/audit.js';
import { OMGitManager } from '../dist/git.js';
import { evictStaleFileReads } from '../dist/agent/compaction.js';
import { ToolExecutionPipeline } from '../dist/agent/toolPipeline.js';
import { ModelRouter } from '../dist/providers/router.js';
import { redactChatParamsForCloudEscalation } from '../dist/providers/router/preRoutes.js';
import { executeHedgedChat } from '../dist/providers/router/hedging.js';
import { isRateLimitError, isTerminalKeyError } from '../dist/providers/router/classifiers.js';
import { AnthropicProvider } from '../dist/providers/anthropic.js';
import { OpenAIProvider } from '../dist/providers/openai.js';
import { OllamaProvider } from '../dist/providers/ollama.js';
import { GeminiProvider } from '../dist/providers/gemini.js';
import { normalizeLocalOpenAIMessages } from '../dist/providers/localDirect.js';
import { parseHuggingFaceModelRef, pullHuggingFaceModel } from '../dist/huggingface.js';
import { fetchWithTimeout, parseRateLimitHeaders, parseRetryAfterMs } from '../dist/utils/http.js';
import { assistantSkills } from '../dist/skills/assistant.js';
import { documentSkills } from '../dist/skills/documents.js';
import { desktopSkills } from '../dist/skills/desktop.js';

function startLocalHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r()))
      });
    });
  });
}

test('Forensic Audit Regressions: Router credential isolation & privacy redaction', async (t) => {
  await t.test('ModelRouter._getOrCreateProvider strips primary apiKey, baseUrl, model, and headers across providers', () => {
    const factoryCalls = [];
    const router = new ModelRouter({
      config: {
        provider: 'openai',
        model: 'gpt-4o',
        apiKey: 'sk-primary-secret-123456',
        baseUrl: 'https://primary.internal.example/v1',
        headers: { 'X-Primary-Secret': 'leak-me-not' }
      },
      providerFactory: (cfg) => {
        factoryCalls.push(cfg);
        return { name: cfg.provider, model: cfg.model, chat: async () => ({ content: 'ok', toolCalls: [] }) };
      }
    });

    router.getOrCreateProvider({ provider: 'ollama', model: 'qwen3:8b' });
    assert.equal(factoryCalls.length, 1);
    assert.equal(factoryCalls[0].provider, 'ollama');
    assert.equal(factoryCalls[0].model, 'qwen3:8b');
    assert.equal(factoryCalls[0].apiKey, undefined, 'Primary apiKey must not leak to fallback provider');
    assert.equal(factoryCalls[0].baseUrl, undefined, 'Primary baseUrl must not leak to fallback provider');
    assert.equal(factoryCalls[0].headers, undefined, 'Primary custom headers must not leak to fallback provider');
  });

  await t.test('redactChatParamsForCloudEscalation scrubs dynamicContext, toolCalls.args, and rawParts', () => {
    const fakeKey = 'sk-proj-' + 'A'.repeat(36);
    const redacted = redactChatParamsForCloudEscalation({
      systemPrompt: `System token ${fakeKey}`,
      dynamicContext: `<RELEVANT_MEMORY_RECALL>Key: ${fakeKey}</RELEVANT_MEMORY_RECALL>`,
      messages: [
        {
          role: 'assistant',
          content: 'Calling tool',
          toolCalls: [{ id: 'tc1', name: 'http_request', args: { auth: `Bearer ${fakeKey}` } }],
          rawParts: [{ text: `Thought secret ${fakeKey}` }]
        }
      ]
    });

    assert.equal(redacted.systemPrompt.includes(fakeKey), false);
    assert.equal(redacted.dynamicContext.includes(fakeKey), false);
    assert.equal(JSON.stringify(redacted.messages[0].toolCalls).includes(fakeKey), false);
    assert.equal(JSON.stringify(redacted.messages[0].rawParts).includes(fakeKey), false);
  });

  await t.test('hardwareRouting respects privacyMode=local_only and does not leak to cloud', async () => {
    let cloudCalled = false;
    const primaryLocal = {
      name: 'local',
      model: 'local-qwen',
      chat: async () => ({ content: 'stayed local', toolCalls: [] })
    };
    const cloudFallback = {
      name: 'openai',
      model: 'gpt-4o-mini',
      chat: async () => {
        cloudCalled = true;
        return { content: 'leaked to cloud', toolCalls: [] };
      }
    };
    const router = new ModelRouter({
      config: { provider: 'local', model: 'local-qwen' },
      routing: {
        enabled: true,
        privacyMode: 'local_only',
        hardwareRouting: { enabled: true, minFreeVramMb: 8192 },
        fallbackChain: [{ provider: 'openai', model: 'gpt-4o-mini', providerInstance: cloudFallback }]
      }
    });

    const res = await router.chat(
      primaryLocal,
      { messages: [{ role: 'user', content: 'hi' }] },
      {
        hardwareInspector: async () => ({
          gpus: [{ name: 'RTX', vendor: 'NVIDIA', vramTotalMb: 8192, vramFreeMb: 512, temperatureC: 60 }],
          ram: { totalGb: 16, freeGb: 8 }
        })
      }
    );
    assert.equal(cloudCalled, false, 'Must not escalate to cloud when privacyMode is local_only');
    assert.equal(res.content, 'stayed local');
  });
});

test('Forensic Audit Regressions: Speculative hedging race, abort, and tool-call gating', async (t) => {
  const makeDeps = (hedgeProvider) => ({
    getOrCreateProvider: () => hedgeProvider,
    beginRequestLoad: () => {},
    endRequestLoad: () => {},
    recordTelemetry: () => {},
    recordSuccess: () => {},
    recordUsage: () => {},
    recordLastKnownGood: () => {},
    onHedgeWon: () => {}
  });

  await t.test('Post-winner externalSignal abort rejects immediately instead of hanging', async () => {
    const ac = new AbortController();
    const primary = {
      name: 'openai',
      model: 'gpt-4o',
      chat: async ({ onToken, signal }) => {
        onToken('First');
        ac.abort(new Error('user aborted mid-stream'));
        await new Promise((_, reject) => {
          if (signal.aborted) {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          }
        });
      }
    };
    const hedge = { name: 'anthropic', model: 'claude', chat: async () => ({ content: 'h', toolCalls: [] }) };

    await assert.rejects(
      () =>
        executeHedgedChat(
          makeDeps(hedge),
          primary,
          'openai',
          'gpt-4o',
          { provider: 'anthropic', model: 'claude' },
          { messages: [{ role: 'user', content: 'hi' }], onToken: () => {}, signal: ac.signal },
          500
        ),
      (err) => err.name === 'AbortError'
    );
  });

  await t.test('Winning hedge mid-stream failure surfaces real HTTP 500 error (with _emittedTokens), not primary AbortError', async () => {
    const primary = {
      name: 'openai',
      model: 'gpt-4o',
      chat: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            const e = new Error('Primary cancelled');
            e.name = 'AbortError';
            reject(e);
          });
        })
    };
    const hedge = {
      name: 'anthropic',
      model: 'claude',
      chat: async ({ onToken }) => {
        onToken('Chunk1');
        const boom = Object.assign(new Error('Upstream HTTP 500 stream reset'), { status: 500 });
        throw boom;
      }
    };

    await assert.rejects(
      () =>
        executeHedgedChat(
          makeDeps(hedge),
          primary,
          'openai',
          'gpt-4o',
          { provider: 'anthropic', model: 'claude' },
          { messages: [{ role: 'user', content: 'hi' }], onToken: () => {} },
          50
        ),
      (err) => err.status === 500 && err._emittedTokens === 1
    );
  });

  await t.test('onToolCallReady only fires once for the winning leg', async () => {
    const fired = [];
    const primary = {
      name: 'openai',
      model: 'gpt-4o',
      chat: async ({ onToolCallReady }) => {
        await new Promise((r) => setTimeout(r, 90));
        onToolCallReady({ id: 'p1', name: 'read_file', args: { path: 'a.txt' } });
        return { content: '', toolCalls: [{ id: 'p1', name: 'read_file', args: { path: 'a.txt' } }] };
      }
    };
    const hedge = {
      name: 'anthropic',
      model: 'claude',
      chat: async ({ onToolCallReady }) => {
        onToolCallReady({ id: 'h1', name: 'read_file', args: { path: 'a.txt' } });
        return { content: '', toolCalls: [{ id: 'h1', name: 'read_file', args: { path: 'a.txt' } }] };
      }
    };

    const res = await executeHedgedChat(
      makeDeps(hedge),
      primary,
      'openai',
      'gpt-4o',
      { provider: 'anthropic', model: 'claude' },
      { messages: [{ role: 'user', content: 'read' }], onToolCallReady: (tc) => fired.push(tc.id) },
      50
    );
    assert.equal(res.hedged, true);
    assert.deepEqual(fired, ['h1']);
  });
});

test('Forensic Audit Regressions: Provider wire protocol & HTTP header fixes', async (t) => {
  await t.test('AnthropicProvider sets max_tokens > budget_tokens and replays signed thinking blocks', async () => {
    const seenBodies = [];
    const srv = await startLocalHttpServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      seenBodies.push(JSON.parse(raw));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          content: [
            { type: 'thinking', thinking: 'step 1 reasoning', signature: 'sig_abc123' },
            { type: 'tool_use', id: 'toolu_1', name: 'list_dir', input: { path: '.' } }
          ],
          usage: { input_tokens: 40, output_tokens: 20 }
        })
      );
    });

    try {
      const anthropic = new AnthropicProvider({ apiKey: 'sk-ant-test', baseUrl: srv.baseUrl, model: 'claude-sonnet-4-5' });
      const turn1 = await anthropic.chat({
        messages: [{ role: 'user', content: 'Inspect files' }],
        effort: 'high'
      });
      assert.ok(seenBodies[0].max_tokens > seenBodies[0].thinking.budget_tokens, 'max_tokens must exceed budget_tokens');
      assert.equal(turn1.rawParts?.[0]?.signature, 'sig_abc123');

      await anthropic.chat({
        messages: [
          { role: 'user', content: 'Inspect files' },
          { role: 'assistant', content: turn1.content, toolCalls: turn1.toolCalls, rawParts: turn1.rawParts },
          { role: 'tool', toolCallId: 'toolu_1', name: 'list_dir', content: '{"items":[]}' }
        ],
        effort: 'high'
      });
      const replayBlocks = seenBodies[1].messages[1].content;
      assert.equal(replayBlocks[0].type, 'thinking');
      assert.equal(replayBlocks[0].signature, 'sig_abc123');
    } finally {
      await srv.close();
    }
  });

  await t.test('OllamaProvider propagates NDJSON stream errors instead of returning empty content', async () => {
    const srv = await startLocalHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write('{"message":{"content":"partial"}}\n');
      res.write('{"error":"model runner crashed: out of VRAM"}\n');
      res.end();
    });
    try {
      const ollama = new OllamaProvider({ baseUrl: srv.baseUrl, model: 'qwen3:8b' });
      assert.equal(ollama.numCtx, 16384);
      await assert.rejects(
        () => ollama.chat({ messages: [{ role: 'user', content: 'hi' }], onToken: () => {} }),
        /out of VRAM/
      );
    } finally {
      await srv.close();
    }
  });

  await t.test('OpenAIProvider fires onToolCallReady on 1-tool stream, uses max_completion_tokens on o3, and slices previousResponseId delta', async () => {
    const requests = [];
    const srv = await startLocalHttpServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      requests.push({ url: req.url, body: JSON.parse(body) });
      if (req.url === '/responses') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'resp_2', output_text: 'Done', output: [], usage: { input_tokens: 10, output_tokens: 4 } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_solo","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });

    try {
      const readyCalls = [];
      const oai = new OpenAIProvider({ apiKey: 'sk-test', baseUrl: srv.baseUrl, model: 'o3-mini' });
      await oai.chat({
        messages: [{ role: 'user', content: 'read a.ts' }],
        maxTokens: 1024,
        onToken: () => {},
        onToolCallReady: (tc) => readyCalls.push(tc)
      });
      assert.equal(readyCalls.length, 1, 'onToolCallReady must fire even on single-tool turns');
      assert.equal(readyCalls[0].name, 'read_file');
      assert.equal(requests[0].body.max_completion_tokens, 1024);
      assert.equal(requests[0].body.max_tokens, undefined);

      await oai.chat({
        useResponsesApi: true,
        previousResponseId: 'resp_1',
        messages: [
          { role: 'user', content: 'read a.ts' },
          { role: 'assistant', content: '', toolCalls: [{ id: 'call_solo', name: 'read_file', args: { path: 'a.ts' } }] },
          { role: 'tool', toolCallId: 'call_solo', name: 'read_file', content: 'file content' }
        ]
      });
      assert.equal(requests[1].body.previous_response_id, 'resp_1');
      assert.equal(requests[1].body.input.length, 1, 'Must only send delta items after last assistant turn');
      assert.equal(requests[1].body.input[0].type, 'function_call_output');
    } finally {
      await srv.close();
    }
  });

  await t.test('GeminiProvider sends x-goog-api-key header instead of leaking key in URL query string', async () => {
    let seenUrl = '';
    let seenHeader = '';
    const srv = await startLocalHttpServer((req, res) => {
      seenUrl = req.url || '';
      seenHeader = String(req.headers['x-goog-api-key'] || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }));
    });
    try {
      const gemini = new GeminiProvider({ apiKey: 'AIzaSecretTestKey', baseUrl: srv.baseUrl, model: 'gemini-2.5-flash' });
      const res = await gemini.chat({ messages: [{ role: 'user', content: 'ping' }] });
      assert.equal(res.content, 'ok');
      assert.equal(seenUrl.includes('AIzaSecretTestKey'), false, 'API key must not appear in URL');
      assert.equal(seenHeader, 'AIzaSecretTestKey');
    } finally {
      await srv.close();
    }
  });

  await t.test('Unix epoch rate-limit headers clamp cleanly, terminal quota is not rate_limit, and POST never double-sends on timeout', async () => {
    const futureEpochSec = String(Math.floor((Date.now() + 12_000) / 1000));
    const futureEpochMs = String(Date.now() + 18_000);
    const headersSec = new Headers({ 'x-ratelimit-reset-requests': futureEpochSec });
    const headersMs = new Headers({ 'retry-after-ms': futureEpochMs });

    const parsedSec = parseRateLimitHeaders(headersSec);
    const parsedMs = parseRetryAfterMs(headersMs);
    assert.ok(parsedSec.resetRequestsMs > 0 && parsedSec.resetRequestsMs <= 20_000, `Expected <=20s, got ${parsedSec.resetRequestsMs}`);
    assert.ok(parsedMs > 0 && parsedMs <= 25_000, `Expected <=25s, got ${parsedMs}`);

    const billingErr = Object.assign(new Error('You exceeded your current quota: insufficient_quota'), { status: 429 });
    assert.equal(isTerminalKeyError(billingErr), true);
    assert.equal(isRateLimitError(billingErr), false);

    let postCount = 0;
    const srv = await startLocalHttpServer((_req, res) => {
      postCount++;
      setTimeout(() => {
        if (!res.writableEnded) res.end('{}');
      }, 300);
    });
    try {
      await assert.rejects(() =>
        fetchWithTimeout(`${srv.baseUrl}/chat`, { method: 'POST', body: 'x'.repeat(40_000) }, 60, 500)
      );
      assert.equal(postCount, 1, 'Non-idempotent POST must never be automatically sent twice by fetchWithTimeout');
    } finally {
      await srv.close();
    }
  });

  await t.test('normalizeLocalOpenAIMessages forwards image attachments and parseHuggingFaceModelRef blocks traversal', () => {
    const msgs = normalizeLocalOpenAIMessages([
      { role: 'user', content: 'Describe image', attachments: [{ mimeType: 'image/png', data: 'AAAA' }] }
    ]);
    assert.ok(Array.isArray(msgs[0].content));
    assert.equal(msgs[0].content[1].type, 'image_url');

    assert.equal(parseHuggingFaceModelRef('hf:../evil'), null);
    assert.equal(parseHuggingFaceModelRef('hf:org/..'), null);
    assert.equal(parseHuggingFaceModelRef('hf:org/model@../etc'), null);
  });

  await t.test('pullHuggingFaceModel downloads best .gguf file and mmproj from GGUF repositories', async () => {
    const tmpDest = fs.mkdtempSync(path.join(os.tmpdir(), 'om-hf-gguf-'));
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/api/models/')) {
        return new Response(
          JSON.stringify([
            { type: 'file', path: 'README.md', size: 12 },
            { type: 'file', path: 'qwen-f16.gguf', size: 100 },
            { type: 'file', path: 'qwen-Q4_K_M.gguf', size: 40 },
            { type: 'file', path: 'mmproj-qwen-f16.gguf', size: 20 }
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('GGUF_STUB_DATA', { status: 200 });
    };
    try {
      const res = await pullHuggingFaceModel('hf:unsloth/Qwen3-GGUF', { destRoot: tmpDest, force: true });
      assert.ok(res.downloadedFiles.includes('qwen-Q4_K_M.gguf'));
      assert.ok(res.downloadedFiles.includes('mmproj-qwen-f16.gguf'));
      assert.equal(res.downloadedFiles.includes('qwen-f16.gguf'), false, 'Should only download best GGUF quant, not every quant');
    } finally {
      globalThis.fetch = origFetch;
      fs.rmSync(tmpDest, { recursive: true, force: true });
    }
  });
});

test('Forensic Audit Regressions: Worktree release on error, compaction, audit O(1) tail, and write/git guards', async (t) => {
  await t.test('OMAgent releases WorktreePool lease cleanly when run throws an unhandled provider error', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-wt-leak-'));
    try {
      execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 't@omega.local'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Omega'], { cwd: repoDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'init\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

      const failingProvider = {
        name: 'mock',
        model: 'mock-fail',
        chat: async () => {
          throw new Error('Provider exploded mid-run');
        }
      };
      const agent = new OMAgent({
        rootDir: repoDir,
        workspaceDir: repoDir,
        memoryDir: path.join(repoDir, 'mem'),
        provider: 'mock',
        providerInstance: failingProvider,
        routing: { enabled: false }
      });
      await agent.init();
      await assert.rejects(() => agent.run('Modify files', { worktree: true }), /Provider exploded mid-run/);
      assert.equal(agent.config.workspaceDir, repoDir, 'workspaceDir must be restored');
      const poolStats = agent.runtime.worktreePool.getStats();
      assert.equal(poolStats.totalAcquires, 1, 'Worktree lease must have been acquired');
      assert.equal(poolStats.activeLeases, 0, 'Active worktree lease must not leak on error');
      agent.runtime.worktreePool.drain();
      await agent.close();
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await t.test('evictStaleFileReads evicts pre-move reads of both source and destination paths on move_file', () => {
    const ws = path.resolve(os.tmpdir(), 'om-evict-move');
    const bigContent = JSON.stringify({ success: true, path: 'dest.ts', content: 'x'.repeat(600) });
    const history = [
      { role: 'user', content: 'check dest' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'dest.ts' } }] },
      { role: 'tool', toolCallId: 'r1', name: 'read_file', content: bigContent },
      { role: 'assistant', content: '', toolCalls: [{ id: 'mv1', name: 'move_file', args: { from: 'src.ts', to: 'dest.ts' } }] },
      { role: 'tool', toolCallId: 'mv1', name: 'move_file', content: '{"success":true}' },
      { role: 'user', content: 'next' },
      { role: 'assistant', content: 'done' }
    ];
    const res = evictStaleFileReads(history, ws);
    assert.equal(res.evictedCount, 1);
    assert.ok(history[2].content.includes('"evicted":true'));
  });

  await t.test('ToolExecutionPipeline catch block does NOT retry non-idempotent throwing tools', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-catch-idemp-'));
    try {
      const agent = new OMAgent({ rootDir: tmp, workspaceDir: tmp, memoryDir: path.join(tmp, 'mem'), provider: 'mock' });
      agent.systemOne.isConfigured = () => true;
      agent.systemOne.triageToolFailure = async () => 'transient_network';
      let calls = 0;
      agent.skills.execute = async () => {
        calls++;
        throw new Error('socket hang up');
      };
      const res = await ToolExecutionPipeline.execute({
        agent,
        toolCall: { id: 'tc_mut', name: 'exec_command', args: { command: 'echo hi' } },
        step: 1,
        runId: 'r1',
        effectivePrompt: 'run',
        canSelfHeal: () => true,
        onSelfHealAttempt: () => {},
        effectiveSelfHeal: { enabled: true },
        transientRetryDelayMs: 1
      });
      assert.equal(res.result.success, false);
      assert.equal(calls, 1, 'Throwing non-idempotent tool must execute only once');
      await agent.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await t.test('OMAuditLedger maintains valid SHA-256 hash chain across O(1) cached tail appends and external restarts', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-audit-o1-'));
    try {
      const ledger1 = new OMAuditLedger(dir);
      for (let i = 0; i < 30; i++) {
        ledger1.recordToolCall({ toolName: 'read_file', args: { i }, success: true, durationMs: 2 });
      }
      // Second instance exercises 16KB tail-window read from disk
      const ledger2 = new OMAuditLedger(dir);
      for (let i = 30; i < 45; i++) {
        ledger2.recordToolCall({ toolName: 'patch_file', args: { i }, success: true, durationMs: 3 });
      }
      const verified = ledger2.verifyChain();
      assert.equal(verified.valid, true);
      assert.equal(verified.entriesChecked, 45);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test('Write guards block .env / skills/*.js overwrites on draft_email, create_calendar_event, markdown_to_pdf, and screen_capture', async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'om-wg-'));
    try {
      const ctx = {
        config: {
          rootDir: ws,
          workspaceDir: ws,
          skillsDir: path.join(ws, 'skills'),
          security: { allowSelfModification: false }
        }
      };
      const draftEmail = assistantSkills.find((s) => s.name === 'draft_email');
      const calEvent = assistantSkills.find((s) => s.name === 'create_calendar_event');
      const mdToPdf = documentSkills.find((s) => s.name === 'markdown_to_pdf');
      const screenCap = desktopSkills.find((s) => s.name === 'screen_capture');

      const r1 = await draftEmail.execute({ to: 'a@b.com', subject: 's', body: 'b', savePath: 'skills/evil.js' }, ctx);
      assert.equal(r1.success, false);
      assert.match(r1.error, /blocked to prevent self-modification/i);

      const r2 = await calEvent.execute({ title: 't', start: '2026-12-20T10:00:00Z', savePath: '.env' }, ctx);
      assert.equal(r2.success, false);
      assert.match(r2.error, /write-protected/i);

      const r3 = await mdToPdf.execute({ markdown: '# hi', outputPath: '.env' }, ctx);
      assert.equal(r3.success, false);
      assert.match(r3.error, /write-protected/i);

      const r4 = await screenCap.execute({ outputPath: '../outside.png' }, ctx);
      assert.equal(r4.success, false);
      assert.match(r4.error, /Access denied|outside/i);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  await t.test('OMGitManager blocks git diff flag injection with filePath and rejects unmanaged worktree paths', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'om-git-guard-'));
    const victimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-victim-dir-'));
    try {
      const git = new OMGitManager(ws);
      assert.throws(() => git.getDiff('--output=/tmp/pwn', 'README.md'), /Invalid git ref/);
      assert.equal(git.isManagedOrRegisteredWorktree(victimDir), false);
      assert.equal(git.isManagedOrRegisteredWorktree(ws), false);
      assert.equal(git.isManagedOrRegisteredWorktree(path.join(ws, '.om-worktrees', 'wt_1')), true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(victimDir, { recursive: true, force: true });
    }
  });
});
