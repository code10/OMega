<p align="center">
  <img src="src/gateway/public/omega-wordmark.svg" alt="OMEGA" width="420" />
</p>

# OMega

[![npm version](https://img.shields.io/npm/v/omega-harness.svg)](https://www.npmjs.com/package/omega-harness)
[![Downloads](https://img.shields.io/npm/dt/omega-harness.svg?label=downloads&color=brightgreen)](https://www.npmjs.com/package/omega-harness)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.19.0-brightgreen.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-254%20passed-success.svg)](tests/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](README.md)

**OMega** is a lightweight, local-first AI agent harness you fully control — run offline on your own hardware or route across cloud models, with OS sandboxing, human-in-the-loop approvals, git worktrees, rollback snapshots, and Git-inspectable memory built in.

## Table of Contents

- [Quick Start](#quick-start)
- [Integrations (Ollama, Zed / ACP, OpenRouter, Hugging Face)](#integrations-ollama-zed--acp-openrouter-hugging-face)
- [Architecture](#architecture)
- [Core Capabilities](#core-capabilities)
- [Configuration](#configuration)
- [Extending OMega](#extending-omega)
- [CLI Slash Commands](#cli-slash-commands)
- [Testing](#testing)
- [License](#license)

---

## Quick Start

**Requires:** Node.js `>= 20.19.0`

```bash
# Run immediately with zero setup
npx omega-harness --provider ollama --model qwen3:8b

# Or install globally (`omega` / `om`)
npm install -g omega-harness
om                                      # Interactive CLI REPL
om "Summarize this repository"          # One-shot task (--json for structured output)
om gateway                              # Web Dashboard at http://127.0.0.1:3000
om --acp                                # ACP stdio server (Zed, JetBrains)
```

Or scaffold a standalone project:

```bash
npx omega-harness init my-agent && cd my-agent
```

---

## Integrations (Ollama, Zed / ACP, OpenRouter, Hugging Face)

### Ollama (Native `/api/chat` + 64k+ Context)
```bash
npx omega-harness --provider ollama --model qwen3:8b
npx omega-harness --provider ollama --model qwen3:8b --base-url http://127.0.0.1:11434 --context-length 65536
```

### Zed / JetBrains (Agent Client Protocol — `--acp`)
Add OMega to your editor's ACP config (e.g. Zed `settings.json`):
```json
{
  "agent_servers": {
    "OMega": {
      "command": "npx",
      "args": ["-y", "omega-harness@1.2.1", "--acp"]
    }
  }
}
```

### OpenRouter, LM Studio & OpenAI-Compatible
```bash
# OpenRouter (sends HTTP-Referer & X-Title headers automatically)
OPENROUTER_API_KEY=sk-or-... npx omega-harness --provider openrouter --model openrouter/free

# LM Studio (keyless localhost)
npx omega-harness --provider lmstudio --model local-model

# Any OpenAI-compatible server
npx omega-harness --provider openai-compatible --base-url http://127.0.0.1:8080/v1 --model my-model
```

### Hugging Face (Zero-Port Local & Cloud Router)
```bash
npx omega-harness run hf:google/gemma-4-26B-A4B-it          # Pull & run locally (zero-port)
npx omega-harness run hf:google/gemma-4-31B-it --ui         # Launch Web UI Gateway
HF_TOKEN=hf_... npx omega-harness run hf:google/gemma-4-31B-it --cloud
```

---

## Architecture

![OMega System Architecture](docs/om.architecture.png)

---

## Core Capabilities

| Area | What's Built In |
| :--- | :--- |
| **Multi-Model & Phase Routing** | Native **Ollama (`/api/chat`)**, **OpenAI (Chat + Responses API with `prompt_cache_key` & `previous_response_id`)**, **Anthropic (Prompt Caching)**, **Gemini (Auto Context Caching)**, **OpenRouter**, **Hugging Face**, **DeepSeek**, **Kimi**, **Qwen**, **GLM**, **LM Studio**, **vLLM**, and zero-port local models — with **phase-based routing** (`explore \| plan \| edit \| verify`), TTFT hedging, circuit breakers, and RPM spillover. |
| **Speed & Token Efficiency** | **Mid-stream speculative `read_only` execution**, **parallel disjoint-path writes** with **batched end-of-turn diagnostics**, **immutable sorted tool prefixes** + deferred `search_tools`/`load_tool`, **lossless stale-read eviction**, **per-tool output offloading** (`offload_cache`), and zero-token `FastPathRouter`. |
| **Coding, Editing & Indexing** | **Hashline anchored editing** (`read_file` / `patch_file`), `.gitignore`-aware `rg` search, **disk-persisted incremental repo-map** (`.omega/index.json`), **hybrid BM25 + local embedding `search_code`**, multi-language LSP (`go_to_definition`, `find_references`, `get_diagnostics`), persistent terminals, Git + worktrees, **CDP vision-annotated browser**, and PDF/Doc tools. |
| **IDE, TUI & Ecosystem Ready** | Zero-dependency raw-mode **interactive `/diff` hunk reviewer** (`[a]`/`[r]`/`[j/k]`), live braille tool-tree spinner (`⚡spec`, `∥N`), context-gauge HUD, Tab `@file`/`@diff` autocomplete, `<50ms` lazy CLI & standalone binary builds (`npm run build:binary`), **ACP v1 (`--acp`)**, **MCP `2025-03-26`** (`roots`, `sampling`, `elicitation`, OAuth 2.1), and auto-discovery of `AGENTS.md`, `CLAUDE.md`, `.cursor/rules/*`, and `.omega/rules/*`. |
| **Safety, Hooks & Sandboxing** | Native OS sandboxes (`bwrap` on Linux, `sandbox-exec` on macOS, Job Objects + restricted tokens on Windows), declarative **`lifecycleHooks`** (`PreToolUse`/`PostToolUse`/`OnEdit`), pluggable HITL approvals, secret redaction, SSRF protection, and pre-mutation rollback snapshots (`/undo`). |
| **Swarms, Review & Observability** | Shared `HarnessRuntime`, **async background subagents** (`spawn_subagent`, `message_subagent`, `await_subagents`, `merge_subagent_worktree`), fresh-context **`review_diff`**, cron/watch/webhook `TriggerScheduler`, opt-in self-healing (`om heal`), Git-inspectable memory (`MEMORY.md`, `/learn`, `/spec`), SHA-256 hash-chained audit ledger, offline `SessionReplay`, and live SWE-bench scorecard publisher. |

<details>
<summary>Deep-dive architecture & runtime internals</summary>

- **Shared `HarnessRuntime` (`src/runtime.ts`)**: Shares `OMMemory`, `ModelRouter`, `OMSystemOne`, `SkillRegistry`, `MCPManager`, `OMAuditLedger`, `WorktreePool`, `TriggerScheduler`, `FastPathRouter`, and `RunEventBus` across lightweight `OMAgent` sessions with zero cold-start duplication.
- **Unified `ExecutionBackend` (`src/execution/`)**: Swap between `LocalExecutionBackend`, `DockerExecutionBackend`, and `SSHExecutionBackend` to route file, shell, terminal, Git, snapshot, and LSP tools uniformly.
- **Unified `ToolExecutionPipeline` (`src/agent/toolPipeline.ts`)**: Centralizes declarative `lifecycleHooks`, side-effect classification (`read_only` / `write_path` / `side_effecting`), pluggable `ApprovalChannel` (Web SSE, CLI TTY, headless policy), rollback snapshots, parallel disjoint writes with batched diagnostics, and idempotent retries.
- **Offline Replay & Live SWE-bench Evals (`src/replay.ts`, `src/eval.ts`, `scripts/run-swebench.js`)**: Export runs to portable `SessionTape` files, replay 100% offline via `ReplayProvider`, detect regressions with `OMEvalRunner.compareBaseline()`, and publish live Pass@1, median latency, cache-hit %, and \$/resolved task scorecards to [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

</details>

---

## Configuration

Settings merge deterministically in order (lowest → highest precedence):
1. Package defaults (`om.config.json`)
2. Global user config (`~/.omega/config.json` or `OM_CONFIG_PATH`)
3. Project config (`./om.config.json`)
4. Environment variables (`.env` / shell)
5. CLI flags (`--provider`, `--model`, `--base-url`, `--api-key`, `--config`, `--context-length`, `--workspace`)

Copy `.env.example` to `.env` for API keys and endpoints:

```ini
# auto | ollama | local | openrouter | openai | anthropic | gemini | deepseek | kimi | qwen | glm | huggingface | lmstudio | vllm | openai-compatible | mock
OM_PROVIDER=auto
# OM_MODEL=qwen3:8b
# OM_BASE_URL=http://127.0.0.1:11434
# OM_CONTEXT_LENGTH=65536

OPENROUTER_API_KEY=...
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...
GEMINI_API_KEY=...
# OLLAMA_HOST=http://127.0.0.1:11434
# LMSTUDIO_BASE_URL=http://127.0.0.1:1234/v1
OM_GATEWAY_PORT=3000
```

<details>
<summary>Smart Routing, Hedging & Multi-User Gateway Authentication</summary>

#### Smart Routing (`om.config.json`)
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

#### Multi-User Gateway Auth (`om.config.json`)
Never commit plaintext tokens. Use SHA-256 `tokenHash` values and a pinned `jwtSecret` (or `OM_JWT_SECRET` in `.env`):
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

</details>

---

## Extending OMega

* **Drop-in JS Tools (`./skills/*.js`):** Export `{ skill: { name, description, parameters, execute } }` — auto-loaded on startup.
* **Markdown Workflows (`./skills/<name>/SKILL.md`):** Add YAML frontmatter (`name`, `description`, optional `triggers`) and invoke via `/<name>`.
* **Programmatic API:**

```javascript
import { OM, SessionReplay } from 'omega-harness';

const agent = new OM({ provider: 'ollama', model: 'qwen3:8b', maxSteps: 10 });
await agent.init();

agent.on('tool_start', ({ name }) => console.log('Running:', name));
const res = await agent.run('Inspect this repo and write a summary to notes.txt');
console.log(res.content);

// Verify hash-chained audit ledger & replay deterministically offline
console.log(agent.audit.verifyChain(), agent.audit.getCostSummary());
const tape = SessionReplay.exportTape(agent.memory, agent.sessionId);
console.log('Replay passed:', (await SessionReplay.replayTape(tape)).passed);

await agent.close();
```

---

## CLI Slash Commands

| Command | Description |
| :--- | :--- |
| `/help` | Show available commands. |
| `/provider [name] [model]` | View or switch active provider (`ollama`, `openrouter`, `openai`, `anthropic`, `gemini`, `local`, `lmstudio`, `vllm`). |
| `/models [provider]` / `/model <name>` | List or switch models. |
| `/cloud [model]` / `/local [model]` | Quickly switch between cloud and local inference. |
| `/diff` | Launch the interactive hunk-by-hunk diff reviewer (`[a]` accept/stage, `[r]` reject/revert, `[j/k]` navigate). |
| `/spec <goal>` / `/learn <rule>` | Scaffold a tracked `.omega/specs/` workflow, or persist a learned project convention to `.omega/rules/learned.md`. |
| `/plan [on\|off]` / `/execute` | Toggle read-only Plan Mode or switch back to execution mode. |
| `/skills` / `/memory` / `/journal` | Inspect loaded skills, `MEMORY.md`, or today's log. |
| `/new` / `/clear` | Start a new session or clear context. |
| `/undo [runId]` / `/fork <step>` | Rollback file-tool mutations from a run, or fork the session from a step. |
| `/compare <prompt>` / `/distill` | Compare active vs. local model, or distill journals into long-term memory. |
| `/gateway` / `/exit` | Launch Web Gateway or exit. |

---

## Testing & Building

```bash
npm test                     # Build + unit & integration suite
npm run check:types          # Strict TypeScript check (internal + public)
npm run lint                 # Zero-warning oxlint check across src/
npm run test:e2e             # Playwright UI E2E tests
npm run benchmark            # Autonomous evaluation & benchmark suite
npm run benchmark:swebench   # Live SWE-bench Lite runner + scorecard publisher
npm run build:binary         # Compile standalone native binary (Bun / Node SEA)
```

All 254 unit & integration tests pass using Node's built-in `node:test` runner across Linux, macOS, and Windows CI (`.github/workflows/ci.yml`). See [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for the benchmark scorecard.

---

## License

[MIT](LICENSE)
