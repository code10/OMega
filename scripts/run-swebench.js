#!/usr/bin/env node
/**
 * OMega SWE-bench Lite / Verified Live Evaluation Runner & Scorecard Publisher
 *
 * Runs OMega against a pinned subset of princeton-nlp/SWE-bench_Lite using a
 * real (non-mock) LLM provider, records wall-clock latency, token & prompt-cache
 * hit telemetry, and estimated cost, outputs predictions.jsonl compatible with
 * the official `swebench.harness.run_evaluation` Docker grader, and can publish
 * the resulting Live Scorecard directly into docs/BENCHMARKS.md.
 *
 * Usage:
 *   node scripts/run-swebench.js --provider=gemini --model=gemini-3.5-flash --dataset=swebench_lite.jsonl
 *   node scripts/run-swebench.js --provider=ollama --model=qwen3:8b --dataset=swebench_lite.jsonl --limit=3 --write-scorecard
 *   node scripts/run-swebench.js --grade-report=eval_report.json --metrics=benchmarks/swebench-lite/gemini_gemini-3.5-flash.metrics.json --write-scorecard
 *   node scripts/run-swebench.js --dry-run --provider=openai --model=gpt-5-mini
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OMAgent } from '../dist/agent.js';
import { loadConfig } from '../dist/config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const SCORECARD_START = '<!-- LIVE_SWEBENCH_SCORECARD_START -->';
const SCORECARD_END = '<!-- LIVE_SWEBENCH_SCORECARD_END -->';

function parseArgs(argv) {
  const opts = {
    subset: path.join(ROOT_DIR, 'benchmarks', 'swebench-lite-subset.json'),
    dataset: null,
    provider: null,
    model: null,
    out: null,
    metricsPath: null,
    gradeReport: null,
    scorecardDoc: path.join(ROOT_DIR, 'docs', 'BENCHMARKS.md'),
    writeScorecard: false,
    limit: Infinity,
    maxSteps: 25,
    dryRun: false
  };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--write-scorecard') opts.writeScorecard = true;
    else if (arg.startsWith('--subset=')) opts.subset = path.resolve(arg.slice('--subset='.length));
    else if (arg.startsWith('--dataset=')) opts.dataset = path.resolve(arg.slice('--dataset='.length));
    else if (arg.startsWith('--provider=')) opts.provider = arg.slice('--provider='.length);
    else if (arg.startsWith('--model=')) opts.model = arg.slice('--model='.length);
    else if (arg.startsWith('--out=')) opts.out = path.resolve(arg.slice('--out='.length));
    else if (arg.startsWith('--metrics=')) opts.metricsPath = path.resolve(arg.slice('--metrics='.length));
    else if (arg.startsWith('--grade-report=')) opts.gradeReport = path.resolve(arg.slice('--grade-report='.length));
    else if (arg.startsWith('--scorecard-doc=')) opts.scorecardDoc = path.resolve(arg.slice('--scorecard-doc='.length));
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

export function computeMedian(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Compute Pass@1, median latency, prompt cache-hit %, and $/resolved task from
 * per-instance run telemetry + an optional official SWE-bench Docker grader JSON report.
 */
export function computeScorecardMetrics(metricsPayload, gradeReport = null) {
  const runs = Array.isArray(metricsPayload?.runs) ? metricsPayload.runs : [];
  const totalTasks = runs.length;
  const resolvedSet = new Set(
    Array.isArray(gradeReport?.resolved_ids)
      ? gradeReport.resolved_ids
      : Array.isArray(gradeReport?.resolved)
        ? gradeReport.resolved
        : []
  );
  const graded = Boolean(gradeReport && (Array.isArray(gradeReport.resolved_ids) || Array.isArray(gradeReport.resolved)));

  let nonEmptyPatches = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalCachedTokens = 0;
  let totalCostUsd = 0;
  const latencies = [];

  const enrichedRuns = runs.map((r) => {
    const patchBytes = Number(r.patchBytes || 0);
    if (patchBytes > 0) nonEmptyPatches++;
    const pTok = Number(r.promptTokens || 0);
    const cTok = Number(r.completionTokens || 0);
    const cachedTok = Number(r.cachedTokens || 0);
    const cost = Number(r.estimatedCostUsd || 0);
    const dur = Number(r.durationMs || 0);
    totalPromptTokens += pTok;
    totalCompletionTokens += cTok;
    totalCachedTokens += cachedTok;
    totalCostUsd += cost;
    latencies.push(dur);
    const resolved = graded ? resolvedSet.has(r.instance_id) : null;
    return {
      ...r,
      resolved,
      cacheHitPct: pTok > 0 ? Number(((cachedTok / pTok) * 100).toFixed(1)) : 0
    };
  });

  const resolvedCount = graded ? enrichedRuns.filter((r) => r.resolved).length : null;
  const passAt1Pct = graded && totalTasks > 0
    ? Number(((resolvedCount / totalTasks) * 100).toFixed(1))
    : null;
  const medianLatencyMs = computeMedian(latencies);
  const cacheHitPct = totalPromptTokens > 0
    ? Number(((totalCachedTokens / totalPromptTokens) * 100).toFixed(1))
    : 0;
  const costPerTaskUsd = totalTasks > 0 ? Number((totalCostUsd / totalTasks).toFixed(4)) : 0;
  const costPerResolvedTaskUsd = graded && resolvedCount && resolvedCount > 0
    ? Number((totalCostUsd / resolvedCount).toFixed(4))
    : null;

  return {
    dataset: metricsPayload?.dataset || 'princeton-nlp/SWE-bench_Lite',
    provider: metricsPayload?.provider || 'unknown',
    model: metricsPayload?.model || 'unknown',
    generatedAt: metricsPayload?.generatedAt || new Date().toISOString(),
    graded,
    totalTasks,
    nonEmptyPatches,
    resolvedCount,
    passAt1Pct,
    medianLatencyMs,
    totalPromptTokens,
    totalCompletionTokens,
    totalCachedTokens,
    cacheHitPct,
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    costPerTaskUsd,
    costPerResolvedTaskUsd,
    runs: enrichedRuns
  };
}

/**
 * Render a GitHub-flavored Markdown Live Scorecard block for docs/BENCHMARKS.md.
 */
export function renderLiveScorecardMarkdown(summary) {
  const passCell = summary.graded
    ? `**${summary.passAt1Pct}%** (${summary.resolvedCount} / ${summary.totalTasks})`
    : `Pending Docker grading (${summary.nonEmptyPatches} / ${summary.totalTasks} patches generated)`;
  const costPerResolved = summary.costPerResolvedTaskUsd !== null
    ? `\\$${summary.costPerResolvedTaskUsd.toFixed(4)}`
    : summary.graded
      ? 'N/A (0 resolved)'
      : 'Pending grading';
  const medianSec = `${(summary.medianLatencyMs / 1000).toFixed(2)}s`;

  const lines = [
    SCORECARD_START,
    `### Latest Live Run — \`${summary.provider}/${summary.model}\``,
    '',
    `- **Dataset:** \`${summary.dataset}\` (${summary.totalTasks} tasks)`,
    `- **Pass@1:** ${passCell}`,
    `- **Median Wall-Clock Latency:** ${medianSec} (${summary.medianLatencyMs}ms)`,
    `- **Prompt Cache-Hit Rate:** **${summary.cacheHitPct}%** (${summary.totalCachedTokens.toLocaleString()} / ${summary.totalPromptTokens.toLocaleString()} prompt tokens)`,
    `- **Total Cost:** \\$${summary.totalCostUsd.toFixed(4)} (\\$${summary.costPerTaskUsd.toFixed(4)}/task · **${costPerResolved}/resolved task**)`,
    `- **Generated At:** ${summary.generatedAt}`,
    '',
    '| Instance | Patch | Steps | Latency | Prompt / Cached Tokens | Cache Hit % | Cost | Verdict |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |'
  ];

  for (const r of summary.runs) {
    const verdict = r.resolved === true ? 'PASS' : r.resolved === false ? 'FAIL' : (r.patchBytes > 0 ? 'PATCHED' : 'EMPTY');
    lines.push(
      `| \`${r.instance_id}\` | ${r.patchBytes}B | ${r.steps ?? 0} | ${(Number(r.durationMs || 0) / 1000).toFixed(1)}s | ${Number(r.promptTokens || 0).toLocaleString()} / ${Number(r.cachedTokens || 0).toLocaleString()} | ${r.cacheHitPct}% | \\$${Number(r.estimatedCostUsd || 0).toFixed(4)} | ${verdict} |`
    );
  }
  lines.push(SCORECARD_END);
  return lines.join('\n');
}

/**
 * Idempotently insert or replace the Live Scorecard block in docs/BENCHMARKS.md.
 */
export function upsertBenchmarkScorecard(docPath, markdownBlock) {
  const existing = fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : '# OMega Benchmark Scorecard\n';
  const startIdx = existing.indexOf(SCORECARD_START);
  const endIdx = existing.indexOf(SCORECARD_END);
  let updated;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    updated = existing.slice(0, startIdx) + markdownBlock + existing.slice(endIdx + SCORECARD_END.length);
  } else {
    updated = `${existing.trimEnd()}\n\n${markdownBlock}\n`;
  }
  fs.writeFileSync(docPath, updated, 'utf8');
  return updated;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  // Mode A: Merge an existing .metrics.json with an official SWE-bench Docker grade report and publish to docs/BENCHMARKS.md
  if (opts.gradeReport && opts.metricsPath) {
    if (!fs.existsSync(opts.metricsPath)) {
      console.error(`Metrics file not found: ${opts.metricsPath}`);
      process.exit(1);
    }
    if (!fs.existsSync(opts.gradeReport)) {
      console.error(`Grade report not found: ${opts.gradeReport}`);
      process.exit(1);
    }
    const metricsPayload = JSON.parse(fs.readFileSync(opts.metricsPath, 'utf8'));
    const gradeReport = JSON.parse(fs.readFileSync(opts.gradeReport, 'utf8'));
    const summary = computeScorecardMetrics(metricsPayload, gradeReport);
    const md = renderLiveScorecardMarkdown(summary);
    if (opts.writeScorecard) {
      upsertBenchmarkScorecard(opts.scorecardDoc, md);
      console.log(`[swebench] Updated live scorecard in ${opts.scorecardDoc}`);
    } else {
      console.log(md);
    }
    return;
  }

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
  const metricsOutPath = opts.metricsPath || outPath.replace(/\.predictions\.jsonl$/, '.metrics.json');
  const datasetMap = loadDatasetMap(opts.dataset);

  if (opts.dryRun) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      dataset: subset.dataset,
      provider,
      model,
      instances: instances.length,
      outPath,
      metricsOutPath,
      loadedProblemStatements: instances.filter((i) => datasetMap.has(i.instance_id) || i.problem_statement).length
    }, null, 2));
    return;
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const predictions = [];
  const runTelemetry = [];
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

      const t0 = Date.now();
      let runRes = null;
      let cachedTokens = 0;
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

        runRes = await agent.run(prompt, { maxSteps: opts.maxSteps });
        cachedTokens = Number(runRes?.usage?.cachedTokens || runRes?.usage?.cached_tokens || 0);
      } finally {
        await agent.close();
      }

      const durationMs = Date.now() - t0;
      const patch = git(['diff'], repoDir);
      const record = {
        instance_id: inst.instance_id,
        model_name_or_path: `omega/${provider}/${model}`,
        model_patch: patch
      };
      predictions.push(record);
      runTelemetry.push({
        instance_id: inst.instance_id,
        durationMs,
        steps: runRes?.totalSteps ?? runRes?.steps?.length ?? 0,
        promptTokens: Number(runRes?.usage?.promptTokens || 0),
        completionTokens: Number(runRes?.usage?.completionTokens || 0),
        totalTokens: Number(runRes?.usage?.totalTokens || 0),
        cachedTokens,
        estimatedCostUsd: Number(agent.router?.stats?.estimatedCostUsd || 0),
        patchBytes: Buffer.byteLength(patch, 'utf8')
      });

      fs.writeFileSync(outPath, predictions.map((p) => JSON.stringify(p)).join('\n') + '\n', 'utf8');
      const metricsPayload = {
        dataset: subset.dataset,
        provider,
        model,
        generatedAt: new Date().toISOString(),
        runs: runTelemetry
      };
      fs.writeFileSync(metricsOutPath, JSON.stringify(metricsPayload, null, 2), 'utf8');
      console.log(`[swebench] Captured patch for ${inst.instance_id} (${patch.length} bytes, ${(durationMs / 1000).toFixed(1)}s)`);
    }
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }

  const finalMetrics = JSON.parse(fs.readFileSync(metricsOutPath, 'utf8'));
  const summary = computeScorecardMetrics(finalMetrics);
  if (opts.writeScorecard) {
    upsertBenchmarkScorecard(opts.scorecardDoc, renderLiveScorecardMarkdown(summary));
    console.log(`[swebench] Published live telemetry scorecard to ${opts.scorecardDoc}`);
  }

  console.log(`\nSaved ${predictions.length} predictions to ${outPath}`);
  console.log(`Saved telemetry metrics to ${metricsOutPath}`);
  console.log('1) Grade with the official SWE-bench Docker harness:');
  console.log(`   python -m swebench.harness.run_evaluation --dataset_name princeton-nlp/SWE-bench_Lite --predictions_path "${outPath}" --max_workers 4 --run_id "${safeModelSlug}"`);
  console.log('2) Merge Pass@1 verdict + publish full scorecard to docs/BENCHMARKS.md:');
  console.log(`   node scripts/run-swebench.js --grade-report="<eval_report.json>" --metrics="${metricsOutPath}" --write-scorecard`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
