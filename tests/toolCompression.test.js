import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripAnsiAndControl,
  collapseRepeatedLines,
  compressTestRunnerOutput,
  compressBuildOutput,
  compactTabularArrays,
  compressToolOutput,
  evictDuplicateToolOutputs
} from '../dist/agent/toolCompression.js';
import { compactHistoryIfNeeded } from '../dist/agent/compaction.js';
import { OMAgent } from '../dist/agent.js';

describe('toolCompression', () => {
  it('strips ANSI escape sequences and resolves carriage-return progress bars', () => {
    const raw = '\u001b[32mPASS\u001b[0m\r\nDownloading 10%\rDownloading 50%\rDownloading 100%\n\n\n\nDone!';
    const cleaned = stripAnsiAndControl(raw);
    assert.equal(cleaned, 'PASS\nDownloading 100%\n\nDone!');
  });

  it('collapses 3+ consecutive identical lines while preserving non-repeating lines', () => {
    const raw = [
      'header',
      'WARN: deprecated api',
      'WARN: deprecated api',
      'WARN: deprecated api',
      'WARN: deprecated api',
      'footer'
    ].join('\n');
    const collapsed = collapseRepeatedLines(raw);
    assert.ok(collapsed.includes('WARN: deprecated api'));
    assert.ok(collapsed.includes('repeated 3 more times'));
    assert.ok(collapsed.includes('header'));
    assert.ok(collapsed.includes('footer'));
  });

  it('compresses passing test lines while preserving 100% of failures and summary', () => {
    const passing = Array.from({ length: 18 }, (_, i) => `✔ test case number ${i + 1} (1.2ms)`);
    const raw = [
      ...passing,
      '✖ failing auth test (4.5ms)',
      '  AssertionError [ERR_ASSERTION]: Expected 200 to equal 401',
      '    at file:///src/auth.test.js:42:10',
      'ℹ tests 19',
      'ℹ pass 18',
      'ℹ fail 1'
    ].join('\n');

    const compressed = compressTestRunnerOutput(raw, 'npm test');
    assert.ok(compressed.length < raw.length, 'should reduce output size');
    assert.ok(compressed.includes('18 passing test lines omitted'));
    assert.ok(compressed.includes('✖ failing auth test'));
    assert.ok(compressed.includes('AssertionError [ERR_ASSERTION]: Expected 200 to equal 401'));
    assert.ok(compressed.includes('at file:///src/auth.test.js:42:10'));
    assert.ok(compressed.includes('ℹ fail 1'));
  });

  it('strips noisy install/build progress lines while keeping warnings and errors', () => {
    const raw = [
      'npm http fetch GET 200 https://registry.npmjs.org/foo 120ms',
      'npm http fetch GET 200 https://registry.npmjs.org/bar 115ms',
      'npm http fetch GET 200 https://registry.npmjs.org/baz 110ms',
      'npm http fetch GET 200 https://registry.npmjs.org/qux 105ms',
      'npm http fetch GET 200 https://registry.npmjs.org/quux 100ms',
      'npm WARN deprecated old-pkg@1.0.0: please upgrade',
      'added 42 packages in 3s'
    ].join('\n');

    const compressed = compressBuildOutput(raw, 'npm install');
    assert.ok(compressed.length < raw.length);
    assert.ok(compressed.includes('5 build/install progress lines omitted'));
    assert.ok(compressed.includes('npm WARN deprecated old-pkg@1.0.0'));
    assert.ok(compressed.includes('added 42 packages in 3s'));
  });

  it('compacts uniform JSON arrays losslessly into tabular form when saving >= 15%', () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({
      filePath: `src/module_${i}.ts`,
      lineNumber: i * 10 + 1,
      columnNumber: 4,
      matchedSymbolName: `handleRequest_${i}`
    }));

    const res = compactTabularArrays({ success: true, matches: rows });
    assert.equal(res.compacted, true);
    const matches = (res.value).matches;
    assert.equal(matches._tabular, true);
    assert.deepEqual(matches.columns, ['filePath', 'lineNumber', 'columnNumber', 'matchedSymbolName']);
    assert.equal(matches.rows.length, 8);
    assert.deepEqual(matches.rows[0], ['src/module_0.ts', 1, 4, 'handleRequest_0']);
  });

  it('never alters protected code-exact tools like read_file or patch_file', () => {
    const codeContent = '\u001b[31mconst x = 1;\nconst x = 1;\nconst x = 1;\nconst x = 1;\u001b[0m';
    const input = { success: true, path: 'src/a.ts', content: codeContent };
    const res = compressToolOutput(input, { toolName: 'read_file' });
    assert.equal(res.savedChars, 0);
    assert.deepEqual(res.output, input);
  });

  it('compresses exec_command object results and respects toolCompression: false', () => {
    const passing = Array.from({ length: 12 }, (_, i) => `\u001b[32m✔ test ${i}\u001b[0m`).join('\n');
    const raw = { success: true, exitCode: 0, stdout: `${passing}\nℹ tests 12\nℹ pass 12\nℹ fail 0`, stderr: '' };

    const enabledRes = compressToolOutput(raw, { toolName: 'exec_command', toolArgs: { command: 'npm test' } });
    assert.ok(enabledRes.savedChars > 0);
    assert.ok(enabledRes.engines.includes('ansi'));
    assert.ok(enabledRes.engines.includes('test-filter'));

    const disabledRes = compressToolOutput(raw, { toolName: 'exec_command' }, false);
    assert.equal(disabledRes.savedChars, 0);
    assert.deepEqual(disabledRes.output, raw);
  });

  it('deduplicates identical older tool outputs across turns while keeping latest copy and read_file intact', () => {
    const bigSearch = JSON.stringify({
      success: true,
      matches: Array.from({ length: 10 }, (_, i) => `src/file_${i}.ts:${i}: match result text here`)
    });
    const history = [
      { role: 'user', content: 'find foo' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'search_code', args: { query: 'foo' } }] },
      { role: 'tool', name: 'search_code', toolCallId: 't1', content: bigSearch },
      { role: 'assistant', content: '', toolCalls: [{ id: 't2', name: 'search_code', args: { query: 'foo' } }] },
      { role: 'tool', name: 'search_code', toolCallId: 't2', content: bigSearch },
      { role: 'assistant', content: 'done' }
    ];

    const res = evictDuplicateToolOutputs(history);
    assert.equal(res.evictedCount, 1);
    assert.ok(res.savedChars > 200);
    assert.ok(history[2].content.includes('"deduplicated":true'));
    assert.equal(history[4].content, bigSearch);
  });

  it('integrates cleanly with OMAgent._compactToolOutput and compactHistoryIfNeeded', () => {
    const agent = new OMAgent({ provider: 'mock', offloadLargeOutputs: false });
    const rawShell = {
      success: true,
      stdout: Array.from({ length: 15 }, (_, i) => `\u001b[32m✔ spec ${i} passed\u001b[0m`).join('\n') + '\nℹ pass 15\nℹ fail 0',
      stderr: ''
    };
    const serialized = agent._compactToolOutput(rawShell, {
      toolName: 'exec_command',
      toolArgs: { command: 'node --test' }
    });
    assert.ok(!serialized.includes('\u001b['), 'ANSI codes should be stripped');
    assert.ok(serialized.includes('15 passing test lines omitted'));

    // Also verify compactHistoryIfNeeded triggers cross-turn dedup
    const payload = JSON.stringify({ success: true, stdout: 'x'.repeat(500) });
    agent.history = [
      { role: 'user', content: 'run check' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'exec_command', args: { command: 'npm run lint' } }] },
      { role: 'tool', name: 'exec_command', toolCallId: 'c1', content: payload },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'exec_command', args: { command: 'npm run lint' } }] },
      { role: 'tool', name: 'exec_command', toolCallId: 'c2', content: payload },
      { role: 'assistant', content: 'all clean' }
    ];
    compactHistoryIfNeeded(agent);
    assert.ok(agent.history[2].content.includes('"deduplicated":true'));
    assert.equal(agent.history[4].content, payload);
  });
});
