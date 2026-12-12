import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PACKAGE_ROOT_DIR } from '../../config.js';
import type { SkillContext } from '../../types.js';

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

function isWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function expandHomePrefix(filePath: string): string {
  const trimmed = String(filePath || '');
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveSafePath(filePath: string, baseDir = process.cwd(), context: SkillContext = {}): string {
  const security = context?.config?.security || {};
  const workspaceRoot = resolveRealOrAbs(baseDir || process.cwd());
  const expanded = expandHomePrefix(filePath);
  const rawTarget = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(workspaceRoot, expanded);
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

export function parseLineAnchor(anchor: string): { line: number; hash: string } | null {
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

export function assertWritablePath(resolvedTarget: string, context: SkillContext = {}): void {
  const security = context?.config?.security || {};
  if (security.allowSelfModification === true) {
    return;
  }

  const normalizedTarget = resolveRealOrAbs(resolvedTarget);
  const baseName = path.basename(normalizedTarget).toLowerCase();
  if (baseName === '.env' || baseName.startsWith('.env.')) {
    throw new Error(`Security violation: '${baseName}' is write-protected against self-modification.`);
  }

  // Always protect .git metadata inside the active workspace so file tools cannot tamper with hooks/config.
  const workspaceRoot = context?.config?.workspaceDir ? resolveRealOrAbs(context.config.workspaceDir) : null;
  if (workspaceRoot && isWithinRoot(normalizedTarget, path.join(workspaceRoot, '.git'))) {
    throw new Error(`Security violation: Writing inside '${path.relative(workspaceRoot, normalizedTarget)}' is blocked to prevent self-modification.`);
  }

  // Protect OMega's own install root (and an explicit config.rootDir if provided) without
  // ever falling back to workspaceDir/process.cwd(), so editing `src/` or `package.json`
  // inside an external user repository is never falsely blocked.
  const harnessRoots = new Set<string>([resolveRealOrAbs(PACKAGE_ROOT_DIR)]);
  if (context?.config?.rootDir) {
    harnessRoots.add(resolveRealOrAbs(context.config.rootDir));
  }

  for (const harnessRoot of harnessRoots) {
    const protectedFiles = ['om.config.json', 'package.json', 'package-lock.json']
      .map((f) => path.join(harnessRoot, f));
    if (protectedFiles.some((pf) => pf.toLowerCase() === normalizedTarget.toLowerCase())) {
      throw new Error(`Security violation: '${baseName}' is write-protected against self-modification.`);
    }

    const protectedDirs = ['src', '.git'].map((d) => path.join(harnessRoot, d));
    if (protectedDirs.some((pd) => isWithinRoot(normalizedTarget, pd))) {
      throw new Error(`Security violation: Writing inside '${path.relative(harnessRoot, normalizedTarget)}' is blocked to prevent self-modification.`);
    }
  }

  const skillsBaseRoot = context?.config?.rootDir
    ? resolveRealOrAbs(context.config.rootDir)
    : resolveRealOrAbs(PACKAGE_ROOT_DIR);
  const skillsDir = resolveRealOrAbs(context?.config?.skillsDir || path.join(skillsBaseRoot, 'skills'));
  if (isWithinRoot(normalizedTarget, skillsDir) && isExecutableSkillFilename(baseName)) {
    throw new Error(`Security violation: Writing executable skill '${baseName}' inside skillsDir is blocked to prevent self-modification.`);
  }
}

/**
 * When `patch_file` fails to find `targetText`, locate the closest matching lines
 * by token overlap and return a compact 5-line window with fresh `line:hash|`
 * anchors so the model can self-correct in 1 turn without a full re-read.
 */
export function findClosestLinesHint(normContent: string, normTarget: string): string | null {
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
