import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { OpenAIProvider } from '../dist/providers/openai.js';
import { AnthropicProvider } from '../dist/providers/anthropic.js';
import { GeminiProvider } from '../dist/providers/gemini.js';

function startMockWireServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r()))
      });
    });
  });
}

describe('Provider SSE Wire-Format Golden Contracts (OpenAI, Anthropic, Gemini)', () => {
  it('1. OpenAIProvider reassembles split SSE text, tool-call JSON deltas, usage, and rate-limit headers', async () => {
    const srv = await startMockWireServer((req, res) => {
      assert.equal(req.url, '/chat/completions');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'x-ratelimit-remaining-requests': '42',
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-tokens': '95000'
      });

      // Deliberately split JSON frames across TCP chunks
      const chunks = [
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"world","tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_file","arguments":"{\\"pa"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"README.md\\"}"}}]}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":24,"total_tokens":144,"prompt_tokens_details":{"cached_tokens":80}}}\n\n',
        'data: [DONE]\n\n'
      ];
      let idx = 0;
      const sendNext = () => {
        if (idx >= chunks.length) {
          res.end();
          return;
        }
        res.write(chunks[idx++]);
        setTimeout(sendNext, 5);
      };
      sendNext();
    });

    try {
      const tokens = [];
      const provider = new OpenAIProvider({ apiKey: 'sk-test-wire', baseUrl: srv.baseUrl, model: 'gpt-4o-mini' });
      const result = await provider.chat({
        messages: [{ role: 'user', content: 'Read README.md' }],
        onToken: (tok) => tokens.push(tok)
      });

      assert.equal(tokens.join(''), 'Hello world');
      assert.equal(result.content, 'Hello world');
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].id, 'call_1');
      assert.equal(result.toolCalls[0].name, 'read_file');
      assert.deepEqual(result.toolCalls[0].args, { path: 'README.md' });
      assert.equal(result.usage?.prompt_tokens ?? result.usage?.promptTokens, 120);
      assert.equal(result.usage?.completion_tokens ?? result.usage?.completionTokens, 24);
      assert.equal(result.usage?.prompt_tokens_details?.cached_tokens ?? result.usage?.cached_tokens ?? result.usage?.cachedTokens, 80);
      assert.equal(result.rateLimit?.remainingRequests, 42);
      assert.equal(result.rateLimit?.remainingTokens, 95000);
    } finally {
      await srv.close();
    }
  });

  it('2. AnthropicProvider reassembles SSE text_delta, input_json_delta tool calls, and cache_read_input_tokens', async () => {
    const srv = await startMockWireServer((req, res) => {
      assert.equal(req.url, '/messages');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'anthropic-ratelimit-requests-remaining': '19',
        'anthropic-ratelimit-tokens-remaining': '48000'
      });

      const events = [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":200,"cache_read_input_tokens":150}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"repo."}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_99","name":"list_dir"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"src\\"}"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":33}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ];
      for (const ev of events) res.write(ev);
      res.end();
    });

    try {
      const tokens = [];
      const provider = new AnthropicProvider({ apiKey: 'sk-ant-test', baseUrl: srv.baseUrl, model: 'claude-3-5-sonnet-20241022' });
      const result = await provider.chat({
        messages: [{ role: 'user', content: 'List src' }],
        onToken: (tok) => tokens.push(tok)
      });

      assert.equal(tokens.join(''), 'Checking repo.');
      assert.equal(result.content, 'Checking repo.');
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].id, 'toolu_99');
      assert.equal(result.toolCalls[0].name, 'list_dir');
      assert.deepEqual(result.toolCalls[0].args, { path: 'src' });
      assert.equal(result.usage?.input_tokens ?? result.usage?.prompt_tokens ?? result.usage?.promptTokens, 200);
      assert.equal(result.usage?.output_tokens ?? result.usage?.completion_tokens ?? result.usage?.completionTokens, 33);
      assert.equal(result.usage?.cache_read_input_tokens ?? result.usage?.cached_tokens ?? result.usage?.cachedTokens, 150);
    } finally {
      await srv.close();
    }
  });

  it('3. GeminiProvider parses SSE text, functionCall parts, and cachedContentTokenCount', async () => {
    const srv = await startMockWireServer((req, res) => {
      assert.ok(req.url.includes('streamGenerateContent'));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      const frames = [
        'data: {"candidates":[{"content":{"parts":[{"text":"Inspecting "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"file."},{"functionCall":{"name":"git_status","args":{}}}]}}],"usageMetadata":{"promptTokenCount":90,"candidatesTokenCount":18,"totalTokenCount":108,"cachedContentTokenCount":60}}\n\n'
      ];
      for (const f of frames) res.write(f);
      res.end();
    });

    try {
      const tokens = [];
      const provider = new GeminiProvider({ apiKey: 'gem-test-key', baseUrl: srv.baseUrl, model: 'gemini-2.5-flash' });
      const result = await provider.chat({
        messages: [{ role: 'user', content: 'Check git status' }],
        onToken: (tok) => tokens.push(tok)
      });

      assert.equal(tokens.join(''), 'Inspecting file.');
      assert.equal(result.content, 'Inspecting file.');
      assert.equal(result.toolCalls.length, 1);
      assert.equal(result.toolCalls[0].name, 'git_status');
      assert.deepEqual(result.toolCalls[0].args, {});
      assert.equal(result.usage?.prompt_tokens ?? result.usage?.promptTokenCount ?? result.usage?.promptTokens, 90);
      assert.equal(result.usage?.completion_tokens ?? result.usage?.candidatesTokenCount ?? result.usage?.completionTokens, 18);
      assert.equal(result.usage?.cached_tokens ?? result.usage?.cachedContentTokenCount ?? result.usage?.cachedTokens, 60);
    } finally {
      await srv.close();
    }
  });

  it('4. OpenAIProvider surfaces HTTP 429 retry-after metadata and honors mid-stream AbortSignal', async () => {
    let mode = 'rate_limit';
    const srv = await startMockWireServer((_req, res) => {
      if (mode === 'rate_limit') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': '7' });
        res.end(JSON.stringify({ error: { message: 'Too many requests' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Part 1"}}]}\n\n');
      const timer = setTimeout(() => {
        if (!res.writableEnded) res.end();
      }, 5000);
      res.on('close', () => clearTimeout(timer));
    });

    try {
      const provider = new OpenAIProvider({ apiKey: 'sk-test-wire', baseUrl: srv.baseUrl, model: 'gpt-4o-mini' });
      await assert.rejects(
        () => provider.chat({ messages: [{ role: 'user', content: 'hi' }] }),
        (err) => err.status === 429 && err.retryAfterMs === 7000
      );

      mode = 'hang';
      const ac = new AbortController();
      await assert.rejects(
        () =>
          provider.chat({
            messages: [{ role: 'user', content: 'stream' }],
            signal: ac.signal,
            onToken: () => ac.abort()
          }),
        (err) => err.name === 'AbortError' || /abort/i.test(err.message)
      );
    } finally {
      await srv.close();
    }
  });
});
