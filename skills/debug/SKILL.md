---
name: debug
description: Fast, disciplined root-cause debugging and surgical fix workflow. Use when debugging errors, failing tests, bugs, or performance bottlenecks. Use when the user asks "debug".
triggers: [user, model]
---

Fix bugs with discipline: **reproduce first, isolate root cause, apply a surgical fix, verify**. Correctness first, speed second, style last.

## Step 1 — Reproduce & Baseline
1. Run the failing test, build, or command with `exec_command`, or inspect static errors with `get_diagnostics`.
2. Record the exact error message, stack trace, and failing file/line. Never guess before seeing the failure.

## Step 2 — Isolate Root Cause
1. Use `search_files` and `read_file` to inspect only the failing code path and its boundaries (inputs, nulls/undefined, types, async races, swallowed errors, security flaws).
2. Classify findings if auditing: **Critical** (broken/insecure) → **High** (leaky/O(N²) bottleneck) → **Medium** (dead code/clarity).
3. Pause to ask the user **only** if the fix changes a public interface or the intended behavior is ambiguous; otherwise fix directly.

## Step 3 — Surgical Fix
1. Apply the smallest possible edit via `patch_file` — never rewrite unrelated code or reformat for taste.
2. Fix **Critical** issues first, one logical change at a time.
3. Optimize only measured or obvious algorithmic hotspots (better data structure → eliminate redundant work → batch I/O → concurrency). Never claim "optimized" without benchmark numbers or complexity proof.

## Step 4 — Verify & Report
1. Re-run the exact failing command/test (`exec_command` / `get_diagnostics`) to prove the fix works and nothing regressed.
2. Reply concisely:
   - **Root Cause**: 1-line explanation of why it failed.
   - **Fix**: Exact file(s) and surgical change made.
   - **Verification**: Command run and pass result.
