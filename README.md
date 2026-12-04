<p align="center">
  <img src="src/gateway/public/omega-wordmark.svg" alt="OMEGA" width="420" />
</p>

# OMega

[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.19.0-brightgreen.svg)](https://nodejs.org/)
[![Downloads](https://img.shields.io/npm/dt/omega-harness.svg?label=downloads&color=brightgreen)](https://www.npmjs.com/package/omega-harness)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-218%20passed-success.svg)](tests/)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](README.md)

**OMega** is a lightweight, local-first agent harness you fully control | Runs offline on your hardware or routed across cloud models, with human-in-the-loop approvals, isolated git worktrees, rollback snapshots, and Git-inspectable memory built in.

## Table of Contents

- [Quick Start](#quick-start)
- [Use with Hugging Face](#use-with-hugging-face)
- [Use with Ollama, Zed (ACP), OpenRouter & LM Studio](#use-with-ollama-zed-acp-openrouter--lm-studio)
- [Architecture](#architecture)
- [Core Capabilities](#core-capabilities)
- [Configuration](#configuration)
  - [Smart Routing, Hedging & RPM Spillover](#smart-routing-hedging--rpm-spillover)
  - [Multi-User Gateway Authentication](#multi-user-gateway-authentication)
- [Extending OM](#extending-om)
  - [1. Drop-in JavaScript Tools (`./skills/*.js`)](#1-drop-in-javascript-tools-skillsjs)
  - [2. Markdown Workflows (`./skills/<name>/SKILL.md`)](#2-markdown-workflows-skillsnameskillmd)
  - [3. Programmatic API](#3-programmatic-api)
- [CLI Slash Commands](#cli-slash-commands)
- [Testing](#testing)
- [License](#license)

---

## Quick Start

**Requires:** Node.js `>= 20.19.0`

```bash
npm install
npm run build
```

Or scaffold a new project:

```bash
npx omega-harness init my-agent
cd my-agent
```

Run in any mode (set a cloud provider API key in `.env`, use a local runtime like `local`/`lmstudio`/`vllm`, or explicitly select `provider: 'mock'` for testing):

```bash
npm start                                    # Interactive CLI REPL
node bin/om.js "Summarize system specs"      # One-shot headless run
npm run gateway                              # Web Dashboard at http://127.0.0.1:3000
node bin/om.js daemon                        # Background cron/watch/webhook daemon
node bin/om.js heal "<error>"                # Explicit opt-in self-heal diagnosis & patch
node bin/om.js service install               # Install 24/7 native OS service (systemd/launchd/schtasks)
```

---

## Use with Hugging Face

Run any compatible Hugging Face model directly in OMega locally (`.safetensors` / `.onnx`) or routed through the **Hugging Face Inference Router**:

```bash
# Auto-pull (or reuse an existing local copy) and chat locally
npx omega-harness run hf:google/gemma-4-26B-A4B-it

# Launch the OMega Web UI Gateway pre-loaded with the model
npx omega-harness run hf:google/gemma-4-31B-it --ui

# Single-shot task execution
npx omega-harness run hf:google/gemma-4-26B-A4B-it "Summarize this repository"

# Route via Hugging Face Inference Router (cloud, requires HF_TOKEN)
HF_TOKEN=hf_... npx omega-harness run hf:google/gemma-4-31B-it --cloud

# Pre-download a model into ~/.cache/omega/models without launching
npx omega-harness pull hf:google/gemma-4-26B-A4B-it
```

For gated models (such as Gemma or Llama), accept the model license on Hugging Face and set `HF_TOKEN=hf_...` in your environment or `.env` (OMega also reads `~/.cache/huggingface/token` automatically).

---

## Use with Ollama, Zed (ACP), OpenRouter & LM Studio

OMega is launcher-friendly out of the box—supporting native Ollama `/api/chat`, the Agent Client Protocol (`--acp`), OpenRouter, LM Studio, and any OpenAI-compatible server via CLI flags, env vars, or `~/.omega/config.json`:

### Ollama (Native `/api/chat` + 64k+ Context)
```bash
# Run interactively with any local Ollama model (auto-configures num_ctx)
npx omega-harness --provider ollama --model qwen3:8b

# Custom Ollama host or context window
npx omega-harness --provider ollama --model qwen3:8b --base-url http://127.0.0.1:11434 --context-length 65536

# One-shot JSON output for scripts and launchers
npx omega-harness --provider ollama --model qwen3:8b --json "Summarize this repo"
```

### Zed / JetBrains (Agent Client Protocol — `--acp`)
Run OMega natively inside any ACP-compatible editor over `stdio` (e.g. Zed `settings.json`):
```json
{
  "agent_servers": {
    "OMega": {
      "command": "npx",
      "args": ["-y", "omega-harness@1.2.0", "--acp"]
    }
  }
}
```
*(You can pass `--provider ollama --model qwen3:8b` in `args` or configure your default provider once in `~/.omega/config.json`.)*

### OpenRouter & LM Studio / OpenAI-Compatible
```bash
# OpenRouter (sends HTTP-Referer & X-Title headers automatically)
OPENROUTER_API_KEY=sk-or-... npx omega-harness --provider openrouter --model anthropic/claude-3.5-sonnet

# LM Studio (keyless localhost)
npx omega-harness --provider lmstudio --model local-model

# Any OpenAI-compatible endpoint
npx omega-harness --provider openai-compatible --base-url http://127.0.0.1:8080/v1 --model my-model
```

---

## Architecture

![OMega System Architecture](docs/om.architecture.png)

---

## Core Capabilities

- **Shared `HarnessRuntime`, `EmbeddingService` & `FastPathRouter`**: `HarnessRuntime` (`src/runtime.ts`) shares heavy services (`OMMemory`, `ModelRouter`, `OMSystemOne`, `SkillRegistry`, `MCPManager`, `OMAuditLedger`, `WorktreePool`, `TriggerScheduler`, `FastPathRouter`, and `RunEventBus`) across lightweight `OMAgent` sessions and workers with zero cold-start duplication. `EmbeddingService` (`src/embeddingService.ts`) provides a shared LRU cache, in-flight deduplication, and batched `embedMany()` consumed by vector search, System 1, and opt-in zero-token deterministic `FastPathRouter` routes (`src/agent/fastPath.ts`).
- **Multi-Model Routing, Hedging & Local System 1**: `ModelRouter` (`src/providers/router.ts`, split into `ProviderHealthTracker`, `CandidateSelector`, and per-session `SessionBudgetLedger`) provides separate time-decayed EWMA TTFT (streaming) vs. total latency (non-streaming) routing (`priority` / `latency` / `round_robin`), proactive `rpmGuard` concurrency & 60s RPM spillover, opt-in cloud speculative hedging, `adaptiveEffort` for fast TTFT, single-probe half-open circuit breakers with exponential backoff, RFC 9110 / `x-ratelimit-reset-*` header parsing, hardened SSE streams (`AbortSignal` + idle-timeout reader cancellation + Gateway `TCP_NODELAY` & keep-alive heartbeats), and automatic failover across Gemini, OpenAI, Anthropic, DeepSeek, Kimi, Qwen, GLM, Hugging Face, local, LM Studio, and vLLM. `OMSystemOne` (`src/systemOne.ts`) provides hardware-adaptive complexity routing, risk gating, tool shortlisting, and self-heal triage.
- **Unified `ToolExecutionPipeline` & Pluggable Approvals**: `ToolExecutionPipeline` (`src/agent/toolPipeline.ts`) centralizes pre-LLM tool shortlisting, side-effect classification (`read_only` / `write_path` / `side_effecting`, serializing non-read-only calls and retrying only idempotent tools), System 1 risk gating, pluggable `ApprovalChannel` confirmation (SSE for Web, TTY for CLI, `PolicyApprovalChannel` for headless daemons), pre-mutation rollback snapshots, and System 1 failure triage.
- **Autonomous Daemons, `TriggerScheduler` & `WorktreePool`**: `OMDaemon` and `AgentManager` share a unified `TriggerScheduler` & concurrency-bounded `RunQueue` (`src/scheduler.ts`) for cron, interval, file-watch, and webhook triggers with deterministic-first checks (0 LLM tokens when passing), centralized `WorktreePool` (`src/worktreePool.ts`) leasing with optional warm worktree recycling, step/token guardrails, persistent run logs, Quick Templates, and 1-click diff/merge/discard in the Gateway UI. Install as a native 24/7 OS service via `om service install`.
- **Unified `ExecutionBackend` Seam**: Swap between `LocalExecutionBackend`, `DockerExecutionBackend`, and `SSHExecutionBackend` (`execution` in `om.config.json`) to route filesystem tools, shell commands, persistent terminals, `OMGitManager`, `WorkspaceSnapshotManager`, and TypeScript LSP/code-intel tools (`src/skills/codeIntel.ts`) uniformly.
- **Coding-Agent Toolset**: Sandboxed `exec_command`, persistent interactive terminals (`terminal_start`, `terminal_write`, `terminal_read`, `terminal_list`, `terminal_close`), file tools (`read_file`, `write_file`, `patch_file`, `move_file`, `delete_file`, `list_dir`, `search_files`), Git tools, TypeScript AST/LSP tools (`file_outline`, `go_to_definition`, `find_references`, `get_diagnostics`, `get_workspace_diagnostics`), web search/fetch, and Streamable HTTP MCP servers.
- **Desktop GUI, Clipboard & Documents**: Native OS controls (`screen_capture`, `list_windows`, approval-gated `desktop_click` / `desktop_type` / `desktop_hotkey`), `clipboard_read` / `clipboard_write`, `notify_user`, pure Node.js `pdf_read`, and Playwright `markdown_to_pdf`.
- **Git-Inspectable Memory & Vector Search**: Markdown memory (`memory/MEMORY.md`, `memory/daily/YYYY-MM-DD.md`), session trajectories (`memory/sessions/`), local JSON vector search, and zero-token memory distillation.
- **Opt-In Self-Healing & Swarms**: Run `om heal "<error>"` explicitly (or opt in via `selfHeal.enabled: true`; `autoCommit` is `false` by default) to diagnose failures, apply minimal patches, verify with `testCommand`, and roll back on failure; `spawn_subagent` and `DetachedSwarmManager` support worktree-isolated and process-detached execution with checkpoints.
- **Security & Multi-User Gateway**: Native OS sandboxing (`bwrap` on Linux, `sandbox-exec` on macOS, and `win-job` on Windows with race-free suspended Job Objects, `CreateRestrictedToken` privilege dropping, and `JOBOBJECT_BASIC_UI_RESTRICTIONS`), HITL approvals, SSRF redirect/IPv6 protection, secret redaction, workspace snapshots/rollback, and `local` / `multiuser` JWT + RBAC (`viewer < operator < admin`) with per-tenant isolation.
- **Async `RunEventBus`, Tamper-Evident Audit Log & Cost Ledger**: A non-blocking `RunEventBus` (`src/eventBus.ts`) streams `llm_call`, `tool_result`, `approval_decision`, and `self_heal` events to `OMAuditLedger` (`src/audit.ts`) off the ReAct critical path—recording into an append-only, SHA-256 hash-chained `audit-ledger.jsonl` with automatic secret redaction, USD cost attribution (`estimateCostUsd`), `verifyChain()` tamper detection, `GET /api/audit` & `GET /api/audit/costs` endpoints, and a live **Audit Ledger & Cost Telemetry** panel in the Web UI Developer tab.
- **Deterministic Replay & Eval Harness**: Export recorded runs to portable `SessionTape` files (`SessionReplay.exportTape`), replay them 100% offline through `ModelRouter` via `ReplayProvider` with zero network calls, and run `OMEvalRunner.compareBaseline()` to catch pass-rate drops, tool-sequence regressions, step bloat, and cost spikes automatically.

---

## Configuration

Copy `.env.example` to `.env` to configure provider keys or local endpoints:

```ini
# auto | local | huggingface | gemini | openai | anthropic | deepseek | kimi | qwen | glm | lmstudio | vllm | mock
OM_PROVIDER=auto
# OM_MODEL=gemini-3.8-flash

HF_TOKEN=...
GEMINI_API_KEY=...
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...
DEEPSEEK_API_KEY=...
LMSTUDIO_BASE_URL=http://127.0.0.1:1234/v1
OM_GATEWAY_PORT=3000
# OM_WORKSPACE_DIR=.
# OM_MEMORY_DIR=./memory
```

Runtime defaults (routing fallback chains, `daemon` triggers, `security` rules, `execution` backend, `systemOne`, `selfHeal`, and `gateway`) live in [`om.config.json`](om.config.json).

### Smart Routing, Hedging & RPM Spillover

Configure latency-aware routing, tail-latency hedging, and proactive rate-limit spillover in `om.config.json`:

```json
{
  "routing": {
    "enabled": true,
    "strategy": "latency",
    "balancePrimary": true,
    "adaptiveEffort": true,
    "hedging": { "enabled": true, "delayMs": 4500 },
    "rpmGuard": { "enabled": true, "softRpmPerModel": 25, "maxInFlightPerModel": 4 }
  }
}
```

### Multi-User Gateway Authentication

Never commit plaintext tokens to `om.config.json` (which is tracked by Git). Use SHA-256 `tokenHash` values and a pinned `jwtSecret` (or `OM_JWT_SECRET` in `.env`):

```json
{
  "gateway": {
    "auth": {
      "mode": "multiuser",
      "jwtSecret": "replace-with-64-hex-char-secret",
      "users": [
        { "id": "alice", "role": "admin", "tokenHash": "<sha256-hex-of-token>" },
        { "id": "bob", "role": "operator", "tokenHash": "<sha256-hex-of-token>" },
        { "id": "carol", "role": "viewer", "tokenHash": "<sha256-hex-of-token>" }
      ]
    }
  }
}
```

---

## Extending OM

### 1. Drop-in JavaScript Tools (`./skills/*.js`)

```javascript
export const skill = {
  name: 'calculate',
  description: 'Evaluate arithmetic expressions',
  parameters: {
    type: 'object',
    properties: { expression: { type: 'string' } },
    required: ['expression']
  },
  execute: async ({ expression }) => {
    const sanitized = expression.replace(/[^0-9+\-*/().]/g, '');
    return { success: true, result: Function(`'use strict'; return (${sanitized})`)() };
  }
};
```

### 2. Markdown Workflows (`./skills/<name>/SKILL.md`)

Add a `SKILL.md` with YAML frontmatter (`name`, `description`, optional `triggers`) and invoke it in chat via `/<name>`.

### 3. Programmatic API

```javascript
import { OM, SessionReplay, OMEvalRunner } from './dist/index.js';

const agent = new OM({ provider: 'mock', maxSteps: 10 });
await agent.init();

agent.on('tool_start', ({ name }) => console.log('Running:', name));
const res = await agent.run('Check memory and write a summary to notes.txt');
console.log(res.content);

// Verify tamper-evident audit chain & inspect USD cost summary
console.log(agent.audit.verifyChain(), agent.audit.getCostSummary());

// Export a portable SessionTape and replay it deterministically offline
const tape = SessionReplay.exportTape(agent.memory, agent.sessionId);
const diff = await SessionReplay.replayTape(tape);
console.log('Replay passed:', diff.passed);

await agent.close();
```

---

## CLI Slash Commands

| Command | Description |
|:---|:---|
| `/help` | Show available commands. |
| `/cloud [model]` / `/local [model]` | Switch between cloud and local inference. |
| `/provider [name] [model]` | Inspect or switch active provider. |
| `/models [provider]` / `/model <name>` | List or switch models. |
| `/skills` / `/memory` / `/journal` | Inspect loaded skills, `MEMORY.md`, or today's log. |
| `/new` / `/clear` | Start a new session or clear screen & context (keeping session). |
| `/undo [runId]` / `/fork <step>` | Rollback `write_file`/`patch_file`/`delete_file`/`move_file` mutations from a run (does not revert shell, terminal, or git changes), or fork the session from a step. |
| `/compare <prompt>` / `/distill` | Compare active vs local model, or distill journals into long-term memory. |
| `/gateway` / `/exit` | Start Web Gateway or exit. |

---

## Testing

```bash
npm test                                     # Build + unit & integration suite
npm run check:types                          # Strict TypeScript check (internal + public)
npm run lint                                 # Zero-warning oxlint check across src/
npm run test:e2e                             # Playwright UI E2E tests
npm run benchmark                            # Autonomous evaluation & benchmark suite
npm run benchmark:eval                       # Coding-task scorecard runner (--live for real APIs)
npm run benchmark:swebench                   # Live-only SWE-bench Lite runner (outputs predictions.jsonl)
```

All 218 unit & integration tests pass using Node's built-in `node:test` runner across Linux, macOS, and Windows CI (`.github/workflows/ci.yml`), covering core agent loops, routing resilience & hedging, security hardening, Windows/OS sandboxing, audit chain integrity, deterministic replay evals, and monorepo/LLM-failover battle tests (Playwright is used for `test:e2e`). See [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for the benchmark scorecard.

---

## License

[MIT](LICENSE)
