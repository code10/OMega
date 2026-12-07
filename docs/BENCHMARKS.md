# OMega Benchmark Scorecard

Reproducible coding-task evaluation results generated directly by `npm run benchmark:eval` (`scripts/run-benchmark.js` against `benchmarks/swe-suite.json`).

## Deterministic Harness Overhead Check (Non-LLM)

> **Note:** Without `--live`, `scripts/run-benchmark.js` uses a deterministic `eval-mock` provider to verify harness wiring, tool execution, and git-worktree isolation at zero API cost. It measures harness overhead, **not** real model capability.

- **Target:** `eval-mock/deterministic-harness`
- **Pass Rate:** **100%** (6 / 6)
- **Avg Steps:** 2
- **Avg Latency:** 862ms
- **Avg Tokens / Task:** 450
- **Total Cost:** \$0

| Task | Category | Public Tests | Hidden Tests | Steps | Latency | Tokens | Cost | Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `multi-file-auth-refactor` | multi-file-refactor | ✅ | ✅ | 2 | 961ms | 450 | \$0 | PASS |
| `lru-cache-eviction-bug` | data-structures | ✅ | ✅ | 2 | 801ms | 450 | \$0 | PASS |
| `async-queue-concurrency` | concurrency | ✅ | ✅ | 2 | 995ms | 450 | \$0 | PASS |
| `csv-parser-quoted-fields` | parsing | ✅ | ✅ | 2 | 784ms | 450 | \$0 | PASS |
| `deep-merge-prototype-pollution` | security | ✅ | ✅ | 2 | 799ms | 450 | \$0 | PASS |
| `semver-comparator-prerelease` | multi-file-logic | ✅ | ✅ | 2 | 834ms | 450 | \$0 | PASS |

## How to Reproduce

```bash
# Deterministic offline harness scorecard (zero API cost)
npm run benchmark:eval

# Full autonomous evaluation & regression test suite
npm run benchmark

# Live provider scorecard against configured API keys / local models
node scripts/run-benchmark.js --live
```

Regression gates (`OMEvalRunner.compareBaseline()` against `benchmarks/baseline.json`) automatically flag pass-rate drops, tool-sequence regressions, step bloat, and cost spikes in CI (`.github/workflows/benchmark.yml`).

## SWE-bench Lite Live Evaluation (Real Public Benchmark)

To measure real model + harness performance on a standard public benchmark, use the live-only SWE-bench Lite runner (`scripts/run-swebench.js`) against the pinned 10-task subset (`benchmarks/swebench-lite-subset.json`) and grade the resulting `predictions.jsonl` with the official SWE-bench Docker harness:

```bash
# 1. Verify subset manifest & provider config (no API spend)
node scripts/run-swebench.js --dry-run --provider=gemini --model=gemini-3.5-flash

# 2. Generate live predictions + latency/cache/cost telemetry (cloud API or $0 local Ollama)
npm run benchmark:swebench -- --provider=gemini --model=gemini-3.5-flash --dataset=swebench_lite.jsonl --write-scorecard
# Or $0 local model (no API key required):
npm run benchmark:swebench -- --provider=ollama --model=qwen3:8b --dataset=swebench_lite.jsonl --limit=3 --write-scorecard

# 3. Grade with the official SWE-bench Docker evaluator
python -m swebench.harness.run_evaluation \
  --dataset_name princeton-nlp/SWE-bench_Lite \
  --predictions_path benchmarks/swebench-lite/gemini_gemini-3.5-flash.predictions.jsonl \
  --max_workers 4 \
  --run_id omega-gemini-3.5-flash

# 4. Merge official Pass@1 report with telemetry and auto-publish Live Scorecard below
node scripts/run-swebench.js \
  --grade-report=omega-gemini-3.5-flash.json \
  --metrics=benchmarks/swebench-lite/gemini_gemini-3.5-flash.metrics.json \
  --write-scorecard
```

<!-- LIVE_SWEBENCH_SCORECARD_START -->
### Latest Live Run — *Pending Live Execution*

Run steps 2–4 above to populate this section automatically with **Pass@1**, **Median Wall-Clock Latency**, **Prompt Cache-Hit %**, and **\$/Resolved Task**.
<!-- LIVE_SWEBENCH_SCORECARD_END -->
