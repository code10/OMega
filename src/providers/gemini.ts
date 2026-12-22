import crypto from 'node:crypto';
import { BaseProvider, normalizeProviderUsage } from './base.js';
import { ModelService } from '../modelService.js';
import { fetchWithTimeout, consumeSSEStream, parseRetryAfterMs, parseRateLimitHeaders, type RateLimitHeaderSnapshot } from '../utils/http.js';
import { formatProviderError } from './spec.js';

export class GeminiProvider extends BaseProvider {
  apiKey?: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  autoContextCache: boolean;
  contextCacheTtlSeconds: number;
  _contextCacheMap: Map<string, { name: string; expiresAt: number }>;

  constructor(options: Record<string, any> = {}) {
    super({
      name: 'gemini',
      model: options.model || process.env.OM_MODEL || 'gemini-3-flash-preview',
      baseUrl: options.baseUrl || 'https://generativelanguage.googleapis.com/v1beta'
    });
    this.apiKey = options.apiKey || process.env.GEMINI_API_KEY;
    this.timeoutMs = options.timeoutMs || 30000;
    this.idleTimeoutMs = options.idleTimeoutMs || 25000;
    this.autoContextCache = Boolean(
      options.autoContextCache ?? (process.env.OM_GEMINI_AUTO_CONTEXT_CACHE === '1')
    );
    this.contextCacheTtlSeconds = Math.max(60, Number(options.contextCacheTtlSeconds || 1800));
    this._contextCacheMap = new Map();
    if (!this.apiKey) {
      console.warn('[GeminiProvider] Warning: GEMINI_API_KEY not set.');
    }
  }

  /**
   * Create or reuse a Gemini explicit Context Cache (`POST /cachedContents`) for large static
   * system prompts + tool schemas so repeated turns pay cached-token rates.
   */
  async ensureContextCache({
    systemPrompt,
    tools,
    model,
    minChars = 12000,
    signal
  }: {
    systemPrompt?: string;
    tools?: any[];
    model?: string;
    minChars?: number;
    signal?: AbortSignal;
  }): Promise<string | undefined> {
    if (!this.apiKey) return undefined;
    const cleanModel = (model || this.model || '').replace(/^models\//, '');
    const toolsJson = Array.isArray(tools) && tools.length > 0 ? JSON.stringify(tools) : '';
    const sysText = systemPrompt || '';
    if (sysText.length + toolsJson.length < minChars) return undefined;

    const key = crypto
      .createHash('sha256')
      .update(`${cleanModel}\0${sysText}\0${toolsJson}`)
      .digest('hex');

    const now = Date.now();
    const existing = this._contextCacheMap.get(key);
    if (existing && existing.expiresAt > now + 15000) {
      return existing.name;
    }

    try {
      const body: Record<string, any> = {
        model: `models/${cleanModel}`,
        ttl: `${this.contextCacheTtlSeconds}s`
      };
      if (sysText) body.systemInstruction = { parts: [{ text: sysText }] };
      if (Array.isArray(tools) && tools.length > 0) body.tools = tools;

      const res = await fetchWithTimeout(
        `${this.baseUrl}/cachedContents`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.apiKey
          },
          body: JSON.stringify(body),
          ...(signal ? { signal } : {})
        },
        Math.min(this.timeoutMs, 10000)
      );
      if (!res.ok) return undefined;
      const data: any = await res.json();
      if (typeof data?.name === 'string' && data.name) {
        const expMs = data.expireTime ? Date.parse(data.expireTime) : now + this.contextCacheTtlSeconds * 1000;
        this._contextCacheMap.set(key, {
          name: data.name,
          expiresAt: Number.isFinite(expMs) ? expMs : now + this.contextCacheTtlSeconds * 1000
        });
        return data.name;
      }
    } catch {
      // Non-fatal: fall back cleanly to normal request without explicit cache
    }
    return undefined;
  }

  async chat({ messages, tools, systemPrompt, dynamicContext, cachedContent, temperature = 0.2, effort, maxTokens, responseFormat, onToken, onToolCallReady, signal }: Record<string, any>): Promise<any> {
    if (!this.apiKey) {
      throw new Error(
        formatProviderError({
          provider: 'gemini',
          model: this.model,
          apiKeyEnv: 'GEMINI_API_KEY',
          code: 'MISSING_API_KEY'
        })
      );
    }

    const contents = [];
    for (const msg of messages) {
      if (msg.role === 'tool') {
        let parsedOutput;
        try {
          parsedOutput = typeof msg.content === 'string' ? JSON.parse(msg.content) : msg.content;
        } catch (_) {
          parsedOutput = { output: msg.content };
        }
        const fnRespPart = {
          functionResponse: {
            name: msg.name,
            response: typeof parsedOutput === 'object' && parsedOutput !== null ? parsedOutput : { output: String(parsedOutput) }
          }
        };
        const prev = contents[contents.length - 1];
        if (prev && prev.role === 'user' && prev.parts?.[0]?.functionResponse) {
          prev.parts.push(fnRespPart);
        } else {
          contents.push({
            role: 'user',
            parts: [fnRespPart]
          });
        }
      } else if (msg.role === 'assistant') {
        if (msg.rawParts && Array.isArray(msg.rawParts) && msg.rawParts.length > 0) {
          contents.push({ role: 'model', parts: msg.rawParts });
        } else {
          const parts = [];
          if (msg.content) parts.push({ text: msg.content });
          if (msg.toolCalls) {
            for (const tc of msg.toolCalls) {
              const fcPart: Record<string, any> = {
                functionCall: {
                  name: tc.name,
                  args: tc.args
                }
              };
              if (tc.thoughtSignature) {
                fcPart.thoughtSignature = tc.thoughtSignature;
              }
              parts.push(fcPart);
            }
          }
          if (parts.length > 0) {
            contents.push({ role: 'model', parts });
          }
        }
      } else {
        const parts: Array<Record<string, any>> = [{ text: msg.content }];
        if (Array.isArray(msg.attachments)) {
          for (const att of msg.attachments) {
            if (att.data) {
              parts.push({ inlineData: { mimeType: att.mimeType || 'image/png', data: att.data } });
            }
          }
        }
        contents.push({ role: 'user', parts });
      }
    }

    // Keep systemInstruction strictly static for Gemini prefix/context caching;
    // attach dynamic memory/recall context to the latest user turn so earlier turns stay cache-hot.
    if (dynamicContext) {
      let attached = false;
      for (let i = contents.length - 1; i >= 0; i--) {
        if (contents[i].role === 'user' && !contents[i].parts?.[0]?.functionResponse) {
          contents[i].parts = [{ text: `[Dynamic Context]\n${dynamicContext}` }, ...contents[i].parts];
          attached = true;
          break;
        }
      }
      if (!attached) {
        contents.push({ role: 'user', parts: [{ text: `[Dynamic Context]\n${dynamicContext}` }] });
      }
    }

    const supportsThinking = /gemini-(2\.5|3|4)/i.test(this.model);
    const isFlashLite = /flash-lite/i.test(this.model);
    const thinkingBudget =
      effort === 'none' || effort === 'minimal'
        ? 0
        : effort === 'low'
          ? (isFlashLite ? 512 : 1024)
          : effort === 'high'
            ? 8192
            : (isFlashLite ? 1024 : 4096);
    const resolvedCachedContent =
      cachedContent ||
      (this.autoContextCache
        ? await this.ensureContextCache({ systemPrompt, tools, model: this.model, signal })
        : undefined);

    const payload: Record<string, any> = {
      contents,
      ...(resolvedCachedContent ? { cachedContent: resolvedCachedContent } : {}),
      generationConfig: {
        temperature,
        ...(supportsThinking && effort ? { thinkingConfig: { thinkingBudget } } : {}),
        ...(maxTokens ? { maxOutputTokens: maxTokens } : {}),
        ...(responseFormat?.type === 'json_object' ? { responseMimeType: 'application/json' } : {}),
        ...(responseFormat?.json_schema?.schema
          ? { responseMimeType: 'application/json', responseSchema: responseFormat.json_schema.schema }
          : {})
      }
    };

    if (systemPrompt && !resolvedCachedContent) {
      payload.systemInstruction = {
        parts: [{ text: systemPrompt }]
      };
    }

    if (tools && tools.length > 0 && !resolvedCachedContent) {
      payload.tools = tools;
    }

    const useStream = typeof onToken === 'function';
    const sendRequest = async (modelName: string, timeoutMs = this.timeoutMs, stream = false) => {
      const cleanModel = (modelName || '').replace(/^models\//, '');
      const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
      const url = `${this.baseUrl}/models/${cleanModel}:${action}`;
      return fetchWithTimeout(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': this.apiKey!
          },
          body: JSON.stringify(payload),
          ...(signal ? { signal } : {})
        },
        timeoutMs
      );
    };

    let activeModel = this.model;
    let res: Response | null = null;
    let initialError: any = null;

    try {
      res = await sendRequest(activeModel, this.timeoutMs, useStream);
    } catch (err) {
      initialError = err;
    }

    if (!res) {
      if (signal?.aborted || initialError?.name === 'AbortError') {
        const abortErr = initialError instanceof Error ? initialError : new Error('The operation was aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const err: Error & { status?: number } = new Error(`Gemini error on '${activeModel}': ${initialError?.message || 'request timed out'}`);
      if (initialError?.name === 'TimeoutError' || initialError?.status === 408) {
        err.name = 'TimeoutError';
        err.status = 408;
      }
      throw err;
    }

    const okRes = res;
    if (!okRes.ok) {
      const errText = await okRes.text();
      let cleanMsg = errText;
      try {
        const parsed = JSON.parse(errText);
        if (parsed.error?.message) cleanMsg = parsed.error.message;
      } catch (_) {}

      const retryAfterMs = parseRetryAfterMs(okRes.headers);
      const errRateLimit = parseRateLimitHeaders(okRes.headers);

      const makeHttpError = (msg: string) => {
        const err: Error & { status?: number; retryAfterMs?: number; rateLimit?: RateLimitHeaderSnapshot } = new Error(msg);
        err.status = okRes.status;
        if (retryAfterMs) err.retryAfterMs = retryAfterMs;
        if (errRateLimit) err.rateLimit = errRateLimit;
        return err;
      };

      if (okRes.status === 429) {
        if (cleanMsg.includes('limit: 0')) {
          throw makeHttpError(`Model '${this.model}' is not available on your current API tier (quota limit: 0). Switch to an active model with: /model gemini-3.8-flash`);
        }
        throw makeHttpError(`Gemini rate limit reached on '${this.model}'. Switch to 'gemini-3.8-flash' or 'gemini-3.5-flash-lite' using: /model gemini-3.8-flash`);
      }
      if (okRes.status === 404 && (cleanMsg.includes('no longer available') || cleanMsg.includes('NOT_FOUND') || this.model.includes('2.5') || this.model.includes('1.5'))) {
        throw makeHttpError(`Model '${this.model}' is no longer available from Google (404). Please switch to an active, up-to-date model with: /model gemini-3.5-flash or /model gemini-3.8-flash`);
      }
      if (okRes.status === 503) {
        throw makeHttpError(`Model '${this.model}' is temporarily experiencing high demand (Google 503). Switch to active model with: /model gemini-3.5-flash`);
      }
      throw makeHttpError(
        formatProviderError({
          provider: 'gemini',
          model: this.model,
          status: okRes.status,
          apiKeyEnv: 'GEMINI_API_KEY',
          baseUrl: this.baseUrl,
          rawMessage: cleanMsg
        })
      );
    }

    const rateLimit = parseRateLimitHeaders(okRes.headers);
    if (useStream) {
      let textContent = '';
      const toolCalls: any[] = [];
      const rawParts: any[] = [];
      let usage = null;

      await consumeSSEStream(okRes, (dataStr) => {
        let chunk;
        try {
          chunk = JSON.parse(dataStr);
        } catch (_) {
          return;
        }
        if (chunk.usageMetadata) usage = chunk.usageMetadata;
        const parts = chunk.candidates?.[0]?.content?.parts || [];
        for (const part of parts) {
          rawParts.push(part);
          if (part.text && !part.thought) {
            textContent += part.text;
            onToken(part.text);
          }
          if (part.functionCall) {
            const parsedTc = {
              id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              name: part.functionCall.name,
              args: part.functionCall.args || {},
              thoughtSignature: part.thoughtSignature || part.thought_signature
            };
            toolCalls.push(parsedTc);
            if (typeof onToolCallReady === 'function') {
              try { onToolCallReady(parsedTc); } catch { /* non-fatal */ }
            }
          }
        }
      }, { idleTimeoutMs: this.idleTimeoutMs, signal });

      return { content: textContent, toolCalls, rawParts, usage: normalizeProviderUsage(usage), ...(rateLimit ? { rateLimit } : {}) };
    }

    const data = await okRes.json();
    const candidate = data.candidates?.[0];
    if (!candidate) {
      throw new Error('No candidate returned by Gemini');
    }

    let textContent = '';
    const toolCalls = [];
    const rawParts = candidate.content?.parts || [];

    for (const part of rawParts) {
      if (part.text && !part.thought) {
        textContent += part.text;
      }
      if (part.functionCall) {
        toolCalls.push({
          id: `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          name: part.functionCall.name,
          args: part.functionCall.args || {},
          thoughtSignature: part.thoughtSignature || part.thought_signature
        });
      }
    }

    return {
      content: textContent,
      toolCalls,
      rawParts,
      usage: normalizeProviderUsage(data.usageMetadata),
      ...(rateLimit ? { rateLimit } : {})
    };
  }

  /**
   * List available models using Gemini ModelService.ListModels endpoint
   */
  async listModels(options: Record<string, any> = {}) {
    return ModelService.listGeminiModels({
      apiKey: options.apiKey || this.apiKey,
      baseUrl: options.baseUrl || this.baseUrl,
      onlyGenerative: options.onlyGenerative
    });
  }
}
