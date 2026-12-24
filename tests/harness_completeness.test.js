import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OMAgent, LOCAL_LITE_CORE_TOOLS, isLocalLiteProfileActive } from '../dist/agent.js';
import { buildNotificationCommand, buildOpenTargetCommand } from '../dist/utils/notify.js';
import { getServiceControlCommand } from '../dist/service.js';
import { assistantSkills, buildMailtoUri, formatIcsCalendarEvent } from '../dist/skills/assistant.js';
import { listConnectorPresets, buildMcpConfigSnippet } from '../dist/mcp/presets.js';
import { runEvalSuite } from '../dist/eval/runner.js';

test('Local/small-model lite tool profile slims turn-1 tools and prompt while keeping load_tool dynamic', async () => {
  assert.equal(isLocalLiteProfileActive({ provider: 'local' }), true);
  assert.equal(isLocalLiteProfileActive({ provider: 'ollama' }), true);
  assert.equal(isLocalLiteProfileActive({ provider: 'lmstudio' }), true);
  assert.equal(isLocalLiteProfileActive({ provider: 'openai' }), false);
  assert.equal(isLocalLiteProfileActive({ provider: 'local', localToolProfile: 'full' }), false);
  assert.equal(isLocalLiteProfileActive({ provider: 'openai', localToolProfile: 'lite' }), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-lite-test-'));
  const agent = new OMAgent({
    provider: 'local',
    model: 'lfm3-omni-2b',
    workspaceDir: tmp,
    memoryDir: path.join(tmp, 'mem')
  });
  try {
    await agent.init();
    const localTools = agent.getFormattedTools('local');
    const cloudTools = agent.getFormattedTools('openai');
    assert.ok(localTools.length <= LOCAL_LITE_CORE_TOOLS.size);
    assert.ok(cloudTools.length > localTools.length * 2, 'Cloud should have full tool set while local gets compact core');

    const localNames = new Set(localTools.map((t) => t.name || t.function?.name));
    // Every tool in LOCAL_LITE_CORE_TOOLS must actually exist in SkillRegistry (prevents typos like web_search)
    for (const coreName of LOCAL_LITE_CORE_TOOLS) {
      assert.ok(agent.skills.has(coreName), `LOCAL_LITE_CORE_TOOLS references missing tool '${coreName}'`);
      assert.ok(localNames.has(coreName), `Local lite profile missing core tool '${coreName}'`);
    }
    // Duplicate send_notification was consolidated into notify_user
    assert.equal(agent.skills.has('send_notification'), false);
    assert.equal(agent.skills.has('notify_user'), true);

    // open_url_or_file validates safe schemes and rejects dangerous ones
    const openSkill = assistantSkills.find((s) => s.name === 'open_url_or_file');
    const badUri = await openSkill.execute({ target: 'javascript:alert(1)', dryRun: true }, { config: agent.config });
    assert.equal(badUri.success, false);
    const goodUri = await openSkill.execute({ target: 'https://outlook.office.com', dryRun: true }, { config: agent.config });
    assert.equal(goodUri.success, true);

    // Dynamic load_tool unlocks deferred tools into the local profile
    agent._loadedDeferredTools.add('create_calendar_event');
    agent._invalidateToolsCache();
    const afterLoad = new Set(agent.getFormattedTools('local').map((t) => t.name || t.function?.name));
    assert.ok(afterLoad.has('create_calendar_event'));

    // Prompt is significantly leaner in local lite mode
    const localPrompt = agent.buildPromptParts({ query: 'hello' }).staticSystemPrompt;
    agent.config.localToolProfile = 'full';
    const fullPrompt = agent.buildPromptParts({ query: 'hello' }).staticSystemPrompt;
    assert.ok(localPrompt.length < fullPrompt.length);
  } finally {
    await agent.close?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Personal-assistant skills (draft_email, create_calendar_event, send_email, MCP presets) work cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'om-asst-test-'));
  const ctx = { config: { workspaceDir: tmp, security: { allowExternalPaths: false } } };
  try {
    const draftSkill = assistantSkills.find((s) => s.name === 'draft_email');
    const draftRes = await draftSkill.execute(
      { to: 'team@example.com', subject: 'Weekly Notes', body: 'All checks passed.', openInMailApp: false },
      ctx
    );
    assert.equal(draftRes.success, true);
    assert.ok(fs.existsSync(draftRes.draftPath));
    assert.ok(draftRes.mailto.startsWith('mailto:team%40example.com?'));
    assert.equal(buildMailtoUri({ to: 'a@b.com', subject: 'Hi' }), 'mailto:a%40b.com?subject=Hi');

    const calSkill = assistantSkills.find((s) => s.name === 'create_calendar_event');
    const calRes = await calSkill.execute(
      { title: 'Sprint Review', start: '2026-12-21T10:00:00Z', location: 'Room 1', openInCalendarApp: false },
      ctx
    );
    assert.equal(calRes.success, true);
    assert.ok(fs.existsSync(calRes.icsPath));
    const ics = formatIcsCalendarEvent({ title: 'Demo', start: '2026-12-21T10:00:00Z' });
    assert.ok(ics.includes('BEGIN:VCALENDAR'));
    assert.ok(ics.includes('SUMMARY:Demo'));

    const presets = listConnectorPresets();
    assert.ok(presets.some((p) => p.id === 'gmail'));
    assert.ok(presets.some((p) => p.id === 'google-calendar'));
    assert.ok(presets.some((p) => p.id === 'slack'));
    const gmailSnippet = buildMcpConfigSnippet('gmail');
    assert.ok(gmailSnippet?.mcpServers?.gmail?.command);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Cross-platform OS notifications, openers, and service controls support Linux, macOS, and Windows', () => {
  // Notifications
  const linuxNotif = buildNotificationCommand('OMega', 'Task done', 'linux');
  assert.equal(linuxNotif.command, 'notify-send');
  const macNotif = buildNotificationCommand('OMega', 'Task done', 'darwin');
  assert.equal(macNotif.command, 'osascript');
  const winNotif = buildNotificationCommand('OMega', 'Task done', 'win32');
  assert.equal(winNotif.command, 'powershell.exe');

  // Target openers
  assert.equal(buildOpenTargetCommand('mailto:a@b.com', 'linux').command, 'xdg-open');
  assert.equal(buildOpenTargetCommand('mailto:a@b.com', 'darwin').command, 'open');
  assert.equal(buildOpenTargetCommand('mailto:a@b.com', 'win32').command, 'cmd.exe');

  // Cross-platform service controls
  assert.equal(getServiceControlCommand('start', { platform: 'linux' }).command, 'systemctl');
  assert.equal(getServiceControlCommand('restart', { platform: 'linux' }).args[1], 'restart');
  assert.equal(getServiceControlCommand('start', { platform: 'darwin' }).command, 'launchctl');
  assert.equal(getServiceControlCommand('stop', { platform: 'darwin' }).args[0], 'stop');
  assert.equal(getServiceControlCommand('start', { platform: 'win32' }).command, 'schtasks');
  assert.equal(getServiceControlCommand('start', { platform: 'win32' }).args[0], '/Run');
  assert.equal(getServiceControlCommand('stop', { platform: 'win32' }).args[0], '/End');
});

test('Automated task-accuracy eval suite runs end-to-end and passes all deterministic mock tasks', async () => {
  const report = await runEvalSuite({ provider: 'mock' });
  assert.equal(report.total, 11);
  assert.equal(report.passed, 11, `Failed tasks: ${JSON.stringify(report.results.filter((r) => !r.pass))}`);
  assert.equal(report.passRate, 100);
  assert.ok(report.totalTokens > 0, 'Eval report must track token usage');
});
