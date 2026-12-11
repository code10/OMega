#!/usr/bin/env node
/**
 * Cross-platform hermetic test runner wrapper (inspired by Hermes's run_tests.sh,
 * implemented natively in Node.js for Windows, macOS, and Linux).
 *
 * Guarantees deterministic, credential-free test execution:
 * - Scrubs live provider API keys, tokens, and OM_* overrides from the child env
 * - Redirects OM_CONFIG_PATH & OMEGA_KEY_VAULT_PATH to a sterile ephemeral temp dir
 * - Locks TZ=UTC, LANG=C.UTF-8, and OMEGA_SKIP_ONBOARDING=1
 * - Supports `--coverage` with native Node 22 coverage gates
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const rawArgs = process.argv.slice(2);
const enableCoverage = rawArgs.includes('--coverage');
const forwardedArgs = rawArgs.filter((a) => a !== '--coverage');

// Allow explicit test files (`node scripts/run-tests.mjs tests/foo.test.js`), defaulting to all unit/integration tests.
// Expand `tests/*.test.js` explicitly so Node 20 (which does not auto-expand globs in `node --test`) works identically to Node 22+.
const hasExplicitTestFiles = forwardedArgs.some((a) => !a.startsWith('-'));
const testTargets = hasExplicitTestFiles
  ? []
  : fs
      .readdirSync(path.resolve('tests'))
      .filter((f) => f.endsWith('.test.js'))
      .sort()
      .map((f) => path.join('tests', f));

const sterileHome = fs.mkdtempSync(path.join(os.tmpdir(), 'om-hermetic-test-'));

const SCRUB_EXACT = new Set([
  'HF_TOKEN',
  'HUGGINGFACE_API_KEY',
  'OM_PROVIDER',
  'OM_MODEL',
  'OM_BASE_URL',
  'OM_API_KEY',
  'OM_GATEWAY_TOKEN',
  'OM_CONFIG_PATH',
  'OM_WORKSPACE_DIR',
  'OM_MEMORY_DIR',
  'OM_CONTEXT_LENGTH',
  'OM_OUTPUT_STYLE',
  'OM_LLM_COMPACTION',
  'OMEGA_VAULT_PASSPHRASE',
  'OMEGA_KEY_VAULT_PATH'
]);

const SCRUB_PATTERNS = [
  /_API_KEY$/i,
  /^(OPENAI|ANTHROPIC|GEMINI|GOOGLE|OPENROUTER|GROQ|CEREBRAS|DEEPSEEK|MISTRAL|SAMBANOVA|GITHUB_MODELS|MOONSHOT|KIMI|QWEN|DASHSCOPE|GLM|ZHIPU)_/i
];

const cleanEnv = {};
for (const [k, v] of Object.entries(process.env)) {
  if (v === undefined) continue;
  if (SCRUB_EXACT.has(k)) continue;
  if (SCRUB_PATTERNS.some((re) => re.test(k))) continue;
  cleanEnv[k] = v;
}

cleanEnv.TZ = 'UTC';
cleanEnv.LANG = 'C.UTF-8';
cleanEnv.OMEGA_SKIP_ONBOARDING = '1';
cleanEnv.OM_PROVIDER = 'mock';
cleanEnv.OM_MODEL = 'mock-turbo';
cleanEnv.OM_CONFIG_PATH = path.join(sterileHome, 'config.json');
cleanEnv.OMEGA_KEY_VAULT_PATH = path.join(sterileHome, 'keys.enc.json');

const nodeArgs = ['--test'];
if (enableCoverage) {
  nodeArgs.push(
    '--experimental-test-coverage',
    '--test-coverage-exclude=tests/**',
    '--test-coverage-exclude=scripts/**',
    '--test-coverage-lines=73',
    '--test-coverage-branches=63',
    '--test-coverage-functions=76'
  );
}
nodeArgs.push(...forwardedArgs, ...testTargets);

let exitCode = 1;
try {
  const res = spawnSync(process.execPath, nodeArgs, {
    stdio: 'inherit',
    env: cleanEnv
  });
  exitCode = res.status ?? (res.signal ? 1 : 0);
} finally {
  try {
    fs.rmSync(sterileHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // ignore transient OS cleanup delay
  }
}

process.exit(exitCode);
