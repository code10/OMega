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
### Latest Live Runs (2026-12-10, `benchmarks/swe-suite.json`)

#### 1. `openrouter/openrouter/free` (`--strict-provider`)
- **Pass@1:** **83.3%** (5 / 6 public + hidden holdout; 6 / 6 public)
- **Avg Steps:** 8.67 | **Avg Latency:** 35,985ms | **Prompt Cache Hit:** **39.6%** | **Total Cost:** **\$0.00**

| Task | Category | Public | Hidden | Steps | Latency | Tokens | Cache Hit | Cost | Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `multi-file-auth-refactor` | multi-file-refactor | ✅ | ❌ | 8 | 35,041ms | 95,907 | 30% | \$0 | hidden_test_failure |
| `lru-cache-eviction-bug` | data-structures | ✅ | ✅ | 10 | 60,278ms | 111,634 | 34% | \$0 | PASS |
| `async-queue-concurrency` | concurrency | ✅ | ✅ | 7 | 20,962ms | 83,924 | 42% | \$0 | PASS |
| `csv-parser-quoted-fields` | parsing | ✅ | ✅ | 10 | 40,909ms | 119,981 | 42% | \$0 | PASS |
| `deep-merge-prototype-pollution` | security | ✅ | ✅ | 7 | 26,147ms | 78,383 | 47% | \$0 | PASS |
| `semver-comparator-prerelease` | multi-file-logic | ✅ | ✅ | 10 | 32,575ms | 113,934 | 44% | \$0 | PASS |

#### 2. `glm/glm-4.5-flash` (auto-failover run)
- **Pass@1:** **66.7%** (4 / 6 — public + hidden holdout tests)
- **Avg Steps:** 7.83 | **Avg Latency:** 80,955ms | **Prompt Cache Hit:** **63.6%** (284,950 / 447,953 prompt tokens)
- **Total Cost:** \$0.06415 (**\$0.0160 / resolved task**)

| Task | Category | Public | Hidden | Steps | Latency | Tokens | Cache Hit | Cost | Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `multi-file-auth-refactor` | multi-file-refactor | ✅ | ✅ | 10 | 55,570ms | 110,917 | 62.9% | \$0.0167 | PASS |
| `lru-cache-eviction-bug` | data-structures | ✅ | ✅ | 10 | 72,306ms | 104,316 | 63.8% | \$0.0161 | PASS |
| `async-queue-concurrency` | concurrency | ✅ | ✅ | 10 | 86,898ms | 99,461 | 63.8% | \$0.0151 | PASS |
| `csv-parser-quoted-fields` | parsing | ❌ | ❌ | 6 | 90,349ms | 52,234 | 47.4% | \$0.0074 | timeout (90s) |
| `deep-merge-prototype-pollution` | security | ✅ | ✅ | 6 | 90,328ms | 49,481 | 75.2% | \$0.0050 | PASS |
| `semver-comparator-prerelease` | multi-file-logic | ❌ | ❌ | 5 | 90,276ms | 38,853 | 70.1% | \$0.0039 | timeout (90s) |

> **Observed live failure modes (fixed):** (1) Both GLM failures hit the old hardcoded 90s timeout before calling `patch_file` (`--timeout` now defaults to 120s and is configurable); (2) OpenAI returned HTTP 429 `"You have no credits remaining"`, now classified as a terminal key error so dead keys quarantine immediately instead of retrying.
<!-- LIVE_SWEBENCH_SCORECARD_END -->

<!-- LOCAL_THROUGHPUT_SCORECARD_START -->
## Local Inference Throughput Scorecard (Native `llama.cpp` / `mistral.rs`)

Reproducible hardware throughput measurements generated directly by `npm run benchmark:local -- --write`:

| Date | Host / Hardware | Model & Backend | Load Time | Turn-1 Cold TTFT | Turn-2 KV-Cache TTFT | KV Speedup | Decode Speed | Batch (2x) Throughput |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| 2026-12-11 | Intel(R) Core(TM) i7-4770 CPU @ 3.40GHz (4C/8T, CPU-only) | `gemma-3-4b-it` (CPU (4 physical cores, SDPA)) | 46.1s | 19888ms | 28390ms (0 cached) | **0.70x** | **1.61 tok/s** | 0.18 tok/s (34256ms) |
| _Pending_ | NVIDIA CUDA GPU (RTX 30/40/50 / A100) | Safetensors (FA2/SDPA + bf16/NF4/NVFP4/FP8) or GGUF | — | — | — | — | — | Run `npm run benchmark:local -- --write` |
| _Pending_ | Apple Silicon (M1–M4) | `mlx-lm` Metal or Metal GGUF | — | — | — | — | — | Run `npm run benchmark:local -- --write` |

> **How to add your hardware row:** Run `npm run benchmark:local -- --write` (or `--model-dir=/path/to/model --write`).
<!-- LOCAL_THROUGHPUT_SCORECARD_END -->
