import { BaseProvider } from './base.js';
import { ModelService } from '../modelService.js';
import { fetchWithTimeout, parseRetryAfterMs } from '../utils/http.js';
import { formatProviderError } from './spec.js';

/**
 * Normalize an Ollama host / baseUrl into a clean root URL without trailing `/v1` or `/`.
 * Handles bare host:port values commonly set via `OLLAMA_HOST` (e.g. `127.0.0.1:11434`).
 */
export function normalizeOllamaBaseUrl(raw?: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return 'http://127.0.0.1:11434';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  return withScheme.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function parsePositiveInt(val: unknown): number | undefined {
  if (val === undefined || val === null || val === '') return undefined;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function stripDataUriPrefix(data: string): string {
  const idx = data.indexOf(';base64,');
  return idx !== -1 ? data.slice(idx + ';base64,'.length) : data;
}

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return { raw };
    }
  }
  return {};
}

async function consumeNDJSONStream(
  res: Response,
  onChunk: (obj: Record<string, any>) => void,
  options: { idleTimeoutMs?: number; signal?: AbortSignal; maxBufferBytes?: number } = {}
): Promise<void> {
  if (!res.body) return;
  const idleTimeoutMs = options.idleTimeoutMs ?? 120000;
  const maxBufferBytes = options.maxBufferBytes ?? 10 * 1024 * 1024;
  const signal = options.signal;
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let cancelled = false;

  const cancelSafely = async (reason?: unknown) => {
    if (cancelled) return;
    cancelled = true;
    try {
      await reader.cancel(reason);
    } catch (_) {}
  };

  const makeAbortError = () => {
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    return err;
  };

  const readNext = async () => {
    if (signal?.aborted) {
      await cancelSafely(signal.reason);
      throw makeAbortError();
    }
    if (idleTimeoutMs <= 0 && !signal) return reader.read();

    let timer: ReturnType<typeof setTimeout> | null = null;
    let onAbort: (() => void) | null = null;
    try {
      const racers: Array<Promise<ReadableStreamReadResult<Uint8Array>>> = [reader.read()];
      if (idleTimeoutMs > 0) {
        racers.push(
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const err: Error & { status?: number } = new Error(`Ollama stream idle timeout after ${idleTimeoutMs}ms`);
              err.name = 'TimeoutError';
              err.status = 408;
              reject(err);
              void cancelSafely(err);
            }, idleTimeoutMs);
          })
        );
      }
      if (signal) {
        racers.push(
          new Promise<never>((_, reject) => {
            onAbort = () => {
              const err = makeAbortError();
              reject(err);
              void cancelSafely(err);
            };
            signal.addEventListener('abort', onAbort, { once: true });
          })
        );
      }
      return await Promise.race(racers);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  };

  const emitLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Ignore malformed trailing JSON fragments only
      return;
    }
    if (parsed && typeof parsed === 'object') {
      onChunk(parsed as Record<string, any>);
    }
  };

  try {
    while (true) {
      const { done, value } = await readNext();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      if (buffer.length * 3 > maxBufferBytes && Buffer.byteLength(buffer, 'utf8') > maxBufferBytes) {
        await cancelSafely();
        throw new Error(`Ollama NDJSON stream buffer exceeded ${maxBufferBytes} bytes`);
      }

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        emitLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      emitLine(buffer);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch (_) {}
  }
}

/**
 * Native Ollama Provider using `/api/chat` for reliable NDJSON streaming,
 * structured tool calling, vision attachments, and explicit `num_ctx` sizing.
 */
export class OllamaProvider extends BaseProvider {
  apiKey?: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  numCtx: number;
  keepAlive?: string | number;
  headers: Record<string, string>;

  constructor(options: Record<string, any> = {}) {
    const baseUrl = normalizeOllamaBaseUrl(
      options.baseUrl || process.env.OLLAMA_BASE_URL || process.env.OLLAMA_HOST
    );
    super({
      name: options.name || 'ollama',
      model: options.model || process.env.OLLAMA_MODEL || process.env.OM_MODEL || 'qwen3:8b',
      baseUrl
    });
    this.apiKey = options.apiKey || process.env.OLLAMA_API_KEY;
    this.timeoutMs = Number(options.timeoutMs || 180000);
    this.idleTimeoutMs = Number(options.idleTimeoutMs || 120000);
    this.numCtx =
      parsePositiveInt(options.contextLength) ||
      parsePositiveInt(options.numCtx) ||
      parsePositiveInt(process.env.OM_CONTEXT_LENGTH) ||
      parsePositiveInt(process.env.OLLAMA_NUM_CTX) ||
      16384;
    this.keepAlive = options.keepAlive ?? process.env.OLLAMA_KEEP_ALIVE;
    this.headers = { ...options.headers };
  }

  async chat({
    messages,
    tools,
    systemPrompt,
    dynamicContext,
    temperature = 0.2,
    maxTokens,
    responseFormat,
    onToken,
    signal
  }: Record<string, any>) {
    const formattedMessages: Array<Record<string, any>> = [];
    if (systemPrompt) {
      formattedMessages.push({ role: 'system', content: systemPrompt });
    }

    for (const msg of messages || []) {
      if (msg.role === 'tool') {
        formattedMessages.push({
          role: 'tool',
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content),
          ...(msg.name ? { tool_name: msg.name } : {})
        });
      } else if (msg.role === 'assistant') {
        const assistantMsg: Record<string, any> = {
          role: 'assistant',
          content: typeof msg.content === 'string' ? msg.content : ''
        };
        if (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
          assistantMsg.tool_calls = msg.toolCalls.map((tc: any, idx: number) => ({
            ...(tc.id ? { id: tc.id } : { id: `ollama_call_${idx}` }),
            type: 'function',
            function: {
              name: tc.name,
              arguments: parseToolArgs(tc.args)
            }
          }));
        }
        formattedMessages.push(assistantMsg);
      } else {
        const entry: Record<string, any> = {
          role: msg.role,
          content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
        };
        if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
          const images = msg.attachments
            .map((att: any) => (att?.data ? stripDataUriPrefix(String(att.data)) : null))
            .filter(Boolean);
          if (images.length > 0) {
            entry.images = images;
          }
        }
        formattedMessages.push(entry);
      }
    }

    if (dynamicContext) {
      let attached = false;
      for (let i = formattedMessages.length - 1; i >= 0; i--) {
        if (formattedMessages[i].role === 'user') {
          formattedMessages[i].content = `[Dynamic Context]\n${dynamicContext}\n\n${formattedMessages[i].content || ''}`;
          attached = true;
          break;
        }
      }
      if (!attached) {
        formattedMessages.push({ role: 'system', content: dynamicContext });
      }
    }

    const useStream = typeof onToken === 'function';
    const ollamaOptions: Record<string, any> = {
      temperature,
      num_ctx: this.numCtx,
      ...(maxTokens ? { num_predict: maxTokens } : {})
    };

    const payload: Record<string, any> = {
      model: this.model,
      messages: formattedMessages,
      stream: useStream,
      options: ollamaOptions,
      ...(this.keepAlive !== undefined && this.keepAlive !== '' ? { keep_alive: this.keepAlive } : {}),
      ...(tools && tools.length > 0 ? { tools } : {})
    };

    if (responseFormat) {
      if (responseFormat.type === 'json_object') {
        payload.format = 'json';
      } else if (responseFormat.type === 'json_schema' && responseFormat.json_schema?.schema) {
        payload.format = responseFormat.json_schema.schema;
      } else if (typeof responseFormat === 'string' || typeof responseFormat === 'object') {
        payload.format = responseFormat;
      }
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.headers
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    let res: Response;
    try {
      res = await fetchWithTimeout(
        `${this.baseUrl}/api/chat`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          ...(signal ? { signal } : {})
        },
        this.timeoutMs,
        Math.max(this.timeoutMs, 180000)
      );
    } catch (fetchErr: any) {
      if (fetchErr?.name === 'AbortError') throw fetchErr;
      const err: Error & { status?: number } = new Error(
        formatProviderError({
          provider: 'ollama',
          model: this.model,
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

    if (!res.ok) {
      const errText = await res.text();
      let cleanMsg = errText;
      try {
        const parsed = JSON.parse(errText);
        if (parsed?.error) cleanMsg = String(parsed.error);
      } catch (_) {}
      const err: Error & { status?: number; retryAfterMs?: number } = new Error(
        formatProviderError({
          provider: 'ollama',
          model: this.model,
          status: res.status,
          baseUrl: this.baseUrl,
          rawMessage: cleanMsg
        })
      );
      err.status = res.status;
      const retryAfterMs = parseRetryAfterMs(res.headers);
      if (retryAfterMs) err.retryAfterMs = retryAfterMs;
      throw err;
    }

    const normalizeToolCalls = (rawCalls: unknown, startIndex = 0) => {
      if (!Array.isArray(rawCalls)) return [];
      return rawCalls
        .filter((tc: any) => tc?.function?.name)
        .map((tc: any, idx: number) => ({
          id: tc.id || `ollama_call_${startIndex + idx}`,
          name: String(tc.function.name),
          args: parseToolArgs(tc.function.arguments)
        }));
    };

    if (useStream) {
      let content = '';
      const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
      let usage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | undefined;

      await consumeNDJSONStream(
        res,
        (chunk) => {
          if (chunk.error) {
            throw new Error(`ollama stream error: ${chunk.error}`);
          }
          const deltaText = chunk.message?.content;
          if (typeof deltaText === 'string' && deltaText.length > 0) {
            content += deltaText;
            onToken(deltaText);
          }
          if (Array.isArray(chunk.message?.tool_calls) && chunk.message.tool_calls.length > 0) {
            toolCalls.push(...normalizeToolCalls(chunk.message.tool_calls, toolCalls.length));
          }
          if (chunk.done) {
            const promptTokens = typeof chunk.prompt_eval_count === 'number' ? chunk.prompt_eval_count : undefined;
            const completionTokens = typeof chunk.eval_count === 'number' ? chunk.eval_count : undefined;
            if (promptTokens !== undefined || completionTokens !== undefined) {
              usage = {
                promptTokens,
                completionTokens,
                totalTokens: (promptTokens || 0) + (completionTokens || 0)
              };
            }
          }
        },
        { idleTimeoutMs: this.idleTimeoutMs, signal }
      );

      return { content, toolCalls, usage };
    }

    const data: Record<string, any> = await res.json();
    if (data.error) {
      throw new Error(`ollama API error: ${data.error}`);
    }

    const promptTokens = typeof data.prompt_eval_count === 'number' ? data.prompt_eval_count : undefined;
    const completionTokens = typeof data.eval_count === 'number' ? data.eval_count : undefined;
    const usage =
      promptTokens !== undefined || completionTokens !== undefined
        ? {
            promptTokens,
            completionTokens,
            totalTokens: (promptTokens || 0) + (completionTokens || 0)
          }
        : undefined;

    return {
      content: typeof data.message?.content === 'string' ? data.message.content : '',
      toolCalls: normalizeToolCalls(data.message?.tool_calls),
      usage
    };
  }

  async listModels(options: Record<string, any> = {}) {
    return ModelService.listOllamaModels({
      baseUrl: options.baseUrl || this.baseUrl,
      apiKey: options.apiKey || this.apiKey
    });
  }
}
