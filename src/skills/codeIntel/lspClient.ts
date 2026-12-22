import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import * as nodeModule from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as nodeUrl from 'node:url';
import type { ExecutionBackend, SkillContext } from '../../types.js';
import { defaultLocalExecutionBackend } from '../../execution/backend.js';
import { buildSafeChildEnv } from '../../utils/redact.js';

export const CODE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|go|rs|c|h|cc|cpp|cxx|hpp|hh)$/i;

export interface LspServerSpec {
  language: string;
  extensions: string[];
  candidates: Array<{ cmd: string; args: string[] }>;
}

const BUILTIN_LSP_SERVERS: LspServerSpec[] = [
  {
    language: 'typescript',
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    candidates: [] // resolved via resolveTscExecutable
  },
  {
    language: 'python',
    extensions: ['.py', '.pyi'],
    candidates: [
      { cmd: 'pyright-langserver', args: ['--stdio'] },
      { cmd: 'pylsp', args: [] }
    ]
  },
  {
    language: 'go',
    extensions: ['.go'],
    candidates: [{ cmd: 'gopls', args: [] }]
  },
  {
    language: 'rust',
    extensions: ['.rs'],
    candidates: [{ cmd: 'rust-analyzer', args: [] }]
  },
  {
    language: 'cpp',
    extensions: ['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh'],
    candidates: [{ cmd: 'clangd', args: [] }]
  }
];

const binaryProbeCache = new Map<string, boolean>();

function isBinaryOnPath(cmd: string): boolean {
  if (binaryProbeCache.has(cmd)) return binaryProbeCache.get(cmd)!;
  if (path.isAbsolute(cmd)) {
    const exists = fs.existsSync(cmd);
    binaryProbeCache.set(cmd, exists);
    return exists;
  }
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    const res = spawnSync(checker, [cmd], { stdio: 'ignore', timeout: 2000, windowsHide: true });
    const ok = res.status === 0;
    binaryProbeCache.set(cmd, ok);
    return ok;
  } catch {
    binaryProbeCache.set(cmd, false);
    return false;
  }
}

export function detectLspLanguage(
  filePath: string,
  customServers?: Record<string, { extensions?: string[]; command: string; args?: string[] }>
): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (!ext) return null;
  if (customServers) {
    for (const [lang, cfg] of Object.entries(customServers)) {
      if (Array.isArray(cfg?.extensions) && cfg.extensions.some((e) => e.toLowerCase() === ext)) {
        return lang;
      }
    }
  }
  for (const spec of BUILTIN_LSP_SERVERS) {
    if (spec.extensions.includes(ext)) return spec.language;
  }
  return null;
}

function getLspLanguageId(filePath: string, language: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.tsx') return 'typescriptreact';
  if (ext === '.jsx') return 'javascriptreact';
  if (['.js', '.mjs', '.cjs'].includes(ext)) return 'javascript';
  if (['.ts', '.mts', '.cts'].includes(ext)) return 'typescript';
  if (ext === '.c' || ext === '.h') return 'c';
  return language;
}

export const LSP_SYMBOL_KINDS: Record<number, string> = {
  1: 'File',
  2: 'Module',
  3: 'Namespace',
  4: 'Package',
  5: 'Class',
  6: 'Method',
  7: 'Property',
  8: 'Field',
  9: 'Constructor',
  10: 'Enum',
  11: 'Interface',
  12: 'Function',
  13: 'Variable',
  14: 'Constant',
  15: 'String',
  16: 'Number',
  17: 'Boolean',
  18: 'Array',
  19: 'Object',
  20: 'Key',
  21: 'Null',
  22: 'EnumMember',
  23: 'Struct',
  24: 'Event',
  25: 'Operator',
  26: 'TypeParameter'
};

export const LSP_DIAG_SEVERITY: Record<number, string> = {
  1: 'error',
  2: 'warning',
  3: 'info',
  4: 'hint'
};

export async function resolveTscExecutable(rootDir: string): Promise<string | null> {
  for (const reqBase of [path.join(rootDir, 'package.json'), import.meta.url]) {
    try {
      const req = createRequire(reqBase);
      const tsPkgPath = req.resolve('typescript/package.json');
      const getExe = path.join(path.dirname(tsPkgPath), 'lib', 'getExePath.js');
      if (fs.existsSync(getExe)) {
        const mod = await import(pathToFileURL(getExe).href);
        // TypeScript 7.1+ requires `{ fs, module, path, url }` injected into getExePath; 7.0 ignores extra args.
        const exe = typeof mod.default === 'function'
          ? mod.default({ fs, module: nodeModule, path, url: nodeUrl })
          : null;
        if (exe && fs.existsSync(exe)) {
          return exe;
        }
      }
    } catch {
      // Try next resolution root
    }
  }
  return null;
}

interface OpenFileState {
  version: number;
  mtimeMs: number;
  content: string;
}

export class GenericLspClient {
  rootDir: string;
  language: string;
  customServer?: { command: string; args?: string[] };
  execution: ExecutionBackend;
  proc: ChildProcessWithoutNullStreams | null = null;
  initPromise: Promise<void> | null = null;
  nextId = 1;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  buffer = Buffer.alloc(0);
  openFiles = new Map<string, OpenFileState>();
  diagnosticsByUri = new Map<string, any[]>();
  idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    rootDir: string,
    language = 'typescript',
    execution: ExecutionBackend = defaultLocalExecutionBackend,
    customServer?: { command: string; args?: string[] }
  ) {
    this.rootDir = path.resolve(rootDir);
    this.language = language;
    this.execution = execution;
    this.customServer = customServer;
  }

  private bumpIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dispose(), 60000);
    this.idleTimer.unref?.();
  }

  private async resolveServerCommand(): Promise<{ cmd: string; args: string[] } | null> {
    if (this.customServer?.command) {
      if (isBinaryOnPath(this.customServer.command)) {
        return { cmd: this.customServer.command, args: this.customServer.args || [] };
      }
      return null;
    }
    if (this.language === 'typescript') {
      const exe = await resolveTscExecutable(this.rootDir);
      return exe ? { cmd: exe, args: ['--lsp', '--stdio'] } : null;
    }
    const spec = BUILTIN_LSP_SERVERS.find((s) => s.language === this.language);
    if (!spec) return null;
    for (const cand of spec.candidates) {
      if (isBinaryOnPath(cand.cmd)) {
        return cand;
      }
    }
    return null;
  }

  async ensureStarted(): Promise<void> {
    this.bumpIdleTimer();
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const resolved = await this.resolveServerCommand();
      if (!resolved) {
        this.initPromise = null;
        throw new Error(`LSP server for '${this.language}' is not installed in this environment.`);
      }

      const safeEnv = buildSafeChildEnv(process.env);
      const proc = this.execution.spawnInteractive
        ? this.execution.spawnInteractive(resolved.cmd, resolved.args, { cwd: this.rootDir, env: safeEnv })
        : spawn(resolved.cmd, resolved.args, {
            cwd: this.rootDir,
            env: safeEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
          });
      this.proc = proc;
      this.setStreamsRef(false);

      // Drain stderr so chatty LSP servers (rust-analyzer, clangd, pyright) never deadlock on 64 KB OS pipe buffer
      proc.stderr?.resume();
      proc.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
      const handleTerminate = (reason: string) => {
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(reason));
        }
        this.pending.clear();
        if (this.proc === proc) {
          this.proc = null;
          this.initPromise = null;
          this.openFiles.clear();
        }
      };
      proc.on('error', (err) => handleTerminate(`LSP process error (${this.language}): ${err.message}`));
      proc.on('exit', () => handleTerminate(`${this.language} LSP process exited`));

      await this.request('initialize', {
        processId: process.pid,
        rootUri: pathToFileURL(this.rootDir).href,
        capabilities: {
          textDocument: {
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            diagnostic: { dynamicRegistration: false },
            publishDiagnostics: {}
          }
        }
      });
      this.notify('initialized', {});
    })();

    return this.initPromise;
  }

  private onStdout(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) break;
      const header = this.buffer.slice(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        this.buffer = this.buffer.slice(headerEnd + 4);
        continue;
      }
      const len = Number(match[1]);
      const msgStart = headerEnd + 4;
      if (this.buffer.length < msgStart + len) break;

      const bodyStr = this.buffer.slice(msgStart, msgStart + len).toString('utf8');
      this.buffer = this.buffer.slice(msgStart + len);

      try {
        const msg = JSON.parse(bodyStr);
        if (msg.method && msg.id !== undefined) {
          this.send({
            id: msg.id,
            result: msg.method === 'workspace/configuration' ? [] : null
          });
        } else if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (this.pending.size === 0) this.setStreamsRef(false);
          if (msg.error) entry.reject(new Error(msg.error.message || 'LSP error'));
          else entry.resolve(msg.result);
        } else if (msg.method === 'textDocument/publishDiagnostics' && msg.params?.uri) {
          this.diagnosticsByUri.set(msg.params.uri, msg.params.diagnostics || []);
        }
      } catch (_) {
        // Ignore malformed frame
      }
    }
  }

  private setStreamsRef(active: boolean) {
    if (!this.proc) return;
    const fn = active ? 'ref' : 'unref';
    (this.proc as any)[fn]?.();
    (this.proc.stdin as any)?.[fn]?.();
    (this.proc.stdout as any)?.[fn]?.();
    (this.proc.stderr as any)?.[fn]?.();
  }

  private send(payload: Record<string, any>) {
    if (!this.proc?.stdin.writable) return;
    const body = JSON.stringify({ jsonrpc: '2.0', ...payload });
    const frame = `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
    this.proc.stdin.write(frame);
  }

  notify(method: string, params: any) {
    this.send({ method, params });
  }

  request(method: string, params: any, timeoutMs = 15000): Promise<any> {
    this.bumpIdleTimer();
    const id = this.nextId++;
    this.setStreamsRef(true);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.pending.size === 0) this.setStreamsRef(false);
        reject(new Error(`LSP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  async syncFile(filePath: string): Promise<{ uri: string; content: string } | null> {
    if (!(await this.execution.exists(filePath))) return null;
    const stat = await this.execution.stat(filePath);
    if (!stat.isFile) return null;

    const uri = pathToFileURL(path.resolve(filePath)).href;
    const cached = this.openFiles.get(uri);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return { uri, content: cached.content };
    }

    const content = await this.execution.readFile(filePath, 'utf8');
    const languageId = getLspLanguageId(filePath, this.language);

    if (!cached) {
      const state: OpenFileState = { version: 1, mtimeMs: stat.mtimeMs, content };
      this.openFiles.set(uri, state);
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId, version: 1, text: content }
      });
    } else {
      const nextVersion = cached.version + 1;
      this.openFiles.set(uri, { version: nextVersion, mtimeMs: stat.mtimeMs, content });
      this.notify('textDocument/didChange', {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text: content }]
      });
    }

    return { uri, content };
  }

  dispose() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('LSP client disposed'));
    }
    this.pending.clear();
    if (this.proc) {
      try {
        this.proc.stdin?.destroy();
        this.proc.stdout?.destroy();
        this.proc.stderr?.destroy();
        this.proc.kill();
      } catch (_) {}
      this.proc = null;
    }
    this.initPromise = null;
    this.openFiles.clear();
  }
}

export class LspClientManager {
  clients: Map<string, GenericLspClient>;

  constructor() {
    this.clients = new Map();
  }

  getClient(
    workspaceDir: string,
    execution: ExecutionBackend = defaultLocalExecutionBackend,
    language = 'typescript',
    customServer?: { command: string; args?: string[] }
  ): GenericLspClient {
    const key = `${execution.name}:${language}:${path.resolve(workspaceDir || process.cwd())}`;
    let client = this.clients.get(key);
    if (!client) {
      client = new GenericLspClient(workspaceDir, language, execution, customServer);
      this.clients.set(key, client);
    }
    return client;
  }

  disposeAll(): void {
    for (const client of this.clients.values()) {
      client.dispose();
    }
    this.clients.clear();
  }
}

export const defaultLspClientManager = new LspClientManager();

export function disposeAllLspClients() {
  defaultLspClientManager.disposeAll();
}

export function getLspManager(context?: SkillContext): LspClientManager {
  return (context?.agent as { runtime?: { lspManager?: LspClientManager } } | undefined)?.runtime?.lspManager || defaultLspClientManager;
}

export function resolveLineCol(content: string, line?: number, column?: number, symbol?: string): { line: number; character: number; error?: string } {
  const lines = content.split(/\r?\n/);

  if (typeof line === 'number' && line >= 1) {
    if (line > lines.length) {
      return { line: 0, character: 0, error: `Line ${line} is out of range (file has ${lines.length} lines).` };
    }
    const lineText = lines[line - 1] || '';
    if (symbol && typeof symbol === 'string') {
      const idx = lineText.indexOf(symbol);
      if (idx >= 0) return { line: line - 1, character: idx };
    }
    const charIdx = typeof column === 'number' && column >= 1 ? column - 1 : 0;
    return { line: line - 1, character: charIdx };
  }

  if (symbol && typeof symbol === 'string') {
    const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\b${escaped}\\b`);
    for (let i = 0; i < lines.length; i++) {
      const m = re.exec(lines[i]);
      if (m && typeof m.index === 'number') {
        return { line: i, character: m.index };
      }
    }
    for (let i = 0; i < lines.length; i++) {
      const idx = lines[i].indexOf(symbol);
      if (idx >= 0) return { line: i, character: idx };
    }
    return { line: 0, character: 0, error: `Symbol '${symbol}' not found in file.` };
  }

  return { line: 0, character: 0, error: 'Either line (1-based) or symbol is required.' };
}

export function mapDocumentSymbols(items: any[]): any[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const range = item.range || item.location?.range;
    const entry: Record<string, any> = {
      name: item.name,
      kind: LSP_SYMBOL_KINDS[item.kind] || String(item.kind),
      startLine: (range?.start?.line ?? 0) + 1,
      endLine: (range?.end?.line ?? 0) + 1
    };
    if (Array.isArray(item.children) && item.children.length > 0) {
      entry.children = mapDocumentSymbols(item.children);
    }
    return entry;
  });
}

export async function getLinePreview(
  filePath: string,
  zeroBasedLine: number,
  execution: ExecutionBackend = defaultLocalExecutionBackend
): Promise<string> {
  try {
    const content = await execution.readFile(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    return (lines[zeroBasedLine] || '').trim();
  } catch (_) {
    return '';
  }
}

/**
 * Run fast multi-language LSP diagnostics on a single file (used by auto-diagnostics after edits).
 */
export async function getFileDiagnostics(
  filePath: string,
  workspaceDir: string,
  maxDiagnostics = 20,
  execution: ExecutionBackend = defaultLocalExecutionBackend,
  customServers?: Record<string, { extensions?: string[]; command: string; args?: string[] }>,
  lspManager: LspClientManager = defaultLspClientManager
) {
  const language = detectLspLanguage(filePath, customServers);
  if (!language && !CODE_EXT_RE.test(filePath)) return [];
  const resolvedLang = language || 'typescript';
  const client = lspManager.getClient(workspaceDir, execution, resolvedLang, customServers?.[resolvedLang]);
  try {
    await client.ensureStarted();
  } catch (_) {
    return [];
  }

  const synced = await client.syncFile(filePath);
  if (!synced) return [];

  let items: any[] = [];
  try {
    const res = await client.request('textDocument/diagnostic', {
      textDocument: { uri: synced.uri }
    });
    if (Array.isArray(res?.items)) {
      items = res.items;
    }
  } catch (_) {
    items = client.diagnosticsByUri.get(synced.uri) || [];
  }

  return items.slice(0, maxDiagnostics).map((d) => ({
    file: path.relative(client.rootDir, filePath),
    line: (d.range?.start?.line ?? 0) + 1,
    column: (d.range?.start?.character ?? 0) + 1,
    category: LSP_DIAG_SEVERITY[d.severity] || 'error',
    code: d.code,
    message: String(d.message || '')
  }));
}
