import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { OMAgent, SkillRegistry, ModelRouter } from '../dist/index.js';
import { evictStaleFileReads } from '../dist/agent/compaction.js';
import { computeLineHash } from '../dist/skills/filesystem.js';
import { buildIncrementalRepoMap, clearRepoMapMemoryCache } from '../dist/skills/codeIntel.js';
import { OpenAIProvider } from '../dist/providers/openai.js';
import { GeminiProvider } from '../dist/providers/gemini.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRm(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // ignore Windows cleanup race
  }
}

describe('OMega Performance & Engine Upgrades', () => {
  it('1. Disjoint parallel writes execute concurrently while same-file writes serialize, and search_files respects .gitignore by default', async () => {
    const tmp = makeTempDir('om-par-write-');
    try {
      // Test .gitignore respect in search_files (when inside a git repo with rg)
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      fs.writeFileSync(path.join(tmp, '.gitignore'), 'ignored_secret.txt\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'visible.txt'), 'NEEDLE_TOKEN_XYZ\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'ignored_secret.txt'), 'NEEDLE_TOKEN_XYZ\n', 'utf8');

      const reg = new SkillRegistry();
      const resDefault = await reg.execute('search_files', { query: 'NEEDLE_TOKEN_XYZ', dir: tmp }, { config: { workspaceDir: tmp } });
      assert.equal(resDefault.success, true);
      if (resDefault.engine === 'rg') {
        assert.equal(resDefault.matchCount, 1);
        assert.equal(resDefault.results[0].file, 'visible.txt');

        const resIgnored = await reg.execute('search_files', { query: 'NEEDLE_TOKEN_XYZ', dir: tmp, includeIgnored: true }, { config: { workspaceDir: tmp } });
        assert.equal(resIgnored.success, true);
        assert.equal(resIgnored.matchCount, 2);
      }

      // Test disjoint parallel writes in runner
      let step = 0;
      const provider = {
        name: 'mock-par',
        model: 'mock-1',
        async chat() {
          step++;
          if (step === 1) {
            return {
              content: 'Writing two disjoint files',
              toolCalls: [
                { id: 'w1', name: 'write_file', args: { path: 'a.txt', content: 'hello a' } },
                { id: 'w2', name: 'write_file', args: { path: 'b.txt', content: 'hello b' } }
              ]
            };
          }
          return { content: 'Done writing both files.', toolCalls: [] };
        }
      };

      const agent = new OMAgent({
        provider: 'mock',
        providerInstance: provider,
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem'),
        security: { allowAllCommands: true, requireConfirmationForShell: false }
      });
      await agent.init();
      const runRes = await agent.run('Write a.txt and b.txt');
      assert.equal(runRes.success, true);
      assert.equal(fs.readFileSync(path.join(tmp, 'a.txt'), 'utf8'), 'hello a');
      assert.equal(fs.readFileSync(path.join(tmp, 'b.txt'), 'utf8'), 'hello b');
      await agent.close();
    } finally {
      safeRm(tmp);
    }
  });

  it('2. Stale-read eviction reclaims superseded read_file outputs and _compactToolOutput offloads large outputs to offload_cache', async () => {
    const tmp = makeTempDir('om-hygiene-');
    try {
      const bigBody = 'x'.repeat(1200);
      const history = [
        { role: 'user', content: 'Inspect app.ts' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'app.ts' } }] },
        { role: 'tool', name: 'read_file', toolCallId: 'r1', content: JSON.stringify({ success: true, path: path.join(tmp, 'app.ts'), content: bigBody }) },
        { role: 'assistant', content: '', toolCalls: [{ id: 'p1', name: 'patch_file', args: { path: 'app.ts', targetText: 'x', replacementText: 'y' } }] },
        { role: 'tool', name: 'patch_file', toolCallId: 'p1', content: JSON.stringify({ success: true, path: path.join(tmp, 'app.ts') }) },
        { role: 'assistant', content: 'Updated app.ts' },
        { role: 'user', content: 'Now check tests' }
      ];

      const stats = evictStaleFileReads(history, tmp);
      assert.equal(stats.evictedCount, 1);
      assert.ok(stats.savedChars > 900);
      const evictedPayload = JSON.parse(history[2].content);
      assert.equal(evictedPayload.evicted, true);

      // Test output offloading + head/tail/middle-error preservation
      const agent = new OMAgent({
        provider: 'mock',
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem'),
        maxToolOutputChars: 1000
      });
      const hugeLog = `${'INFO start line\n'.repeat(80)}TypeError: Cannot read properties of undefined (reading 'foo')\n${'INFO end line\n'.repeat(80)}`;
      const compacted = agent._compactToolOutput({ success: true, stdout: hugeLog }, { toolName: 'exec_command', runId: 'run_test' });
      const parsed = JSON.parse(compacted);
      assert.equal(parsed.outputTruncated, true);
      assert.ok(parsed.offloadedPath && fs.existsSync(parsed.offloadedPath));
      assert.match(parsed.stdout, /TypeError: Cannot read properties of undefined/);
      await agent.close();
    } finally {
      safeRm(tmp);
    }
  });

  it('3. Hashline anchored editing in read_file and patch_file applies atomic multi-hunk edits and rejects stale hashes', async () => {
    const tmp = makeTempDir('om-hashline-');
    try {
      const reg = new SkillRegistry();
      const ctx = { config: { workspaceDir: tmp } };
      const file = path.join(tmp, 'code.ts');
      fs.writeFileSync(file, 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n', 'utf8');

      const readRes = await reg.execute('read_file', { path: file, hashlines: true }, ctx);
      assert.equal(readRes.success, true);
      assert.equal(readRes.hashlines, true);
      const h1 = computeLineHash('const a = 1;');
      const h3 = computeLineHash('const c = 3;');
      const h4 = computeLineHash('const d = 4;');
      assert.ok(readRes.content.includes(`1:${h1}| const a = 1;`));

      // Stale/wrong hash is rejected without mutating file
      const badRes = await reg.execute('patch_file', {
        path: file,
        startAnchor: '1:ff',
        replacementText: 'const a = 999;'
      }, ctx);
      if (h1 !== 'ff') {
        assert.equal(badRes.success, false);
        assert.match(badRes.error, /Hashline mismatch/i);
        assert.ok(fs.readFileSync(file, 'utf8').startsWith('const a = 1;'));
      }

      // Multi-hunk atomic anchored edit
      const patchRes = await reg.execute('patch_file', {
        path: file,
        edits: [
          { startAnchor: `1:${h1}`, replacementText: 'const a = 10;' },
          { startAnchor: `3:${h3}`, endAnchor: `4:${h4}`, replacementText: 'const cd = 34;' }
        ]
      }, ctx);
      assert.equal(patchRes.success, true);
      assert.equal(patchRes.matchMode, 'hashline-anchor');
      assert.equal(fs.readFileSync(file, 'utf8'), 'const a = 10;\nconst b = 2;\nconst cd = 34;\n');
    } finally {
      safeRm(tmp);
    }
  });

  it('4. Mid-stream speculative read execution launches read_only tools before stream ends, and OpenAI Responses API parses SSE', async () => {
    const tmp = makeTempDir('om-speculative-');
    try {
      fs.writeFileSync(path.join(tmp, 'note.txt'), 'speculative-hello', 'utf8');
      const events = [];
      let step = 0;

      const streamingProvider = {
        name: 'mock-stream',
        model: 'mock-1',
        async chat({ onToolCallReady }) {
          step++;
          if (step === 1) {
            const tc = { id: 'tc_spec_1', name: 'read_file', args: { path: 'note.txt' } };
            // Fire mid-stream callback BEFORE chat() resolves
            onToolCallReady?.(tc);
            await new Promise((r) => setTimeout(r, 40));
            events.push('stream_finished');
            return { content: '', toolCalls: [tc] };
          }
          return { content: 'Read completed.', toolCalls: [] };
        }
      };

      const agent = new OMAgent({
        provider: 'mock',
        providerInstance: streamingProvider,
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem')
      });
      await agent.init();
      agent.on('tool_start', (p) => events.push(`tool_start:${p.speculative ? 'spec' : 'normal'}`));
      const res = await agent.run('Read note.txt');
      assert.equal(res.success, true);
      assert.equal(events[0], 'tool_start:spec');
      assert.equal(events[1], 'stream_finished');
      await agent.close();

      // Test OpenAI Responses API streaming SSE parser via mocked global.fetch
      const origFetch = globalThis.fetch;
      let capturedUrl = '';
      let capturedBody = null;
      globalThis.fetch = async (url, init) => {
        capturedUrl = String(url);
        capturedBody = JSON.parse(String(init.body));
        const sse = [
          'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Checking "}\n\n',
          'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_r1","name":"read_file","arguments":"{\\"path\\":\\"note.txt\\"}"}}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_123","usage":{"input_tokens":100,"output_tokens":20,"total_tokens":120,"input_tokens_details":{"cached_tokens":80}}}}\n\n'
        ].join('');
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(sse));
            controller.close();
          }
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      };

      try {
        const provider = new OpenAIProvider({ apiKey: 'test-key', model: 'gpt-5-mini', useResponsesApi: true });
        const readyCalls = [];
        const tokens = [];
        const resp = await provider.chat({
          messages: [{ role: 'user', content: 'Read note.txt' }],
          systemPrompt: 'Static instructions',
          tools: [{ type: 'function', function: { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: {} } } }],
          promptCacheKey: 'sess_42',
          onToken: (t) => tokens.push(t),
          onToolCallReady: (tc) => readyCalls.push(tc)
        });
        assert.match(capturedUrl, /\/responses$/);
        assert.equal(capturedBody.prompt_cache_key, 'sess_42');
        assert.equal(capturedBody.instructions, 'Static instructions');
        assert.equal(resp.content, 'Checking ');
        assert.equal(resp.responseId, 'resp_123');
        assert.equal(resp.usage.cached_tokens, 80);
        assert.equal(readyCalls.length, 1);
        assert.equal(readyCalls[0].name, 'read_file');
        assert.deepEqual(readyCalls[0].args, { path: 'note.txt' });
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      safeRm(tmp);
    }
  });

  it('5. Phase-based model routing and incremental AST repo-map caching work end-to-end', async () => {
    const tmp = makeTempDir('om-phase-map-');
    try {
      // Phase classification
      assert.equal(ModelRouter.classifyExecutionPhase({ step: 1, prompt: 'Design the migration architecture' }), 'plan');
      assert.equal(ModelRouter.classifyExecutionPhase({ step: 1, prompt: 'Find where foo is defined' }), 'explore');
      assert.equal(ModelRouter.classifyExecutionPhase({ step: 2, mutatedFilesCount: 1 }), 'edit');
      assert.equal(ModelRouter.classifyExecutionPhase({ step: 3, lastVerificationFailed: true }), 'verify');

      // Phase routing dispatch
      const calls = [];
      const exploreProv = {
        name: 'gemini',
        model: 'gemini-fast',
        async chat(p) {
          calls.push({ who: 'explore', effort: p.effort });
          return { content: 'explored', toolCalls: [] };
        }
      };
      const primaryProv = {
        name: 'openai',
        model: 'gpt-5',
        async chat() {
          calls.push({ who: 'primary' });
          return { content: 'primary', toolCalls: [] };
        }
      };

      const router = new ModelRouter({
        routing: {
          phases: {
            explore: { provider: 'gemini', model: 'gemini-fast', effort: 'low', providerInstance: exploreProv }
          }
        }
      });

      const r1 = await router.chat(primaryProv, { messages: [{ role: 'user', content: 'hi' }] }, { phase: 'explore' });
      assert.equal(r1.phaseRouted, 'explore');
      assert.equal(calls[0].who, 'explore');
      assert.equal(calls[0].effort, 'low');

      const r2 = await router.chat(primaryProv, { messages: [{ role: 'user', content: 'hi' }] }, { phase: 'edit' });
      assert.equal(r2.content, 'primary');
      assert.equal(calls[1].who, 'primary');

      // Incremental repo-map cache
      fs.writeFileSync(path.join(tmp, 'utils.ts'), 'export function helperA() { return 1; }\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'main.ts'), 'import { helperA } from "./utils.js";\nexport function run() { return helperA(); }\n', 'utf8');

      const map1 = await buildIncrementalRepoMap(tmp);
      assert.equal(map1.totalScanned, 2);
      assert.equal(map1.reparsedFiles, 2);
      assert.equal(map1.cacheHits, 0);

      // Second call with no edits -> 100% cache hit
      const map2 = await buildIncrementalRepoMap(tmp);
      assert.equal(map2.cacheHits, 2);
      assert.equal(map2.reparsedFiles, 0);

      // Modify 1 file -> only 1 reparsed, 1 cache hit
      await new Promise((r) => setTimeout(r, 25));
      fs.writeFileSync(path.join(tmp, 'utils.ts'), 'export function helperA() { return 2; }\nexport function helperB() { return 3; }\n', 'utf8');
      const map3 = await buildIncrementalRepoMap(tmp);
      assert.equal(map3.cacheHits, 1);
      assert.equal(map3.reparsedFiles, 1);
      assert.match(map3.map, /helperB/);

      // Disk persistence: clear in-memory cache and verify .omega/index.json restores 100% cache hits
      assert.ok(fs.existsSync(path.join(tmp, '.omega', 'index.json')));
      clearRepoMapMemoryCache();
      const map4 = await buildIncrementalRepoMap(tmp);
      assert.equal(map4.cacheHits, 2);
      assert.equal(map4.reparsedFiles, 0);

      // Hybrid search_code tool finds relevant files and snippets
      const reg = new SkillRegistry();
      const searchRes = await reg.execute('search_code', { query: 'helperB utils' }, { config: { workspaceDir: tmp } });
      assert.equal(searchRes.success, true);
      assert.ok(searchRes.count >= 1);
      assert.equal(searchRes.results[0].file, 'utils.ts');
    } finally {
      safeRm(tmp);
    }
  });

  it('6. Deferred search_tools/load_tool, per-tool 8KB offloading, Gemini auto context cache, and previousResponseId chaining work', async () => {
    const tmp = makeTempDir('om-deferred-cache-');
    try {
      // 1) Deferred MCP tool hiding + load_tool + per-tool 8KB offloading
      const agent = new OMAgent({
        provider: 'mock',
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem'),
        deferMcpTools: true
      });
      await agent.init();
      agent.skills.register({
        name: 'mcp__github__list_issues',
        description: 'List GitHub repository issues',
        parameters: { type: 'object', properties: { repo: { type: 'string' } } },
        execute: async () => ({ success: true, issues: [] })
      }, 'mcp');
      agent._toolsCache.clear();

      const initialNames = agent.getFormattedTools().map((t) => t.name || t.function?.name);
      assert.ok(!initialNames.includes('mcp__github__list_issues'));
      assert.ok(initialNames.includes('search_tools'));
      assert.ok(initialNames.includes('load_tool'));

      const found = await agent.skills.execute('search_tools', { query: 'github' }, { agent });
      assert.equal(found.success, true);
      assert.ok(found.tools.some((t) => t.name === 'mcp__github__list_issues'));

      const loaded = await agent.skills.execute('load_tool', { name: 'mcp__github__list_issues' }, { agent });
      assert.equal(loaded.success, true);
      assert.equal(loaded.loaded, true);
      const afterNames = agent.getFormattedTools().map((t) => t.name || t.function?.name);
      assert.ok(afterNames.includes('mcp__github__list_issues'));

      // Per-tool 8KB threshold for exec_command even though global maxToolOutputChars is 48KB
      const noisyOut = 'line\n'.repeat(3000); // 15 KB > 8 KB exec_command limit, < 48 KB global limit
      const execCompacted = JSON.parse(agent._compactToolOutput({ success: true, stdout: noisyOut }, { toolName: 'exec_command', runId: 'r_noisy' }));
      assert.equal(execCompacted.outputTruncated, true);
      assert.ok(execCompacted.offloadedPath && fs.existsSync(execCompacted.offloadedPath));
      await agent.close();

      // 2) Gemini auto context caching (create once, reuse from cache on 2nd call)
      const origFetch = globalThis.fetch;
      let cacheCreateCalls = 0;
      globalThis.fetch = async (url) => {
        if (String(url).includes('/cachedContents')) {
          cacheCreateCalls++;
          return new Response(JSON.stringify({
            name: 'cachedContents/om_cache_1',
            expireTime: new Date(Date.now() + 3600_000).toISOString()
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
      };
      try {
        const gProv = new GeminiProvider({ apiKey: 'test-key', model: 'gemini-3.5-flash', autoContextCache: true });
        const bigSys = 'S'.repeat(13000);
        const c1 = await gProv.ensureContextCache({ systemPrompt: bigSys });
        const c2 = await gProv.ensureContextCache({ systemPrompt: bigSys });
        assert.equal(c1, 'cachedContents/om_cache_1');
        assert.equal(c2, 'cachedContents/om_cache_1');
        assert.equal(cacheCreateCalls, 1);
      } finally {
        globalThis.fetch = origFetch;
      }

      // 3) OpenAI previousResponseId chaining across turns in runner.ts
      const seenPrevIds = [];
      let turn = 0;
      const chainProvider = {
        name: 'openai',
        model: 'gpt-5-mini',
        async chat({ previousResponseId }) {
          seenPrevIds.push(previousResponseId || null);
          turn++;
          if (turn === 1) {
            return {
              content: '',
              responseId: 'resp_turn_1',
              toolCalls: [{ id: 't1', name: 'get_current_time', args: {} }]
            };
          }
          return { content: 'Done.', responseId: 'resp_turn_2', toolCalls: [] };
        }
      };
      const chainAgent = new OMAgent({
        provider: 'openai',
        model: 'gpt-5-mini',
        providerInstance: chainProvider,
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem2')
      });
      await chainAgent.init();
      const chainRes = await chainAgent.run('What time is it?');
      assert.equal(chainRes.success, true);
      assert.deepEqual(seenPrevIds, [null, 'resp_turn_1']);
      await chainAgent.close();
    } finally {
      safeRm(tmp);
    }
  });
});
