import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * Read the shipped default `om.config.json` (preferring `OM_ROOT_DEFAULTS_PATH` or committed `HEAD:om.config.json`
 * outside CI so uncommitted local developer Web UI settings do not false-fail baseline security assertions).
 */
export function readShippedDefaultConfig(packageRootDir = path.resolve('.')) {
  if (process.env.OM_ROOT_DEFAULTS_PATH && fs.existsSync(process.env.OM_ROOT_DEFAULTS_PATH)) {
    return JSON.parse(fs.readFileSync(process.env.OM_ROOT_DEFAULTS_PATH, 'utf8'));
  }
  const diskPath = path.join(packageRootDir, 'om.config.json');
  let raw = fs.readFileSync(diskPath, 'utf8');
  if (!process.env.CI) {
    try {
      const diff = execFileSync('git', ['diff', '--name-only', '--', 'om.config.json'], {
        cwd: packageRootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim();
      if (diff === 'om.config.json') {
        raw = execFileSync('git', ['show', 'HEAD:om.config.json'], {
          cwd: packageRootDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore']
        });
      }
    } catch {
      // non-git archive — use disk file
    }
  }
  return JSON.parse(raw);
}

/**
 * Create an isolated temporary directory in the OS temp folder (never inside the repo tree).
 * Returns `{ dir, cleanup }` with Windows-safe retry deletion.
 */
export function createTempWorkspace(prefix = 'om-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cleanup = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient OS handle release lag after test exit
    }
  };
  return { dir, cleanup };
}

/**
 * Atomically apply process.env overrides for the duration of `fn` and guarantee restoration.
 */
export async function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, val] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (val === undefined || val === null) {
      delete process.env[key];
    } else {
      process.env[key] = String(val);
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, prev] of previous.entries()) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
}

/**
 * Deterministic scripted MockProvider with call recording.
 */
export function createScriptedProvider(steps = [], { name = 'mock', model = 'mock-scripted' } = {}) {
  let idx = 0;
  const calls = [];
  return {
    name,
    model,
    calls,
    async chat(params) {
      calls.push(params);
      const next = steps[Math.min(idx, Math.max(0, steps.length - 1))];
      idx++;
      if (typeof next === 'function') return next(params, idx);
      if (next instanceof Error) throw next;
      return next || { content: 'ok', toolCalls: [], usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
    }
  };
}
