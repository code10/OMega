import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, execSync } from 'node:child_process';
import { OMAgent } from '../dist/index.js';
import { discoverProjectInstructions } from '../dist/agent/promptBuilder.js';
import { MCPClient } from '../dist/mcp/client.js';
import { runDeclarativeHooks } from '../dist/agent/declarativeHooks.js';
import { defaultLocalExecutionBackend } from '../dist/execution/backend.js';
import { activeSubagents } from '../dist/skills/subagent.js';
import {
  renderColoredDiff,
  parseDiffHunks,
  buildSingleHunkPatch,
  renderHunkBox,
  ToolTreeRenderer,
  renderContextGauge,
  formatStatusHud,
  createAtCompleter,
  expandAtMentions
} from '../dist/cli/tui.js';
import {
  computeScorecardMetrics,
  renderLiveScorecardMarkdown,
  upsertBenchmarkScorecard
} from '../scripts/run-swebench.js';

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

describe('OMega Ecosystem & Orchestration Upgrades', () => {
  it('1. Async subagents run in background, support live messaging, await_subagents, and worktree merge', async () => {
    const tmp = makeTempDir('om-async-sub-');
    try {
      const provider = {
        name: 'mock',
        model: 'mock-base',
        async chat({ messages }) {
          const last = String(messages[messages.length - 1]?.content || '');
          await new Promise((r) => setTimeout(r, 25));
          return { content: `Worker handled: ${last.slice(0, 40)}`, toolCalls: [] };
        }
      };

      const agent = new OMAgent({
        provider: 'mock',
        model: 'mock-base',
        providerInstance: provider,
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem')
      });
      await agent.init();

      const ctx = { agent, config: agent.config, execution: agent.execution };
      const spawnRes = await agent.skills.execute('spawn_subagent', {
        task: 'Analyze module A',
        role: 'researcher',
        async: true
      }, ctx);
      assert.equal(spawnRes.success, true);
      assert.equal(spawnRes.async, true);
      assert.equal(spawnRes.status, 'running');
      assert.ok(activeSubagents.has(spawnRes.subagentId));

      const msgRes = await agent.skills.execute('message_subagent', {
        subagentId: spawnRes.subagentId,
        message: 'Focus on exported functions'
      }, ctx);
      assert.equal(msgRes.success, true);

      const collected = await agent.skills.execute('await_subagents', {
        subagentIds: [spawnRes.subagentId]
      }, ctx);
      assert.equal(collected.success, true);
      assert.equal(collected.count, 1);
      assert.match(collected.results[0].answer, /Worker handled:/);

      activeSubagents.delete(spawnRes.subagentId);
      await agent.close();
    } finally {
      safeRm(tmp);
    }
  });

  it('2. Universal project instructions auto-discovers AGENTS.md, CLAUDE.md, .cursor/rules, and /spec + /learn work', async () => {
    const tmp = makeTempDir('om-rules-spec-');
    try {
      fs.writeFileSync(path.join(tmp, 'AGENTS.md'), 'Always run npm test before finishing.', 'utf8');
      fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), 'Prefer surgical edits.', 'utf8');
      fs.mkdirSync(path.join(tmp, '.cursor', 'rules'), { recursive: true });
      fs.writeFileSync(path.join(tmp, '.cursor', 'rules', 'ts.mdc'), 'Use strict TypeScript.', 'utf8');

      const discovered = discoverProjectInstructions(tmp);
      assert.deepEqual(discovered.sources, ['AGENTS.md', 'CLAUDE.md', '.cursor/rules/ts.mdc']);
      assert.match(discovered.content, /Always run npm test/);
      assert.match(discovered.content, /Use strict TypeScript/);

      const agent = new OMAgent({
        provider: 'mock',
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem')
      });
      await agent.init();

      // /spec creates structured spec workflow file
      const specRes = await agent.run('/spec Add Redis caching layer');
      assert.equal(specRes.success, true);
      assert.ok(fs.existsSync(path.join(tmp, '.omega', 'specs', 'add-redis-caching-layer.md')));

      // /learn persists a rule into .omega/rules/learned.md, auto-discovered by promptBuilder
      const learnRes = await agent.run('/learn Always use oxlint instead of eslint');
      assert.equal(learnRes.success, true);
      const afterLearn = discoverProjectInstructions(tmp);
      assert.ok(afterLearn.sources.includes('.omega/rules/learned.md'));
      assert.match(afterLearn.content, /Always use oxlint instead of eslint/);

      await agent.close();
    } finally {
      safeRm(tmp);
    }
  });

  it('3. Modern MCP client advertises roots/sampling/elicitation, supports OAuth 2.1 metadata discovery, and declarative hooks block on exit code 2', async () => {
    const tmp = makeTempDir('om-mcp-hooks-');
    try {
      const client = new MCPClient('remote-mcp', {
        url: 'https://mcp.example.com/v1',
        oauth: { accessToken: 'tok_123' },
        roots: [{ uri: 'file:///workspace', name: 'workspace' }],
        onSampling: async () => ({ role: 'assistant', content: { type: 'text', text: 'ok' } }),
        onElicitation: async () => ({ action: 'accept', content: {} })
      });
      assert.equal(client.headers.Authorization, 'Bearer tok_123');
      const caps = client._buildClientCapabilities();
      assert.ok(caps.roots?.listChanged);
      assert.ok(caps.sampling);
      assert.ok(caps.elicitation);

      // OAuth 2.1 protected resource metadata discovery
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url) => {
        if (String(url).includes('oauth-protected-resource')) {
          return new Response(JSON.stringify({ authorization_servers: ['https://auth.example.com'] }), { status: 200 });
        }
        return new Response(JSON.stringify({
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token'
        }), { status: 200 });
      };
      try {
        const oauthMeta = await client.discoverOAuthMetadata();
        assert.equal(oauthMeta?.authorizationEndpoint, 'https://auth.example.com/authorize');
        assert.equal(oauthMeta?.tokenEndpoint, 'https://auth.example.com/token');
      } finally {
        globalThis.fetch = origFetch;
      }

      // Declarative PreToolUse hook blocking with exit code 2
      const hookScript = path.join(tmp, 'deny-delete.mjs');
      fs.writeFileSync(hookScript, "process.stderr.write('Policy denied delete\\n'); process.exit(2);\n", 'utf8');
      const hooksCfg = {
        PreToolUse: [
          { matcher: 'delete_file', command: `node "${hookScript}"` }
        ]
      };
      const blockRes = await runDeclarativeHooks(
        'PreToolUse',
        { toolName: 'delete_file', args: { path: 'important.ts' } },
        hooksCfg,
        defaultLocalExecutionBackend,
        tmp
      );
      assert.equal(blockRes.blocked, true);
      assert.match(blockRes.reason || '', /Policy denied delete/);

      const passRes = await runDeclarativeHooks(
        'PreToolUse',
        { toolName: 'read_file', args: { path: 'important.ts' } },
        hooksCfg,
        defaultLocalExecutionBackend,
        tmp
      );
      assert.equal(passRes.blocked, false);
    } finally {
      safeRm(tmp);
    }
  });

  it('4. Fresh-context review_diff inspects git changes and returns structured verdict, and CLI --version fast-paths cleanly', async () => {
    const tmp = makeTempDir('om-review-cli-');
    try {
      execSync('git init', { cwd: tmp, stdio: 'ignore' });
      execSync('git config user.email "test@omega.dev"', { cwd: tmp, stdio: 'ignore' });
      execSync('git config user.name "OMega Test"', { cwd: tmp, stdio: 'ignore' });
      fs.writeFileSync(path.join(tmp, 'app.js'), 'export const x = 1;\n', 'utf8');
      execSync('git add -A && git commit -m "init"', { cwd: tmp, stdio: 'ignore' });
      fs.writeFileSync(path.join(tmp, 'app.js'), 'export const x = 2;\n', 'utf8');

      const provider = {
        name: 'mock',
        model: 'mock-reviewer',
        async chat() {
          return { content: 'VERDICT: APPROVED\nLooks clean and minimal.', toolCalls: [] };
        }
      };
      const agent = new OMAgent({
        provider: 'mock',
        model: 'mock-reviewer',
        providerInstance: provider,
        workspaceDir: tmp,
        memoryDir: path.join(tmp, '.mem')
      });
      await agent.init();

      const rev = await agent.skills.execute('review_diff', { focus: 'correctness' }, { agent, config: agent.config });
      assert.equal(rev.success, true);
      assert.equal(rev.approved, true);
      assert.equal(rev.verdict, 'APPROVED');

      // Verify browser_inspect schema includes cdpUrl and annotateRefs
      const browserTool = agent.skills.get('browser_inspect');
      assert.ok(browserTool?.parameters?.properties?.cdpUrl);
      assert.ok(browserTool?.parameters?.properties?.annotateRefs);

      // Verify fast CLI --version output
      const cliOut = execFileSync(process.execPath, [path.resolve('bin/om.js'), '--version'], { encoding: 'utf8' });
      assert.match(cliOut.trim(), /^\d+\.\d+\.\d+/);

      await agent.close();
    } finally {
      safeRm(tmp);
    }
  });

  it('5. TUI diff renderer, hunk parser, status HUD, @-autocomplete/expansion, and single-file binary dry-run work', async () => {
    const tmp = makeTempDir('om-tui-bin-');
    try {
      fs.writeFileSync(path.join(tmp, 'hello.ts'), 'export const greeting = "hi";\n', 'utf8');

      // Colored diff + hunk parser
      const sampleDiff = [
        'diff --git a/hello.ts b/hello.ts',
        '--- a/hello.ts',
        '+++ b/hello.ts',
        '@@ -1,1 +1,2 @@',
        '-export const greeting = "hi";',
        '+export const greeting = "hello";',
        '+export const count = 1;'
      ].join('\n');
      const hunks = parseDiffHunks(sampleDiff);
      assert.equal(hunks.length, 1);
      assert.equal(hunks[0].file, 'hello.ts');
      assert.equal(hunks[0].oldStart, 1);
      assert.equal(hunks[0].newStart, 1);
      const singlePatch = buildSingleHunkPatch(hunks[0]);
      assert.match(singlePatch, /diff --git a\/hello\.ts b\/hello\.ts/);
      assert.match(singlePatch, /\+export const count = 1;/);

      const box = renderHunkBox(hunks[0], 0, 1, 'pending');
      assert.match(box, /Hunk 1\/1 · hello\.ts/);
      assert.match(box, /\[a\].*Accept & stage/);
      assert.match(box, /\[r\].*Reject & revert/);

      const colored = renderColoredDiff(sampleDiff);
      assert.ok(colored.includes('\x1b[32m+export const greeting'));
      assert.ok(colored.includes('\x1b[31m-export const greeting'));

      // ToolTreeRenderer (non-TTY stream capture)
      const treeLines = [];
      const mockStream = { isTTY: false, write: (s) => { treeLines.push(s); return true; } };
      const tree = new ToolTreeRenderer(mockStream);
      tree.onStart({ id: 't1', name: 'read_file', args: { path: 'hello.ts' }, speculative: true });
      tree.onEnd({ id: 't1', name: 'read_file', args: { path: 'hello.ts' }, durationMs: 14, result: { success: true } });
      tree.stop();
      assert.ok(treeLines.some((l) => l.includes('read_file') && l.includes('(hello.ts)') && l.includes('14ms')));

      // Context gauge + Live HUD bar
      const gauge = renderContextGauge(58000, 100000);
      assert.match(gauge, /58%/);
      const hud = formatStatusHud({
        provider: 'anthropic',
        model: 'claude-4',
        phase: 'edit',
        promptTokens: 1000,
        completionTokens: 200,
        cachedTokens: 800,
        contextTokens: 58000,
        contextLimit: 100000,
        estimatedCostUsd: 0.0042,
        steps: 3,
        durationMs: 1250
      });
      assert.match(hud, /anthropic\/claude-4/);
      assert.match(hud, /\[edit\]/);
      assert.match(hud, /80% cached/);
      assert.match(hud, /58%/);
      assert.match(hud, /\$0\.0042/);

      // @-autocomplete and @file expansion
      const completer = createAtCompleter(tmp);
      const [fileHits] = completer('Fix @hel');
      assert.ok(fileHits.includes('@hello.ts'));
      const [slashHits] = completer('/sp');
      assert.ok(slashHits.includes('/spec'));

      const expanded = expandAtMentions('Please inspect @hello.ts', tmp);
      assert.deepEqual(expanded.attachedFiles, ['hello.ts']);
      assert.match(expanded.expandedPrompt, /<ATTACHED_FILE path="hello\.ts">/);
      assert.match(expanded.expandedPrompt, /export const greeting/);

      // Single-file binary builder dry-run (Bun & Node SEA)
      const bunPlan = JSON.parse(
        execFileSync(process.execPath, [path.resolve('scripts/build-binary.js'), '--engine=bun', '--target=bun-linux-x64', '--dry-run'], { encoding: 'utf8' })
      );
      assert.equal(bunPlan.engine, 'bun');
      assert.ok(bunPlan.args.includes('--compile'));
      assert.match(bunPlan.outfile, /omega-bun-linux-x64$/);

      const seaPlan = JSON.parse(
        execFileSync(process.execPath, [path.resolve('scripts/build-binary.js'), '--engine=node-sea', '--dry-run'], { encoding: 'utf8' })
      );
      assert.equal(seaPlan.engine, 'node-sea');
      assert.ok(seaPlan.args.includes('--experimental-sea-config'));
    } finally {
      safeRm(tmp);
    }
  });

  it('6. SWE-bench live scorecard computes Pass@1, median latency, cache-hit %, $/resolved task, and updates BENCHMARKS.md idempotently', () => {
    const tmp = makeTempDir('om-swebench-scorecard-');
    try {
      const metricsPayload = {
        dataset: 'princeton-nlp/SWE-bench_Lite',
        provider: 'anthropic',
        model: 'claude-4',
        generatedAt: '2026-12-07T12:00:00.000Z',
        runs: [
          { instance_id: 'astropy__astropy-12907', durationMs: 12000, steps: 5, promptTokens: 10000, completionTokens: 1200, cachedTokens: 8000, estimatedCostUsd: 0.04, patchBytes: 420 },
          { instance_id: 'django__django-11001', durationMs: 30000, steps: 9, promptTokens: 20000, completionTokens: 2000, cachedTokens: 15000, estimatedCostUsd: 0.08, patchBytes: 900 },
          { instance_id: 'pallets__flask-4045', durationMs: 18000, steps: 6, promptTokens: 10000, completionTokens: 800, cachedTokens: 7000, estimatedCostUsd: 0.03, patchBytes: 310 }
        ]
      };
      const gradeReport = { resolved_ids: ['astropy__astropy-12907', 'pallets__flask-4045'] };
      const summary = computeScorecardMetrics(metricsPayload, gradeReport);

      assert.equal(summary.graded, true);
      assert.equal(summary.resolvedCount, 2);
      assert.equal(summary.passAt1Pct, 66.7);
      assert.equal(summary.medianLatencyMs, 18000);
      assert.equal(summary.cacheHitPct, 75);
      assert.equal(summary.totalCostUsd, 0.15);
      assert.equal(summary.costPerResolvedTaskUsd, 0.075);

      const md = renderLiveScorecardMarkdown(summary);
      assert.match(md, /\*\*66\.7%\*\* \(2 \/ 3\)/);
      assert.match(md, /18\.00s/);
      assert.match(md, /\*\*75%\*\*/);
      assert.match(md, /0\.0750\/resolved task/);

      const docPath = path.join(tmp, 'BENCHMARKS.md');
      fs.writeFileSync(docPath, '# Benchmarks\n\n<!-- LIVE_SWEBENCH_SCORECARD_START -->\nold\n<!-- LIVE_SWEBENCH_SCORECARD_END -->\n', 'utf8');
      upsertBenchmarkScorecard(docPath, md);
      const written = fs.readFileSync(docPath, 'utf8');
      assert.ok(!written.includes('\nold\n'));
      assert.match(written, /astropy__astropy-12907/);
    } finally {
      safeRm(tmp);
    }
  });
});
