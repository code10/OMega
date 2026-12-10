import fs from 'node:fs';
import path from 'node:path';
import type { SkillContext } from '../types.js';
import { getExecutionBackend } from '../execution/backend.js';
import { getFileDiagnostics } from './codeIntel.js';

function resolveRealOrAbs(p: string): string {
  const abs = path.resolve(p);
  if (fs.existsSync(abs)) {
    try {
      return fs.realpathSync(abs);
    } catch (_: any) {
      return abs;
    }
  }
  const parent = path.dirname(abs);
  if (parent && parent !== abs) {
    return path.join(resolveRealOrAbs(parent), path.basename(abs));
  }
  return abs;
}

function isWithinRoot(target: string, root: string) {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function resolveSafePath(filePath: string, baseDir = process.cwd(), context: SkillContext = {}) {
  const security = context?.config?.security || {};
  const workspaceRoot = resolveRealOrAbs(baseDir || process.cwd());
  const rawTarget = path.isAbsolute(filePath)
    ? filePath
    : path.resolve(workspaceRoot, filePath);
  const resolvedTarget = resolveRealOrAbs(rawTarget);

  if (security.allowExternalPaths === true) {
    return resolvedTarget;
  }

  const allowedRoots = [
    workspaceRoot,
    context?.config?.memoryDir,
    context?.config?.skillsDir,
    ...(Array.isArray(security.allowedPaths) ? security.allowedPaths : [])
  ]
    .filter((r): r is string => Boolean(r))
    .map((r) => resolveRealOrAbs(r));

  const isAllowed = allowedRoots.some((root) => isWithinRoot(resolvedTarget, root));
  if (!isAllowed) {
    throw new Error(`Security violation: Path '${filePath}' resolves outside the allowed workspace (${workspaceRoot}).`);
  }

  return resolvedTarget;
}

export const EXECUTABLE_SKILL_EXTENSIONS = ['.js', '.mjs', '.cjs', '.ts'] as const;

/**
 * Compute a compact 2-char hex content hash for a single source line (trimmed).
 * Used for hashline anchored edits (`line:hash| content` -> `startAnchor`/`endAnchor`).
 */
export function computeLineHash(line: string): string {
  const s = line.replace(/\r$/, '').trim();
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) & 0xff).toString(16).padStart(2, '0');
}

function parseLineAnchor(anchor: string): { line: number; hash: string } | null {
  const m = /^(\d+):([0-9a-fA-F]{2})$/.exec(String(anchor || '').trim());
  if (!m) return null;
  const line = Number(m[1]);
  if (!Number.isInteger(line) || line < 1) return null;
  return { line, hash: m[2].toLowerCase() };
}

export function isExecutableSkillFilename(filename: string): boolean {
  const lower = String(filename || '').toLowerCase();
  return EXECUTABLE_SKILL_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function assertWritablePath(resolvedTarget: string, context: SkillContext = {}) {
  const security = context?.config?.security || {};
  if (security.allowSelfModification === true) {
    return;
  }

  const normalizedTarget = resolveRealOrAbs(resolvedTarget);
  const baseName = path.basename(normalizedTarget).toLowerCase();
  if (baseName === '.env' || baseName.startsWith('.env.')) {
    throw new Error(`Security violation: '${baseName}' is write-protected against self-modification.`);
  }

  const projectRoot = resolveRealOrAbs(context?.config?.rootDir || context?.config?.workspaceDir || process.cwd());
  const protectedFiles = ['om.config.json', 'package.json', 'package-lock.json']
    .map((f) => path.join(projectRoot, f));
  if (protectedFiles.some((pf) => pf.toLowerCase() === normalizedTarget.toLowerCase())) {
    throw new Error(`Security violation: '${baseName}' is write-protected against self-modification.`);
  }

  const protectedDirs = ['src', '.git'].map((d) => path.join(projectRoot, d));
  if (protectedDirs.some((pd) => isWithinRoot(normalizedTarget, pd))) {
    throw new Error(`Security violation: Writing inside '${path.relative(projectRoot, normalizedTarget)}' is blocked to prevent self-modification.`);
  }

  const skillsDir = resolveRealOrAbs(context?.config?.skillsDir || path.join(projectRoot, 'skills'));
  if (isWithinRoot(normalizedTarget, skillsDir) && isExecutableSkillFilename(baseName)) {
    throw new Error(`Security violation: Writing executable skill '${baseName}' inside skillsDir is blocked to prevent self-modification.`);
  }
}

/**
 * When `patch_file` fails to find `targetText`, locate the closest matching lines
 * by token overlap and return a compact 5-line window with fresh `line:hash|`
 * anchors so the model can self-correct in 1 turn without a full re-read.
 */
function findClosestLinesHint(normContent: string, normTarget: string): string | null {
  const targetLines = normTarget.split('\n').map((l) => l.trim()).filter((l) => l.length >= 3);
  if (targetLines.length === 0) return null;
  const anchorLine = targetLines[0].toLowerCase();
  const anchorTokens = new Set(anchorLine.split(/[^a-z0-9_$]+/).filter((t) => t.length >= 2));
  if (anchorTokens.size === 0) return null;

  const fileLines = normContent.split('\n');
  let bestIdx = -1;
  let bestScore = 0;

  for (let i = 0; i < fileLines.length; i++) {
    const low = fileLines[i].trim().toLowerCase();
    if (!low) continue;
    let hits = 0;
    for (const tok of anchorTokens) {
      if (low.includes(tok)) hits++;
    }
    const score = hits / anchorTokens.size;
    if (score > bestScore && score >= 0.4) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx < 0) return null;
  const start = Math.max(0, bestIdx - 2);
  const end = Math.min(fileLines.length - 1, bestIdx + 2);
  const snippet = fileLines
    .slice(start, end + 1)
    .map((line, idx) => `${start + idx + 1}:${computeLineHash(line)}| ${line}`)
    .join('\n');
  return `Closest lines around line ${bestIdx + 1}:\n${snippet}`;
}

export const filesystemSkills = [
  {
    name: 'read_file',
    description: 'Read one file (`path`) or batch-read multiple files in parallel (`paths`, up to 8). Supports line ranges and hashline anchors.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to a single file to read' },
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of up to 8 file paths to read in parallel in one tool call'
        },
        startLine: { type: 'number', description: 'Optional 1-based start line number (single-file mode)' },
        endLine: { type: 'number', description: 'Optional 1-based end line number (single-file mode)' },
        hashlines: { type: 'boolean', description: 'Include 2-char content hashes per line (e.g. "12:a3| code") for anchored patch_file edits' }
      }
    },
    execute: async (
      { path: filePath, paths, startLine, endLine, hashlines }: { path?: string; paths?: string[]; startLine?: number; endLine?: number; hashlines?: boolean },
      context: SkillContext = {}
    ) => {
      const useHashlines = hashlines ?? Boolean((context.config as Record<string, any> | undefined)?.hashlineEdits);
      const formatLine = (lineNum: number, lineText: string) =>
        useHashlines ? `${lineNum}:${computeLineHash(lineText)}| ${lineText}` : `${lineNum}: ${lineText}`;
      const backend = getExecutionBackend(context);

      // Batch multi-file read mode (up to 8 files in parallel in 1 tool turn)
      if (Array.isArray(paths) && paths.length > 0 && !filePath) {
        const uniquePaths = Array.from(new Set(paths.map((p) => String(p || '').trim()).filter(Boolean))).slice(0, 8);
        const perFileMaxBytes = Math.max(8 * 1024, Math.floor((48 * 1024) / Math.max(1, uniquePaths.length)));
        const files = await Promise.all(
          uniquePaths.map(async (p) => {
            try {
              const target = resolveSafePath(p, context.config?.workspaceDir, context);
              if (!(await backend.exists(target))) return { path: p, success: false, error: `File not found: ${p}` };
              const st = await backend.stat(target);
              if (st.isDirectory) return { path: p, success: false, error: `Target is a directory: ${p}` };
              const raw = await backend.readFile(target, 'utf8');
              const lines = raw.split('\n');
              const outLines: string[] = [];
              let bytes = 0;
              let truncated = false;
              for (let i = 0; i < lines.length; i++) {
                const fl = formatLine(i + 1, lines[i]);
                const b = Buffer.byteLength(fl, 'utf8') + (i > 0 ? 1 : 0);
                if (bytes + b > perFileMaxBytes && outLines.length > 0) {
                  truncated = true;
                  break;
                }
                outLines.push(fl);
                bytes += b;
              }
              return {
                path: target,
                success: true,
                totalLines: lines.length,
                displayedLines: `1-${outLines.length}`,
                ...(truncated ? { truncated: true } : {}),
                content: outLines.join('\n')
              };
            } catch (err: any) {
              return { path: p, success: false, error: err?.message || String(err) };
            }
          })
        );
        return {
          success: files.some((f) => f.success),
          batch: true,
          ...(useHashlines ? { hashlines: true } : {}),
          files
        };
      }

      if (!filePath || typeof filePath !== 'string') {
        return { success: false, error: 'Missing required parameter: provide `path` or a non-empty `paths` array.' };
      }
      let target;
      try {
        target = resolveSafePath(filePath, context.config?.workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      if (!(await backend.exists(target))) {
        return { success: false, error: `File not found: ${filePath}` };
      }

      const stat = await backend.stat(target);
      if (stat.isDirectory) {
        return { success: false, error: `Target is a directory, not a file: ${filePath}. Use list_dir instead.` };
      }

      const content = await backend.readFile(target, 'utf8');
      const lines = content.split('\n');

      if (startLine !== undefined || endLine !== undefined) {
        const s = Math.max(1, startLine || 1);
        const e = Math.min(lines.length, endLine || lines.length);
        const sliced = lines.slice(s - 1, e).map((l, i) => formatLine(s + i, l)).join('\n');
        return {
          success: true,
          path: target,
          totalLines: lines.length,
          displayedLines: `${s}-${e}`,
          ...(useHashlines ? { hashlines: true } : {}),
          content: sliced
        };
      }

      // Always include 1-based line numbers so agents can cite and patch lines accurately
      const MAX_BYTES = 50 * 1024;
      const numberedLines: string[] = [];
      let totalBytes = 0;
      let truncated = false;
      let lastLine = 0;

      for (let i = 0; i < lines.length; i++) {
        const formatted = formatLine(i + 1, lines[i]);
        const lineBytes = Buffer.byteLength(formatted, 'utf8') + (i > 0 ? 1 : 0);
        if (totalBytes + lineBytes > MAX_BYTES && numberedLines.length > 0) {
          truncated = true;
          break;
        }
        numberedLines.push(formatted);
        totalBytes += lineBytes;
        lastLine = i + 1;
      }

      const numberedContent = numberedLines.join('\n');
      if (truncated) {
        return {
          success: true,
          path: target,
          totalLines: lines.length,
          displayedLines: `1-${lastLine}`,
          ...(useHashlines ? { hashlines: true } : {}),
          truncated: true,
          content: numberedContent + `\n\n... [Content truncated at ${MAX_BYTES} bytes (line ${lastLine}/${lines.length}). Use startLine/endLine to view more]`
        };
      }

      return {
        success: true,
        path: target,
        totalLines: lines.length,
        displayedLines: `1-${lines.length}`,
        ...(useHashlines ? { hashlines: true } : {}),
        content: numberedContent
      };
    }
  },

  {
    name: 'write_file',
    description: 'Create or overwrite a file on disk with the specified content.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to write the file to' },
        content: { type: 'string', description: 'The text content to write into the file' }
      },
      required: ['path', 'content']
    },
    execute: async ({ path: filePath, content }: { path: string; content: string }, context: SkillContext = {}) => {
      const backend = getExecutionBackend(context);
      let target;
      try {
        target = resolveSafePath(filePath, context.config?.workspaceDir, context);
        assertWritablePath(target, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      const parentDir = path.dirname(target);

      if (!(await backend.exists(parentDir))) {
        await backend.mkdir(parentDir, { recursive: true });
      }

      await backend.writeFile(target, content, 'utf8');
      const diagnostics = context.deferDiagnostics
        ? []
        : await getFileDiagnostics(
            target,
            context.config?.workspaceDir || process.cwd(),
            10,
            undefined,
            undefined,
            (context.agent as { runtime?: { lspManager?: any } } | undefined)?.runtime?.lspManager
          );
      return {
        success: true,
        path: target,
        bytesWritten: Buffer.byteLength(content, 'utf8'),
        ...(diagnostics.length > 0 ? { diagnostics } : {})
      };
    }
  },

  {
    name: 'list_dir',
    description: 'List files and directories inside a given directory path.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path to list (defaults to current workspace directory)' }
      }
    },
    execute: async ({ path: dirPath = '.' }: { path?: string }, context: SkillContext = {}) => {
      const backend = getExecutionBackend(context);
      let target;
      try {
        target = resolveSafePath(dirPath, context.config?.workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      if (!(await backend.exists(target))) {
        return { success: false, error: `Directory not found: ${dirPath}` };
      }

      const entries = await backend.readdir(target);
      const items = entries.map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory,
        isFile: entry.isFile
      }));

      return {
        success: true,
        path: target,
        itemCount: items.length,
        items
      };
    }
  },

  {
    name: 'patch_file',
    description: 'Replace one or more target snippets or hashline anchor ranges (startAnchor/endAnchor from read_file hashlines) in a file without overwriting the whole file. Rejects ambiguous multi-occurrence matches unless replaceAll is true.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path of the file to modify' },
        targetText: { type: 'string', description: 'Exact string in the file to replace (for single text edit)' },
        startAnchor: { type: 'string', description: 'Optional hashline start anchor (e.g. "12:a3") from read_file with hashlines: true' },
        endAnchor: { type: 'string', description: 'Optional hashline end anchor (e.g. "15:f1"); defaults to startAnchor when omitted' },
        replacementText: { type: 'string', description: 'New string to insert in place of targetText or anchor range' },
        replaceAll: { type: 'boolean', description: 'Replace all occurrences when targetText appears multiple times (default: false)' },
        edits: {
          type: 'array',
          description: 'Optional list of { targetText?, startAnchor?, endAnchor?, replacementText, replaceAll? } hunks to apply atomically',
          items: {
            type: 'object',
            properties: {
              targetText: { type: 'string' },
              startAnchor: { type: 'string' },
              endAnchor: { type: 'string' },
              replacementText: { type: 'string' },
              replaceAll: { type: 'boolean' }
            },
            required: ['replacementText']
          }
        }
      },
      required: ['path']
    },
    execute: async (
      { path: filePath, targetText, startAnchor, endAnchor, replacementText, replaceAll = false, edits }: {
        path: string;
        targetText?: string;
        startAnchor?: string;
        endAnchor?: string;
        replacementText?: string;
        replaceAll?: boolean;
        edits?: Array<{ targetText?: string; startAnchor?: string; endAnchor?: string; replacementText: string; replaceAll?: boolean }>;
      },
      context: SkillContext = {}
    ) => {
      const backend = getExecutionBackend(context);
      let target;
      try {
        target = resolveSafePath(filePath, context.config?.workspaceDir, context);
        assertWritablePath(target, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      if (!(await backend.exists(target))) {
        return { success: false, error: `File not found: ${filePath}` };
      }

      type PatchHunk = {
        targetText?: string;
        startAnchor?: string;
        endAnchor?: string;
        replacementText: string;
        replaceAll?: boolean;
      };
      const hunks: PatchHunk[] = Array.isArray(edits) && edits.length > 0
        ? edits
        : typeof replacementText === 'string' && (typeof targetText === 'string' || typeof startAnchor === 'string')
          ? [{ targetText, startAnchor, endAnchor, replacementText, replaceAll }]
          : [];

      if (hunks.length === 0) {
        return { success: false, error: 'Either targetText/replacementText, startAnchor/replacementText, or a non-empty edits array is required.' };
      }

      const countOccurrences = (haystack: string, needle: string): number => {
        if (!needle) return 0;
        let count = 0;
        let idx = 0;
        while ((idx = haystack.indexOf(needle, idx)) !== -1) {
          count++;
          idx += needle.length;
        }
        return count;
      };

      const findNormalizedIndentMatches = (source: string, targetSnippet: string): Array<{ start: number; end: number; baseIndent: string }> => {
        const srcLines = source.split('\n');
        const tgtLines = targetSnippet.split('\n');
        if (tgtLines.length === 0) return [];
        const normTgt = tgtLines.map((l) => l.trim());
        // Require at least one non-empty line to prevent vacuous matches
        if (!normTgt.some((l) => l.length > 0)) return [];

        const lineOffsets: number[] = [];
        let offset = 0;
        for (const l of srcLines) {
          lineOffsets.push(offset);
          offset += l.length + 1;
        }

        const matches: Array<{ start: number; end: number; baseIndent: string }> = [];
        for (let i = 0; i <= srcLines.length - tgtLines.length; i++) {
          let ok = true;
          for (let j = 0; j < tgtLines.length; j++) {
            if (srcLines[i + j].trim() !== normTgt[j]) {
              ok = false;
              break;
            }
          }
          if (ok) {
            const firstNonEmptyIdx = tgtLines.findIndex((l) => l.trim().length > 0);
            const srcLine = srcLines[i + (firstNonEmptyIdx >= 0 ? firstNonEmptyIdx : 0)] || '';
            const baseIndent = (srcLine.match(/^[\t ]*/) || [''])[0];
            const start = lineOffsets[i];
            const lastLineIdx = i + tgtLines.length - 1;
            const end = lineOffsets[lastLineIdx] + srcLines[lastLineIdx].length;
            matches.push({ start, end, baseIndent });
          }
        }
        return matches;
      };

      const reindentReplacement = (replacement: string, targetSnippet: string, srcBaseIndent: string): string => {
        const tgtLines = targetSnippet.split('\n');
        const firstNonEmptyTgt = tgtLines.find((l) => l.trim().length > 0) || '';
        const tgtBaseIndent = (firstNonEmptyTgt.match(/^[\t ]*/) || [''])[0];
        if (tgtBaseIndent === srcBaseIndent) return replacement;
        return replacement
          .split('\n')
          .map((line) => {
            if (!line.trim()) return line;
            if (tgtBaseIndent && line.startsWith(tgtBaseIndent)) {
              return srcBaseIndent + line.slice(tgtBaseIndent.length);
            }
            return srcBaseIndent + line.trimStart();
          })
          .join('\n');
      };

      const raw = await backend.readFile(target, 'utf8');
      const usesCRLF = raw.includes('\r\n');
      let working = raw;
      let totalReplacements = 0;
      let usedWhitespaceFallback = false;
      let usedHashlineAnchor = false;

      // Fast path: if all hunks are hashline anchored, validate all against original lines and apply bottom-up atomically
      const anchoredHunks = hunks.filter((h) => typeof h.startAnchor === 'string' && h.startAnchor.trim().length > 0);
      if (anchoredHunks.length > 0 && anchoredHunks.length === hunks.length) {
        const normLines = raw.replace(/\r\n/g, '\n').split('\n');
        const resolvedRanges: Array<{ startIdx: number; endIdx: number; replacementLines: string[] }> = [];
        for (let i = 0; i < anchoredHunks.length; i++) {
          const h = anchoredHunks[i];
          const hunkLabel = anchoredHunks.length > 1 ? ` (edit #${i + 1})` : '';
          const parsedStart = parseLineAnchor(h.startAnchor || '');
          const parsedEnd = h.endAnchor ? parseLineAnchor(h.endAnchor) : parsedStart;
          if (!parsedStart || !parsedEnd) {
            return { success: false, error: `Invalid hashline anchor format${hunkLabel}. Expected "line:hex" (e.g. "12:a3").` };
          }
          if (parsedStart.line > normLines.length || parsedEnd.line > normLines.length || parsedEnd.line < parsedStart.line) {
            return { success: false, error: `Hashline anchor out of bounds in ${filePath}${hunkLabel} (file has ${normLines.length} lines).` };
          }
          const actualStartHash = computeLineHash(normLines[parsedStart.line - 1]);
          if (actualStartHash !== parsedStart.hash) {
            return {
              success: false,
              error: `Hashline mismatch at line ${parsedStart.line} in ${filePath}${hunkLabel}: expected ${parsedStart.hash}, actual ${actualStartHash} ("${normLines[parsedStart.line - 1].trim().slice(0, 80)}"). Re-read the file with hashlines: true.`
            };
          }
          const actualEndHash = computeLineHash(normLines[parsedEnd.line - 1]);
          if (actualEndHash !== parsedEnd.hash) {
            return {
              success: false,
              error: `Hashline mismatch at line ${parsedEnd.line} in ${filePath}${hunkLabel}: expected ${parsedEnd.hash}, actual ${actualEndHash} ("${normLines[parsedEnd.line - 1].trim().slice(0, 80)}"). Re-read the file with hashlines: true.`
            };
          }
          const repNorm = h.replacementText.replace(/\r\n/g, '\n');
          resolvedRanges.push({
            startIdx: parsedStart.line - 1,
            endIdx: parsedEnd.line - 1,
            replacementLines: repNorm === '' ? [] : repNorm.split('\n')
          });
        }

        // Check for overlapping ranges
        const sortedAsc = [...resolvedRanges].sort((a, b) => a.startIdx - b.startIdx);
        for (let i = 1; i < sortedAsc.length; i++) {
          if (sortedAsc[i].startIdx <= sortedAsc[i - 1].endIdx) {
            return { success: false, error: `Overlapping hashline anchor ranges in ${filePath}.` };
          }
        }

        // Apply bottom-up so earlier line indices remain valid
        const updatedLines = [...normLines];
        for (let i = sortedAsc.length - 1; i >= 0; i--) {
          const r = sortedAsc[i];
          updatedLines.splice(r.startIdx, r.endIdx - r.startIdx + 1, ...r.replacementLines);
          totalReplacements++;
        }
        const joined = updatedLines.join('\n');
        working = usesCRLF ? joined.replace(/\n/g, '\r\n') : joined;
        usedHashlineAnchor = true;
      } else {
        for (let i = 0; i < hunks.length; i++) {
          const { targetText: tText, replacementText: rText, replaceAll: hunkReplaceAll } = hunks[i];
          const allowMulti = Boolean(hunkReplaceAll ?? replaceAll);
          const hunkLabel = hunks.length > 1 ? ` (edit #${i + 1})` : '';

          if (!tText) {
            return { success: false, error: `targetText cannot be empty${hunkLabel}` };
          }

          const exactCount = countOccurrences(working, tText);
          if (exactCount > 0) {
            if (exactCount > 1 && !allowMulti) {
              return {
                success: false,
                error: `Ambiguous match in ${filePath}${hunkLabel}: targetText matched ${exactCount} times. Provide more surrounding context to uniquely identify the target, or set replaceAll: true.`
              };
            }
            working = allowMulti ? working.split(tText).join(rText) : working.replace(tText, () => rText);
            totalReplacements += allowMulti ? exactCount : 1;
          } else {
            // Retry with normalized line endings so LF snippets match CRLF files cleanly
            const normWorking = working.replace(/\r\n/g, '\n');
            const normTarget = tText.replace(/\r\n/g, '\n');
            const normReplacement = rText.replace(/\r\n/g, '\n');
            const normCount = countOccurrences(normWorking, normTarget);
            if (normCount > 0) {
              if (normCount > 1 && !allowMulti) {
                return {
                  success: false,
                  error: `Ambiguous match in ${filePath}${hunkLabel}: targetText matched ${normCount} times. Provide more surrounding context to uniquely identify the target, or set replaceAll: true.`
                };
              }
              const replaced = allowMulti
                ? normWorking.split(normTarget).join(normReplacement)
                : normWorking.replace(normTarget, () => normReplacement);
              working = usesCRLF ? replaced.replace(/\n/g, '\r\n') : replaced;
              totalReplacements += allowMulti ? normCount : 1;
            } else {
              // Fallback: whitespace/indentation-tolerant line-block match (still enforces uniqueness)
              const wsMatches = findNormalizedIndentMatches(normWorking, normTarget);
              if (wsMatches.length === 0) {
                const hint = findClosestLinesHint(normWorking, normTarget);
                return {
                  success: false,
                  error: `targetText not found in ${filePath}${hunkLabel}`,
                  ...(hint ? { hint } : {})
                };
              }
              if (wsMatches.length > 1 && !allowMulti) {
                return {
                  success: false,
                  error: `Ambiguous whitespace-tolerant match in ${filePath}${hunkLabel}: targetText matched ${wsMatches.length} times. Provide more surrounding context or set replaceAll: true.`
                };
              }
              const toApply = allowMulti ? [...wsMatches].reverse() : [wsMatches[0]];
              let updated = normWorking;
              for (const m of toApply) {
                const adjusted = reindentReplacement(normReplacement, normTarget, m.baseIndent);
                updated = updated.slice(0, m.start) + adjusted + updated.slice(m.end);
              }
              working = usesCRLF ? updated.replace(/\n/g, '\r\n') : updated;
              totalReplacements += toApply.length;
              usedWhitespaceFallback = true;
            }
          }
        }
      }

      await backend.writeFile(target, working, 'utf8');
      const diagnostics = context.deferDiagnostics
        ? []
        : await getFileDiagnostics(
            target,
            context.config?.workspaceDir || process.cwd(),
            10,
            undefined,
            undefined,
            (context.agent as { runtime?: { lspManager?: any } } | undefined)?.runtime?.lspManager
          );
      return {
        success: true,
        path: target,
        editsApplied: hunks.length,
        replacements: totalReplacements,
        ...(usedHashlineAnchor ? { matchMode: 'hashline-anchor' } : usedWhitespaceFallback ? { matchMode: 'whitespace-tolerant' } : {}),
        message: 'File successfully patched.',
        ...(diagnostics.length > 0 ? { diagnostics } : {})
      };
    }
  },

  {
    name: 'search_files',
    description: 'Search for text or regex matches within files in a directory recursively.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text, keyword, or regex pattern to search for' },
        dir: { type: 'string', description: 'Directory to search inside (default: current workspace)' },
        filePattern: { type: 'string', description: 'Optional filename/extension filter (e.g. "*.ts" or "router")' },
        regex: { type: 'boolean', description: 'Interpret query as a regular expression (default: false)' },
        maxResults: { type: 'number', description: 'Max matches to return (default: 20)' },
        includeIgnored: { type: 'boolean', description: 'Search files normally excluded by .gitignore (default: false)' }
      },
      required: ['query']
    },
    execute: async ({ query, dir = '.', filePattern, regex = false, maxResults = 20, includeIgnored = false }: { query: string; dir?: string; filePattern?: string; regex?: boolean; maxResults?: number; includeIgnored?: boolean }, context: SkillContext = {}) => {
      const backend = getExecutionBackend(context);
      let targetDir: string;
      try {
        targetDir = resolveSafePath(dir, context.config?.workspaceDir, context);
      } catch (err: any) {
        return { success: false, error: err.message };
      }
      if (!(await backend.exists(targetDir))) {
        return { success: false, error: `Directory not found: ${dir}` };
      }

      let matcher: RegExp | null = null;
      if (regex) {
        try {
          matcher = new RegExp(query, 'i');
        } catch (err: any) {
          return { success: false, error: `Invalid regex: ${err.message}` };
        }
      }

      let fileFilter: ((name: string) => boolean) | null = null;
      if (typeof filePattern === 'string' && filePattern.trim()) {
        const pat = filePattern.trim().toLowerCase();
        if (pat.startsWith('*.')) {
          const suffix = pat.slice(1);
          fileFilter = (name) => name.toLowerCase().endsWith(suffix);
        } else {
          fileFilter = (name) => name.toLowerCase().includes(pat);
        }
      }

      const results: any[] = [];
      const lowerQuery = query.toLowerCase();

      const IGNORED_DIRS = new Set(['node_modules', '.git', '.vscode', '.gemini', 'dist', 'build', '.cache']);
      const BINARY_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.pdf', '.zip', '.tar', '.gz', '.bin', '.exe', '.dll', '.dylib', '.so']);
      const MAX_SEARCH_FILE_SIZE = 2 * 1024 * 1024; // 2MB

      // Fast path: try native `rg` (ripgrep), then `git grep`, before falling back to JS walker
      const parseGrepLines = (stdout: string) => {
        const parsed: Array<{ file: string; line: number; content: string }> = [];
        for (const rawLine of stdout.split(/\r?\n/)) {
          if (!rawLine) continue;
          const m = /^(.+?):(\d+):(.*)$/.exec(rawLine);
          if (!m) continue;
          const relFile = m[1].replace(/^\.[/\\]/, '');
          if (fileFilter && !fileFilter(path.basename(relFile))) continue;
          parsed.push({
            file: relFile,
            line: Number(m[2]),
            content: m[3].trim()
          });
          if (parsed.length >= maxResults) break;
        }
        return parsed;
      };

      if (typeof backend.spawn === 'function') {
        // 1. Try ripgrep (`rg`)
        try {
          const rgArgs = [
            '--no-heading',
            '--line-number',
            '--color=never',
            '--ignore-case',
            ...(includeIgnored ? ['--no-ignore'] : []),
            '--max-filesize=2M',
            `--max-count=${maxResults}`
          ];
          for (const d of IGNORED_DIRS) {
            rgArgs.push('--glob', `!${d}/**`, '--glob', `!${d}`);
          }
          if (!regex) rgArgs.push('-F');
          if (typeof filePattern === 'string' && filePattern.trim()) {
            const pat = filePattern.trim();
            rgArgs.push('-g', pat.includes('*') ? pat : `*${pat}*`);
          }
          rgArgs.push('--', query, '.');

          const rgRes = await backend.spawn('rg', rgArgs, {
            cwd: targetDir,
            env: process.env,
            timeoutMs: 10000,
            sandbox: { mode: 'off' }
          });
          if (!rgRes.errorMessage && (rgRes.exitCode === 0 || (rgRes.exitCode === 1 && !(rgRes.stderr || '').trim()))) {
            const rgResults = rgRes.exitCode === 0 ? parseGrepLines(rgRes.stdout || '') : [];
            return {
              success: true,
              query,
              engine: 'rg',
              matchCount: rgResults.length,
              results: rgResults
            };
          }
        } catch {
          // rg not available; try git grep
        }

        // 2. Try `git grep` (works inside git repos; fast C implementation)
        try {
          const gitArgs = ['grep', '-n', '-I', '-i', '--untracked', regex ? '-E' : '-F', '--max-count', String(maxResults), '-e', query, '--', '.'];
          const gitRes = await backend.spawn('git', gitArgs, {
            cwd: targetDir,
            env: process.env,
            timeoutMs: 10000,
            sandbox: { mode: 'off' }
          });
          if (!gitRes.errorMessage && gitRes.exitCode === 0) {
            const gitResults = parseGrepLines(gitRes.stdout || '');
            return {
              success: true,
              query,
              engine: 'git-grep',
              matchCount: gitResults.length,
              results: gitResults
            };
          }
        } catch {
          // git grep not available or not a git repo; fall back to JS walker
        }
      }

      async function walk(currentDir: string) {
        if (results.length >= maxResults) return;
        let entries;
        try {
          entries = await backend.readdir(currentDir);
        } catch (_: any) {
          return;
        }

        for (const entry of entries) {
          if (results.length >= maxResults) break;
          if (IGNORED_DIRS.has(entry.name)) continue;

          const fullPath = path.join(currentDir, entry.name);
          if (entry.isDirectory) {
            await walk(fullPath);
          } else if (entry.isFile) {
            if (fileFilter && !fileFilter(entry.name)) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (BINARY_EXTENSIONS.has(ext)) continue;

            try {
              const stat = await backend.stat(fullPath);
              if (stat.size > MAX_SEARCH_FILE_SIZE) continue;

              const text = await backend.readFile(fullPath, 'utf8');
              // Check if file is binary (contains null bytes)
              if (text.includes('\0')) continue;

              const lines = text.split('\n');
              for (let i = 0; i < lines.length; i++) {
                const matched = matcher ? matcher.test(lines[i]) : lines[i].toLowerCase().includes(lowerQuery);
                if (matched) {
                  results.push({
                    file: path.relative(targetDir, fullPath),
                    line: i + 1,
                    content: lines[i].trim()
                  });
                  if (results.length >= maxResults) break;
                }
              }
            } catch (_: any) {
              // Ignore unreadable files
            }
          }
        }
      }

      await walk(targetDir);
      return {
        success: true,
        query,
        engine: 'js',
        matchCount: results.length,
        results
      };
    }
  },
  {
    name: 'move_file',
    description: 'Move or rename a file within the workspace.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Source file path' },
        to: { type: 'string', description: 'Destination file path' }
      },
      required: ['from', 'to']
    },
    execute: async ({ from, to }: { from: string; to: string }, context: SkillContext = {}) => {
      const backend = getExecutionBackend(context);
      let srcPath: string;
      let destPath: string;
      try {
        srcPath = resolveSafePath(from, context.config?.workspaceDir, context);
        destPath = resolveSafePath(to, context.config?.workspaceDir, context);
        assertWritablePath(srcPath, context);
        assertWritablePath(destPath, context);
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!(await backend.exists(srcPath))) {
        return { success: false, error: `Source file not found: ${from}` };
      }
      try {
        await backend.mkdir(path.dirname(destPath), { recursive: true });
        if (backend.name === 'local') {
          fs.renameSync(srcPath, destPath);
        } else if (backend.copyFile && backend.unlink) {
          await backend.copyFile(srcPath, destPath);
          await backend.unlink(srcPath);
        } else {
          const content = await backend.readFile(srcPath, 'utf8');
          await backend.writeFile(destPath, content, 'utf8');
          if (backend.unlink) await backend.unlink(srcPath);
        }
        return { success: true, from: srcPath, to: destPath, summary: `Moved ${from} -> ${to}` };
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  },
  {
    name: 'delete_file',
    description: 'Delete a file inside the workspace (requires human approval).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to delete' }
      },
      required: ['path']
    },
    execute: async ({ path: filePath }: { path: string }, context: SkillContext = {}) => {
      const backend = getExecutionBackend(context);
      let target: string;
      try {
        target = resolveSafePath(filePath, context.config?.workspaceDir, context);
        assertWritablePath(target, context);
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!(await backend.exists(target))) {
        return { success: false, error: `File not found: ${filePath}` };
      }
      const stat = await backend.stat(target);
      if (stat.isDirectory) {
        return { success: false, error: `Refusing to delete directory '${filePath}' with delete_file.` };
      }

      const confirmFn = context.confirmCommand || (context.agent as { confirmCommand?: SkillContext['confirmCommand'] } | undefined)?.confirmCommand;
      if (!context.config?.security?.allowAllCommands || confirmFn) {
        if (!confirmFn) {
          return {
            success: false,
            error: `Tool 'delete_file' requires human approval (Delete ${filePath}), but no confirmation handler is attached.`
          };
        }
        const approved = await confirmFn({ tool: 'delete_file', command: `Delete file ${filePath}`, args: { path: filePath } });
        if (!approved) {
          return { success: false, error: `Delete rejected by user: ${filePath}` };
        }
      }

      try {
        if (backend.unlink) {
          await backend.unlink(target);
        } else {
          fs.unlinkSync(target);
        }
        return { success: true, path: target, summary: `Deleted ${filePath}` };
      } catch (err: unknown) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }
];
