import fs from 'node:fs';
import path from 'node:path';
import type { ExecutionBackend } from '../../types.js';
import { defaultLocalExecutionBackend } from '../../execution/backend.js';
import { extractAstSymbolsAndImports } from '../astParser.js';

interface CachedFileParse {
  mtimeMs: number;
  size: number;
  symbols: string[];
  imports: string[];
}

const repoMapIndexCache = new Map<string, Map<string, CachedFileParse>>();
const REPO_MAP_DISK_SCHEMA_VERSION = 2;

export function clearRepoMapMemoryCache(): void {
  repoMapIndexCache.clear();
}

function loadRepoMapDiskCache(targetDir: string): Map<string, CachedFileParse> {
  const map = new Map<string, CachedFileParse>();
  try {
    const cacheFile = path.join(targetDir, '.omega', 'index.json');
    if (!fs.existsSync(cacheFile)) return map;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (parsed?.version !== REPO_MAP_DISK_SCHEMA_VERSION || !parsed.files || typeof parsed.files !== 'object') {
      return map;
    }
    for (const [rel, entry] of Object.entries(parsed.files as Record<string, any>)) {
      if (
        entry &&
        typeof entry.mtimeMs === 'number' &&
        typeof entry.size === 'number' &&
        Array.isArray(entry.symbols) &&
        Array.isArray(entry.imports)
      ) {
        map.set(rel, {
          mtimeMs: entry.mtimeMs,
          size: entry.size,
          symbols: entry.symbols,
          imports: entry.imports
        });
      }
    }
  } catch {
    // non-fatal corrupted/unreadable disk cache
  }
  return map;
}

function saveRepoMapDiskCache(targetDir: string, dirCache: Map<string, CachedFileParse>): void {
  try {
    const omegaDir = path.join(targetDir, '.omega');
    fs.mkdirSync(omegaDir, { recursive: true });
    const filesObj: Record<string, CachedFileParse> = {};
    for (const [k, v] of dirCache.entries()) {
      filesObj[k] = v;
    }
    const cacheFile = path.join(omegaDir, 'index.json');
    const tmpFile = `${cacheFile}.tmp.${process.pid}`;
    fs.writeFileSync(
      tmpFile,
      JSON.stringify({ version: REPO_MAP_DISK_SCHEMA_VERSION, updatedAt: new Date().toISOString(), files: filesObj }),
      'utf8'
    );
    fs.renameSync(tmpFile, cacheFile);
  } catch {
    // non-fatal if workspace is read-only
  }
}

export interface IncrementalRepoMapResult {
  success: true;
  totalScanned: number;
  returnedFiles: number;
  cacheHits: number;
  reparsedFiles: number;
  files: Array<{ file: string; inboundRefs: number; symbols: string[] }>;
  map: string;
}

function extractSymbolsAndImports(text: string, ext: string): { symbols: string[]; imports: string[] } {
  const res = extractAstSymbolsAndImports(text, ext);
  const compactSymbols = res.symbols.map((s) =>
    s.replace(/^(?:class|method|function|interface|type|enum|const|def|func|fn|struct|trait)\s+/, '')
  );
  const normalizedImports = res.imports.map((imp) =>
    ext === '.py' ? imp.replace(/\./g, '/') : ext === '.rs' ? imp.replace(/::/g, '/') : imp
  );
  return { symbols: compactSymbols, imports: normalizedImports };
}

/**
 * Incrementally build a dependency-ranked structural repo map.
 * Caches parsed symbols/imports per file keyed by (mtimeMs, size) so unchanged files
 * are never re-read or re-parsed across calls or turns.
 */
export async function buildIncrementalRepoMap(
  targetDir: string,
  backend: ExecutionBackend = defaultLocalExecutionBackend,
  options: { maxFiles?: number; maxSymbolsPerFile?: number; focusFiles?: string[]; persistCache?: boolean } = {}
): Promise<IncrementalRepoMapResult> {
  const maxFiles = options.maxFiles ?? 40;
  const maxSymbolsPerFile = options.maxSymbolsPerFile ?? 12;
  const focusFiles = options.focusFiles ?? [];
  const persistCache = options.persistCache !== false && backend.name === 'local';

  const IGNORED = new Set([
    'node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.cache',
    '.om_snapshots', '.om-worktrees', '.om_worktrees', 'offload_cache', 'coverage', '__pycache__', '.venv', 'target'
  ]);
  const MAP_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|c|h|cc|cpp|hpp)$/i;
  const MAX_SCAN_FILES = 600;
  const MAX_FILE_BYTES = 512 * 1024;

  const scannedFiles: string[] = [];
  async function walk(cur: string) {
    if (scannedFiles.length >= MAX_SCAN_FILES) return;
    let entries;
    try {
      entries = await backend.readdir(cur);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (scannedFiles.length >= MAX_SCAN_FILES) break;
      if (IGNORED.has(entry.name) || entry.name.startsWith('.')) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory) {
        await walk(full);
      } else if (entry.isFile && MAP_EXT_RE.test(entry.name)) {
        scannedFiles.push(full);
      }
    }
  }

  await walk(targetDir);

  const cacheKey = `${backend.name}:${path.resolve(targetDir).toLowerCase()}`;
  let dirCache = repoMapIndexCache.get(cacheKey);
  if (!dirCache) {
    dirCache = persistCache ? loadRepoMapDiskCache(targetDir) : new Map<string, CachedFileParse>();
    repoMapIndexCache.set(cacheKey, dirCache);
  }

  interface FileMapNode {
    relPath: string;
    symbols: string[];
    imports: string[];
    inboundRefs: number;
  }

  const nodes = new Map<string, FileMapNode>();
  const stemIndex = new Map<string, string[]>();
  const seenRelPaths = new Set<string>();
  let cacheHits = 0;
  let reparsedFiles = 0;

  for (const full of scannedFiles) {
    try {
      const stat = await backend.stat(full);
      if (stat.size > MAX_FILE_BYTES) continue;
      const relPath = path.relative(targetDir, full).replace(/\\/g, '/');
      seenRelPaths.add(relPath);

      const cached = dirCache.get(relPath);
      let symbols: string[];
      let imports: string[];
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        symbols = cached.symbols;
        imports = cached.imports;
        cacheHits++;
      } else {
        const text = await backend.readFile(full, 'utf8');
        const ext = path.extname(full).toLowerCase();
        const extracted = extractSymbolsAndImports(text, ext);
        symbols = extracted.symbols;
        imports = extracted.imports;
        dirCache.set(relPath, { mtimeMs: stat.mtimeMs, size: stat.size, symbols, imports });
        reparsedFiles++;
      }

      nodes.set(relPath, { relPath, symbols, imports, inboundRefs: 0 });

      const noExt = relPath.replace(/\.[^.]+$/, '');
      const base = path.basename(noExt);
      for (const key of [noExt, base]) {
        const arr = stemIndex.get(key) || [];
        arr.push(relPath);
        stemIndex.set(key, arr);
      }
    } catch {
      // skip unreadable file
    }
  }

  let pruned = 0;
  for (const cachedRel of Array.from(dirCache.keys())) {
    if (!seenRelPaths.has(cachedRel)) {
      dirCache.delete(cachedRel);
      pruned++;
    }
  }

  if (persistCache && (reparsedFiles > 0 || pruned > 0)) {
    saveRepoMapDiskCache(targetDir, dirCache);
  }

  for (const node of nodes.values()) {
    const fromDir = path.posix.dirname(node.relPath);
    for (const imp of node.imports) {
      if (imp.startsWith('.')) {
        const normalized = path.posix.normalize(path.posix.join(fromDir, imp)).replace(/\.(js|ts|mjs|cjs)$/, '');
        const targets = stemIndex.get(normalized) || stemIndex.get(`${normalized}/index`) || [];
        for (const t of targets) {
          const targetNode = nodes.get(t);
          if (targetNode && t !== node.relPath) targetNode.inboundRefs++;
        }
      } else {
        const tail = imp.split('/').pop() || '';
        const targets = stemIndex.get(tail) || [];
        if (targets.length === 1 && targets[0] !== node.relPath) {
          const targetNode = nodes.get(targets[0]);
          if (targetNode) targetNode.inboundRefs++;
        }
      }
    }
  }

  const focusSet = new Set(focusFiles.map((f) => String(f).replace(/\\/g, '/')));
  const ranked = Array.from(nodes.values())
    .sort((a, b) => {
      const aFocus = focusSet.has(a.relPath) ? 1 : 0;
      const bFocus = focusSet.has(b.relPath) ? 1 : 0;
      if (aFocus !== bFocus) return bFocus - aFocus;
      if (b.inboundRefs !== a.inboundRefs) return b.inboundRefs - a.inboundRefs;
      return b.symbols.length - a.symbols.length;
    })
    .slice(0, Math.max(1, maxFiles));

  const mapText = ranked
    .map((n) => {
      const syms = n.symbols.slice(0, maxSymbolsPerFile).join(', ');
      const rankTag = n.inboundRefs > 0 ? ` [refs:${n.inboundRefs}]` : '';
      return `${n.relPath}${rankTag}${syms ? `: ${syms}` : ''}`;
    })
    .join('\n');

  return {
    success: true,
    totalScanned: nodes.size,
    returnedFiles: ranked.length,
    cacheHits,
    reparsedFiles,
    files: ranked.map((n) => ({
      file: n.relPath,
      inboundRefs: n.inboundRefs,
      symbols: n.symbols.slice(0, maxSymbolsPerFile)
    })),
    map: mapText
  };
}
