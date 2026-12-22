import fs from 'node:fs';
import path from 'node:path';
import { BaseProvider } from './base.js';
import { hasGgufWeights, sharedLlamaCppRuntime } from './llamaCppRuntime.js';
import { sharedMistralRsRuntime } from './mistralRsRuntime.js';
import {
  ModelService,
  detectLocalModelRuntimeFormat,
  inspectLocalModelPath,
  type DetectedLocalModelFormat,
  type ModelCatalogEntry
} from '../modelService.js';
import { detectSystemHardware } from '../deviceSpecs.js';
import type {
  ModelInfo,
  ProviderChatOptions,
  ProviderChatResult,
  ProviderConstructorOptions
} from '../types.js';

function hasOnnxWeights(targetPath: string): boolean {
  try {
    const st = fs.statSync(targetPath);
    if (st.isFile()) return targetPath.toLowerCase().endsWith('.onnx');
    if (!st.isDirectory()) return false;
    const entries = fs
      .readdirSync(targetPath, { withFileTypes: true })
      .filter((d) => d.isFile())
      .map((d) => d.name);
    if (entries.some((f) => f.toLowerCase().endsWith('.onnx'))) return true;
    const onnxSub = path.join(targetPath, 'onnx');
    if (fs.existsSync(onnxSub) && fs.statSync(onnxSub).isDirectory()) {
      return fs
        .readdirSync(onnxSub, { withFileTypes: true })
        .some((d) => d.isFile() && d.name.toLowerCase().endsWith('.onnx'));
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
 * Parse `<tool_call>` blocks emitted by local GGUF / `.safetensors` / UQFF / ONNX models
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
        const args =
          typeof rawArgs === 'string'
            ? JSON.parse(rawArgs)
            : rawArgs && typeof rawArgs === 'object'
              ? rawArgs
              : {};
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
    const fnEqMatch =
      body.match(/<function\s*=\s*["']?([a-zA-Z0-9_.:-]+)["']?\s*>([\s\S]*?)<\/function>/i) ||
      body.match(/<invoke\s+name\s*=\s*["']([a-zA-Z0-9_.:-]+)["']\s*>([\s\S]*?)<\/invoke>/i);
    if (fnEqMatch) {
      const name = fnEqMatch[1].trim();
      const inner = fnEqMatch[2] || '';
      const args: Record<string, any> = {};
      const paramRe =
        /<parameter(?:\s*=\s*["']?([a-zA-Z0-9_.:-]+)["']?|\s+name\s*=\s*["']([a-zA-Z0-9_.:-]+)["'])\s*>([\s\S]*?)<\/parameter>/gi;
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
  // Strip any unclosed/truncated <tool_call> block so raw XML markup never leaks into the chat UI.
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
    } else if (m.role === 'assistant' && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      const baseText = typeof m.content === 'string' ? m.content : '';
      const hasInlineCalls = baseText.includes('<tool_call>');
      const serializedCalls = hasInlineCalls
        ? ''
        : m.toolCalls
            .map((tc: any) => `<tool_call>${JSON.stringify({ name: tc.name, args: tc.args ?? {} })}</tool_call>`)
            .join('\n');
      out.push({
        ...m,
        content: [baseText, serializedCalls].filter(Boolean).join('\n').trim()
      });
    } else {
      out.push(m);
    }
  }
  return out;
}

export function normalizeLocalOpenAIMessages(
  messages: any[]
): Array<{ role: string; content: string | Array<Record<string, any>> }> {
  return messages.map((m: any) => {
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
    if (Array.isArray(m.attachments) && m.attachments.length > 0 && !Array.isArray(m.content)) {
      const parts: Array<Record<string, any>> = [];
      const textStr = typeof m.content === 'string' ? m.content : String(m.content ?? '');
      if (textStr) parts.push({ type: 'text', text: textStr });
      for (const att of m.attachments) {
        const url = att?.url || (att?.data ? `data:${att.mimeType || 'image/png'};base64,${att.data}` : null);
        if (url) parts.push({ type: 'image_url', image_url: { url: String(url) } });
      }
      return { role, content: parts.length > 0 ? parts : '' };
    }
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
      return { role, content: parts.length > 0 ? (parts as Array<Record<string, any>>) : '' };
    }
    return {
      role,
      content: typeof m.content === 'string' ? m.content : String(m.content ?? '')
    };
  });
}

const FORMAT_SPEED_RANK: Record<string, number> = {
  gguf: 0,
  onnx: 1,
  uqff: 2,
  safetensors: 3,
  mlx: 3,
  nvfp4: 4,
  ggml: 5,
  'pytorch-bin': 6,
  'pytorch-pickle': 9
};

const FIT_STATUS_RANK: Record<string, number> = {
  optimal: 0,
  fits: 1,
  tight: 2,
  unsupported: 3
};

/**
 * Score discovered local disk models for `local/auto` selection:
 * prioritizes hardware fit (`optimal` > `fits` > `tight`), then fastest native runtime format.
 */
export function selectBestInstalledDiskModel(diskModels: ModelCatalogEntry[]): ModelCatalogEntry {
  return [...diskModels].sort((a, b) => {
    const fa = FIT_STATUS_RANK[a.hardwareFit?.status || 'fits'] ?? 2;
    const fb = FIT_STATUS_RANK[b.hardwareFit?.status || 'fits'] ?? 2;
    if (fa !== fb) return fa - fb;
    const rA = FORMAT_SPEED_RANK[a.format || 'safetensors'] ?? 5;
    const rB = FORMAT_SPEED_RANK[b.format || 'safetensors'] ?? 5;
    if (rA !== rB) return rA - rB;
    return (b.hardwareFit?.paramsB || 0) - (a.hardwareFit?.paramsB || 0);
  })[0];
}

interface ResolvedLocalModel {
  id: string;
  dir: string;
  format: DetectedLocalModelFormat;
  mmprojPath?: string;
}

/**
 * 100% Python-free, hardware-adaptive direct local model provider & universal format router:
 * - `.gguf` & offline Ollama `sha256-*` GGUF blobs -> native C++ `llama.cpp` (`llama-server`)
 * - `.onnx` -> in-process Node.js C++ `onnxruntime-node` via `@huggingface/transformers`
 * - `.safetensors` (`bf16`/`fp16`/`GPTQ`/`AWQ`/`FP8`/`MXFP4`), `.uqff`, `.ggml`, `pytorch_model.bin`
 *   -> native Rust `mistral.rs` (`mistralrs serve` with automatic In-Situ Quantization)
 */
export class LocalDirectProvider extends BaseProvider {
  config: Record<string, any>;
  private onnxPipelineCache = new Map<string, any>();
  private resolvedModelCache: ({ requested: string } & ResolvedLocalModel) | null = null;

  constructor(options: ProviderConstructorOptions & Record<string, any> = {}) {
    super({ ...options, name: 'local', model: options.model || 'auto' });
    this.config = options;
  }

  private async resolveLocalModelDir(): Promise<ResolvedLocalModel> {
    const rawRequested = (this.model || '').trim();
    const requestedKey = rawRequested.toLowerCase();
    if (
      this.resolvedModelCache &&
      this.resolvedModelCache.requested === requestedKey &&
      fs.existsSync(this.resolvedModelCache.dir)
    ) {
      return {
        id: this.resolvedModelCache.id,
        dir: this.resolvedModelCache.dir,
        format: this.resolvedModelCache.format,
        mmprojPath: this.resolvedModelCache.mmprojPath
      };
    }

    // Support passing a direct file or folder path (e.g. `local/C:/models/qwen.gguf` or `./my-model`)
    if (rawRequested && rawRequested !== 'auto' && rawRequested !== 'default' && rawRequested !== 'local') {
      const candidatePath = path.resolve(rawRequested);
      if (fs.existsSync(candidatePath)) {
        const inspected = inspectLocalModelPath(candidatePath);
        if (inspected) {
          const directFormat = (inspected.format as DetectedLocalModelFormat) || detectLocalModelRuntimeFormat(candidatePath);
          const resolvedDirect: ResolvedLocalModel = {
            id: inspected.id || path.basename(candidatePath),
            dir: candidatePath,
            format: directFormat,
            mmprojPath: inspected.mmprojPath
          };
          this.resolvedModelCache = { requested: requestedKey, ...resolvedDirect };
          return resolvedDirect;
        }
      }
    }

    const installed = await ModelService.listLocalModels({
      config: this.config,
      includeUnsupported: true
    });
    const diskModels = installed.filter(
      (m) => m.localPath && fs.existsSync(m.localPath) && m.canGenerate !== false
    );
    if (diskModels.length === 0) {
      throw new Error(
        'No local AI model files (.gguf, .safetensors, .onnx, .uqff, Ollama blobs, LM Studio, or HF cache) were found on this PC. ' +
          'Download a model with `om pull hf:<org>/<model>` or place a model in ~/models, Desktop, Downloads, LM Studio, or Ollama.'
      );
    }

    const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    let chosenEntry: ModelCatalogEntry | null = null;

    if (!requestedKey || requestedKey === 'auto' || requestedKey === 'default' || requestedKey === 'local') {
      const lastUsed = String(this.config?.providers?.local?.model || '').trim().toLowerCase();
      if (lastUsed && lastUsed !== 'auto' && lastUsed !== 'default' && lastUsed !== 'local') {
        chosenEntry =
          diskModels.find((m) => m.id.toLowerCase() === lastUsed || compact(m.id) === compact(lastUsed)) || null;
      }
      if (!chosenEntry) {
        chosenEntry = selectBestInstalledDiskModel(diskModels);
      }
    } else {
      const exact = diskModels.find(
        (m) => m.id.toLowerCase() === requestedKey || compact(m.id) === compact(requestedKey)
      );
      chosenEntry = exact || diskModels.find((m) => compact(m.id).includes(compact(requestedKey))) || null;
    }

    if (!chosenEntry || !chosenEntry.localPath) {
      throw new Error(
        `Local model '${this.model}' was not found on this PC. ` +
          `Detected local models: ${diskModels.map((m) => `${m.id} [${m.format || 'local'}]`).join(', ')}`
      );
    }

    const resolved: ResolvedLocalModel = {
      id: chosenEntry.id,
      dir: chosenEntry.localPath,
      format: (chosenEntry.format as DetectedLocalModelFormat) || detectLocalModelRuntimeFormat(chosenEntry.localPath),
      mmprojPath: chosenEntry.mmprojPath
    };
    this.resolvedModelCache = { requested: requestedKey, ...resolved };
    return resolved;
  }

  private async runOnnxInProcess(dir: string, options: ProviderChatOptions): Promise<ProviderChatResult> {
    const hw = await detectSystemHardware();
    const device = hw.accelerator === 'cuda' ? 'cuda' : hw.accelerator === 'directml' ? 'dml' : 'cpu';
    const modelRoot = fs.statSync(dir).isFile() ? path.dirname(dir) : dir;
    let generator = this.onnxPipelineCache.get(modelRoot);
    if (!generator) {
      const transformers: any = await import('@huggingface/transformers');
      generator = await transformers.pipeline('text-generation', modelRoot, {
        device: device === 'cuda' || device === 'dml' ? device : 'cpu',
        local_files_only: true
      });
      this.onnxPipelineCache.set(modelRoot, generator);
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
    const { id, dir, format, mmprojPath } = await this.resolveLocalModelDir();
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
            const before = streamPrefixBuf.slice(0, idx);
            if (before) rawOnDelta(before);
            streamPrefixBuf = '';
            suppressedToolStream = true;
            return;
          }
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
    if (format === 'pytorch-pickle') {
      throw new Error(
        `Model '${id}' (${dir}) uses legacy Python pickle weights (.pt/.pth), which cannot run safely without Python. ` +
          `Use a .gguf, .safetensors, .uqff, or .onnx version (e.g. \`om pull hf:<org>/<model>\`).`
      );
    }

    if (format === 'gguf' || hasGgufWeights(dir)) {
      sharedMistralRsRuntime.shutdown();
      res = await sharedLlamaCppRuntime.chat({
        modelPath: dir,
        mmprojPath,
        modelId: id,
        messages: normalizeLocalOpenAIMessages(messages),
        tools: options.tools,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        stream: Boolean(onDelta),
        signal: options.signal,
        onDelta,
        onStatus
      });
    } else if (format === 'onnx' || hasOnnxWeights(dir)) {
      sharedLlamaCppRuntime.shutdown();
      sharedMistralRsRuntime.shutdown();
      res = await this.runOnnxInProcess(dir, { ...options, messages });
      if (res.content && onDelta) onDelta(res.content);
    } else {
      // .safetensors (bf16/fp16/GPTQ/AWQ/FP8/MXFP4), .uqff, .ggml, mlx, or HF pytorch_model.bin -> native Rust mistral.rs
      sharedLlamaCppRuntime.shutdown();
      res = await sharedMistralRsRuntime.chat({
        modelPath: dir,
        modelId: id,
        messages: normalizeLocalOpenAIMessages(messages),
        tools: options.tools,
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
    if (
      Array.isArray(options.tools) &&
      options.tools.length > 0 &&
      (!res.toolCalls || res.toolCalls.length === 0) &&
      res.content
    ) {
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
    const { id, dir, format } = await this.resolveLocalModelDir();
    if (format === 'pytorch-pickle') {
      throw new Error(`Model '${id}' uses legacy Python pickle weights (.pt/.pth); convert to .gguf or .safetensors.`);
    }
    if (format === 'gguf' || hasGgufWeights(dir)) {
      sharedMistralRsRuntime.shutdown();
      await sharedLlamaCppRuntime.warmup(dir);
      return id;
    }
    if (format === 'onnx' || hasOnnxWeights(dir)) {
      sharedLlamaCppRuntime.shutdown();
      sharedMistralRsRuntime.shutdown();
      const hw = await detectSystemHardware();
      const device = hw.accelerator === 'cuda' ? 'cuda' : hw.accelerator === 'directml' ? 'dml' : 'cpu';
      const modelRoot = fs.statSync(dir).isFile() ? path.dirname(dir) : dir;
      if (!this.onnxPipelineCache.has(modelRoot)) {
        const transformers: any = await import('@huggingface/transformers');
        const generator = await transformers.pipeline('text-generation', modelRoot, {
          device: device === 'cuda' || device === 'dml' ? device : 'cpu',
          local_files_only: true
        });
        this.onnxPipelineCache.set(modelRoot, generator);
      }
      return id;
    }
    sharedLlamaCppRuntime.shutdown();
    await sharedMistralRsRuntime.warmup(dir);
    return id;
  }

  async listModels(options: Record<string, unknown> = {}): Promise<ModelInfo[]> {
    return ModelService.listLocalModels({ config: this.config, ...options });
  }
}
