import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { startGateway } from '../dist/gateway/server.js';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'om-e2e-ui-'));

async function runE2E() {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const gw = await startGateway({
    port: 0,
    host: '127.0.0.1',
    workspaceDir: TMP_DIR,
    memoryDir: path.join(TMP_DIR, '.mem'),
    provider: 'mock',
    model: 'mock-turbo'
  });

  let browser;
  for (const launchOpts of [
    { headless: true },
    { headless: true, channel: 'chrome' },
    { headless: true, channel: 'msedge' }
  ]) {
    try {
      browser = await chromium.launch(launchOpts);
      break;
    } catch (_) {
      // try next browser channel
    }
  }
  if (!browser) {
    throw new Error('No Chromium/Chrome/Edge browser executable found for Playwright E2E.');
  }
  try {
    const port = gw.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const page = await browser.newPage();

    const errors = [];
    page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text()}`);
      }
    });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    assert.equal(await page.title(), 'OMega');

    // Click through all activity-rail tabs and verify their panes become active
    const tabs = ['agents', 'models', 'skills', 'memory', 'system', 'device', 'chat'];
    for (const tab of tabs) {
      await page.click(`.rail-item[data-tab="${tab}"]`);
      const paneId = `#pane${tab.charAt(0).toUpperCase() + tab.slice(1)}`;
      await page.waitForSelector(`${paneId}.active`, { timeout: 5000 });
    }

    // 1. Ctrl+K Command Palette -> navigate to Memory tab
    await page.keyboard.press('Control+k');
    await page.waitForSelector('#commandPaletteOverlay:not([hidden])', { timeout: 5000 });
    await page.fill('#cmdPaletteInput', 'Memory');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#paneMemory.active', { timeout: 5000 });

    // 2. Memory collapsible dropdown cards (Long-Term Memory open + Today's Activity Journal toggleable)
    const memoryCards = page.locator('#paneMemory details.specs-collapsible');
    assert.ok((await memoryCards.count()) >= 2, 'Expected at least 2 collapsible dropdowns on Memory tab');
    await page.waitForSelector('#longTermMemoryEditor', { state: 'visible', timeout: 5000 });
    await memoryCards.nth(1).locator('summary').click();
    await page.waitForSelector('#dailyJournalViewer', { state: 'visible', timeout: 5000 });

    // 3. Skills collapsible dropdown cards
    await page.click('.rail-item[data-tab="skills"]');
    await page.waitForSelector('#paneSkills.active', { timeout: 5000 });
    const firstSkillCard = page.locator('#paneSkills details.skill-card.skill-collapsible').first();
    await firstSkillCard.waitFor({ state: 'visible', timeout: 5000 });
    assert.equal(await firstSkillCard.getAttribute('open'), null, 'Skill card should start collapsed');
    await firstSkillCard.locator('summary.skill-card-summary').click();
    await page.waitForSelector('#paneSkills details.skill-card.skill-collapsible[open] .skill-card-body', {
      state: 'visible',
      timeout: 5000
    });

    // 4. Routing & Context sidebar controls -> live POST /api/routing update
    await page.click('.rail-item[data-tab="chat"]');
    await page.waitForSelector('#paneChat.active', { timeout: 5000 });
    const paramsHidden = await page.locator('#paramsSidebar').evaluate((el) => el.classList.contains('hidden'));
    if (paramsHidden) {
      await page.click('#toggleParamsBtn');
    }
    await page.waitForSelector('#paramRoutingStrategy', { state: 'visible', timeout: 5000 });
    await page.selectOption('#paramRoutingStrategy', 'cost_optimized');
    await page.selectOption('#paramOutputStyle', 'terse');
    await page.check('#paramSessionStickiness');
    // Wait briefly for POST /api/routing requests to settle and verify server state
    await page.waitForTimeout(250);
    const routingRes = await fetch(`${baseUrl}/api/routing`, {
      headers: { Authorization: `Bearer ${gw.authToken}` }
    });
    assert.equal(routingRes.status, 200);
    const routingState = await routingRes.json();
    assert.equal(routingState.strategy, 'cost_optimized');
    assert.equal(routingState.outputStyle, 'terse');
    assert.equal(routingState.sessionStickiness, true);

    // 5. Submit a chat message and verify assistant reply renders
    await page.fill('#promptInput', 'Say hello in one short sentence.');
    await page.click('#sendBtn');
    await page.waitForSelector('.message-row.agent-msg', { timeout: 10000 });

    // 6. Switch to Agents tab, spawn a detached worker, tail its log, and inspect it
    await page.click('.rail-item[data-tab="agents"]');
    await page.waitForSelector('#paneAgents.active', { timeout: 5000 });
    await page.click('#toggleDetachedSpawnBtn');
    await page.fill('#detachedPromptInput', 'Compute 1 + 1 concisely');
    await page.click('#submitDetachedSpawnBtn');
    await page.waitForSelector('[data-detached-inspect]', { timeout: 10000 });
    await page.click('[data-detached-inspect]');
    await page.waitForSelector('#detachedInspectPanel', { state: 'visible', timeout: 5000 });

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
    console.log('[E2E] All UI tabs, Ctrl+K palette, Memory/Skills dropdowns, Routing controls, chat, and detached worker flows passed with 0 errors.');
  } finally {
    await browser.close();
    await gw.agent?.close?.();
    gw.server.close();
    try {
      fs.rmSync(TMP_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch (_) {
      // ignore Windows handle release delay on detached worker log
    }
  }
}

runE2E().catch((err) => {
  console.error('[E2E] Failed:', err);
  process.exit(1);
});
