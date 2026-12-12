import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startGateway } from '../dist/gateway/server.js';
import { formatMarkdown, formatRelativeDateTime, formatStreamingMarkdown } from '../dist/gateway/public/utils.js';
import { highlightCode } from '../dist/gateway/public/syntaxHighlight.js';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'om-frontend-integrity-'));

test('Frontend HTML partials, CSS modules, and DOM IDs integrity', async () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const gw = await startGateway({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: TMP_DIR,
    memoryDir: path.join(TMP_DIR, '.mem'),
    provider: 'mock',
    model: 'mock-turbo'
  });

  try {
    const port = gw.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Verify GET / renders all 8 partials
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();

    const requiredIds = [
      'paneChat',
      'paneAgents',
      'paneModels',
      'paneSkills',
      'paneMemory',
      'paneSystem',
      'paneDevice',
      'chatEffortToggle',
      'effortLowBtn',
      'effortMedBtn',
      'effortHighBtn',
      'routingControlsSection',
      'machinePermissionsSection',
      'clearWorkspaceArtifactsBtn',
      'grantFullMachineBtn',
      'refViewerModal',
      'skillCreatorModal',
      'routingConfigModal',
      'paramRoutingStrategy',
      'paramOutputStyle',
      'paramSessionStickiness',
      'paramToolCompression',
      'scrollToBottomBtn',
      'longTermMemoryEditor',
      'dailyJournalViewer'
    ];
    for (const id of requiredIds) {
      assert.ok(html.includes(`id="${id}"`), `Rendered HTML missing #${id}`);
    }

    // 2. Verify styles.css and all @import CSS modules return 200 OK
    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    const cssManifest = await cssRes.text();
    const importMatches = [...cssManifest.matchAll(/@import\s+url\(['"]\.\/([^'"]+)['"]\)/g)];
    assert.ok(importMatches.length >= 6, `Expected >= 6 CSS @imports, got ${importMatches.length}`);

    for (const match of importMatches) {
      const modRes = await fetch(`${baseUrl}/${match[1]}`);
      assert.equal(modRes.status, 200, `CSS module /${match[1]} failed with ${modRes.status}`);
      const modText = await modRes.text();
      assert.ok(modText.trim().length > 0, `CSS module /${match[1]} is empty`);
    }

    // 3. Verify static DOM IDs referenced via byId(...) or getElementById(...) across ALL modular UI files exist in HTML
    const optionalLegacyIds = new Set([
      'omApprovalContainer'
    ]);
    const htmlIds = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
    const uiFiles = [
      'src/gateway/public/app.ts',
      'src/gateway/public/agents.ts',
      'src/gateway/public/routingControls.ts',
      'src/gateway/public/diffDrawer.ts',
      'src/gateway/public/parameters.ts',
      'src/gateway/public/skillsCatalog.ts',
      'src/gateway/public/traceRenderer.ts',
      'src/gateway/public/models.ts'
    ];
    for (const tsFile of uiFiles) {
      const src = fs.readFileSync(path.resolve(tsFile), 'utf8');
      const idRefs = [
        ...src.matchAll(/\bbyId(?:<[^>]+>)?\(\s*['"]([^'"]+)['"]\s*\)/g),
        ...src.matchAll(/document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)
      ].map((m) => m[1]);
      for (const id of idRefs) {
        if (optionalLegacyIds.has(id)) continue;
        assert.ok(htmlIds.has(id), `DOM ID '${id}' referenced in ${tsFile} is missing from rendered index.html`);
      }
    }
  } finally {
    await gw.agent?.close?.();
    gw.server.close();
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  }
});

test('formatMarkdown renders h4-h6, tables, hr, lists, and italics without raw * or #', () => {
  const sample = [
    '#### A. Derivatives & Leverage Flush',
    '',
    '---',
    '',
    '| Scenario | Behavior |',
    '| :--- | :--- |',
    '| 1. Downside | Price breaks support |',
    '',
    '* Bullet one',
    '* Bullet two',
    '',
    '1. First item',
    '2. Second item',
    '',
    '*Disclaimer: educational only',
    'not advice.*'
  ].join('\n');

  const rendered = formatMarkdown(sample);
  assert.ok(rendered.includes('<h4>A. Derivatives &amp; Leverage Flush</h4>'));
  assert.ok(rendered.includes('<hr class="md-hr">'));
  assert.ok(rendered.includes('<table class="md-table">'));
  assert.ok(rendered.includes('<th>Scenario</th>'));
  assert.ok(rendered.includes('<td>1. Downside</td>'));
  assert.ok(rendered.includes('<ul><li>Bullet one</li><li>Bullet two</li></ul>'));
  assert.ok(rendered.includes('<ol><li>First item</li><li>Second item</li></ol>'));
  assert.ok(rendered.includes('<em>Disclaimer: educational only<br>not advice.</em>'));
  assert.ok(!rendered.includes('####'));
  assert.ok(!rendered.includes('*'));
});

test('formatRelativeDateTime distinguishes Today, Yesterday, and older dates', () => {
  const now = new Date(2026, 11, 6, 15, 55, 0); // Dec 6, 2026 3:55 PM
  const todayTs = new Date(2026, 11, 6, 15, 48, 0);
  const yesterdayTs = new Date(2026, 11, 5, 17, 26, 0);
  const olderSameYear = new Date(2026, 11, 2, 9, 15, 0);
  const olderPrevYear = new Date(2025, 10, 20, 14, 0, 0);

  assert.match(formatRelativeDateTime(todayTs, { now }), /^Today, /);
  assert.match(formatRelativeDateTime(yesterdayTs, { now }), /^Yesterday, /);
  assert.match(formatRelativeDateTime(olderSameYear, { now }), /^Dec 2, /);
  assert.match(formatRelativeDateTime(olderPrevYear, { now }), /^Nov 20, 2025, /);
});

test('highlightCode tokenizes JS/TS, Python, JSON, and Diff safely in a single pass without XSS', () => {
  const tsOut = highlightCode('const x = &quot;return false&quot;; // const comment\nfoo(42);', 'ts');
  assert.ok(tsOut.includes('<span class="tok-kw">const</span>'));
  assert.ok(tsOut.includes('<span class="tok-str">&quot;return false&quot;</span>'));
  assert.ok(tsOut.includes('<span class="tok-com">// const comment</span>'));
  assert.ok(tsOut.includes('<span class="tok-fn">foo</span>'));
  assert.ok(tsOut.includes('<span class="tok-num">42</span>'));
  // Ensure keywords inside strings/comments were NOT double-wrapped
  assert.ok(!tsOut.includes('<span class="tok-kw">return</span>'));

  const pyOut = highlightCode('def greet(name):\n  # return True\n  return &quot;hi&quot;', 'py');
  assert.ok(pyOut.includes('<span class="tok-kw">def</span>'));
  assert.ok(pyOut.includes('<span class="tok-com"># return True</span>'));

  const jsonOut = highlightCode('{ &quot;ok&quot;: true, &quot;count&quot;: 3 }', 'json');
  assert.ok(jsonOut.includes('<span class="tok-prop">&quot;ok&quot;</span>'));
  assert.ok(jsonOut.includes('<span class="tok-kw">true</span>'));
  assert.ok(jsonOut.includes('<span class="tok-num">3</span>'));

  const diffOut = highlightCode('@@ -1,2 +1,2 @@\n-old line\n+new line', 'diff');
  assert.ok(diffOut.includes('<span class="tok-meta">@@ -1,2 +1,2 @@</span>'));
  assert.ok(diffOut.includes('<span class="tok-del">-old line</span>'));
  assert.ok(diffOut.includes('<span class="tok-add">+new line</span>'));
});

test('formatStreamingMarkdown renders unclosed fenced code blocks with syntax highlighting and XSS escaping', () => {
  const partial = 'Here is code:\n```ts\nconst safe = "<script>alert(1)</script>";\nreturn safe;';
  const html = formatStreamingMarkdown(partial);
  assert.ok(html.includes('class="md-code-block"'));
  assert.ok(html.includes('class="md-code-lang">ts</span>'));
  assert.ok(html.includes('data-copy-code'));
  assert.ok(html.includes('<span class="tok-kw">const</span>'));
  assert.ok(!html.includes('<script>'), 'Must escape raw script tags inside streaming code blocks');
});
