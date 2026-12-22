import { BaseProvider, normalizeProviderUsage } from './base.js';
import { ModelService } from '../modelService.js';
import { fetchWithTimeout, consumeSSEStream, parseRetryAfterMs, parseRateLimitHeaders, type RateLimitHeaderSnapshot } from '../utils/http.js';
import { formatProviderError } from './spec.js';

export class OpenAIProvider extends BaseProvider {
  apiKey?: string;
  apiKeyEnv: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  headers: Record<string, string>;
  allowEmptyApiKey: boolean;
  useResponsesApi: boolean;

  constructor(options: Record<string, any> = {}) {
    const providerName = options.name || 'openai';
    const apiKeyEnv = options.apiKeyEnv || 'OPENAI_API_KEY';
    const rawBaseUrl =
      options.baseUrl ||
      (apiKeyEnv === 'OPENAI_API_KEY' ? process.env.OPENAI_BASE_URL : undefined) ||
      'https://api.openai.com/v1';
    const cleanBaseUrl = String(rawBaseUrl).trim().replace(/\/+$/, '');
    super({
      name: providerName,
      model: options.model || process.env.OM_MODEL || 'gpt-4o',
      baseUrl: cleanBaseUrl
    });
    this.apiKeyEnv = apiKeyEnv;
    this.apiKey = options.apiKey || process.env[apiKeyEnv] || (apiKeyEnv === 'OPENAI_API_KEY' ? process.env.OPENAI_API_KEY : undefined);
    this.timeoutMs = options.timeoutMs || 30000;
    this.idleTimeoutMs = options.idleTimeoutMs || 25000;
    this.headers = { ...options.headers };
    const isLocalEndpoint = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(cleanBaseUrl);
    this.allowEmptyApiKey = Boolean(options.allowEmptyApiKey || isLocalEndpoint);
    this.useResponsesApi = Boolean(
      options.useResponsesApi ??
      (providerName === 'openai' && process.env.OM_OPENAI_RESPONSES_API === '1')
    );
    if (!this.apiKey && !this.allowEmptyApiKey && process.env.OM_LOG_LEVEL === 'debug') {
      console.warn(`[${providerName}] Warning: ${apiKeyEnv} not set.`);
    }
  }

  async chat({ messages, tools, systemPrompt, dynamicContext, temperature = 0.2, effort, maxTokens, responseFormat, onToken, onToolCallReady, signal, useResponsesApi, promptCacheKey, previousResponseId }: Record<string, any>): Promise<any> {
    if (!this.apiKey && !this.allowEmptyApiKey) {
      throw new Error(
        formatProviderError({
          provider: this.name,
          model: this.model,
          apiKeyEnv: this.apiKeyEnv,
          code: 'MISSING_API_KEY'
        })
      );
    }

    if (useResponsesApi ?? this.useResponsesApi) {
      return this.chatResponsesApi({
        messages,
        tools,
        systemPrompt,
        dynamicContext,
        temperature,
        effort,
        maxTokens,
        responseFormat,
        onToken,
        onToolCallReady,
        signal,
        promptCacheKey,
        previousResponseId
      });
    }

    const formattedMessages = [];
    if (systemPrompt) {
      formattedMessages.push({ role: 'system', content: systemPrompt });
    }

    for (const msg of messages) {
      if (msg.role === 'tool') {
        formattedMessages.push({
          role: 'tool',
          tool_call_id: msg.toolCallId || msg.name,
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
        });
      } else if (msg.role === 'assistant') {
        const assistantMsg: Record<string, any> = { role: 'assistant', content: msg.content || '' };
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          assistantMsg.tool_calls = msg.toolCalls.map((tc: any) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args)
            }
          }));
        }
        formattedMessages.push(assistantMsg);
      } else if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        const parts: Array<Record<string, any>> = [{ type: 'text', text: msg.content || '' }];
        for (const att of msg.attachments) {
          const url = att.url || (att.data ? `data:${att.mimeType || 'image/png'};base64,${att.data}` : null);
          if (url) parts.push({ type: 'image_url', image_url: { url } });
        }
        formattedMessages.push({ role: msg.role, content: parts });
      } else {
        formattedMessages.push({ role: msg.role, content: msg.content });
      }
    }

    if (dynamicContext) {
      // Keep the leading system message + earlier turns static for automatic prefix caching;
      // attach dynamic memory/recall context to the latest user message.
      let attached = false;
      for (let i = formattedMessages.length - 1; i >= 0; i--) {
        if (formattedMessages[i].role === 'user') {
          const cur = formattedMessages[i].content;
          if (typeof cur === 'string') {
            formattedMessages[i].content = `[Dynamic Context]\n${dynamicContext}\n\n${cur}`;
          } else if (Array.isArray(cur)) {
            formattedMessages[i].content = [{ type: 'text', text: `[Dynamic Context]\n${dynamicContext}` }, ...cur];
          }
          attached = true;
          break;
        }
      }
      if (!attached) {
        formattedMessages.push({ role: 'system', content: dynamicContext });
      }
    }

    const useStream = typeof onToken === 'function';
    const isReasoningModel = /^(o\d|gpt-5)/i.test(this.model);
    const supportsEffort = isReasoningModel || /reason/i.test(this.model);
    const payload: Record<string, any> = {
      model: this.model,
      messages: formattedMessages,
      ...(isReasoningModel ? {} : { temperature }),
      ...(supportsEffort && effort ? { reasoning_effort: effort } : isReasoningModel ? { reasoning_effort: 'medium' } : {}),
      ...(maxTokens ? (isReasoningModel ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }) : {}),
      ...(responseFormat ? { response_format: responseFormat } : {}),
      ...(useStream ? { stream: true, stream_options: { include_usage: true } } : {}),
      ...(tools && tools.length > 0 ? { tools, tool_choice: 'auto' } : {})
    };

    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.headers
    };
    if (this.apiKey) {
      reqHeaders.Authorization = `Bearer ${this.apiKey}`;
    }

    let res: Response;
    try {
      res = await fetchWithTimeout(
        `${this.baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers: reqHeaders,
          body: JSON.stringify(payload),
          ...(signal ? { signal } : {})
        },
        this.timeoutMs
      );
    } catch (fetchErr: any) {
      if (fetchErr?.name === 'AbortError') throw fetchErr;
      const err: Error & { status?: number; code?: string } = new Error(
        formatProviderError({
          provider: this.name,
          model: this.model,
          apiKeyEnv: this.apiKeyEnv,
          baseUrl: this.baseUrl,
          status: fetchErr?.name === 'TimeoutError' ? 408 : fetchErr?.status,
          code: fetchErr?.cause?.code || fetchErr?.code,
          rawMessage: fetchErr?.message
        })
      );
      if (fetchErr?.name === 'TimeoutError' || fetchErr?.status === 408) {
        err.name = 'TimeoutError';
        err.status = 408;
      }
      throw err;
    }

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
          provider: this.name,
          model: this.model,
          status: res.status,
          apiKeyEnv: this.apiKeyEnv,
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
      let content = '';
      let usage = null;
      const toolCallMap = new Map<number, { id: string; name: string; argStr: string; emitted?: boolean }>();
      let highestIdx = -1;

      const tryEmitCompleted = (idxToEmit: number) => {
        const prevEntry = toolCallMap.get(idxToEmit);
        if (!prevEntry || prevEntry.emitted || !prevEntry.name) return;
        let parsedArgs = {};
        try {
          parsedArgs = prevEntry.argStr ? JSON.parse(prevEntry.argStr) : {};
        } catch {
          return;
        }
        prevEntry.emitted = true;
        if (typeof onToolCallReady === 'function') {
          try {
            onToolCallReady({ id: prevEntry.id, name: prevEntry.name, args: parsedArgs });
          } catch { /* non-fatal */ }
        }
      };

      await consumeSSEStream(res, (dataStr) => {
        if (dataStr === '[DONE]') return;
        let chunk;
        try {
          chunk = JSON.parse(dataStr);
        } catch (_) {
          return;
        }
        if (chunk.usage) usage = chunk.usage;
        const choice0 = chunk.choices?.[0];
        const delta = choice0?.delta;
        if (delta) {
          if (delta.content) {
            content += delta.content;
            onToken(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = tc.index ?? 0;
              if (idx > highestIdx && highestIdx >= 0) {
                tryEmitCompleted(highestIdx);
              }
              if (idx > highestIdx) highestIdx = idx;
              if (!toolCallMap.has(idx)) {
                toolCallMap.set(idx, { id: tc.id || `call_${idx}`, name: '', argStr: '' });
              }
              const entry = toolCallMap.get(idx)!;
              if (tc.id) entry.id = tc.id;
              if (tc.function?.name) entry.name += tc.function.name;
              if (tc.function?.arguments) entry.argStr += tc.function.arguments;
            }
          }
        }
        if (choice0?.finish_reason === 'tool_calls' || choice0?.finish_reason === 'stop') {
          for (const idxKey of Array.from(toolCallMap.keys()).sort((a, b) => a - b)) {
            tryEmitCompleted(idxKey);
          }
        }
      }, { idleTimeoutMs: this.idleTimeoutMs, signal });

      for (const idxKey of Array.from(toolCallMap.keys()).sort((a, b) => a - b)) {
        tryEmitCompleted(idxKey);
      }

      const toolCalls = [];
      for (const [, tc] of Array.from(toolCallMap.entries()).sort((a, b) => a[0] - b[0])) {
        let parsedArgs = {};
        try {
          parsedArgs = tc.argStr ? JSON.parse(tc.argStr) : {};
        } catch (_) {
          parsedArgs = { raw: tc.argStr };
        }
        toolCalls.push({ id: tc.id, name: tc.name, args: parsedArgs });
      }
      return { content, toolCalls, usage: normalizeProviderUsage(usage), ...(rateLimit ? { rateLimit } : {}) };
    }

    const data = await res.json();
    const choice = data.choices?.[0];
    if (!choice) {
      throw new Error('No completion choice returned from OpenAI');
    }

    const message = choice.message;
    const toolCalls = [];

    if (message.tool_calls) {
      for (const tc of message.tool_calls) {
        let parsedArgs = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments);
        } catch (_) {
          parsedArgs = { raw: tc.function.arguments };
        }
        toolCalls.push({
          id: tc.id,
          name: tc.function.name,
          args: parsedArgs
        });
      }
    }

    return {
      content: message.content || '',
      toolCalls,
      usage: normalizeProviderUsage(data.usage),
      ...(rateLimit ? { rateLimit } : {})
    };
  }

  /**
   * OpenAI Responses API (/v1/responses) with prompt_cache_key, previous_response_id,
   * native reasoning config, and mid-stream tool-call emission via onToolCallReady.
   */
  async chatResponsesApi({
    messages,
    tools,
    systemPrompt,
    dynamicContext,
    temperature = 0.2,
    effort,
    maxTokens,
    responseFormat,
    onToken,
    onToolCallReady,
    signal,
    promptCacheKey,
    previousResponseId
  }: Record<string, any>) {
    // When previousResponseId is supplied, OpenAI Responses API already retains prior items server-side;
    // send only the delta messages after the last assistant turn so call_ids are never duplicated.
    const allMsgs = Array.isArray(messages) ? messages : [];
    let effectiveMsgs = allMsgs;
    if (previousResponseId && allMsgs.length > 0) {
      let lastAssistantIdx = -1;
      for (let i = allMsgs.length - 1; i >= 0; i--) {
        if (allMsgs[i]?.role === 'assistant') {
          lastAssistantIdx = i;
          break;
        }
      }
      if (lastAssistantIdx >= 0 && lastAssistantIdx + 1 < allMsgs.length) {
        effectiveMsgs = allMsgs.slice(lastAssistantIdx + 1);
      }
    }

    const input: Array<Record<string, any>> = [];
    for (const msg of effectiveMsgs) {
      if (msg.role === 'tool') {
        input.push({
          type: 'function_call_output',
          call_id: msg.toolCallId || msg.name,
          output: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
        });
      } else if (msg.role === 'assistant') {
        if (msg.content) {
          input.push({ role: 'assistant', content: msg.content });
        }
        if (Array.isArray(msg.toolCalls)) {
          for (const tc of msg.toolCalls) {
            input.push({
              type: 'function_call',
              call_id: tc.id,
              name: tc.name,
              arguments: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {})
            });
          }
        }
      } else if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        const parts: Array<Record<string, any>> = [{ type: 'input_text', text: msg.content || '' }];
        for (const att of msg.attachments) {
          const url = att.url || (att.data ? `data:${att.mimeType || 'image/png'};base64,${att.data}` : null);
          if (url) parts.push({ type: 'input_image', image_url: url });
        }
        input.push({ role: msg.role || 'user', content: parts });
      } else {
        input.push({ role: msg.role || 'user', content: msg.content || '' });
      }
    }

    if (dynamicContext) {
      let attached = false;
      for (let i = input.length - 1; i >= 0; i--) {
        if (input[i].role === 'user') {
          const cur = input[i].content;
          if (typeof cur === 'string') {
            input[i].content = `[Dynamic Context]\n${dynamicContext}\n\n${cur}`;
          } else if (Array.isArray(cur)) {
            input[i].content = [{ type: 'input_text', text: `[Dynamic Context]\n${dynamicContext}` }, ...cur];
          }
          attached = true;
          break;
        }
      }
      if (!attached) {
        input.push({ role: 'user', content: `[Dynamic Context]\n${dynamicContext}` });
      }
    }

    const formattedTools = Array.isArray(tools) && tools.length > 0
      ? tools.map((t: any) => {
          const fn = t.function || t;
          return {
            type: 'function',
            name: fn.name,
            description: fn.description || '',
            parameters: fn.parameters || { type: 'object', properties: {} }
          };
        })
      : undefined;

    const useStream = typeof onToken === 'function';
    const isReasoningModel = /^(o\d|gpt-5)/i.test(this.model);
    const payload: Record<string, any> = {
      model: this.model,
      input,
      ...(systemPrompt ? { instructions: systemPrompt } : {}),
      ...(formattedTools ? { tools: formattedTools } : {}),
      ...(isReasoningModel ? {} : { temperature }),
      ...(isReasoningModel && effort ? { reasoning: { effort } } : {}),
      ...(maxTokens ? { max_output_tokens: maxTokens } : {}),
      ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
      ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
      ...(responseFormat?.type === 'json_object' ? { text: { format: { type: 'json_object' } } } : {}),
      ...(useStream ? { stream: true } : {})
    };

    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.headers
    };
    if (this.apiKey) {
      reqHeaders.Authorization = `Bearer ${this.apiKey}`;
    }

    const res = await fetchWithTimeout(
      `${this.baseUrl}/responses`,
      {
        method: 'POST',
        headers: reqHeaders,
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
          provider: this.name,
          model: this.model,
          status: res.status,
          apiKeyEnv: this.apiKeyEnv,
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

    const normalizeResponsesUsage = (u: any) => normalizeProviderUsage(u);

    if (useStream) {
      let content = '';
      const toolCalls: Array<{ id: string; name: string; args: Record<string, any> }> = [];
      let usage: any = undefined;
      let responseId: string | undefined;

      await consumeSSEStream(res, (dataStr, eventName) => {
        if (dataStr === '[DONE]') return;
        let evt: any;
        try {
          evt = JSON.parse(dataStr);
        } catch {
          return;
        }
        const type = evt.type || eventName;
        if (type === 'response.output_text.delta' && evt.delta) {
          content += evt.delta;
          onToken(evt.delta);
        } else if (type === 'response.output_item.done' && evt.item?.type === 'function_call') {
          let parsedArgs = {};
          try {
            parsedArgs = evt.item.arguments ? JSON.parse(evt.item.arguments) : {};
          } catch {
            parsedArgs = { raw: evt.item.arguments };
          }
          const tc = {
            id: evt.item.call_id || evt.item.id || `call_${toolCalls.length}`,
            name: evt.item.name,
            args: parsedArgs
          };
          toolCalls.push(tc);
          if (typeof onToolCallReady === 'function') {
            try { onToolCallReady(tc); } catch { /* non-fatal */ }
          }
        } else if (type === 'response.completed') {
          responseId = evt.response?.id;
          usage = normalizeResponsesUsage(evt.response?.usage);
        }
      }, { idleTimeoutMs: this.idleTimeoutMs, signal });

      return { content, toolCalls, usage, ...(responseId ? { responseId } : {}), ...(rateLimit ? { rateLimit } : {}) };
    }

    const data = await res.json();
    let content = typeof data.output_text === 'string' ? data.output_text : '';
    const toolCalls: Array<{ id: string; name: string; args: Record<string, any> }> = [];

    for (const item of data.output || []) {
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'output_text' && part.text && !data.output_text) {
            content += part.text;
          }
        }
      } else if (item.type === 'function_call') {
        let parsedArgs = {};
        try {
          parsedArgs = item.arguments ? JSON.parse(item.arguments) : {};
        } catch {
          parsedArgs = { raw: item.arguments };
        }
        toolCalls.push({
          id: item.call_id || item.id || `call_${toolCalls.length}`,
          name: item.name,
          args: parsedArgs
        });
      }
    }

    return {
      content,
      toolCalls,
      usage: normalizeResponsesUsage(data.usage),
      ...(data.id ? { responseId: data.id } : {}),
      ...(rateLimit ? { rateLimit } : {})
    };
  }

  async listModels(options: Record<string, any> = {}) {
    return ModelService.listOpenAIModels({
      provider: this.name,
      apiKeyEnv: this.apiKeyEnv,
      apiKey: options.apiKey || this.apiKey,
      baseUrl: options.baseUrl || this.baseUrl,
      onlyGenerative: options.onlyGenerative
    });
  }
}
