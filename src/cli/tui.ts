import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  gold: '\x1b[38;2;238;179;70m',
  clearLine: '\x1b[2K\r'
};

/**
 * Live in-place braille spinner & collapsible 1-line tool-call tree renderer.
 */
export class ToolTreeRenderer {
  private _frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  private _frameIdx = 0;
  private _active = new Map<string, { name: string; preview: string; speculative?: boolean }>();
  private _timer: ReturnType<typeof setInterval> | null = null;
  private _out: NodeJS.WriteStream;

  constructor(out: NodeJS.WriteStream = process.stdout) {
    this._out = out;
  }

  private _summarizeArgs(args: Record<string, unknown> = {}): string {
    const primary = args.path || args.command || args.query || args.url || args.task || args.name;
    if (typeof primary === 'string' && primary.trim()) {
      return primary.trim().slice(0, 56);
    }
    const keys = Object.keys(args);
    return keys.length > 0 ? keys.slice(0, 3).join(', ') : '';
  }

  onStart(payload: { id?: string; name: string; args?: Record<string, unknown>; speculative?: boolean }): void {
    const id = payload.id || `${payload.name}_${Date.now()}`;
    const preview = this._summarizeArgs(payload.args);
    this._active.set(id, { name: payload.name, preview, speculative: payload.speculative });

    if (!this._out.isTTY) {
      const tag = payload.speculative ? ' [spec]' : '';
      this._out.write(`├─ ${payload.name}(${preview})${tag}\n`);
      return;
    }

    this._renderSpinner();
    if (!this._timer) {
      this._timer = setInterval(() => {
        this._frameIdx = (this._frameIdx + 1) % this._frames.length;
        this._renderSpinner();
      }, 90);
      this._timer.unref?.();
    }
  }

  onEnd(payload: { id?: string; name: string; args?: Record<string, unknown>; durationMs?: number; result?: { success?: boolean } }): void {
    const id = payload.id || '';
    const entry = this._active.get(id);
    if (id) this._active.delete(id);
    if (this._active.size === 0 && this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }

    const preview = entry?.preview ?? this._summarizeArgs(payload.args);
    const ok = payload.result?.success !== false;
    const icon = ok ? `${ANSI.green}✓${ANSI.reset}` : `${ANSI.red}✕${ANSI.reset}`;
    const specBadge = entry?.speculative ? ` ${ANSI.cyan}⚡spec${ANSI.reset}` : '';
    const dur = typeof payload.durationMs === 'number' ? ` ${ANSI.dim}· ${payload.durationMs}ms${ANSI.reset}` : '';
    const prefix = this._out.isTTY ? ANSI.clearLine : '';
    this._out.write(`${prefix}${ANSI.gray}├─${ANSI.reset} ${icon} ${ANSI.bold}${payload.name}${ANSI.reset}${preview ? `${ANSI.dim}(${preview})${ANSI.reset}` : ''}${specBadge}${dur}\n`);

    if (this._out.isTTY && this._active.size > 0) {
      this._renderSpinner();
    }
  }

  stop(): void {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._active.clear();
  }

  private _renderSpinner(): void {
    if (!this._out.isTTY || this._active.size === 0) return;
    const frame = this._frames[this._frameIdx];
    const items = Array.from(this._active.values());
    const parTag = items.length > 1 ? ` ${ANSI.cyan}∥${items.length}${ANSI.reset}` : '';
    const label = items.map((it) => `${it.name}${it.preview ? `(${it.preview.slice(0, 24)})` : ''}`).join(', ').slice(0, 68);
    this._out.write(`${ANSI.clearLine}${ANSI.gold}${frame}${ANSI.reset}${parTag} ${ANSI.dim}Running ${label}...${ANSI.reset}`);
  }
}

/**
 * Render a visual 10-block context-window progress bar (`ctx [██████░░░░] 58%`).
 */
export function renderContextGauge(usedTokens: number, limitTokens: number): string {
  if (!limitTokens || limitTokens <= 0) return '';
  const ratio = Math.max(0, Math.min(1, usedTokens / limitTokens));
  const pct = Math.round(ratio * 100);
  const filled = Math.round(ratio * 10);
  const color = pct >= 85 ? ANSI.red : pct >= 65 ? ANSI.yellow : ANSI.green;
  return ` │ ctx ${color}[${'█'.repeat(filled)}${'░'.repeat(10 - filled)}] ${pct}%${ANSI.reset}`;
}

/**
 * Format a compact single-line live HUD bar showing provider/model, tokens, cache hit %,
 * context gauge, cost, steps, and latency.
 */
export function formatStatusHud(stats: {
  provider?: string;
  model?: string;
  phase?: string;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  contextTokens?: number;
  contextLimit?: number;
  estimatedCostUsd?: number;
  steps?: number;
  durationMs?: number;
}): string {
  const prov = stats.provider || 'unknown';
  const mod = stats.model || 'default';
  const phaseStr = stats.phase ? ` ${ANSI.cyan}[${stats.phase}]${ANSI.gray}` : '';
  const pTok = Number(stats.promptTokens || 0);
  const cTok = Number(stats.completionTokens || 0);
  const cached = Number(stats.cachedTokens || 0);
  const cachePct = pTok > 0 && cached > 0 ? ` (${Math.min(100, Math.round((cached / pTok) * 100))}% cached)` : '';
  const gaugeStr = stats.contextTokens && stats.contextLimit
    ? renderContextGauge(stats.contextTokens, stats.contextLimit)
    : '';
  const costStr = typeof stats.estimatedCostUsd === 'number' ? ` │ $${stats.estimatedCostUsd.toFixed(4)}` : '';
  const stepStr = typeof stats.steps === 'number' ? ` │ ${stats.steps} step${stats.steps === 1 ? '' : 's'}` : '';
  const durStr = typeof stats.durationMs === 'number' ? ` │ ${(stats.durationMs / 1000).toFixed(2)}s` : '';
  return `${ANSI.gray}─ ${ANSI.gold}${prov}/${mod}${phaseStr}${ANSI.gray} │ ${pTok.toLocaleString()} in / ${cTok.toLocaleString()} out${cachePct}${gaugeStr}${costStr}${stepStr}${durStr}${ANSI.reset}`;
}

const SLASH_COMPLETIONS = [
  '/help', '/diff', '/spec', '/learn', '/plan', '/execute',
  '/provider', '/model', '/models', '/cloud', '/local',
  '/strategy', '/style', '/sticky', '/compression', '/setup',
  '/skills', '/memory', '/journal', '/undo', '/fork',
  '/compare', '/distill', '/recommend', '/gateway', '/clear', '/new', '/exit'
];

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.venv', 'offload_cache', '.om_snapshots', '.om-worktrees']);

function listWorkspaceFilesFast(workspaceDir: string, maxFiles = 400): string[] {
  const results: string[] = [];
  function walk(dir: string) {
    if (results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        results.push(path.relative(workspaceDir, full).replace(/\\/g, '/'));
      }
    }
  }
  walk(workspaceDir);
  return results;
}

/**
 * Create a readline Tab-completer supporting slash commands and `@file` / `@diff` fuzzy mentions.
 */
export function createAtCompleter(workspaceDir: string): (line: string) => [string[], string] {
  let cachedFiles: string[] | null = null;
  let cachedAt = 0;

  const getFiles = () => {
    const now = Date.now();
    if (!cachedFiles || now - cachedAt > 5000) {
      cachedFiles = listWorkspaceFilesFast(workspaceDir);
      cachedAt = now;
    }
    return cachedFiles;
  };

  return (line: string): [string[], string] => {
    if (line.startsWith('/')) {
      const hits = SLASH_COMPLETIONS.filter((c) => c.startsWith(line.toLowerCase()));
      return [hits.length ? hits : SLASH_COMPLETIONS, line];
    }
    const atMatch = line.match(/@([^\s]*)$/);
    if (atMatch) {
      const token = atMatch[0];
      const partial = atMatch[1].toLowerCase();
      const candidates = ['@diff', ...getFiles().map((f) => `@${f}`)];
      const hits = candidates.filter((c) => c.toLowerCase().includes(partial)).slice(0, 20);
      return [hits, token];
    }
    return [[], line];
  };
}

/**
 * Expand `@path/to/file` and `@diff` references in a user prompt into grounded context blocks.
 */
export function expandAtMentions(
  prompt: string,
  workspaceDir: string,
  maxBytesPerFile = 16000
): { expandedPrompt: string; attachedFiles: string[]; attachedDiff: boolean } {
  const attachedFiles: string[] = [];
  let attachedDiff = false;
  const blocks: string[] = [];

  const mentionRe = /(?:^|\s)@([A-Za-z0-9_./\\-]+)/g;
  const seen = new Set<string>();
  let m: RegExpExecArray | null;

  while ((m = mentionRe.exec(prompt)) !== null) {
    const ref = m[1].trim();
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);

    if (ref.toLowerCase() === 'diff') {
      try {
        const diff = execSync('git diff HEAD', { cwd: workspaceDir, encoding: 'utf8', maxBuffer: 1024 * 1024 }).trim();
        if (diff) {
          blocks.push(`<GIT_DIFF>\n${diff.slice(0, maxBytesPerFile)}\n</GIT_DIFF>`);
          attachedDiff = true;
        }
      } catch {
        // not a git repo or no HEAD
      }
      continue;
    }

    const candidate = path.resolve(workspaceDir, ref);
    const rel = path.relative(workspaceDir, candidate);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        const raw = fs.readFileSync(candidate, 'utf8');
        const clipped = raw.length > maxBytesPerFile ? `${raw.slice(0, maxBytesPerFile)}\n...[truncated]` : raw;
        const normRel = rel.replace(/\\/g, '/');
        attachedFiles.push(normRel);
        blocks.push(`<ATTACHED_FILE path="${normRel}">\n${clipped}\n</ATTACHED_FILE>`);
      }
    } catch {
      // ignore unreadable file
    }
  }

  if (blocks.length === 0) {
    return { expandedPrompt: prompt, attachedFiles, attachedDiff };
  }
  return {
    expandedPrompt: `${prompt}\n\n${blocks.join('\n\n')}`,
    attachedFiles,
    attachedDiff
  };
}
