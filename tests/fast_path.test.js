import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OMAgent,
  FastPathRouter,
  EmbeddingService,
  PolicyApprovalChannel
} from '../dist/index.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCountingProvider(reply = 'LLM handled this') {
  let calls = 0;
  return {
    name: 'mock-counting',
    model: 'mock-1',
    get calls() {
      return calls;
    },
    async chat() {
      calls++;
      return {
        content: reply,
        toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
      };
    }
  };
}

test('FastPathRouter: built-in routes answer with 0 LLM calls and emit fast_path_hit telemetry', async () => {
  const dir = makeTmpDir('om-fp-builtin-');
  const provider = makeCountingProvider();
  const agent = new OMAgent({
    workspaceDir: dir,
    memoryDir: path.join(dir, 'memory'),
    provider: 'mock',
    providerInstance: provider,
    fastPath: { enabled: true }
  });
  await agent.init();

  const busEvents = [];
  agent.eventBus.subscribe('fast_path_hit', (evt) => {
    busEvents.push(evt);
  });

  const res = await agent.run('What time is it?');
  assert.equal(res.success, true);
  assert.equal(res.fastPathUsed, true);
  assert.equal(res.fastPathRouteId, 'builtin:current_time');
  assert.equal(res.zeroToken, true);
  assert.equal(res.totalSteps, 0);
  assert.equal(provider.calls, 0, 'LLM provider must NOT be called on fast-path hit');
  assert.match(res.content, /Current time:/i);
  assert.equal(busEvents.length, 1);
  assert.equal(busEvents[0].data.routeId, 'builtin:current_time');
  assert.equal(busEvents[0].data.zeroToken, true);

  const sysRes = await agent.run('show system info');
  assert.equal(sysRes.fastPathUsed, true);
  assert.equal(sysRes.fastPathRouteId, 'builtin:system_info');
  assert.equal(provider.calls, 0);

  await agent.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Guardrail 1: rejects long, multi-line, and compound/reasoning prompts (no false positives)', async () => {
  const router = new FastPathRouter({ enabled: true });

  // Compound / multi-step prompt containing a built-in trigger substring
  const compound = await router.match('check git status and fix any merge conflicts');
  assert.equal(compound.matched, false);
  assert.equal(compound.rejectedReason, 'complex_prompt');

  // Reasoning prompt
  const whyPrompt = await router.match('explain why git status shows untracked files');
  assert.equal(whyPrompt.matched, false);
  assert.equal(whyPrompt.rejectedReason, 'complex_prompt');

  // Multi-line prompt
  const multiLine = await router.match('git status\nplease check');
  assert.equal(multiLine.matched, false);
  assert.equal(multiLine.rejectedReason, 'multi_line');

  // Over-length prompt (> 120 chars)
  const tooLong = await router.match('git status ' + 'a'.repeat(130));
  assert.equal(tooLong.matched, false);
  assert.equal(tooLong.rejectedReason, 'too_long');

  // End-to-end: compound prompt MUST fall through to the LLM provider
  const dir = makeTmpDir('om-fp-g1-');
  const provider = makeCountingProvider('LLM fixed the conflict');
  const agent = new OMAgent({
    workspaceDir: dir,
    memoryDir: path.join(dir, 'memory'),
    provider: 'mock',
    providerInstance: provider,
    fastPath: { enabled: true }
  });
  await agent.init();

  const res = await agent.run('check git status and fix any merge conflicts', { disableFailover: true });
  assert.equal(res.fastPathUsed, undefined);
  assert.equal(provider.calls, 1, 'Compound prompt must fall through to LLM');
  assert.equal(res.content, 'LLM fixed the conflict');

  await agent.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Guardrail 2: semantic routes require BOTH high confidence (>= 0.85) AND clear margin (>= 0.12)', async () => {
  // Deterministic 2D embedder to test exact cosine similarity and margin math
  const vectors = {
    'order status lookup': [1, 0],
    'refund status lookup': [0.97, 0.24], // cosine sim with [1, 0] is 0.97 (very close!)
    'check my order': [0.99, 0.14],       // sim with order=0.99, sim with refund=0.994 -> ambiguous tie!
    'billing invoice': [0, 1],
    'download invoice': [0.05, 0.998]     // sim with invoice=0.998, sim with order=0.05 -> clear winner!
  };
  const embeddingService = new EmbeddingService({
    asyncEmbedder: async (text) => vectors[text] || [0.5, 0.5]
  });

  const router = new FastPathRouter({ includeBuiltins: false }, { embeddingService });
  router.register({
    id: 'order_lookup',
    examples: ['order status lookup'],
    threshold: 0.85,
    minMargin: 0.12,
    execute: () => 'Order #123 shipped'
  });
  router.register({
    id: 'refund_lookup',
    examples: ['refund status lookup'],
    threshold: 0.85,
    minMargin: 0.12,
    execute: () => 'Refund pending'
  });
  router.register({
    id: 'invoice_lookup',
    examples: ['billing invoice'],
    threshold: 0.85,
    minMargin: 0.12,
    execute: () => 'Invoice PDF ready'
  });

  // Ambiguous tie: both order_lookup and refund_lookup score > 0.98 (margin < 0.12) -> MUST reject!
  const ambiguous = await router.match('check my order');
  assert.equal(ambiguous.matched, false);
  assert.equal(ambiguous.rejectedReason, 'ambiguous_margin');

  // Clear winner: invoice_lookup scores ~0.998, next best is ~0.29 (margin > 0.7) -> MUST match!
  const clear = await router.match('download invoice');
  assert.equal(clear.matched, true);
  assert.equal(clear.strategy, 'semantic');
  assert.equal(clear.route.id, 'invoice_lookup');
  assert.ok(clear.confidence >= 0.85);
  assert.ok(clear.margin >= 0.12);
});

test('Guardrail 3: custom validate() hook rejects missing/invalid arguments and falls back to LLM', async () => {
  const dir = makeTmpDir('om-fp-g3-');
  const provider = makeCountingProvider('LLM asked for order ID');
  const agent = new OMAgent({
    workspaceDir: dir,
    memoryDir: path.join(dir, 'memory'),
    provider: 'mock',
    providerInstance: provider,
    fastPath: { enabled: true }
  });
  await agent.init();

  agent.registerFastPath({
    id: 'order_by_id',
    patterns: [/^order\s+status(?:\s+([A-Z0-9-]+))?$/i],
    validate: (_prompt, match) => Boolean(match?.[1] && /^ORD-\d+$/.test(match[1])),
    execute: ({ match }) => `Order ${match[1]} is out for delivery.`
  });

  // Valid order ID -> fast-path hit (0 LLM calls)
  const hit = await agent.run('order status ORD-4242', { disableFailover: true });
  assert.equal(hit.fastPathUsed, true);
  assert.equal(hit.content, 'Order ORD-4242 is out for delivery.');
  assert.equal(provider.calls, 0);

  // Missing/invalid order ID -> validate() returns false -> falls through to LLM
  const miss = await agent.run('order status INVALID', { disableFailover: true });
  assert.equal(miss.fastPathUsed, undefined);
  assert.equal(provider.calls, 1);
  assert.equal(miss.content, 'LLM asked for order ID');

  await agent.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Guardrail 4 & 5: mutating fast-path requires ApprovalChannel and disableFastPath bypasses router', async () => {
  const dir = makeTmpDir('om-fp-g45-');
  const provider = makeCountingProvider('LLM fallback response');
  const agent = new OMAgent({
    workspaceDir: dir,
    memoryDir: path.join(dir, 'memory'),
    provider: 'mock',
    providerInstance: provider,
    fastPath: { enabled: true }
  });
  await agent.init();

  let mutated = 0;
  agent.registerFastPath({
    id: 'clear_cache',
    patterns: [/^purge\s+cache$/i],
    mutates: true,
    execute: () => {
      mutated++;
      return 'Cache purged.';
    }
  });

  // Denied by PolicyApprovalChannel
  const denied = await agent.run('purge cache', {
    approvalChannel: new PolicyApprovalChannel({ defaultDecision: 'deny' })
  });
  assert.equal(denied.fastPathUsed, true);
  assert.equal(denied.success, false);
  assert.equal(mutated, 0);

  // Approved by PolicyApprovalChannel
  const approved = await agent.run('purge cache', {
    approvalChannel: new PolicyApprovalChannel({ defaultDecision: 'allow' })
  });
  assert.equal(approved.fastPathUsed, true);
  assert.equal(approved.success, true);
  assert.equal(mutated, 1);

  // Guardrail 5: disableFastPath forces full LLM even for a built-in match
  const bypassed = await agent.run('What time is it?', { disableFastPath: true, disableFailover: true });
  assert.equal(bypassed.fastPathUsed, undefined);
  assert.equal(provider.calls, 1);
  assert.equal(bypassed.content, 'LLM fallback response');

  await agent.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
