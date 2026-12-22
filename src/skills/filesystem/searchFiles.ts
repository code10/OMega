import path from 'node:path';
import type { SkillContext } from '../../types.js';
import { getExecutionBackend } from '../../execution/backend.js';
import { buildSafeChildEnv } from '../../utils/redact.js';
import { resolveSafePath } from './pathGuards.js';

export const searchFilesSkill = {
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
  execute: async (
    { query, dir = '.', filePattern, regex = false, maxResults = 20, includeIgnored = false }: {
      query: string;
      dir?: string;
      filePattern?: string;
      regex?: boolean;
      maxResults?: number;
      includeIgnored?: boolean;
    },
    context: SkillContext = {}
  ) => {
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
    const MAX_SEARCH_FILE_SIZE = 2 * 1024 * 1024;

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

        const safeEnv = buildSafeChildEnv(process.env);
        const rgRes = await backend.spawn('rg', rgArgs, {
          cwd: targetDir,
          env: safeEnv,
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

      // 2. Try `git grep`
      try {
        const gitArgs = ['grep', '-n', '-I', '-i', '--untracked', regex ? '-E' : '-F', '--max-count', String(maxResults), '-e', query, '--', '.'];
        const gitRes = await backend.spawn('git', gitArgs, {
          cwd: targetDir,
          env: buildSafeChildEnv(process.env),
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
};
