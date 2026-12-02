#!/usr/bin/env node
/**
 * OMega SWE-bench Lite Live Evaluation Runner
 *
 * Runs OMega against a pinned subset of princeton-nlp/SWE-bench_Lite using a
 * real (non-mock) LLM provider and outputs predictions.jsonl compatible with
 * the official `swebench.harness.run_evaluation` Docker grader.
 *
 * Usage:
 *   node scripts/run-swebench.js --provider=gemini --model=gemini-3.5-flash --dataset=swebench_lite.jsonl
 *   node scripts/run-swebench.js --dry-run --provider=openai --model=gpt-4o
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OMAgent } from '../dist/agent.js';
import { loadConfig } from '../dist/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    subset: path.join(ROOT_DIR, 'benchmarks', 'swebench-lite-subset.json'),
    dataset: null,
    provider: null,
    model: null,
    out: null,
    limit: Infinity,
    maxSteps: 25,
    dryRun: false
  };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--subset=')) opts.subset = path.resolve(arg.slice('--subset='.length));
    else if (arg.startsWith('--dataset=')) opts.dataset = path.resolve(arg.slice('--dataset='.length));
    else if (arg.startsWith('--provider=')) opts.provider = arg.slice('--provider='.length);
    else if (arg.startsWith('--model=')) opts.model = arg.slice('--model='.length);
    else if (arg.startsWith('--out=')) opts.out = path.resolve(arg.slice('--out='.length));
    else if (arg.startsWith('--limit=')) opts.limit = Math.max(1, Number(arg.slice('--limit='.length)) || 1);
    else if (arg.startsWith('--max-steps=')) opts.maxSteps = Math.max(1, Number(arg.slice('--max-steps='.length)) || 25);
  }
  return opts;
}

function loadDatasetMap(datasetPath) {
  const map = new Map();
  if (!datasetPath || !fs.existsSync(datasetPath)) return map;
  const raw = fs.readFileSync(datasetPath, 'utf8');
  if (datasetPath.endsWith('.json')) {
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed) ? parsed : (parsed.instances || []);
    for (const item of items) {
      if (item?.instance_id) map.set(item.instance_id, item);
    }
  } else {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const item = JSON.parse(trimmed);
      if (item?.instance_id) map.set(item.instance_id, item);
    }
  }
  return map;
}

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const subset = JSON.parse(fs.readFileSync(opts.subset, 'utf8'));
  const instances = (subset.instances || []).slice(0, opts.limit);
  if (instances.length === 0) {
    console.error('No SWE-bench instances found in subset manifest.');
    process.exit(1);
  }

  const cfg = loadConfig({
    ...(opts.provider ? { provider: opts.provider } : {}),
    ...(opts.model ? { model: opts.model } : {})
  });
  const provider = String(cfg.provider || '').toLowerCase();
  const model = String(cfg.model || 'default');

  if (!provider || provider === 'mock') {
    console.error('Error: SWE-bench runner is live-only and refuses the mock provider. Pass --provider=<real-provider> and --model=<model>.');
    process.exit(1);
  }

  const safeModelSlug = `${provider}_${model}`.replace(/[^a-zA-Z0-9._-]/g, '_');
  const outPath = opts.out || path.join(ROOT_DIR, 'benchmarks', 'swebench-lite', `${safeModelSlug}.predictions.jsonl`);
  const datasetMap = loadDatasetMap(opts.dataset);

  if (opts.dryRun) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      dataset: subset.dataset,
      provider,
      model,
      instances: instances.length,
      outPath,
      loadedProblemStatements: instances.filter((i) => datasetMap.has(i.instance_id) || i.problem_statement).length
    }, null, 2));
    return;
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const predictions = [];
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'omega-swebench-'));

  try {
    for (const inst of instances) {
      const full = datasetMap.get(inst.instance_id) || inst;
      const problemStatement = full.problem_statement;
      if (!problemStatement) {
        console.error(`Missing problem_statement for ${inst.instance_id}. Pass --dataset=<swebench_lite.jsonl>.`);
        process.exit(1);
      }

      const repoDir = path.join(workRoot, inst.instance_id.replace(/[^a-zA-Z0-9._-]/g, '_'));
      const repoUrl = `https://github.com/${inst.repo}.git`;
      console.log(`[swebench] Cloning ${inst.repo} @ ${inst.base_commit.slice(0, 8)} for ${inst.instance_id}...`);
      git(['clone', '--filter=blob:none', repoUrl, repoDir], workRoot);
      git(['checkout', inst.base_commit], repoDir);

      const memDir = path.join(workRoot, `mem_${inst.instance_id.replace(/[^a-zA-Z0-9._-]/g, '_')}`);
      const agent = new OMAgent({
        provider,
        model,
        workspaceDir: repoDir,
        memoryDir: memDir,
        maxSteps: opts.maxSteps,
        selfHeal: { enabled: false },
        security: { requireConfirmationForShell: false, allowAllCommands: true }
      });
      await agent.init();

      try {
        const prompt = [
          `Repository: ${inst.repo}`,
          `Base Commit: ${inst.base_commit}`,
          '',
          'Fix the issue described below directly in the repository files. Do not commit your changes; leave them in the working tree so `git diff` captures your patch.',
          '',
          'Problem Statement:',
          problemStatement
        ].join('\n');

        await agent.run(prompt, { maxSteps: opts.maxSteps });
      } finally {
        await agent.close();
      }

      const patch = git(['diff'], repoDir);
      const record = {
        instance_id: inst.instance_id,
        model_name_or_path: `omega/${provider}/${model}`,
        model_patch: patch
      };
      predictions.push(record);
      fs.writeFileSync(outPath, predictions.map((p) => JSON.stringify(p)).join('\n') + '\n', 'utf8');
      console.log(`[swebench] Captured patch for ${inst.instance_id} (${patch.length} bytes)`);
    }
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }

  console.log(`\nSaved ${predictions.length} predictions to ${outPath}`);
  console.log('Grade with the official SWE-bench harness:');
  console.log(`  python -m swebench.harness.run_evaluation --dataset_name princeton-nlp/SWE-bench_Lite --predictions_path "${outPath}" --max_workers 4 --run_id "${safeModelSlug}"`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
