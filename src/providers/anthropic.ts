import { BaseProvider, normalizeProviderUsage } from './base.js';
import { ModelService } from '../modelService.js';
import { fetchWithTimeout, consumeSSEStream, parseRetryAfterMs, parseRateLimitHeaders, type RateLimitHeaderSnapshot } from '../utils/http.js';
import { formatProviderError } from './spec.js';

export class AnthropicProvider extends BaseProvider {
  apiKey?: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  maxTokens: number;
  configuredMaxTokens?: number;
  headers: Record<string, string>;

  constructor(options: Record<string, any> = {}) {
    const rawBaseUrl = options.baseUrl || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1';
    const cleanBaseUrl = String(rawBaseUrl).trim().replace(/\/+$/, '');
    super({
      name: 'anthropic',
      model: options.model || process.env.OM_MODEL || 'claude-sonnet-4-5',
      baseUrl: cleanBaseUrl
    });
    this.apiKey = options.apiKey || process.env.ANTHROPIC_API_KEY;
    this.timeoutMs = options.timeoutMs || 30000;
    this.idleTimeoutMs = options.idleTimeoutMs || 25000;
    this.configuredMaxTokens = options.maxTokens ? Number(options.maxTokens) : undefined;
    this.maxTokens = this.configuredMaxTokens || 4096;
    this.headers = { ...options.headers };
    if (!this.apiKey && process.env.OM_LOG_LEVEL === 'debug') {
      console.warn('[AnthropicProvider] Warning: ANTHROPIC_API_KEY not set.');
    }
  }

  async chat({ messages, tools, systemPrompt, dynamicContext, promptCache = true, temperature = 0.2, effort, maxTokens, onToken, onToolCallReady, signal }: Record<string, any>) {
    if (!this.apiKey) {
      throw new Error(
        formatProviderError({
          provider: 'anthropic',
          model: this.model,
          apiKeyEnv: 'ANTHROPIC_API_KEY',
          code: 'MISSING_API_KEY'
        })
      );
    }

    const supportsThinking = /claude-(3-7|sonnet-4|opus-4|haiku-4|4)/i.test(this.model);
    const thinkingBudget = effort === 'low' ? 1024 : effort === 'high' ? 10240 : 4096;
    const enableThinking = Boolean(supportsThinking && effort);

    const extraSystemNotes: string[] = [];
    const formattedMessages = [];
    for (const msg of messages) {
      if (msg.role === 'system') {
        if (typeof msg.content === 'string' && msg.content.trim()) {
          extraSystemNotes.push(msg.content.trim());
        }
        continue;
      }
      if (msg.role === 'tool') {
        const toolBlock = {
          type: 'tool_result',
          tool_use_id: msg.toolCallId || msg.name,
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
        };
        const prev = formattedMessages[formattedMessages.length - 1];
        if (prev && prev.role === 'user' && Array.isArray(prev.content) && prev.content[0]?.type === 'tool_result') {
          prev.content.push(toolBlock);
        } else {
          formattedMessages.push({
            role: 'user',
            content: [toolBlock]
          });
        }
      } else if (msg.role === 'assistant') {
        const contentBlocks: Array<Record<string, any>> = [];
        // Preserve signed thinking / redacted_thinking blocks required by Anthropic on multi-turn tool loops
        if (enableThinking && Array.isArray(msg.rawParts)) {
          for (const part of msg.rawParts) {
            if (part?.type === 'thinking' && part.thinking && part.signature) {
              contentBlocks.push({ type: 'thinking', thinking: part.thinking, signature: part.signature });
            } else if (part?.type === 'redacted_thinking' && part.data) {
              contentBlocks.push({ type: 'redacted_thinking', data: part.data });
            }
          }
        }
        if (msg.content) {
          contentBlocks.push({ type: 'text', text: msg.content });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            contentBlocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: tc.args
            });
          }
        }
        if (contentBlocks.length > 0) {
          formattedMessages.push({ role: 'assistant', content: contentBlocks });
        }
      } else if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        const blocks: Array<Record<string, any>> = [{ type: 'text', text: msg.content || '' }];
        for (const att of msg.attachments) {
          if (att.data) {
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: att.mimeType || 'image/png',
                data: att.data
              }
            });
          }
        }
        formattedMessages.push({ role: msg.role, content: blocks });
      } else {
        formattedMessages.push({ role: msg.role, content: msg.content });
      }
    }

    const combinedDynamic = [dynamicContext, ...extraSystemNotes].filter(Boolean).join('\n\n');

    // Prompt caching: mark static system prompt, last tool definition, and penultimate turn with ephemeral cache_control
    let systemPayload: any = undefined;
    if (systemPrompt || combinedDynamic) {
      if (promptCache) {
        const blocks: Array<Record<string, any>> = [];
        if (systemPrompt) {
          blocks.push({ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } });
        }
        if (combinedDynamic) {
          blocks.push({ type: 'text', text: combinedDynamic });
        }
        systemPayload = blocks;
      } else {
        systemPayload = [systemPrompt, combinedDynamic].filter(Boolean).join('\n\n');
      }
    }

    let cachedTools = tools;
    if (promptCache && Array.isArray(tools) && tools.length > 0) {
      cachedTools = tools.map((t: any, idx: number) =>
        idx === tools.length - 1 ? { ...t, cache_control: { type: 'ephemeral' } } : t
      );
    }

    if (promptCache && formattedMessages.length >= 2) {
      const targetMsg = formattedMessages[formattedMessages.length - 2];
      if (typeof targetMsg.content === 'string' && targetMsg.content.length > 0) {
        targetMsg.content = [{ type: 'text', text: targetMsg.content, cache_control: { type: 'ephemeral' } }];
      } else if (Array.isArray(targetMsg.content) && targetMsg.content.length > 0) {
        const lastIdx = targetMsg.content.length - 1;
        targetMsg.content[lastIdx] = { ...targetMsg.content[lastIdx], cache_control: { type: 'ephemeral' } };
      }
    }

    const useStream = typeof onToken === 'function';
    const requestedMax = maxTokens || this.configuredMaxTokens;
    // Anthropic requires max_tokens > thinking.budget_tokens strictly on extended-thinking requests
    const resolvedMaxTokens = enableThinking
      ? Math.max(requestedMax || 0, thinkingBudget + 2048)
      : (requestedMax || this.maxTokens || 4096);
    const payload: Record<string, any> = {
      model: this.model,
      max_tokens: resolvedMaxTokens,
      messages: formattedMessages,
      ...(enableThinking ? { thinking: { type: 'enabled', budget_tokens: thinkingBudget } } : { temperature }),
      ...(useStream ? { stream: true } : {}),
      ...(systemPayload ? { system: systemPayload } : {}),
      ...(cachedTools && cachedTools.length > 0 ? { tools: cachedTools } : {})
    };

    const res = await fetchWithTimeout(
      `${this.baseUrl}/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
          ...this.headers
        },
        body: JSON.stringify(payload),
        ...(signal ? { signal } : {})
      },
      this.timeoutMs
    );

    const rateLimit = parseRateLimitHeaders(res.headers);
    if (!res.ok) {
      const errText = await res.text();
      let cleanMsg = errText;
      try {
        const parsed = JSON.parse(errText);
        if (parsed?.error?.message) cleanMsg = String(parsed.error.message);
      } catch (_) {}
      const err: Error & { status?: number; retryAfterMs?: number; rateLimit?: RateLimitHeaderSnapshot } = new Error(
        formatProviderError({
          provider: 'anthropic',
          model: this.model,
          status: res.status,
          apiKeyEnv: 'ANTHROPIC_API_KEY',
          baseUrl: this.baseUrl,
          rawMessage: cleanMsg
        })
      );
      err.status = res.status;
      const retryAfterMs = parseRetryAfterMs(res.headers);
      if (retryAfterMs) err.retryAfterMs = retryAfterMs;
      if (rateLimit) err.rateLimit = rateLimit;
      throw err;
    }

    if (useStream) {
      let textContent = '';
      const toolCalls: any[] = [];
      const rawParts: Array<Record<string, any>> = [];
      const activeTools = new Map();
      const activeThinking = new Map<number, { type: 'thinking' | 'redacted_thinking'; thinking: string; signature: string; data?: string }>();
      const usage = {};

      await consumeSSEStream(res, (dataStr, eventName) => {
        let evt;
        try {
          evt = JSON.parse(dataStr);
        } catch (_) {
          return;
        }
        if (eventName === 'message_start' && evt.message?.usage) {
          Object.assign(usage, evt.message.usage);
        } else if (eventName === 'message_delta' && evt.usage) {
          Object.assign(usage, evt.usage);
        } else if (eventName === 'content_block_start') {
          if (evt.content_block?.type === 'tool_use') {
            activeTools.set(evt.index, {
              id: evt.content_block.id,
              name: evt.content_block.name,
              jsonStr: ''
            });
          } else if (evt.content_block?.type === 'thinking') {
            activeThinking.set(evt.index, {
              type: 'thinking',
              thinking: evt.content_block.thinking || '',
              signature: evt.content_block.signature || ''
            });
          } else if (evt.content_block?.type === 'redacted_thinking') {
            activeThinking.set(evt.index, {
              type: 'redacted_thinking',
              thinking: '',
              signature: '',
              data: evt.content_block.data || ''
            });
          }
        } else if (eventName === 'content_block_delta') {
          if (evt.delta?.type === 'text_delta' && evt.delta.text) {
            textContent += evt.delta.text;
            onToken(evt.delta.text);
          } else if (evt.delta?.type === 'input_json_delta' && activeTools.has(evt.index)) {
            activeTools.get(evt.index).jsonStr += evt.delta.partial_json || '';
          } else if (evt.delta?.type === 'thinking_delta' && activeThinking.has(evt.index)) {
            activeThinking.get(evt.index)!.thinking += evt.delta.thinking || '';
          } else if (evt.delta?.type === 'signature_delta' && activeThinking.has(evt.index)) {
            activeThinking.get(evt.index)!.signature += evt.delta.signature || '';
          }
        } else if (eventName === 'content_block_stop') {
          if (activeThinking.has(evt.index)) {
            const tb = activeThinking.get(evt.index)!;
            if (tb.type === 'thinking') {
              rawParts.push({ type: 'thinking', thinking: tb.thinking, signature: tb.signature });
            } else if (tb.type === 'redacted_thinking') {
              rawParts.push({ type: 'redacted_thinking', data: tb.data });
            }
            activeThinking.delete(evt.index);
          }
          if (activeTools.has(evt.index)) {
            const tool = activeTools.get(evt.index);
            let parsedInput = {};
            try {
              parsedInput = tool.jsonStr ? JSON.parse(tool.jsonStr) : {};
            } catch (_) {
              parsedInput = { raw: tool.jsonStr };
            }
            const parsedTc = { id: tool.id, name: tool.name, args: parsedInput };
            toolCalls.push(parsedTc);
            if (typeof onToolCallReady === 'function') {
              try { onToolCallReady(parsedTc); } catch { /* non-fatal */ }
            }
            activeTools.delete(evt.index);
          }
        }
      }, { idleTimeoutMs: this.idleTimeoutMs, signal });

      return {
        content: textContent,
        toolCalls,
        ...(rawParts.length > 0 ? { rawParts } : {}),
        usage: normalizeProviderUsage(usage),
        ...(rateLimit ? { rateLimit } : {})
      };
    }

    const data = await res.json();
    let textContent = '';
    const toolCalls = [];
    const rawParts: Array<Record<string, any>> = [];

    for (const block of data.content || []) {
      if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        rawParts.push(block);
      } else if (block.type === 'text') {
        textContent += block.text;
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          name: block.name,
          args: block.input
        });
      }
    }

    return {
      content: textContent,
      toolCalls,
      ...(rawParts.length > 0 ? { rawParts } : {}),
      usage: normalizeProviderUsage(data.usage),
      ...(rateLimit ? { rateLimit } : {})
    };
  }

  async listModels(options: Record<string, any> = {}) {
    return ModelService.listAnthropicModels({
      apiKey: options.apiKey || this.apiKey,
      baseUrl: options.baseUrl || this.baseUrl
    });
  }
}
