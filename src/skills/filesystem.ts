import fs from 'node:fs';
import path from 'node:path';
import type { SkillContext } from '../types.js';
import { getExecutionBackend } from '../execution/backend.js';
import { getFileDiagnostics } from './codeIntel.js';
import {
  resolveSafePath,
  assertWritablePath,
  computeLineHash,
  parseLineAnchor,
  findClosestLinesHint,
  isExecutableSkillFilename,
  EXECUTABLE_SKILL_EXTENSIONS
} from './filesystem/pathGuards.js';
import { searchFilesSkill } from './filesystem/searchFiles.js';

export {
  resolveSafePath,
  assertWritablePath,
  computeLineHash,
  isExecutableSkillFilename,
  EXECUTABLE_SKILL_EXTENSIONS
};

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

  searchFilesSkill,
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
