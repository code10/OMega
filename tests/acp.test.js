import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { OMACPServer, extractACPPrompt, ACP_PROTOCOL_VERSION } from '../dist/acp/server.js';

function createMessageCollector(stream) {
  const messages = [];
  let buf = '';
  const waiters = [];

  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          const w = waiters.splice(i, 1)[0];
          w.resolve(msg);
        }
      }
    }
  });

  return {
    messages,
    waitFor(pred, timeoutMs = 8000) {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for ACP JSON-RPC message')), timeoutMs);
        waiters.push({
          pred,
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          }
        });
      });
    }
  };
}

describe('Agent Client Protocol (ACP) Server & Registry Assets', () => {
  it('extractACPPrompt extracts text, embedded resources, resource links, and image attachments', () => {
    const out = extractACPPrompt([
      { type: 'text', text: 'Inspect this file' },
      { type: 'resource', resource: { uri: 'file:///app.ts', text: 'export const x = 1;' } },
      { type: 'resource_link', uri: 'file:///README.md', name: 'README.md' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }
    ]);

    assert.match(out.text, /Inspect this file/);
    assert.match(out.text, /\[Resource: file:\/\/\/app\.ts\]/);
    assert.match(out.text, /export const x = 1;/);
    assert.match(out.text, /\[Resource Link: README\.md/);
    assert.equal(out.attachments.length, 1);
    assert.equal(out.attachments[0].type, 'image');
    assert.equal(out.attachments[0].data, 'iVBORw0KGgo=');
  });

  it('OMACPServer handles initialize, session/new, session/prompt, session/set_mode, and error codes', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const collector = createMessageCollector(output);

    const server = new OMACPServer({
      input,
      output,
      agentOverrides: { provider: 'mock', model: 'mock-turbo' }
    });
    const runPromise = server.start();

    // 1. initialize
    input.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} }
    }) + '\n');
    const initRes = await collector.waitFor((m) => m.id === 1);
    assert.equal(initRes.result.protocolVersion, ACP_PROTOCOL_VERSION);
    assert.equal(initRes.result.agentInfo.name, 'omega-harness');
    assert.equal(initRes.result.agentCapabilities.loadSession, true);
    assert.equal(initRes.result.agentCapabilities.promptCapabilities.image, true);

    // 2. authenticate
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: {} }) + '\n');
    const authRes = await collector.waitFor((m) => m.id === 2);
    assert.deepEqual(authRes.result, {});

    // 3. session/new
    input.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: { cwd: process.cwd(), mcpServers: [] }
    }) + '\n');
    const newRes = await collector.waitFor((m) => m.id === 3);
    const sessionId = newRes.result.sessionId;
    assert.match(sessionId, /^om_acp_/);

    // 4. session/set_mode
    input.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/set_mode',
      params: { sessionId, modeId: 'plan' }
    }) + '\n');
    const modeRes = await collector.waitFor((m) => m.id === 4);
    assert.deepEqual(modeRes.result, {});

    // 5. session/prompt
    input.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [{ type: 'text', text: 'Say hello' }]
      }
    }) + '\n');
    const promptRes = await collector.waitFor((m) => m.id === 5);
    assert.equal(promptRes.result.stopReason, 'end_turn');
    const chunks = collector.messages.filter(
      (m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'agent_message_chunk'
    );
    assert.ok(chunks.length > 0, 'Expected at least one agent_message_chunk update');

    // 6. Unknown method -> -32601
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'nonexistent/method' }) + '\n');
    const errRes = await collector.waitFor((m) => m.id === 6);
    assert.equal(errRes.error.code, -32601);

    // 7. Unknown sessionId -> -32602
    input.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'session/prompt',
      params: { sessionId: 'does-not-exist', prompt: [{ type: 'text', text: 'hi' }] }
    }) + '\n');
    const badSessRes = await collector.waitFor((m) => m.id === 7);
    assert.equal(badSessRes.error.code, -32602);

    // 8. session/load resumes an existing session and replays history chunks
    input.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'session/load',
      params: { sessionId, cwd: process.cwd(), mcpServers: [] }
    }) + '\n');
    const loadRes = await collector.waitFor((m) => m.id === 8);
    assert.deepEqual(loadRes.result, {});
    const userChunks = collector.messages.filter(
      (m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'user_message_chunk'
    );
    assert.ok(userChunks.length > 0, 'Expected user_message_chunk replay during session/load');

    input.end();
    await runPromise;
  });

  it('CLI `node bin/om.js --acp` runs cleanly over real stdio with zero stdout pollution', async () => {
    const binPath = path.resolve('bin/om.js');
    const child = spawn(process.execPath, [binPath, '--acp', '--provider', 'mock', '--model', 'mock-turbo'], {
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const collector = createMessageCollector(child.stdout);

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1 }
    }) + '\n');
    const initRes = await collector.waitFor((m) => m.id === 1);
    assert.equal(initRes.result.protocolVersion, 1);
    assert.equal(initRes.result.agentInfo.name, 'omega-harness');

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: process.cwd(), mcpServers: [] }
    }) + '\n');
    const sessRes = await collector.waitFor((m) => m.id === 2);
    const sessionId = sessRes.result.sessionId;
    assert.ok(sessionId);

    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'hello via stdio' }] }
    }) + '\n');
    const promptRes = await collector.waitFor((m) => m.id === 3);
    assert.equal(promptRes.result.stopReason, 'end_turn');

    child.stdin.end();
    const exitCode = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(exitCode, 0);
  });

  it('ACP Registry agent.json and icon.svg comply with registry schema & monochrome rules', () => {
    const manifestPath = path.resolve('acp-registry/omega/agent.json');
    const iconPath = path.resolve('acp-registry/omega/icon.svg');

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.match(manifest.id, /^[a-z][a-z0-9-]*$/);
    assert.equal(manifest.id, 'omega');
    assert.ok(manifest.name && manifest.version && manifest.description);
    assert.ok(manifest.distribution?.npx?.package);
    assert.deepEqual(manifest.distribution.npx.args, ['--acp']);

    const svg = fs.readFileSync(iconPath, 'utf8');
    assert.match(svg, /fill="currentColor"/);
    assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,6}/, 'ACP Registry icons must be monochrome without hardcoded hex colors');
  });
});
