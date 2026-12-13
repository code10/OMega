import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { BaseProvider, normalizeProviderUsage } from './base.js';
import { hasGgufWeights, sharedLlamaCppRuntime } from './llamaCppRuntime.js';
import { ModelService } from '../modelService.js';
import { detectSystemHardware } from '../deviceSpecs.js';
import type {
  ModelInfo,
  ProviderChatOptions,
  ProviderChatResult,
  ProviderConstructorOptions
} from '../types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface PendingRequest {
  resolve: (res: ProviderChatResult) => void;
  reject: (err: Error) => void;
  onDelta?: (text: string) => void;
  onStatus?: (message: string) => void;
}

class StdioSafetensorsWorker {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<void> | null = null;
  private pending = new Map<string, PendingRequest>();
  private reqCounter = 0;

  private findPythonExecutable(): string {
    if (process.env.OMEGA_PYTHON && fs.existsSync(process.env.OMEGA_PYTHON)) {
      return process.env.OMEGA_PYTHON;
    }
    const cwd = process.cwd();
    const candidates = process.platform === 'win32'
      ? [
          path.join(cwd, '.venv', 'Scripts', 'python.exe'),
          path.join(cwd, 'venv', 'Scripts', 'python.exe'),
          'python'
        ]
      : [
          path.join(cwd, '.venv', 'bin', 'python'),
          path.join(cwd, 'venv', 'bin', 'python'),
          'python3',
          'python'
        ];
    for (const c of candidates) {
      if (c !== 'python' && c !== 'python3' && !fs.existsSync(c)) continue;
      try {
        const probe = spawnSync(c, ['-c', 'import sys'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
        if (probe.status === 0) return c;
      } catch {}
    }
    return 'python';
  }

  private getWorkerScriptPath(): string {
    const fromDist = path.resolve(__dirname, '..', '..', 'scripts', 'local_worker.py');
    if (fs.existsSync(fromDist)) return fromDist;
    return path.resolve(process.cwd(), 'scripts', 'local_worker.py');
  }

  private async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.readyPromise) {
      return this.readyPromise;
    }

    const pythonBin = this.findPythonExecutable();
    const scriptPath = this.getWorkerScriptPath();
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Local inference worker script not found at ${scriptPath}`);
    }

    const proc = spawn(pythonBin, ['-u', scriptPath], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    this.proc = proc;

    let stderrBuf = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    this.readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      let settled = false;
      const rl = readline.createInterface({ input: proc.stdout });

      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: any;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }

        if (msg.id === 'init') {
          if (!settled) {
            settled = true;
            if (msg.type === 'ready') {
              resolveReady();
            } else {
              rejectReady(new Error(msg.error || 'Failed to initialize local safetensors worker'));
            }
          }
          return;
        }

        const req = this.pending.get(String(msg.id || ''));
        if (!req) return;

        if (msg.type === 'delta' && typeof msg.text === 'string') {
          req.onDelta?.(msg.text);
        } else if (msg.type === 'status' && typeof msg.message === 'string') {
          req.onStatus?.(msg.message);
        } else if (msg.type === 'done') {
          this.pending.delete(String(msg.id));
          req.resolve({
            content: String(msg.content || ''),
            toolCalls: [],
            usage: normalizeProviderUsage(msg.usage)
          });
        } else if (msg.type === 'error') {
          this.pending.delete(String(msg.id));
          req.reject(new Error(String(msg.error || 'Local inference failed')));
        }
      });

      proc.on('error', (err) => {
        const wrapped = new Error(`Failed to launch Python local worker (${pythonBin}): ${err.message}`);
        if (!settled) {
          settled = true;
          rejectReady(wrapped);
        }
        for (const [, p] of this.pending) p.reject(wrapped);
        this.pending.clear();
        this.proc = null;
        this.readyPromise = null;
      });

      proc.on('exit', (code) => {
        const detail = stderrBuf.trim() ? `: ${stderrBuf.trim().slice(-300)}` : '';
        const err = new Error(`Local inference worker exited (code ${code})${detail}`);
        if (!settled) {
          settled = true;
          rejectReady(err);
        }
        for (const [, p] of this.pending) p.reject(err);
        this.pending.clear();
        this.proc = null;
        this.readyPromise = null;
      });
    });

    return this.readyPromise;
  }

  async chat(params: {
    modelDir: string;
    modelId: string;
    messages: any[];
    sessionId?: string;
    draftModelDir?: string;
    temperature?: number;
    maxTokens?: number;
    stream?: boolean;
    signal?: AbortSignal;
    onDelta?: (text: string) => void;
    onStatus?: (message: string) => void;
  }): Promise<ProviderChatResult> {
    if (params.signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    await this.ensureStarted();
    if (!this.proc || this.proc.killed) {
      throw new Error('Local inference worker is not running.');
    }
    const id = `req_${++this.reqCounter}`;
    const sanitizedMessages = (params.messages || []).map((m: any) => ({
      role: m?.role || 'user',
      content: typeof m?.content === 'string' ? m.content.slice(0, 64000) : m?.content
    }));
    const payload: Record<string, any> = {
      id,
      cmd: 'chat',
      model_dir: params.modelDir,
      model_id: params.modelId,
      messages: sanitizedMessages,
      temperature: params.temperature ?? 0.2,
      max_tokens: params.maxTokens ?? 512,
      stream: Boolean(params.stream)
    };
    if (params.sessionId) payload.session_id = params.sessionId;
    if (params.draftModelDir) payload.draft_model_dir = params.draftModelDir;

    return new Promise<ProviderChatResult>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        try {
          if (this.proc && !this.proc.killed) {
            this.proc.stdin.write(`${JSON.stringify({ id: `abort_${id}`, cmd: 'abort', target_id: id })}\n`, 'utf8');
          }
        } catch {}
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        reject(err);
      };

      const cleanup = () => {
        params.signal?.removeEventListener('abort', onAbort);
      };

      if (params.signal) {
        params.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: (res) => { cleanup(); resolve(res); },
        reject: (err) => { cleanup(); reject(err); },
        onDelta: params.onDelta,
        onStatus: params.onStatus
      });
      this.proc!.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8', (err) => {
        if (err) {
          cleanup();
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async warmup(params: { modelDir: string; modelId: string }): Promise<void> {
    await this.ensureStarted();
    if (!this.proc || this.proc.killed) return;
    const id = `req_${++this.reqCounter}`;
    const payload = {
      id,
      cmd: 'warmup',
      model_dir: params.modelDir,
      model_id: params.modelId
    };
    await new Promise<void>((resolve, reject) => {
      this.pending.set(id, {
        resolve: () => resolve(),
        reject
      });
      this.proc!.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8', (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  shutdown() {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.write(`${JSON.stringify({ id: 'bye', cmd: 'shutdown' })}\n`);
      } catch {}
      try {
        this.proc.kill();
      } catch {}
    }
    this.proc = null;
    this.readyPromise = null;
  }
}

const sharedStdioWorker = new StdioSafetensorsWorker();
process.once('exit', () => sharedStdioWorker.shutdown());

function hasOnnxWeights(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath);
    if (entries.some((f) => f.endsWith('.onnx'))) return true;
    const onnxSub = path.join(dirPath, 'onnx');
    if (fs.existsSync(onnxSub) && fs.statSync(onnxSub).isDirectory()) {
      return fs.readdirSync(onnxSub).some((f) => f.endsWith('.onnx'));
    }
  } catch {}
  return false;
}

function coerceXmlParamValue(raw: string): any {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // keep as string
    }
  }
  return trimmed;
}

/**
 * Parse `<tool_call>` blocks emitted by local GGUF / `.safetensors` / ONNX models
 * in either JSON (`{"name":"...","args":{...}}`) or XML (`<function=name><parameter=k>v</parameter></function>`)
 * format so local models can invoke OMega tools cleanly without leaking raw markup.
 */
export function parseLocalToolCalls(
  rawText: string
): { content: string; toolCalls: Array<{ id: string; name: string; args: Record<string, any> }> } {
  if (!rawText || !rawText.includes('<tool_call>')) {
    return { content: rawText, toolCalls: [] };
  }
  const toolCalls: Array<{ id: string; name: string; args: Record<string, any> }> = [];
  const cleaned = rawText.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (_match, rawBody: string) => {
    const body = rawBody.trim();

    // 1. JSON format: {"name": "...", "args" | "arguments": {...}}
    try {
      const parsed = JSON.parse(body);
      const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
      if (name) {
        const rawArgs = parsed.args ?? parsed.arguments ?? {};
        const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {});
        toolCalls.push({
          id: `local_call_${Date.now().toString(36)}_${toolCalls.length + 1}`,
          name,
          args
        });
        return '';
      }
    } catch {
      // Not JSON; try XML formats below
    }

    // 2. XML Qwen/LFM format: <function=tool_name><parameter=key>val</parameter>...</function>
    const fnEqMatch = body.match(/<function\s*=\s*["']?([a-zA-Z0-9_.:-]+)["']?\s*>([\s\S]*?)<\/function>/i)
      || body.match(/<invoke\s+name\s*=\s*["']([a-zA-Z0-9_.:-]+)["']\s*>([\s\S]*?)<\/invoke>/i);
    if (fnEqMatch) {
      const name = fnEqMatch[1].trim();
      const inner = fnEqMatch[2] || '';
      const args: Record<string, any> = {};
      const paramRe = /<parameter(?:\s*=\s*["']?([a-zA-Z0-9_.:-]+)["']?|\s+name\s*=\s*["']([a-zA-Z0-9_.:-]+)["'])\s*>([\s\S]*?)<\/parameter>/gi;
      let pm: RegExpExecArray | null;
      while ((pm = paramRe.exec(inner)) !== null) {
        const key = (pm[1] || pm[2] || '').trim();
        if (key) {
          args[key] = coerceXmlParamValue(pm[3] || '');
        }
      }
      toolCalls.push({
        id: `local_call_${Date.now().toString(36)}_${toolCalls.length + 1}`,
        name,
        args
      });
      return '';
    }

    return _match;
  });
  // Strip any unclosed/truncated <tool_call> block (e.g. when a model hits max_tokens mid-call)
  // so raw XML markup never leaks into the chat UI.
  const withoutTruncated = cleaned.replace(/<tool_call>[\s\S]*$/i, '');
  return { content: withoutTruncated.trim(), toolCalls };
}

function buildLocalMessages(options: ProviderChatOptions): any[] {
  const out: any[] = [];
  const sysParts: string[] = [];
  if (typeof options.systemPrompt === 'string' && options.systemPrompt.trim()) {
    sysParts.push(options.systemPrompt.trim());
  }
  const dynCtx = (options as Record<string, any>).dynamicContext;
  if (typeof dynCtx === 'string' && dynCtx.trim()) {
    sysParts.push(`[Dynamic Context]\n${dynCtx.trim()}`);
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    const names = options.tools
      .map((t: any) => t?.name || t?.function?.name)
      .filter((n): n is string => typeof n === 'string' && n.length > 0)
      .slice(0, 20);
    if (names.length > 0) {
      sysParts.push(
        `For general knowledge or conversation, answer directly in plain text without calling tools. ` +
        `Only when the user asks to inspect files, run commands, or fetch external data, call a tool with ` +
        `<tool_call>{"name":"tool_name","args":{...}}</tool_call>. Available: ${names.join(', ')}.`
      );
    }
  }
  if (sysParts.length > 0) {
    out.push({ role: 'system', content: sysParts.join('\n\n') });
  }
  for (const m of options.messages || []) {
    if (!m) continue;
    if (m.role === 'tool') {
      out.push({
        role: 'user',
        content: `[Tool Result (${m.name || 'tool'})]: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')}`
      });
    } else {
      out.push(m);
    }
  }
  return out;
}

/**
 * Zero-port, hardware-adaptive direct local model provider.
 * - Runs ONNX local models directly in-process in Node.js via @huggingface/transformers.
 * - Runs .safetensors local models directly via persistent stdio worker (no HTTP ports).
 * - Supports live token streaming (`onToken`), `AbortSignal` mid-generation cancellation,
 *   systemPrompt + memory injection, cached model resolution, and `<tool_call>` parsing.
 */
export class LocalDirectProvider extends BaseProvider {
  config: Record<string, any>;
  private onnxPipelineCache = new Map<string, any>();
  private resolvedModelCache: { requested: string; id: string; dir: string } | null = null;

  constructor(options: ProviderConstructorOptions & Record<string, any> = {}) {
    super({ ...options, name: 'local', model: options.model || 'auto' });
    this.config = options;
  }

  private async resolveLocalModelDir(): Promise<{ id: string; dir: string }> {
    const requestedKey = (this.model || '').trim().toLowerCase();
    if (
      this.resolvedModelCache &&
      this.resolvedModelCache.requested === requestedKey &&
      fs.existsSync(this.resolvedModelCache.dir)
    ) {
      return { id: this.resolvedModelCache.id, dir: this.resolvedModelCache.dir };
    }

    const installed = await ModelService.listLocalModels({
      config: this.config,
      includeUnsupported: true
    });
    const diskModels = installed.filter((m) => m.localPath && fs.existsSync(m.localPath));
    if (diskModels.length === 0) {
      throw new Error(
        'No local model folders or files (.gguf, .safetensors, or .onnx) were found on this PC. ' +
        'Place a model folder or .gguf file on your Desktop or ~/models (or set LOCAL_MODELS_DIR).'
      );
    }

    const requested = requestedKey;
    const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    let chosen: { id: string; dir: string } | null = null;

    if (!requested || requested === 'auto' || requested === 'default' || requested === 'local') {
      const lastUsed = String(this.config?.providers?.local?.model || '').trim().toLowerCase();
      if (lastUsed && lastUsed !== 'auto' && lastUsed !== 'default') {
        const lastMatch = diskModels.find((m) => m.id.toLowerCase() === lastUsed || compact(m.id) === compact(lastUsed));
        if (lastMatch) chosen = { id: lastMatch.id, dir: lastMatch.localPath! };
      }
      if (!chosen) {
        const best = diskModels.find((m) => m.hardwareFit?.status !== 'unsupported') || diskModels[0];
        chosen = { id: best.id, dir: best.localPath! };
      }
    } else {
      const exact = diskModels.find((m) => m.id.toLowerCase() === requested || compact(m.id) === compact(requested));
      const partial = exact || diskModels.find((m) => compact(m.id).includes(compact(requested)));
      if (partial) chosen = { id: partial.id, dir: partial.localPath! };
    }

    if (!chosen) {
      throw new Error(
        `Local model '${this.model}' was not found on this PC. ` +
        `Installed local models: ${diskModels.map((m) => m.id).join(', ')}`
      );
    }

    this.resolvedModelCache = { requested: requestedKey, id: chosen.id, dir: chosen.dir };
    return chosen;
  }

  private async runOnnxInProcess(dir: string, options: ProviderChatOptions): Promise<ProviderChatResult> {
    const hw = await detectSystemHardware();
    const device = hw.accelerator === 'cuda' ? 'cuda' : hw.accelerator === 'directml' ? 'dml' : 'cpu';
    let generator = this.onnxPipelineCache.get(dir);
    if (!generator) {
      const transformers: any = await import('@huggingface/transformers');
      generator = await transformers.pipeline('text-generation', dir, {
        device: device === 'cuda' || device === 'dml' ? device : 'cpu',
        local_files_only: true
      });
      this.onnxPipelineCache.set(dir, generator);
    }

    const msgs = (options.messages || []).map((m: any) => ({
      role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user',
      content: typeof m.content === 'string' ? m.content : String(m.content ?? '')
    }));
    const out = await generator(msgs, {
      max_new_tokens: options.maxTokens || 512,
      temperature: options.temperature ?? 0.2,
      do_sample: (options.temperature ?? 0.2) > 0,
      return_full_text: false
    });
    const generated = Array.isArray(out) ? out[0]?.generated_text : out?.generated_text;
    const text = Array.isArray(generated)
      ? String(generated[generated.length - 1]?.content || '')
      : String(generated || '');
    return { content: text.trim(), toolCalls: [] };
  }

  async chat(options: ProviderChatOptions): Promise<ProviderChatResult> {
    const { id, dir } = await this.resolveLocalModelDir();
    const messages = buildLocalMessages(options);
    const rawOnDelta = typeof options.onToken === 'function' ? options.onToken : undefined;
    const onStatus = typeof options.onStatus === 'function' ? options.onStatus : undefined;
    // Suppress raw <tool_call> markup from streaming into the chat bubble while a local model writes a tool call
    let suppressedToolStream = false;
    let streamPrefixBuf = '';
    const onDelta = rawOnDelta
      ? (chunk: string) => {
          if (suppressedToolStream) return;
          streamPrefixBuf += chunk;
          const idx = streamPrefixBuf.indexOf('<tool_call');
          if (idx !== -1) {
            suppressedToolStream = true;
            return;
          }
          // Hold only a tiny tail if chunk ends with a partial '<tool_call' prefix
          const partial = streamPrefixBuf.match(/<t(?:o(?:o(?:l(?:_(?:c(?:a(?:l(?:l)?)?)?)?)?)?)?)?$/);
          if (partial) {
            const safe = streamPrefixBuf.slice(0, streamPrefixBuf.length - partial[0].length);
            if (safe) rawOnDelta(safe);
            streamPrefixBuf = partial[0];
          } else {
            rawOnDelta(streamPrefixBuf);
            streamPrefixBuf = '';
          }
        }
      : undefined;
    let res: ProviderChatResult;
    if (hasGgufWeights(dir)) {
      // Release any previously loaded safetensors worker so VRAM/RAM is freed on model switch
      sharedStdioWorker.shutdown();
      const normalizedMsgs = messages.map((m: any) => {
        const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
        // Preserve multimodal content arrays (text + image_url) for vision mmproj models
        if (Array.isArray(m.content)) {
          const parts = m.content
            .map((part: any) => {
              if (!part || typeof part !== 'object') return null;
              if (part.type === 'text' && typeof part.text === 'string') {
                return { type: 'text', text: part.text };
              }
              if (part.type === 'image_url' && part.image_url?.url) {
                return { type: 'image_url', image_url: { url: String(part.image_url.url) } };
              }
              if (part.type === 'image' && part.data && part.mimeType) {
                return { type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.data}` } };
              }
              return null;
            })
            .filter(Boolean);
          return { role, content: parts.length > 0 ? parts : '' };
        }
        return {
          role,
          content: typeof m.content === 'string' ? m.content : String(m.content ?? '')
        };
      });
      res = await sharedLlamaCppRuntime.chat({
        modelPath: dir,
        modelId: id,
        messages: normalizedMsgs,
        tools: options.tools,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        stream: Boolean(onDelta),
        signal: options.signal,
        onDelta,
        onStatus
      });
    } else if (hasOnnxWeights(dir)) {
      sharedLlamaCppRuntime.shutdown();
      sharedStdioWorker.shutdown();
      res = await this.runOnnxInProcess(dir, { ...options, messages });
      if (res.content && onDelta) onDelta(res.content);
    } else {
      // Release any previously running GGUF llama-server before loading safetensors
      sharedLlamaCppRuntime.shutdown();
      res = await sharedStdioWorker.chat({
        modelDir: dir,
        modelId: id,
        messages,
        sessionId: (options as any).sessionId || (options as any).session_id,
        draftModelDir: (options as any).draftModelDir || process.env.OM_LOCAL_DRAFT_MODEL,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        stream: Boolean(onDelta),
        signal: options.signal,
        onDelta,
        onStatus
      });
    }
    if (!suppressedToolStream && streamPrefixBuf && rawOnDelta) {
      rawOnDelta(streamPrefixBuf);
      streamPrefixBuf = '';
    }
    if (Array.isArray(options.tools) && options.tools.length > 0 && (!res.toolCalls || res.toolCalls.length === 0) && res.content) {
      const parsed = parseLocalToolCalls(res.content);
      if (parsed.toolCalls.length > 0 || parsed.content !== res.content) {
        return { ...res, content: parsed.content, toolCalls: parsed.toolCalls };
      }
    }
    return res;
  }

  async chatStream(
    options: ProviderChatOptions,
    callbacks?: { onDelta?: (text: string) => void }
  ): Promise<ProviderChatResult> {
    return this.chat({
      ...options,
      onToken: callbacks?.onDelta || options.onToken
    });
  }

  async warmup(): Promise<string> {
    const { id, dir } = await this.resolveLocalModelDir();
    if (hasGgufWeights(dir)) {
      await sharedLlamaCppRuntime.warmup(dir);
      return id;
    }
    if (hasOnnxWeights(dir)) {
      const hw = await detectSystemHardware();
      const device = hw.accelerator === 'cuda' ? 'cuda' : hw.accelerator === 'directml' ? 'dml' : 'cpu';
      if (!this.onnxPipelineCache.has(dir)) {
        const transformers: any = await import('@huggingface/transformers');
        const generator = await transformers.pipeline('text-generation', dir, {
          device: device === 'cuda' || device === 'dml' ? device : 'cpu',
          local_files_only: true
        });
        this.onnxPipelineCache.set(dir, generator);
      }
      return id;
    }
    await sharedStdioWorker.warmup({ modelDir: dir, modelId: id });
    return id;
  }

  async listModels(options: Record<string, unknown> = {}): Promise<ModelInfo[]> {
    return ModelService.listLocalModels({ config: this.config, ...options });
  }
}
