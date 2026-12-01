# OMega Benchmark Scorecard

Reproducible coding-task evaluation results generated directly by `npm run benchmark:eval` (`scripts/run-benchmark.js` against `benchmarks/swe-suite.json`).

## SWE-Style Coding Benchmark (Deterministic Harness)

- **Target:** `local/deterministic-harness`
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
