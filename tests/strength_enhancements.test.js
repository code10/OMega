import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillRegistry } from '../dist/skills/index.js';
import { isPureConversationalPrompt } from '../dist/agent/runnerHelpers.js';
import { parseLocalToolCalls } from '../dist/providers/localDirect.js';
import { OMAgent } from '../dist/agent.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Session-Driven Strength Enhancements (Batch read_file, patch_file hints, Pure-Chat Tool Trimming)', () => {
  it('1. read_file supports parallel multi-file batch reads (`paths`) with hashlines', async () => {
    const tmp = makeTempDir('om-batch-read-');
    try {
      fs.writeFileSync(path.join(tmp, 'a.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'b.ts'), 'export function hi() { return "ok"; }\n', 'utf8');

      const reg = new SkillRegistry();
      const res = await reg.execute('read_file', { paths: ['a.ts', 'b.ts'], hashlines: true }, { config: { workspaceDir: tmp } });
      assert.equal(res.success, true);
      assert.equal(res.batch, true);
      assert.equal(res.files.length, 2);
      assert.equal(res.files[0].success, true);
      assert.equal(res.files[1].success, true);
      assert.match(res.files[0].content, /^1:[0-9a-f]{2}\| export const a = 1;/);
      assert.match(res.files[1].content, /^1:[0-9a-f]{2}\| export function hi/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2. patch_file returns closest matching lines with fresh hashline anchors when targetText misses', async () => {
    const tmp = makeTempDir('om-patch-hint-');
    try {
      const target = path.join(tmp, 'auth.ts');
      fs.writeFileSync(
        target,
        [
          'export function verifyToken(token: string) {',
          '  if (!token) return false;',
          '  return token.startsWith("valid_");',
          '}',
          ''
        ].join('\n'),
        'utf8'
      );

      const reg = new SkillRegistry();
      const res = await reg.execute(
        'patch_file',
        {
          path: 'auth.ts',
          targetText: 'return token.startsWith("wrong_prefix");',
          replacementText: 'return token.startsWith("ok_");'
        },
        { config: { workspaceDir: tmp } }
      );
      assert.equal(res.success, false);
      assert.ok(typeof res.hint === 'string' && res.hint.includes('Closest lines around line 3:'));
      assert.match(res.hint, /3:[0-9a-f]{2}\|   return token\.startsWith\("valid_"\);/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('3. Trims heavy tool schemas on unambiguous pure-conversational greetings while keeping tools for coding tasks', async () => {
    assert.equal(isPureConversationalPrompt('good morning my friend'), true);
    assert.equal(isPureConversationalPrompt('hello'), true);
    assert.equal(isPureConversationalPrompt('thanks!'), true);
    assert.equal(isPureConversationalPrompt('Fix the bug in src/auth.ts'), false);
    assert.equal(isPureConversationalPrompt('can you rate my harness?'), false);
    assert.equal(isPureConversationalPrompt('hello, please read package.json'), false);

    let seenToolsCount = -1;
    const captureProvider = {
      name: 'mock',
      model: 'mock-fast',
      async chat(params) {
        seenToolsCount = Array.isArray(params.tools) ? params.tools.length : 0;
        return { content: 'Good morning!', toolCalls: [], usage: { total_tokens: 15 } };
      }
    };

    const tmp = makeTempDir('om-chat-trim-');
    const agent = new OMAgent({
      workspaceDir: tmp,
      memoryDir: path.join(tmp, '.mem'),
      providerInstance: captureProvider
    });
    try {
      await agent.init();
      await agent.run('good morning my friend');
      assert.equal(seenToolsCount, 0, 'pure greeting should omit heavy tool schemas');

      await agent.run('Read package.json and check version');
      assert.ok(seenToolsCount > 10, 'coding task should receive full tool schemas');
    } finally {
      await agent.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('4. parseLocalToolCalls extracts <tool_call> JSON blocks for local safetensors/ONNX models', () => {
    const raw = 'Let me check that file.\n<tool_call>{"name":"read_file","args":{"path":"package.json"}}</tool_call>';
    const parsed = parseLocalToolCalls(raw);
    assert.equal(parsed.content, 'Let me check that file.');
    assert.equal(parsed.toolCalls.length, 1);
    assert.equal(parsed.toolCalls[0].name, 'read_file');
    assert.deepEqual(parsed.toolCalls[0].args, { path: 'package.json' });

    // Plain text without tool calls passes through untouched
    const plain = parseLocalToolCalls('Just a normal answer.');
    assert.equal(plain.content, 'Just a normal answer.');
    assert.equal(plain.toolCalls.length, 0);
  });
});
