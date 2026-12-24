import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { compressToolOutput } from './toolCompression.js';

export const MAX_TOOL_OUTPUT_CHARS = 48000;

export const DEFAULT_PER_TOOL_OUTPUT_LIMITS: Record<string, number> = {
  exec_command: 8000,
  terminal_read: 8000,
  search_files: 6000,
  search_code: 6000,
  fetch_page: 12000
};

export const LOCAL_LITE_PER_TOOL_OUTPUT_LIMITS: Record<string, number> = {
  exec_command: 4000,
  terminal_read: 4000,
  search_files: 3000,
  search_code: 3000,
  fetch_page: 6000
};

export interface OutputCompactionHost {
  config: Record<string, any>;
  provider?: { name?: string };
  lastRunId?: string | null;
}

export interface ToolOutputMeta {
  toolName?: string;
  runId?: string;
  toolArgs?: Record<string, any>;
}

/**
 * Persist oversized tool outputs to `<workspace>/offload_cache` so the model
 * can inspect them selectively via `read_file` without blowing out context.
 */
export function offloadLargeOutput(
  host: OutputCompactionHost,
  fullText: string,
  meta?: { toolName?: string; runId?: string }
): string | null {
  if (host.config.offloadLargeOutputs === false) return null;
  try {
    const baseDir =
      host.config.offloadCacheDir ||
      path.join(host.config.workspaceDir || process.cwd(), 'offload_cache');
    fs.mkdirSync(baseDir, { recursive: true });
    const safeTool = String(meta?.toolName || 'tool').replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeRun = String(meta?.runId || host.lastRunId || 'run').replace(/[^a-zA-Z0-9_-]/g, '_');
    const hash = crypto.createHash('sha1').update(fullText).digest('hex').slice(0, 8);
    const filePath = path.join(baseDir, `${safeRun}_${safeTool}_${hash}.log`);
    fs.writeFileSync(filePath, fullText, 'utf8');
    return filePath;
  } catch {
    return null;
  }
}

/**
 * Keep head + tail slices of an oversized output while extracting up to 6
 * error/failure lines from the truncated middle section.
 */
export function headTailWithErrors(
  text: string,
  keepLen: number,
  offloadedPath: string | null
): string {
  const headLen = Math.max(128, Math.floor(keepLen * 0.55));
  const tailLen = Math.max(128, Math.floor(keepLen * 0.30));
  const middle = text.slice(headLen, Math.max(headLen, text.length - tailLen));
  const errorLines: string[] = [];
  if (middle.length > 0) {
    for (const line of middle.split('\n')) {
      if (/(?:error|fail(?:ed|ure)?|exception|traceback|assertionerror|syntaxerror|typeerror)/i.test(line)) {
        errorLines.push(line.trim().slice(0, 200));
        if (errorLines.length >= 6) break;
      }
    }
  }
  const removed = Math.max(0, text.length - (headLen + tailLen));
  const errBlock = errorLines.length > 0
    ? `\n[Extracted middle error lines]:\n${errorLines.join('\n')}`
    : '';
  const offloadNote = offloadedPath
    ? ` Full output saved to ${offloadedPath} (inspect via read_file).`
    : '';
  return `${text.slice(0, headLen)}\n...[truncated ${removed} chars for token efficiency.${offloadNote}]${errBlock}\n${text.slice(text.length - tailLen)}`;
}

/**
 * Compress, cap, and offload oversized tool outputs while preserving valid JSON
 * payloads and extracting middle error lines on truncation.
 */
export function compactToolOutput(
  host: OutputCompactionHost,
  rawOutput: any,
  meta: ToolOutputMeta | undefined,
  useLocalLiteLimits: boolean
): string {
  const globalLimit = Number(host.config.maxToolOutputChars) || MAX_TOOL_OUTPUT_CHARS;
  const customToolLimits = (host.config.toolOutputLimits || {}) as Record<string, number>;
  const perToolLimit = meta?.toolName
    ? (customToolLimits[meta.toolName] ?? (useLocalLiteLimits ? LOCAL_LITE_PER_TOOL_OUTPUT_LIMITS[meta.toolName] : undefined) ?? DEFAULT_PER_TOOL_OUTPUT_LIMITS[meta.toolName])
    : undefined;
  const limit = typeof perToolLimit === 'number' && perToolLimit > 0
    ? Math.min(globalLimit, perToolLimit)
    : globalLimit;

  // Lossless-first, command-aware pre-compression (ANSI strip, test/build noise filter,
  // repeated-line collapse, and tabular JSON array compaction). Never mutates read_file/patch_file.
  const compressionCfg = host.config.toolCompression;
  const compRes = compressToolOutput(rawOutput, meta, compressionCfg);
  const compressed = compRes.output;

  if (typeof compressed === 'string') {
    const rawLen = typeof rawOutput === 'string' ? rawOutput.length : compressed.length;
    if (compressed.length <= limit) {
      if (rawLen > limit && compRes.savedChars > 0) {
        const offloadedPath = offloadLargeOutput(host, typeof rawOutput === 'string' ? rawOutput : compressed, meta);
        if (offloadedPath) {
          return `${compressed}\n[Compressed from ${rawLen} chars; full output saved to ${offloadedPath}]`;
        }
      }
      return compressed;
    }
    const offloadedPath = offloadLargeOutput(host, typeof rawOutput === 'string' ? rawOutput : compressed, meta);
    return headTailWithErrors(compressed, limit, offloadedPath);
  }

  const str = JSON.stringify(compressed);
  const rawStr = compressed === rawOutput ? str : JSON.stringify(rawOutput);
  if (str.length <= limit) {
    // If the raw payload exceeded `limit` before compression, still preserve the full raw
    // output in offload_cache and annotate the compressed object so nothing is ever lost.
    if (rawStr.length > limit && compRes.savedChars > 0 && compressed && typeof compressed === 'object' && !Array.isArray(compressed)) {
      const offloadedPath = offloadLargeOutput(host, rawStr, meta);
      return JSON.stringify({
        ...compressed,
        outputTruncated: true,
        outputCompressed: true,
        ...(offloadedPath ? { offloadedPath } : {})
      });
    }
    return str;
  }

  const offloadedPath = offloadLargeOutput(host, rawStr, meta);

  // Preserve valid JSON by truncating large string fields inside object results
  if (compressed && typeof compressed === 'object' && !Array.isArray(compressed)) {
    const cloned: Record<string, any> = {
      ...compressed,
      outputTruncated: true,
      ...(offloadedPath ? { offloadedPath } : {})
    };
    const largeStringFields = ['content', 'stdout', 'stderr', 'output', 'text', 'body', 'diff'];
    let excess = str.length - limit + 384; // leave room for truncation notice + metadata

    for (const field of largeStringFields) {
      if (excess <= 0) break;
      if (typeof cloned[field] === 'string' && cloned[field].length > 512) {
        const curLen = cloned[field].length;
        const keepLen = Math.max(256, curLen - excess);
        const removed = curLen - keepLen;
        if (removed > 0) {
          cloned[field] = headTailWithErrors(cloned[field], keepLen, offloadedPath);
          excess -= removed;
        }
      }
    }

    const compacted = JSON.stringify(cloned);
    if (compacted.length <= limit) return compacted;

    // Secondary pass: truncate any remaining oversized string properties
    for (const [k, v] of Object.entries(cloned)) {
      if (k === 'offloadedPath') continue;
      if (typeof v === 'string' && v.length > 2000) {
        cloned[k] = `${v.slice(0, 1500)}...[truncated ${v.length - 1500} chars]`;
      }
    }
    const secondPass = JSON.stringify(cloned);
    if (secondPass.length <= limit) return secondPass;
  }

  return JSON.stringify({
    success: compressed?.success !== false,
    outputTruncated: true,
    ...(offloadedPath ? { offloadedPath } : {}),
    preview: `${str.slice(0, Math.max(512, limit - 250))}...[truncated ${str.length - Math.max(512, limit - 250)} chars for token efficiency]`
  });
}

export function conciseOutput(text: any): string {
  if (typeof text !== 'string') return '';
  return text.replace(/\n{3,}/g, '\n\n').trim();
}
