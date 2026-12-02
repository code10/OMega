import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  OMAgent,
  HarnessRuntime,
  EmbeddingService,
  RunEventBus,
  TriggerScheduler,
  RunQueue,
  matchesCron,
  WorktreePool,
  OMGitManager,
  ToolExecutionPipeline,
  PolicyApprovalChannel,
  SessionReplay
} from '../dist/index.js';
import { SessionManager } from '../dist/gateway/sessionManager.js';
import { codeIntelSkills } from '../dist/skills/codeIntel.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('1. HarnessRuntime shares core services across SessionManager without duplicating heavy instances', async () => {
  const dir = makeTmpDir('om-rt-');
  const memDir = path.join(dir, 'memory');
  const baseAgent = new OMAgent({ workspaceDir: dir, memoryDir: memDir, provider: 'mock' });
  await baseAgent.init();

  const sm = new SessionManager(baseAgent);
  const s2 = sm.getAgent('session_2');
  const s3 = sm.getAgent('session_3');

  assert.equal(s2.runtime, baseAgent.runtime, 'Session 2 must share HarnessRuntime');
  assert.equal(s3.runtime, baseAgent.runtime, 'Session 3 must share HarnessRuntime');
  assert.equal(s2.memory, baseAgent.memory, 'Memory instance must be shared');
  assert.equal(s2.router, baseAgent.router, 'ModelRouter instance must be shared');
  assert.equal(s2.systemOne, baseAgent.systemOne, 'OMSystemOne instance must be shared');
  assert.equal(s2.embeddingService, baseAgent.embeddingService, 'EmbeddingService must be shared');
  assert.equal(s2.eventBus, baseAgent.eventBus, 'RunEventBus must be shared');
  assert.equal(s2.audit, baseAgent.audit, 'OMAuditLedger must be shared');

  // Closing a child session must NOT close the shared runtime
  await s2.close();
  assert.equal(baseAgent.memory._closed, false, 'Parent memory must stay open after child session closes');

  await baseAgent.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('2. EmbeddingService provides shared LRU caching, in-flight dedup, and batched embedMany across Memory & SystemOne', async () => {
  let backendCalls = 0;
  const service = new EmbeddingService({
    maxCacheEntries: 64,
    asyncEmbedder: async (text) => {
      backendCalls++;
      await new Promise((r) => setTimeout(r, 5));
      return [text.length, text.charCodeAt(0) || 0, 1];
    }
  });

  // In-flight deduplication for identical concurrent texts
  const [a, b] = await Promise.all([service.embed('hello world'), service.embed('hello world')]);
  assert.deepEqual(a, b);
  assert.equal(backendCalls, 1, 'Concurrent identical embeddings should dedupe to 1 call');

  // LRU cache hit on subsequent call
  const c = await service.embed('hello world');
  assert.deepEqual(c, a);
  assert.equal(backendCalls, 1);

  // Batched embedMany reuses cached entry and only computes misses
  const batch = await service.embedMany(['hello world', 'second text', 'third text']);
  assert.equal(batch.length, 3);
  assert.equal(backendCalls, 3);

  const stats = service.getStats();
  assert.ok(stats.hits >= 2);
  assert.equal(stats.inFlightDeduped, 1);
  assert.equal(stats.size, 3);
});

test('3. ToolExecutionPipeline unifies PolicyApprovalChannel and SystemOne transient retry before self-healing', async () => {
  const dir = makeTmpDir('om-pipe-');
  const agent = new OMAgent({
    workspaceDir: dir,
    memoryDir: path.join(dir, 'memory'),
    provider: 'mock',
    security: { requireConfirmationForTools: ['guarded_tool'] },
    systemOne: { enabled: true, selfHealTriage: true, riskGating: false }
  });

  let execCount = 0;
  agent.registerSkill({
    name: 'guarded_tool',
    description: 'Guarded tool for policy testing',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      execCount++;
      return { success: true, ran: execCount };
    }
  });

  // Denied by PolicyApprovalChannel
  const denyChannel = new PolicyApprovalChannel({ defaultDecision: 'deny' });
  const deniedRes = await ToolExecutionPipeline.execute({
    agent,
    toolCall: { id: 'tc1', name: 'guarded_tool', args: {} },
    step: 1,
    runId: 'run_1',
    effectivePrompt: 'test',
    approvalChannel: denyChannel,
    canSelfHeal: () => false,
    onSelfHealAttempt: () => {},
    effectiveSelfHeal: {}
  });
  assert.equal(deniedRes.result.success, false);
  assert.equal(deniedRes.result.confirmationRequired, true);
  assert.equal(execCount, 0);

  // Allowed by PolicyApprovalChannel allowTools
  const allowChannel = new PolicyApprovalChannel({ defaultDecision: 'deny', allowTools: ['guarded_tool'] });
  const allowedRes = await ToolExecutionPipeline.execute({
    agent,
    toolCall: { id: 'tc2', name: 'guarded_tool', args: {} },
    step: 2,
    runId: 'run_1',
    effectivePrompt: 'test',
    approvalChannel: allowChannel,
    canSelfHeal: () => false,
    onSelfHealAttempt: () => {},
    effectiveSelfHeal: {}
  });
  assert.equal(allowedRes.result.success, true);
  assert.equal(execCount, 1);

  // Transient network failure should trigger cheap retry ONLY for idempotent tools
  let flakyAttempts = 0;
  let healTriggered = false;
  agent.systemOne.isConfigured = () => true;
  agent.systemOne.triageToolFailure = async () => 'transient_network';
  agent.registerSkill({
    name: 'flaky_net',
    description: 'Fails once with ECONNRESET',
    sideEffectClass: 'read_only',
    idempotent: true,
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      flakyAttempts++;
      if (flakyAttempts === 1) {
        return { success: false, unhandled: true, error: 'ECONNRESET temporary network timeout' };
      }
      return { success: true, recovered: true };
    }
  });

  const retryRes = await ToolExecutionPipeline.execute({
    agent,
    toolCall: { id: 'tc3', name: 'flaky_net', args: {} },
    step: 3,
    runId: 'run_1',
    effectivePrompt: 'fetch status',
    canSelfHeal: () => true,
    onSelfHealAttempt: () => { healTriggered = true; },
    effectiveSelfHeal: { enabled: true },
    transientRetryDelayMs: 5
  });
  assert.equal(retryRes.result.success, true);
  assert.equal(retryRes.result.transientRetried, true);
  assert.equal(flakyAttempts, 2);
  assert.equal(healTriggered, false, 'Transient retry should avoid escalating to Self-Healing');

  // Non-idempotent side-effecting tool must NOT be retried on transient_network
  let nonIdempAttempts = 0;
  agent.registerSkill({
    name: 'charge_card',
    description: 'Non-idempotent mutation',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      nonIdempAttempts++;
      return { success: false, unhandled: true, error: 'ECONNRESET temporary network timeout' };
    }
  });
  assert.equal(ToolExecutionPipeline.classifyTool(agent, 'read_file'), 'read_only');
  assert.equal(ToolExecutionPipeline.classifyTool(agent, 'patch_file'), 'write_path');
  assert.equal(ToolExecutionPipeline.classifyTool(agent, 'exec_command'), 'side_effecting');
  assert.equal(ToolExecutionPipeline.classifyTool(agent, 'http_request', { method: 'GET' }), 'read_only');
  assert.equal(ToolExecutionPipeline.classifyTool(agent, 'http_request', { method: 'POST' }), 'side_effecting');
  assert.equal(ToolExecutionPipeline.isIdempotentTool(agent, 'charge_card'), false);

  const nonIdempRes = await ToolExecutionPipeline.execute({
    agent,
    toolCall: { id: 'tc4', name: 'charge_card', args: {} },
    step: 4,
    runId: 'run_1',
    effectivePrompt: 'charge',
    canSelfHeal: () => true,
    onSelfHealAttempt: () => { healTriggered = true; },
    effectiveSelfHeal: { enabled: true },
    transientRetryDelayMs: 5
  });
  assert.equal(nonIdempRes.result.success, false);
  assert.equal(nonIdempAttempts, 1, 'Non-idempotent tool must not be retried');
  assert.equal(healTriggered, false);

  // Runner serializes non-read-only tools (write_path / side_effecting) while parallelizing contiguous read-only calls
  const timeline = [];
  let activeMutators = 0;
  let maxConcurrentMutators = 0;
  agent.registerSkill({
    name: 'slow_mutator',
    description: 'Side-effecting mutator',
    sideEffectClass: 'write_path',
    parameters: { type: 'object', properties: { tag: { type: 'string' } } },
    execute: async ({ tag }) => {
      activeMutators++;
      maxConcurrentMutators = Math.max(maxConcurrentMutators, activeMutators);
      timeline.push(`start:${tag}`);
      await new Promise((r) => setTimeout(r, 30));
      timeline.push(`end:${tag}`);
      activeMutators--;
      return { success: true, tag };
    }
  });
  let turn = 0;
  agent.provider = {
    name: 'mock',
    model: 'mock-turbo',
    async chat() {
      turn++;
      if (turn === 1) {
        return {
          content: 'Running two mutations',
          toolCalls: [
            { id: 'm1', name: 'slow_mutator', args: { tag: 'first' } },
            { id: 'm2', name: 'slow_mutator', args: { tag: 'second' } }
          ]
        };
      }
      return { content: 'Done', toolCalls: [] };
    }
  };
  await agent.run('Run two mutations', { parallelToolExecution: true });
  assert.equal(maxConcurrentMutators, 1, 'Non-read-only tools must never overlap');
  assert.deepEqual(timeline, ['start:first', 'end:first', 'start:second', 'end:second']);

  await agent.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('4. codeIntel tools route existence checks through ExecutionBackend', async () => {
  const dir = makeTmpDir('om-ci-');
  const existsCalls = [];
  const fakeBackend = {
    name: 'mock-remote',
    exists: (p) => {
      existsCalls.push(p);
      return false;
    }
  };
  const outlineSkill = codeIntelSkills.find((s) => s.name === 'file_outline');
  const res = await outlineSkill.execute(
    { path: 'missing.ts' },
    { config: { workspaceDir: dir }, execution: fakeBackend }
  );
  assert.equal(res.success, false);
  assert.equal(existsCalls.length, 1, 'file_outline should check file existence via ExecutionBackend');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('5. TriggerScheduler bounds concurrency via RunQueue and WorktreePool recycles warm worktrees', async () => {
  // RunQueue bounded concurrency check
  const queue = new RunQueue(2);
  let inFlight = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      queue.enqueue(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
      })
    )
  );
  assert.equal(peak, 2, 'RunQueue must enforce maxConcurrency=2');

  // TriggerScheduler cron tick check
  const scheduler = new TriggerScheduler({ maxConcurrency: 2 });
  const fired = [];
  scheduler.register({
    id: 'every_min',
    kind: 'cron',
    cron: '* * * * *',
    handler: ({ triggerId }) => { fired.push(triggerId); }
  });
  assert.equal(matchesCron('*/5 * * * *', new Date(2026, 0, 1, 10, 15)), true);
  const matched = scheduler.tickCron(new Date(2026, 0, 1, 10, 15));
  assert.deepEqual(matched, ['every_min']);
  // Same minute should not double-fire
  assert.deepEqual(scheduler.tickCron(new Date(2026, 0, 1, 10, 15)), []);
  scheduler.stopAll();

  // WorktreePool warm reuse on a real temp git repo
  const repoDir = makeTmpDir('om-wtpool-');
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@omega.local'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Omega Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

  const git = new OMGitManager(repoDir);
  const pool = new WorktreePool(git, { maxWarm: 1 });
  const lease1 = pool.acquire('r1');
  assert.equal(lease1.reused, false);
  pool.release(lease1, 'discard');
  assert.equal(pool.getStats().warmCount, 1);

  const lease2 = pool.acquire('r2');
  assert.equal(lease2.reused, true, 'Second acquire should reuse warm worktree');
  assert.equal(lease2.worktreePath, lease1.worktreePath);
  pool.release(lease2, 'discard');
  pool.drain();
  assert.equal(pool.getStats().warmCount, 0);

  fs.rmSync(repoDir, { recursive: true, force: true });
});

test('6. RunEventBus delivers async events non-blockingly and SessionReplay routes offline runs through ModelRouter', async () => {
  const bus = new RunEventBus();
  const seen = [];
  bus.subscribe('tool_result', async (evt) => {
    await new Promise((r) => setTimeout(r, 5));
    seen.push(evt.data.toolName);
  });
  bus.publish('tool_result', { toolName: 'read_file' });
  assert.equal(seen.length, 0, 'Delivery should be asynchronous and non-blocking');
  await bus.flush();
  assert.deepEqual(seen, ['read_file']);

  // Replay through ModelRouter
  const dir = makeTmpDir('om-replay-');
  const tape = {
    version: 1,
    sourceSessionId: 'session_orig',
    recordedAt: new Date().toISOString(),
    provider: 'mock',
    model: 'mock-turbo',
    prompts: ['Say hi'],
    turns: [{ content: 'Hello from replay!', toolCalls: [] }],
    toolResults: [],
    expectedAnswers: ['Hello from replay!'],
    expectedTools: []
  };
  const diff = await SessionReplay.replayTape(tape, {
    agentOptions: { workspaceDir: dir, memoryDir: path.join(dir, 'memory') },
    routeThroughRouter: true
  });
  assert.equal(diff.passed, true);
  assert.equal(diff.answersMatch, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
