import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createTempWorkspace } from './helpers/testHarness.js';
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

describe('CLI & Interactive TUI Unit Contracts (tui.ts & bin/om.js)', () => {
  it('1. Parses unified git diffs into standalone hunks and renders ANSI diff/hunk boxes', () => {
    const sampleDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,3 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      ' export { a, b };'
    ].join('\n');

    const colored = renderColoredDiff(sampleDiff);
    assert.ok(colored.includes('src/app.ts'));
    assert.ok(colored.includes('+const b = 3;'));
    assert.ok(renderColoredDiff('').includes('(no diff)'));

    const hunks = parseDiffHunks(sampleDiff);
    assert.equal(hunks.length, 1);
    assert.equal(hunks[0].file, 'src/app.ts');
    assert.equal(hunks[0].oldStart, 1);
    assert.equal(hunks[0].newStart, 1);

    const patch = buildSingleHunkPatch(hunks[0]);
    assert.ok(patch.includes('--- a/src/app.ts'));
    assert.ok(patch.includes('+const b = 3;'));

    const box = renderHunkBox(hunks[0], 0, 1, 'accepted');
    assert.ok(box.includes('Hunk 1/1'));
    assert.ok(box.includes('[ACCEPTED]'));
  });

  it('2. ToolTreeRenderer renders clean non-TTY and TTY trees and stops timers cleanly', () => {
    const chunks = [];
    const fakeStream = {
      isTTY: false,
      write(str) {
        chunks.push(String(str));
        return true;
      }
    };
    const tree = new ToolTreeRenderer(fakeStream);
    tree.onStart({ id: 't1', name: 'read_file', args: { path: 'package.json' }, speculative: true });
    tree.onEnd({ id: 't1', name: 'read_file', args: { path: 'package.json' }, durationMs: 12, result: { success: true } });
    tree.onStart({ id: 't2', name: 'exec_command', args: { command: 'npm test' } });
    tree.onEnd({ id: 't2', name: 'exec_command', args: { command: 'npm test' }, durationMs: 45, result: { success: false } });
    tree.stop();

    const out = chunks.join('');
    assert.ok(out.includes('read_file'));
    assert.ok(out.includes('package.json'));
    assert.ok(out.includes('12ms'));
    assert.ok(out.includes('✕'));
  });

  it('3. renderContextGauge and formatStatusHud format cache %, context bar, cost, and duration', () => {
    const gauge = renderContextGauge(90000, 100000);
    assert.ok(gauge.includes('90%'));
    assert.equal(renderContextGauge(100, 0), '');

    const hud = formatStatusHud({
      provider: 'openrouter',
      model: 'openrouter/free',
      phase: 'code',
      promptTokens: 2000,
      completionTokens: 400,
      cachedTokens: 1000,
      contextTokens: 2400,
      contextLimit: 128000,
      estimatedCostUsd: 0.0042,
      steps: 3,
      durationMs: 1850
    });
    assert.ok(hud.includes('openrouter/openrouter/free'));
    assert.ok(hud.includes('50% cached'));
    assert.ok(hud.includes('$0.0042'));
    assert.ok(hud.includes('3 steps'));
    assert.ok(hud.includes('1.85s'));
  });

  it('4. createAtCompleter and expandAtMentions expand @file mentions safely while blocking traversal', () => {
    const { dir, cleanup } = createTempWorkspace('om-tui-at-');
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'hello.ts'), 'export const hi = 42;\n', 'utf8');

      const completer = createAtCompleter(dir);
      const [slashHits] = completer('/str');
      assert.ok(slashHits.includes('/strategy'));

      const [atHits] = completer('inspect @src/hel');
      assert.ok(atHits.some((h) => h.includes('src/hello.ts')));

      const expanded = expandAtMentions('Explain @src/hello.ts and ignore @../../etc/passwd', dir);
      assert.deepEqual(expanded.attachedFiles, ['src/hello.ts']);
      assert.ok(expanded.expandedPrompt.includes('export const hi = 42;'));
      assert.ok(!expanded.expandedPrompt.includes('root:x:0:0'));
    } finally {
      cleanup();
    }
  });

  it('5. CLI bin/om.js fast-path --version and --help document new routing/context flags', () => {
    const ver = execFileSync(process.execPath, ['bin/om.js', '--version'], { encoding: 'utf8' }).trim();
    assert.match(ver, /^\d+\.\d+\.\d+/);

    const help = execFileSync(process.execPath, ['bin/om.js', '--help'], { encoding: 'utf8' });
    assert.ok(help.includes('--strategy'));
    assert.ok(help.includes('--style'));
    assert.ok(help.includes('--sticky'));
    assert.ok(help.includes('--no-compression'));
    assert.ok(help.includes('--no-setup'));
  });
});
