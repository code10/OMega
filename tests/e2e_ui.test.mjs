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

    // Click through all 4 activity-rail tabs and verify their panes become active
    const tabs = ['models', 'skills', 'device', 'chat'];
    for (const tab of tabs) {
      await page.click(`.rail-item[data-tab="${tab}"]`);
      const paneId = `#pane${tab.charAt(0).toUpperCase() + tab.slice(1)}`;
      await page.waitForSelector(`${paneId}.active`, { timeout: 5000 });
    }

    // 1. Ctrl+K Command Palette -> navigate to Device tab
    await page.keyboard.press('Control+k');
    await page.waitForSelector('#commandPaletteOverlay:not([hidden])', { timeout: 5000 });
    await page.fill('#cmdPaletteInput', 'Device');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#paneDevice.active', { timeout: 5000 });
    await page.click('#workspaceCleanupCard summary');
    await page.waitForSelector('#clearWorkspaceArtifactsBtn', { state: 'visible', timeout: 5000 });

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

    assert.deepEqual(errors, [], `Unexpected browser errors:\n${errors.join('\n')}`);
    console.log('[E2E] All 4 UI tabs, Ctrl+K palette, Skills dropdowns, Routing controls, and chat flows passed with 0 errors.');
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
