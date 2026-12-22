import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SkillContext } from '../types.js';
import { getExecutionBackend } from '../execution/backend.js';
import { buildSafeChildEnv } from '../utils/redact.js';
import { resolveSafePath } from './filesystem.js';
import {
  LspClientManager,
  defaultLspClientManager,
  detectLspLanguage,
  disposeAllLspClients,
  getFileDiagnostics,
  getLinePreview,
  getLspManager,
  mapDocumentSymbols,
  resolveLineCol,
  resolveTscExecutable,
  type LspServerSpec
} from './codeIntel/lspClient.js';
import {
  buildIncrementalRepoMap,
  clearRepoMapMemoryCache,
  type IncrementalRepoMapResult
} from './codeIntel/repoMap.js';

export {
  LspClientManager,
  defaultLspClientManager,
  detectLspLanguage,
  disposeAllLspClients,
  getFileDiagnostics,
  buildIncrementalRepoMap,
  clearRepoMapMemoryCache
};
export type { LspServerSpec, IncrementalRepoMapResult };

export const codeIntelSkills = [
  {
    name: 'file_outline',
    description: 'Return a structural outline of classes, functions, methods, interfaces, and line ranges in a TS/JS file.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the TypeScript or JavaScript file' }
      },
      required: ['path']
    },
    execute: async ({ path: filePath }: Record<string, any>, context: SkillContext = {}) => {
      const workspaceDir = context.config?.workspaceDir || process.cwd();
      let target: string;
      try {
        target = resolveSafePath(filePath, workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      const backend = getExecutionBackend(context);
      if (!(await backend.exists(target))) return { success: false, error: `File not found: ${filePath}` };

      const customServers = (context.config as Record<string, any>)?.lsp?.servers;
      const lang = detectLspLanguage(target, customServers) || 'typescript';
      const client = getLspManager(context).getClient(workspaceDir, backend, lang, customServers?.[lang]);
      try {
        await client.ensureStarted();
      } catch (err: any) {
        return { success: false, error: err.message };
      }

      const synced = await client.syncFile(target);
      if (!synced) return { success: false, error: `Unable to read file: ${filePath}` };

      const raw = await client.request('textDocument/documentSymbol', {
        textDocument: { uri: synced.uri }
      });
      const outline = mapDocumentSymbols(raw);
      return {
        success: true,
        path: path.relative(client.rootDir, target),
        symbolCount: outline.length,
        outline
      };
    }
  },

  {
    name: 'go_to_definition',
    description: 'Resolve the exact definition location (file, line, column) of a symbol in a TS/JS file using LSP.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file containing the symbol usage' },
        line: { type: 'number', description: 'Optional 1-based line number' },
        column: { type: 'number', description: 'Optional 1-based column number' },
        symbol: { type: 'string', description: 'Optional symbol name to locate in the file or on the given line' }
      },
      required: ['path']
    },
    execute: async ({ path: filePath, line, column, symbol }: Record<string, any>, context: SkillContext = {}) => {
      const workspaceDir = context.config?.workspaceDir || process.cwd();
      let target: string;
      try {
        target = resolveSafePath(filePath, workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      const backend = getExecutionBackend(context);
      if (!(await backend.exists(target))) return { success: false, error: `File not found: ${filePath}` };

      const customServers = (context.config as Record<string, any>)?.lsp?.servers;
      const lang = detectLspLanguage(target, customServers) || 'typescript';
      const client = getLspManager(context).getClient(workspaceDir, backend, lang, customServers?.[lang]);
      try {
        await client.ensureStarted();
      } catch (err: any) {
        return { success: false, error: err.message };
      }

      const synced = await client.syncFile(target);
      if (!synced) return { success: false, error: `Unable to read file: ${filePath}` };

      const pos = resolveLineCol(synced.content, line, column, symbol);
      if (pos.error) return { success: false, error: pos.error };

      const raw = await client.request('textDocument/definition', {
        textDocument: { uri: synced.uri },
        position: { line: pos.line, character: pos.character }
      });
      const locs = Array.isArray(raw) ? raw : raw ? [raw] : [];
      const definitions = await Promise.all(locs.map(async (loc: any) => {
        const uri = loc.uri || loc.targetUri;
        const range = loc.range || loc.targetSelectionRange || loc.targetRange;
        const defPath = uri ? fileURLToPath(uri) : target;
        const zeroLine = range?.start?.line ?? 0;
        return {
          file: path.relative(client.rootDir, defPath),
          line: zeroLine + 1,
          column: (range?.start?.character ?? 0) + 1,
          preview: await getLinePreview(defPath, zeroLine, backend)
        };
      }));

      return {
        success: true,
        count: definitions.length,
        definitions
      };
    }
  },

  {
    name: 'find_references',
    description: 'Find all semantic references across the project for a symbol in a TS/JS file using LSP.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file containing the symbol' },
        line: { type: 'number', description: 'Optional 1-based line number' },
        column: { type: 'number', description: 'Optional 1-based column number' },
        symbol: { type: 'string', description: 'Optional symbol name to locate in the file or on the given line' },
        maxResults: { type: 'number', description: 'Maximum references to return (default: 50)' }
      },
      required: ['path']
    },
    execute: async ({ path: filePath, line, column, symbol, maxResults = 50 }: Record<string, any>, context: SkillContext = {}) => {
      const workspaceDir = context.config?.workspaceDir || process.cwd();
      let target: string;
      try {
        target = resolveSafePath(filePath, workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      const backend = getExecutionBackend(context);
      if (!(await backend.exists(target))) return { success: false, error: `File not found: ${filePath}` };

      const customServers = (context.config as Record<string, any>)?.lsp?.servers;
      const lang = detectLspLanguage(target, customServers) || 'typescript';
      const client = getLspManager(context).getClient(workspaceDir, backend, lang, customServers?.[lang]);
      try {
        await client.ensureStarted();
      } catch (err: any) {
        return { success: false, error: err.message };
      }

      const synced = await client.syncFile(target);
      if (!synced) return { success: false, error: `Unable to read file: ${filePath}` };

      const pos = resolveLineCol(synced.content, line, column, symbol);
      if (pos.error) return { success: false, error: pos.error };

      const raw = await client.request('textDocument/references', {
        textDocument: { uri: synced.uri },
        position: { line: pos.line, character: pos.character },
        context: { includeDeclaration: true }
      });
      const locs = Array.isArray(raw) ? raw.slice(0, maxResults) : [];
      const references = await Promise.all(locs.map(async (loc: any) => {
        const refPath = loc.uri ? fileURLToPath(loc.uri) : target;
        const zeroLine = loc.range?.start?.line ?? 0;
        return {
          file: path.relative(client.rootDir, refPath),
          line: zeroLine + 1,
          column: (loc.range?.start?.character ?? 0) + 1,
          lineText: await getLinePreview(refPath, zeroLine, backend)
        };
      }));

      return {
        success: true,
        count: references.length,
        references
      };
    }
  },

  {
    name: 'get_diagnostics',
    description: 'Run fast TypeScript syntactic and semantic diagnostics on a file without spawning a full build.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path to check' },
        maxDiagnostics: { type: 'number', description: 'Maximum diagnostics to return (default: 30)' }
      },
      required: ['path']
    },
    execute: async ({ path: filePath, maxDiagnostics = 30 }: Record<string, any>, context: SkillContext = {}) => {
      const workspaceDir = context.config?.workspaceDir || process.cwd();
      let target: string;
      try {
        target = resolveSafePath(filePath, workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      const backend = getExecutionBackend(context);
      if (!(await backend.exists(target))) return { success: false, error: `File not found: ${filePath}` };

      const customServers = (context.config as Record<string, any>)?.lsp?.servers;
      const diagnostics = await getFileDiagnostics(target, workspaceDir, maxDiagnostics, backend, customServers, getLspManager(context));
      return {
        success: true,
        file: path.relative(path.resolve(workspaceDir), target),
        errorCount: diagnostics.filter((d) => d.category === 'error').length,
        diagnostics
      };
    }
  },

  {
    name: 'get_workspace_diagnostics',
    description: 'Run project-wide TypeScript typechecking diagnostics across the workspace using the execution backend.',
    parameters: {
      type: 'object',
      properties: {
        tsconfigPath: { type: 'string', description: 'Optional path to tsconfig.json (defaults to workspace tsconfig.json)' },
        maxDiagnostics: { type: 'number', description: 'Maximum diagnostics to return (default: 50)' }
      }
    },
    execute: async ({ tsconfigPath, maxDiagnostics = 50 }: { tsconfigPath?: string; maxDiagnostics?: number }, context: SkillContext = {}) => {
      const workspaceDir = path.resolve(context.config?.workspaceDir || process.cwd());
      const backend = getExecutionBackend(context);

      const tscExe = await resolveTscExecutable(workspaceDir);

      if (!tscExe) {
        return { success: false, error: 'TypeScript compiler (tsc) is not available in this environment.' };
      }

      const args = ['--noEmit', '--pretty', 'false'];
      if (tsconfigPath) {
        try {
          const safeTsConfig = resolveSafePath(tsconfigPath, workspaceDir, context);
          args.push('-p', safeTsConfig);
        } catch (err: any) {
          return { success: false, error: err.message };
        }
      }

      const res = await backend.spawn(tscExe, args, {
        cwd: workspaceDir,
        env: buildSafeChildEnv(process.env),
        timeoutMs: 60000,
        sandbox: { mode: 'off' }
      });

      const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      const diagRegex = /^(.+?)\((\d+),(\d+)\):\s+(error|warning|message)\s+(TS\d+):\s+(.+)$/;
      const diagnostics: Array<{ file: string; line: number; column: number; category: string; code: string; message: string }> = [];

      for (const line of combined.split(/\r?\n/)) {
        const m = diagRegex.exec(line.trim());
        if (m) {
          diagnostics.push({
            file: path.relative(workspaceDir, path.resolve(workspaceDir, m[1])),
            line: Number(m[2]),
            column: Number(m[3]),
            category: m[4],
            code: m[5],
            message: m[6]
          });
          if (diagnostics.length >= maxDiagnostics) break;
        }
      }

      return {
        success: true,
        exitCode: res.exitCode,
        errorCount: diagnostics.filter((d) => d.category === 'error').length,
        diagnostics
      };
    }
  },

  {
    name: 'repo_map',
    description: 'Build a dependency-ranked structural map of the repository (key files, exported symbols, and inbound import rank) so you can understand the architecture in one turn.',
    parameters: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Optional subdirectory to map (defaults to workspace root)' },
        maxFiles: { type: 'number', description: 'Maximum ranked files to include (default: 40)' },
        maxSymbolsPerFile: { type: 'number', description: 'Maximum symbols to list per file (default: 12)' },
        focusFiles: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative file paths to boost to the top of the map'
        }
      }
    },
    execute: async (
      { dir = '.', maxFiles = 40, maxSymbolsPerFile = 12, focusFiles = [] }: {
        dir?: string;
        maxFiles?: number;
        maxSymbolsPerFile?: number;
        focusFiles?: string[];
      },
      context: SkillContext = {}
    ) => {
      const workspaceDir = context.config?.workspaceDir || process.cwd();
      const backend = getExecutionBackend(context);
      let targetDir: string;
      try {
        targetDir = resolveSafePath(dir, workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      if (!(await backend.exists(targetDir))) {
        return { success: false, error: `Directory not found: ${dir}` };
      }

      return buildIncrementalRepoMap(targetDir, backend, { maxFiles, maxSymbolsPerFile, focusFiles });
    }
  },
  {
    name: 'search_code',
    description: 'Hybrid semantic + BM25 codebase search using the incremental symbol index and local embeddings (when available) to find relevant files and code snippets by concept or symbol.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language concept, symbol name, or code query' },
        dir: { type: 'string', description: 'Optional subdirectory to search (defaults to workspace root)' },
        maxResults: { type: 'number', description: 'Maximum ranked results to return (default: 10)' }
      },
      required: ['query']
    },
    execute: async (
      { query, dir = '.', maxResults = 10 }: { query: string; dir?: string; maxResults?: number },
      context: SkillContext = {}
    ) => {
      const workspaceDir = context.config?.workspaceDir || process.cwd();
      const backend = getExecutionBackend(context);
      let targetDir: string;
      try {
        targetDir = resolveSafePath(dir, workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      if (!(await backend.exists(targetDir))) {
        return { success: false, error: `Directory not found: ${dir}` };
      }

      const tokenize = (s: string): string[] =>
        s
          .replace(/([a-z])([A-Z])/g, '$1 $2')
          .toLowerCase()
          .split(/[^a-z0-9_]+/)
          .filter((t) => t.length >= 2);

      const queryTerms = tokenize(query);
      if (queryTerms.length === 0) {
        return { success: false, error: 'Query must contain at least one searchable term.' };
      }

      const repoMap = await buildIncrementalRepoMap(targetDir, backend, { maxFiles: 300, maxSymbolsPerFile: 30 });
      if (repoMap.files.length === 0) {
        return { success: true, query, mode: 'bm25', count: 0, results: [] };
      }

      // Compute BM25 scores over (file path + exported symbols + lightweight snippet scan)
      const docs = repoMap.files.map((f) => {
        const docText = `${f.file} ${f.symbols.join(' ')}`;
        const tokens = tokenize(docText);
        const tf = new Map<string, number>();
        for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
        return { ...f, docText, tokens, tf };
      });

      const N = docs.length;
      const avgDl = docs.reduce((acc, d) => acc + d.tokens.length, 0) / Math.max(1, N);
      const df = new Map<string, number>();
      for (const term of new Set(queryTerms)) {
        let count = 0;
        for (const d of docs) {
          if (d.tf.has(term) || d.docText.toLowerCase().includes(term)) count++;
        }
        df.set(term, count);
      }

      const k1 = 1.5;
      const b = 0.75;
      const bm25Scores = docs.map((d) => {
        let score = 0;
        const lowerFile = d.file.toLowerCase();
        const lowerSyms = d.symbols.join(' ').toLowerCase();
        for (const term of queryTerms) {
          const n = df.get(term) || 0;
          const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
          const freq = d.tf.get(term) || (d.docText.toLowerCase().includes(term) ? 1 : 0);
          if (freq > 0) {
            score += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * d.tokens.length) / Math.max(1, avgDl))));
          }
          if (lowerFile.includes(term)) score += 1.2;
          if (lowerSyms.includes(term)) score += 1.8;
        }
        return score;
      });

      // Optional local semantic embedding rerank via shared EmbeddingService (RRF fusion)
      let semanticScores: number[] | null = null;
      const embService = (context.agent as any)?.embeddingService;
      if (embService && typeof embService.embedMany === 'function') {
        try {
          const topCandidates = docs
            .map((d, idx) => ({ idx, text: d.docText.slice(0, 400) }))
            .slice(0, 60);
          const vectors = await embService.embedMany([query, ...topCandidates.map((c) => c.text)]);
          if (Array.isArray(vectors) && vectors.length === topCandidates.length + 1 && Array.isArray(vectors[0])) {
            const qVec = vectors[0] as number[];
            const cosine = (a: number[], bVec: number[]) => {
              let dot = 0;
              let na = 0;
              let nb = 0;
              for (let i = 0; i < Math.min(a.length, bVec.length); i++) {
                dot += a[i] * bVec[i];
                na += a[i] * a[i];
                nb += bVec[i] * bVec[i];
              }
              const denom = Math.sqrt(na) * Math.sqrt(nb);
              return denom > 0 ? dot / denom : 0;
            };
            semanticScores = Array.from({ length: docs.length }, () => 0);
            for (let i = 0; i < topCandidates.length; i++) {
              const v = vectors[i + 1];
              if (Array.isArray(v)) {
                semanticScores[topCandidates[i].idx] = cosine(qVec, v);
              }
            }
          }
        } catch {
          semanticScores = null;
        }
      }

      // Rank via Reciprocal Rank Fusion (RRF)
      const bm25Order = docs.map((_, i) => i).sort((a, bIdx) => bm25Scores[bIdx] - bm25Scores[a]);
      const bm25Rank = new Map<number, number>();
      bm25Order.forEach((docIdx, r) => bm25Rank.set(docIdx, r + 1));

      const semRank = new Map<number, number>();
      if (semanticScores) {
        const semOrder = docs.map((_, i) => i).sort((a, bIdx) => semanticScores![bIdx] - semanticScores![a]);
        semOrder.forEach((docIdx, r) => semRank.set(docIdx, r + 1));
      }

      const RRF_K = 60;
      const scored = docs
        .map((d, idx) => {
          const bScore = bm25Scores[idx];
          const sScore = semanticScores ? semanticScores[idx] : 0;
          let rrf = 0;
          if (bScore > 0) rrf += 1 / (RRF_K + (bm25Rank.get(idx) || N));
          if (semanticScores && sScore > 0.15) rrf += 1 / (RRF_K + (semRank.get(idx) || N));
          if (rrf > 0 && d.inboundRefs > 0) rrf += Math.min(0.005, d.inboundRefs * 0.0005);
          return { doc: d, bm25: Number(bScore.toFixed(3)), semantic: Number(sScore.toFixed(3)), rrf: Number(rrf.toFixed(5)) };
        })
        .filter((x) => x.rrf > 0)
        .sort((a, bItem) => bItem.rrf - a.rrf)
        .slice(0, Math.max(1, Number(maxResults) || 10));

      // Extract matching line snippets for top results
      const results = await Promise.all(
        scored.map(async (item) => {
          const fullPath = path.join(targetDir, item.doc.file);
          const snippets: Array<{ line: number; content: string }> = [];
          try {
            const text = await backend.readFile(fullPath, 'utf8');
            const lines = text.split('\n');
            for (let i = 0; i < lines.length && snippets.length < 3; i++) {
              const lower = lines[i].toLowerCase();
              if (queryTerms.some((t) => lower.includes(t))) {
                snippets.push({ line: i + 1, content: lines[i].trim().slice(0, 140) });
              }
            }
          } catch {
            // ignore snippet read error
          }
          return {
            file: item.doc.file,
            symbols: item.doc.symbols.slice(0, 10),
            inboundRefs: item.doc.inboundRefs,
            score: item.rrf,
            bm25: item.bm25,
            ...(semanticScores ? { semantic: item.semantic } : {}),
            snippets
          };
        })
      );

      return {
        success: true,
        query,
        mode: semanticScores ? 'hybrid-rrf' : 'bm25',
        count: results.length,
        results
      };
    }
  }
];
