<p align="center">
  <img src="src/gateway/public/omega-wordmark.svg" alt="OMEGA" width="420" />
</p>

# OMega

[![npm version](https://img.shields.io/npm/v/omega-harness.svg)](https://www.npmjs.com/package/omega-harness)
[![Downloads](https://img.shields.io/npm/dt/omega-harness.svg?label=downloads&color=brightgreen)](https://www.npmjs.com/package/omega-harness)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.19.0-brightgreen.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-290%20passed-success.svg)](tests/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](README.md)

**OMega** is a lightweight, local-first AI model harness you fully control — run local **GGUF**, **Safetensors**, **MLX**, or **ONNX** models offline on your own hardware or route across cloud providers, with OS sandboxing, human-in-the-loop approvals, git worktree isolation, and a clean 4-tab Web UI (`Chat`, `Models`, `Skills`, `Device`).

## Table of Contents

- [Quick Start](#quick-start)
- [Integrations (Local GGUF, Ollama, OpenRouter, Hugging Face)](#integrations-local-gguf-ollama-openrouter-hugging-face)
- [Architecture](#architecture)
- [Core Capabilities](#core-capabilities)
- [Configuration](#configuration)
- [Extending OMega](#extending-omega)
- [CLI Slash Commands](#cli-slash-commands)
- [Testing & Building](#testing--building)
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
om cleanup                              # Clear .om_snapshots and leftover .om-worktrees
```

Or scaffold a standalone project:

```bash
npx omega-harness init my-agent && cd my-agent
```

---

## Integrations (Local GGUF, Ollama, OpenRouter, Hugging Face)

### Zero-Config Local GGUF & Safetensors
Drop any `.gguf` model (or Hugging Face model folder) into your local models directory and run it directly — OMega automatically downloads a SHA-256 verified, dynamic CPU-dispatched `llama.cpp` runtime with `--mmproj` vision support and hardware-aware context sizing:
```bash
om gateway                              # Select any local GGUF / Safetensors / MLX / ONNX model in the UI
npx omega-harness --provider local --model auto
```

### Ollama (Native `/api/chat` + 64k+ Context)
```bash
npx omega-harness --provider ollama --model qwen3:8b
npx omega-harness --provider ollama --model qwen3:8b --base-url http://127.0.0.1:11434 --context-length 65536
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

### Hugging Face (Local Pull & Cloud Router)
```bash
npx omega-harness run hf:google/gemma-4-26B-A4B-it          # Pull & run locally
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
| **Local & Cloud Models** | Zero-config managed **`llama.cpp` GGUF runtime** (dynamic CPU/GPU dispatch, SHA-256 archive verification, `--mmproj` vision, adaptive 8K–32K KV cache), local **Safetensors / MLX / ONNX** with format badges & hardware VRAM fit advisor, plus native **Ollama**, **OpenAI (Chat + Responses API)**, **Anthropic**, **Gemini**, **OpenRouter**, **Hugging Face**, **DeepSeek**, **Kimi**, **Qwen**, **GLM**, **LM Studio**, and **vLLM**. |
| **Smart Routing & Speed** | Phase-based routing (`explore \| plan \| edit \| verify`), TTFT hedging, EWMA latency tracking (`stateDb.ts`), circuit breakers, RPM spillover, **mid-stream speculative `read_only` execution**, **parallel disjoint-path writes**, deferred `search_tools`/`load_tool`, tool-output compression, and zero-token `FastPathRouter`. |
| **Focused 4-Tab Web UI** | AI-harness telemetry console with 4 dedicated tabs: **Chat** (sessions, mid-session model switching, routing/context controls, machine permissions, MCP plugins, live activity), **Models** (local + cloud browser & HF pull), **Skills** (tools & custom workflows), and **Device** (CPU/RAM/GPU specs, model advisor, and workspace cleanup). |
| **Coding, Vision & Tools** | **Hashline anchored editing** (`read_file` / `patch_file`), `.gitignore`-aware `rg` search, incremental AST repo-map (`.omega/index.json`), **SQLite VectorStore** (`node:sqlite`), multi-language LSP (`go_to_definition`, `find_references`, `get_diagnostics`), persistent terminals, Git + worktrees, **CDP vision-annotated browser**, and **MCP `2025-03-26`** (`roots`, `sampling`, `elicitation`, OAuth 2.1). |
| **Safety & Sandboxing** | Native OS sandboxes (`bwrap` on Linux, `sandbox-exec` on macOS, Job Objects + restricted tokens on Windows), declarative **`lifecycleHooks`** (`PreToolUse`/`PostToolUse`/`OnEdit`), pluggable HITL approvals, `~/`-aware path guards, secret redaction, SSRF protection, and SHA-256 hash-chained audit ledger. |
| **Subagents & Maintenance** | Shared `HarnessRuntime`, async background subagents (`spawn_subagent`, `message_subagent`, `await_subagents`, `merge_subagent_worktree`), fresh-context `review_diff`, opt-in self-healing (`om heal`), auto-discovery of `AGENTS.md` / `CLAUDE.md` / `.cursor/rules/*`, and one-click `.om_snapshots` & `.om-worktrees` cleanup (`om cleanup` / Device tab). |

<details>
<summary>Deep-dive architecture & runtime internals</summary>

- **Shared `HarnessRuntime` (`src/runtime.ts`)**: Shares `OMMemory`, `ModelRouter`, `OMSystemOne`, `SkillRegistry`, `MCPManager`, `OMAuditLedger`, `WorktreePool`, `FastPathRouter`, and `RunEventBus` across lightweight `OMAgent` sessions with zero cold-start duplication.
- **Managed `llama.cpp` Runtime (`src/providers/llamaCppRuntime.ts`)**: Downloads verified official `ggml-org/llama.cpp` binaries on demand, supports `--mmproj` multimodal projectors, emits live SSE download/load status, and auto-compacts context on overflow.
- **Unified `ExecutionBackend` (`src/execution/`)**: Swap between `LocalExecutionBackend`, `DockerExecutionBackend`, and `SSHExecutionBackend` to route file, shell, terminal, Git, and LSP tools uniformly.
- **Unified `ToolExecutionPipeline` (`src/agent/toolPipeline.ts`)**: Centralizes declarative `lifecycleHooks`, side-effect classification (`read_only` / `write_path` / `side_effecting`), pluggable `ApprovalChannel` (Web SSE, CLI TTY, headless policy), parallel disjoint writes with batched diagnostics, and idempotent retries.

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
<summary>Smart Routing & Hedging Configuration</summary>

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

</details>

---

## Extending OMega

* **Drop-in JS Tools (`./skills/*.js`):** Export `{ skill: { name, description, parameters, execute } }` — auto-loaded on startup.
* **Markdown Workflows (`./skills/<name>/SKILL.md`):** Add YAML frontmatter (`name`, `description`, optional `triggers`) and invoke via `/<name>`.
* **Programmatic API:**

```javascript
import { OM } from 'omega-harness';

const agent = new OM({ provider: 'ollama', model: 'qwen3:8b', maxSteps: 10 });
await agent.init();

agent.on('tool_start', ({ name }) => console.log('Running:', name));
const res = await agent.run('Inspect this repo and write a summary to notes.txt');
console.log(res.content);

// Verify hash-chained audit ledger & cost telemetry
console.log(agent.audit.verifyChain(), agent.audit.getCostSummary());

await agent.close();
```

---

## CLI Slash Commands

| Command | Description |
| :--- | :--- |
| `/help` | Show available commands. |
| `/cloud [model]` / `/local [model]` | Switch between cloud and local inference. |
| `/provider [name] [model]` | View or switch active provider (`ollama`, `local`, `openrouter`, `openai`, `anthropic`, `gemini`, `lmstudio`, `vllm`). |
| `/models [provider]` / `/model <name>` | List or switch models. |
| `/strategy [name]` / `/style [preset]` | Switch routing strategy or output conciseness style. |
| `/sticky [on\|off]` / `/compression [on\|off]` | Toggle session stickiness or tool-output compression. |
| `/setup` | Run the interactive provider & encrypted key setup wizard. |
| `/recommend [hf-repo]` | Recommend the best local model format (`GGUF`/`MLX`/`Safetensors`) & quant for your hardware. |
| `/skills` | List all registered skills and signatures. |
| `/clear` / `/new` | Clear current conversation or start a brand new session. |
| `/cleanup` | Clear `.om_snapshots` and leftover `.om-worktrees` (prunes orphaned branches). |
| `/gateway` / `/exit` | Launch the Web UI Gateway or exit. |

---

## Testing & Building

```bash
npm test                     # Build + unit & integration suite
npm run check:types          # Strict TypeScript check (internal + public)
npm run lint                 # Zero-warning oxlint check across src/ & tests/
npm run test:e2e             # Playwright UI E2E tests
npm run benchmark:local      # Local model throughput benchmark
npm run build:binary         # Compile standalone native binary (Bun / Node SEA)
```

All 290 unit & integration tests pass using Node's built-in `node:test` runner across Linux, macOS, and Windows CI (`.github/workflows/ci.yml`).

---

## License

MIT
