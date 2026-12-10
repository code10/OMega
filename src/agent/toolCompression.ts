import crypto from 'node:crypto';
import { createLogger } from '../utils/logger.js';

const log = createLogger('OMAgent:ToolCompression');

export interface ToolCompressionConfig {
  enabled?: boolean;
  stripAnsi?: boolean;
  collapseDuplicates?: boolean;
  compressTestOutput?: boolean;
  compressBuildOutput?: boolean;
  compactJsonArrays?: boolean;
  dedupCrossTurn?: boolean;
  minTabularRows?: number;
}

export interface ToolCompressionMeta {
  toolName?: string;
  command?: string;
  toolArgs?: Record<string, any>;
}

export interface ToolCompressionResult {
  output: any;
  savedChars: number;
  engines: string[];
}

/**
 * Code-exact file tools whose contents must remain byte-perfect so hashline
 * and anchored edits (`patch_file`) never drift.
 */
const CODE_EXACT_TOOLS = new Set([
  'read_file',
  'patch_file',
  'write_file',
  'edit_file',
  'apply_patch'
]);

const SHELL_LIKE_TOOLS = new Set([
  'exec_command',
  'run_command',
  'shell',
  'terminal_read',
  'terminal_exec',
  'git_status',
  'git_diff',
  'git_log',
  'git_commit'
]);

const SHELL_TEXT_FIELDS = ['stdout', 'stderr', 'output', 'text'];

// ANSI CSI, OSC, and 2-byte escape sequences
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

const TEST_COMMAND_RE =
  /\b(?:npm\s+(?:run\s+)?test|pnpm\s+test|yarn\s+test|vitest|jest|pytest|mocha|node\s+--test|cargo\s+test|go\s+test|bun\s+test)\b/i;

const BUILD_COMMAND_RE =
  /\b(?:npm\s+(?:install|ci|i)\b|pnpm\s+(?:install|i)\b|yarn\s+install|pip\s+install|cargo\s+build|docker\s+build|tsc\b)/i;

const PASSING_TEST_LINE_RE =
  /^\s*(?:[✔✓]\s+|ok\s+\d+\s+-|PASS\s+|PASSED\s+|---\s+PASS:|test\s+\S+\s+\.\.\.\s+ok\b|\s*✔\s+)/;

const FAILURE_START_RE =
  /(?:^\s*(?:[✖×✗]\s+|not ok\s+\d+|FAIL(?:ED)?\b|---\s+FAIL:|ERROR\b|FAILED\s+)|AssertionError|TypeError|SyntaxError|ReferenceError|Traceback\s+\(|^\s*failures?:|^\s*failing tests?:|^\s*at\s+\S+:\d+)/i;

const TEST_SUMMARY_LINE_RE =
  /^\s*(?:ℹ\s*(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)|Tests?:|Test Suites?:|Snapshots?:|Time:|Ran\s+\d+\s+test|={3,}.*(?:passed|failed)|test result:|PASS\s+\d+|FAIL\s+\d+|\d+\s+passing|\d+\s+failing)/i;

const BUILD_NOISE_LINE_RE =
  /^\s*(?:npm\s+(?:http\s+fetch|timing|verb|sill)\b|Downloading\s+|Extracting\s+|Resolving\s+|Fetching\s+|Compiling\s+\S+\s+v\d|Progress:|#\d+\s+\[\d+\/\d+\]\s+(?:DONE|CACHED)\b|\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+)/i;

const BUILD_KEEP_LINE_RE =
  /(?:error\b|err!|warn(?:ing)?\b|fail(?:ed|ure)?\b|TS\d{4,5}|added\s+\d+\s+packages|up to date|built in|Finished\s+|Successfully\s+)/i;

const DISABLED_TOOL_COMPRESSION_CONFIG: Required<ToolCompressionConfig> = Object.freeze({
  enabled: false,
  stripAnsi: false,
  collapseDuplicates: false,
  compressTestOutput: false,
  compressBuildOutput: false,
  compactJsonArrays: false,
  dedupCrossTurn: false,
  minTabularRows: 4
});

const DEFAULT_TOOL_COMPRESSION_CONFIG: Required<ToolCompressionConfig> = Object.freeze({
  enabled: true,
  stripAnsi: true,
  collapseDuplicates: true,
  compressTestOutput: true,
  compressBuildOutput: true,
  compactJsonArrays: true,
  dedupCrossTurn: true,
  minTabularRows: 4
});

export function resolveToolCompressionConfig(
  cfg?: boolean | ToolCompressionConfig
): Required<ToolCompressionConfig> {
  if (cfg === false) return DISABLED_TOOL_COMPRESSION_CONFIG;
  if (cfg === undefined || cfg === true) return DEFAULT_TOOL_COMPRESSION_CONFIG;
  const obj = typeof cfg === 'object' && cfg !== null ? cfg : {};
  return {
    enabled: obj.enabled !== false,
    stripAnsi: obj.stripAnsi !== false,
    collapseDuplicates: obj.collapseDuplicates !== false,
    compressTestOutput: obj.compressTestOutput !== false,
    compressBuildOutput: obj.compressBuildOutput !== false,
    compactJsonArrays: obj.compactJsonArrays !== false,
    dedupCrossTurn: obj.dedupCrossTurn !== false,
    minTabularRows: Number(obj.minTabularRows) > 1 ? Number(obj.minTabularRows) : 4
  };
}

/**
 * Strip ANSI escape sequences, resolve carriage-return progress overwrites,
 * and normalize excessive blank lines.
 */
export function stripAnsiAndControl(text: string): string {
  if (!text) return text;
  let cleaned = text.replace(ANSI_ESCAPE_RE, '');

  // Normalize CRLF first, then resolve standalone CR overwrites (progress bars)
  cleaned = cleaned.replace(/\r\n/g, '\n');
  if (cleaned.includes('\r')) {
    cleaned = cleaned
      .split('\n')
      .map((line) => {
        if (!line.includes('\r')) return line;
        const segments = line.split('\r');
        // Keep the last non-empty overwrite segment
        for (let i = segments.length - 1; i >= 0; i--) {
          if (segments[i].trim().length > 0) return segments[i];
        }
        return '';
      })
      .join('\n');
  }

  // Collapse 3+ consecutive blank lines into a single blank line
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');
  return cleaned;
}

/**
 * Collapse runs of 3+ consecutive identical non-empty lines into one line
 * plus a repeat counter.
 */
export function collapseRepeatedLines(text: string): string {
  if (!text || !text.includes('\n')) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      i++;
      continue;
    }

    let j = i + 1;
    while (j < lines.length && lines[j].trim() === trimmed) {
      j++;
    }

    const runLen = j - i;
    if (runLen >= 3) {
      out.push(line);
      out.push(`... (repeated ${runLen - 1} more times)`);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]);
    }
    i = j;
  }

  return out.join('\n');
}

/**
 * Command-aware test output compression: omits long lists of individual passing
 * tests while preserving 100% of failures, stack traces, errors, and summaries.
 */
export function compressTestRunnerOutput(text: string, command?: string): string {
  if (!text || text.length < 120) return text;
  const lines = text.split('\n');
  if (lines.length < 6) return text;

  let passCount = 0;
  for (const line of lines) {
    if (PASSING_TEST_LINE_RE.test(line)) passCount++;
  }

  const isTestCmd = Boolean(command && TEST_COMMAND_RE.test(command));
  if (passCount < 6 && !(isTestCmd && passCount >= 4)) {
    return text;
  }

  const out: string[] = [];
  let omittedPasses = 0;
  let inFailureBlock = false;

  const flushOmitted = () => {
    if (omittedPasses > 0) {
      out.push(`[... ${omittedPasses} passing test lines omitted]`);
      omittedPasses = 0;
    }
  };

  for (const line of lines) {
    if (TEST_SUMMARY_LINE_RE.test(line)) {
      inFailureBlock = false;
      flushOmitted();
      out.push(line);
      continue;
    }

    if (FAILURE_START_RE.test(line)) {
      inFailureBlock = true;
      flushOmitted();
      out.push(line);
      continue;
    }

    if (PASSING_TEST_LINE_RE.test(line)) {
      inFailureBlock = false;
      omittedPasses++;
      continue;
    }

    // Keep indented lines inside failure blocks or non-passing lines
    if (inFailureBlock) {
      out.push(line);
      continue;
    }

    // Drop sub-bullet noise directly under omitted passing tests (e.g. TAP `# duration_ms` or `# Subtest:`)
    if (omittedPasses > 0 && /^\s*(?:#\s*(?:Subtest:|duration_ms)|\.\.\.|▶\s+)/.test(line)) {
      continue;
    }

    flushOmitted();
    out.push(line);
  }

  flushOmitted();
  const compressed = out.join('\n');
  return compressed.length < text.length ? compressed : text;
}

/**
 * Strip noisy download/spinner/fetch progress lines from package manager and
 * build logs while preserving all errors, warnings, and summary lines.
 */
export function compressBuildOutput(text: string, command?: string): string {
  if (!text || text.length < 180) return text;
  const lines = text.split('\n');
  if (lines.length < 5) return text;

  let noiseCount = 0;
  for (const line of lines) {
    if (BUILD_NOISE_LINE_RE.test(line) && !BUILD_KEEP_LINE_RE.test(line)) {
      noiseCount++;
    }
  }

  const isBuildCmd = Boolean(command && BUILD_COMMAND_RE.test(command));
  if (noiseCount < 4 && !(isBuildCmd && noiseCount >= 3)) {
    return text;
  }

  const out: string[] = [];
  let omitted = 0;

  const flush = () => {
    if (omitted > 0) {
      out.push(`[... ${omitted} build/install progress lines omitted]`);
      omitted = 0;
    }
  };

  for (const line of lines) {
    if (BUILD_NOISE_LINE_RE.test(line) && !BUILD_KEEP_LINE_RE.test(line)) {
      omitted++;
    } else {
      flush();
      out.push(line);
    }
  }
  flush();

  const compressed = out.join('\n');
  return compressed.length < text.length ? compressed : text;
}

function isPrimitive(val: unknown): boolean {
  return val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean';
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Headroom-style lossless tabular compaction for uniform arrays of plain objects.
 * Converts `[{a:1,b:2}, ...]` to `{ _tabular: true, columns: ["a","b"], rows: [[1,2], ...] }`
 * ONLY when every row shares the exact same primitive-valued keys and it saves >= 15% chars.
 */
export function compactTabularArrays(value: unknown, minRows = 4, depth = 0): { value: unknown; compacted: boolean } {
  if (depth > 4 || value === null || typeof value !== 'object') {
    return { value, compacted: false };
  }

  if (Array.isArray(value)) {
    if (value.length >= minRows && value.every(isPlainObject)) {
      const firstKeys = Object.keys(value[0]);
      if (firstKeys.length >= 2) {
        const keySig = firstKeys.join('\0');
        let uniform = true;
        for (const item of value) {
          const keys = Object.keys(item);
          if (keys.length !== firstKeys.length || keys.join('\0') !== keySig) {
            uniform = false;
            break;
          }
          for (const k of firstKeys) {
            if (!isPrimitive(item[k])) {
              uniform = false;
              break;
            }
          }
          if (!uniform) break;
        }

        if (uniform) {
          const tabular = {
            _tabular: true,
            columns: firstKeys,
            rows: value.map((item) => firstKeys.map((k) => item[k]))
          };
          const origLen = JSON.stringify(value).length;
          const tabLen = JSON.stringify(tabular).length;
          if (tabLen < origLen * 0.85) {
            return { value: tabular, compacted: true };
          }
        }
      }
    }

    return { value, compacted: false };
  }

  // Plain object: recurse into properties
  const obj = value as Record<string, unknown>;
  let anyCompacted = false;
  const cloned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const res = compactTabularArrays(v, minRows, depth + 1);
    cloned[k] = res.value;
    if (res.compacted) anyCompacted = true;
  }

  return anyCompacted ? { value: cloned, compacted: true } : { value, compacted: false };
}

function compressShellString(
  text: string,
  command: string | undefined,
  cfg: Required<ToolCompressionConfig>,
  engines: Set<string>
): string {
  let current = text;

  if (cfg.stripAnsi) {
    const next = stripAnsiAndControl(current);
    if (next.length < current.length) {
      engines.add('ansi');
      current = next;
    }
  }

  if (cfg.compressTestOutput) {
    const next = compressTestRunnerOutput(current, command);
    if (next.length < current.length) {
      engines.add('test-filter');
      current = next;
    }
  }

  if (cfg.compressBuildOutput) {
    const next = compressBuildOutput(current, command);
    if (next.length < current.length) {
      engines.add('build-filter');
      current = next;
    }
  }

  if (cfg.collapseDuplicates) {
    const next = collapseRepeatedLines(current);
    if (next.length < current.length) {
      engines.add('line-dedup');
      current = next;
    }
  }

  return current;
}

/**
 * Lossless-first, command-aware tool output compressor.
 * Runs before truncation/offloading so terminal noise, passing test spam,
 * and repetitive JSON arrays never bloat LLM context.
 */
export function compressToolOutput(
  rawOutput: any,
  meta?: ToolCompressionMeta,
  config?: boolean | ToolCompressionConfig
): ToolCompressionResult {
  const cfg = resolveToolCompressionConfig(config);
  if (!cfg.enabled || rawOutput === null || rawOutput === undefined) {
    return { output: rawOutput, savedChars: 0, engines: [] };
  }

  const toolName = String(meta?.toolName || '').toLowerCase();
  if (CODE_EXACT_TOOLS.has(toolName)) {
    return { output: rawOutput, savedChars: 0, engines: [] };
  }

  const command =
    meta?.command ||
    (typeof meta?.toolArgs?.command === 'string' ? meta.toolArgs.command : undefined) ||
    (typeof meta?.toolArgs?.cmd === 'string' ? meta.toolArgs.cmd : undefined);

  const isShellLike = !toolName || SHELL_LIKE_TOOLS.has(toolName) || Boolean(command);
  const engines = new Set<string>();

  if (typeof rawOutput === 'string') {
    const compressed = compressShellString(rawOutput, command, cfg, engines);
    const savedChars = Math.max(0, rawOutput.length - compressed.length);
    return { output: compressed, savedChars, engines: Array.from(engines) };
  }

  if (typeof rawOutput !== 'object') {
    return { output: rawOutput, savedChars: 0, engines: [] };
  }

  let working: any = Array.isArray(rawOutput) ? [...rawOutput] : { ...rawOutput };

  // 1. Compress shell/terminal text fields inside object results
  if (!Array.isArray(working)) {
    for (const field of SHELL_TEXT_FIELDS) {
      if (typeof working[field] === 'string' && working[field].length > 0) {
        if (isShellLike || working[field].includes('\u001B') || working[field].includes('\r')) {
          working[field] = compressShellString(working[field], command, cfg, engines);
        }
      }
    }
  }

  // 2. Lossless tabular compaction of uniform JSON arrays (e.g., search_code, find_references, list_dir)
  // Only serialize when an array candidate actually exists to avoid redundant JSON.stringify on small objects.
  if (cfg.compactJsonArrays) {
    const hasCandidateArray = Array.isArray(working)
      ? working.length >= cfg.minTabularRows
      : Object.values(working).some((v) => Array.isArray(v) && v.length >= cfg.minTabularRows);
    if (hasCandidateArray && JSON.stringify(working).length >= 2000) {
      const tabRes = compactTabularArrays(working, cfg.minTabularRows);
      if (tabRes.compacted) {
        working = tabRes.value;
        engines.add('tabular-json');
      }
    }
  }

  if (engines.size === 0) {
    return { output: rawOutput, savedChars: 0, engines: [] };
  }

  const origSize = JSON.stringify(rawOutput).length;
  const newSize = JSON.stringify(working).length;
  const savedChars = Math.max(0, origSize - newSize);
  if (savedChars === 0) {
    return { output: rawOutput, savedChars: 0, engines: [] };
  }

  log.debug(`Compressed ${toolName || 'tool'} output via [${Array.from(engines).join(', ')}], saved ${savedChars} chars`);
  return { output: working, savedChars, engines: Array.from(engines) };
}

/**
 * Cross-turn content-addressed deduplication of older identical tool outputs.
 * Complements `evictStaleFileReads`: if the exact same tool output appears in a
 * later turn, replaces the older copy with a compact pointer stub.
 */
export function evictDuplicateToolOutputs(
  history: any[],
  options: { minChars?: number; keepTail?: number } = {}
): { evictedCount: number; savedChars: number } {
  if (!Array.isArray(history) || history.length < 4) {
    return { evictedCount: 0, savedChars: 0 };
  }

  const minChars = options.minChars ?? 300;
  const keepTail = options.keepTail ?? 2;
  const safeCutoff = Math.max(0, history.length - keepTail);

  // Map content hash -> latest index where it appeared
  const latestByHash = new Map<string, number>();
  const indexToHash = new Map<number, string>();

  for (let i = 0; i < history.length; i++) {
    const msg = history[i];
    if (msg?.role !== 'tool') continue;
    const toolName = String(msg.name || '').toLowerCase();
    if (toolName === 'read_file') continue;

    const contentStr = typeof msg.content === 'string' ? msg.content : '';
    if (contentStr.length < minChars) continue;
    if (contentStr.includes('"evicted":true') || contentStr.includes('"deduplicated":true')) continue;

    const hash = crypto.createHash('sha1').update(`${toolName}\0${contentStr}`).digest('hex');
    latestByHash.set(hash, i);
    indexToHash.set(i, hash);
  }

  let evictedCount = 0;
  let savedChars = 0;

  for (let i = 0; i < safeCutoff; i++) {
    const hash = indexToHash.get(i);
    if (!hash) continue;
    const latestIdx = latestByHash.get(hash) ?? -1;
    if (latestIdx <= i) continue;

    const msg = history[i];
    const contentStr = typeof msg.content === 'string' ? msg.content : '';
    const stub = JSON.stringify({
      deduplicated: true,
      tool: msg.name || 'tool',
      reason: 'Identical tool output appears in a later turn.'
    });

    if (stub.length < contentStr.length) {
      savedChars += contentStr.length - stub.length;
      msg.content = stub;
      evictedCount++;
    }
  }

  if (evictedCount > 0) {
    log.debug(`Deduplicated ${evictedCount} repeated tool output(s), reclaiming ~${savedChars} chars`);
  }
  return { evictedCount, savedChars };
}
