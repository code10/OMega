<p align="center">
  <img src="src/gateway/public/omega-wordmark.svg" alt="OMEGA" width="380" />
</p>

# OMega

[![npm version](https://img.shields.io/npm/v/omega-harness.svg)](https://www.npmjs.com/package/omega-harness)
[![Downloads](https://img.shields.io/npm/dt/omega-harness.svg?label=downloads&color=brightgreen)](https://www.npmjs.com/package/omega-harness)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.19.0-brightgreen.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-317%20passed-success.svg)](tests/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](README.md)

**OMega** is a local-first, cross-platform AI agent harness for running **any cloud or local model** (`OpenAI`, `Anthropic`, `Gemini`, `Mistral`, `DeepSeek`, `Groq`, `xAI`, `OpenRouter`, `Ollama`, `LM Studio`, `GGUF`, `Safetensors`, `ONNX`) from one CLI, SDK, and 4-tab Web UI (`Chat`, `Models`, `Skills`, `Device`).

---

## 5-Minute Quick Start

Requires **Node.js `>= 20.19.0`** (Windows, macOS, or Linux).

### 1. Install
```bash
npm install -g omega-harness
# Or run without installing: npx omega-harness ...
```

### 2. Connect Any Model in 1 Line
Pick **one** option below — OMega automatically resolves the provider, base URL, and API key:

```bash
# Option A — Interactive 60-second setup wizard (encrypted key vault)
om setup

# Option B — Cloud provider (store key once, then connect in 1 line)
om keys set openai sk-...             # or anthropic, gemini, mistral, groq, deepseek, xai, openrouter
om connect openai/gpt-4o-mini

# Option C — Local with Ollama (zero API keys)
ollama pull qwen3:8b
om connect ollama/qwen3:8b

# Option D — Zero-port local GGUF (auto-downloads verified llama.cpp runtime)
om connect local/auto
```

### 3. Verify & Run Your First Task
```bash
om doctor --live                      # Verifies Node, config, keys/local runtime & runs a live test call
om "Summarize this repository"        # One-shot task with live progress
om                                    # Interactive CLI REPL
om gateway                            # Web UI dashboard at http://127.0.0.1:3000
```

> **Swap models anytime in 1 flag** — no config edits or code changes needed:
> ```bash
> om -m openai/gpt-4o-mini "Explain this error"
> om -m anthropic/claude-sonnet-4-5 "Refactor src/app.ts"
> om -m mistral/mistral-small-latest "Write unit tests"
> om -m ollama/qwen3:8b "Search this codebase"
> ```

---

## Supported Providers (Zero-Friction Reference)

Pass `-m <provider>/<model>` (or bare model IDs like `gpt-4o-mini`, `claude-sonnet-4-5`, `mistral-large-latest` — OMega infers the provider automatically):

| Provider | Example (`-m` / `OM.ask`) | Env Variable (or `om keys set <id>`) |
| :--- | :--- | :--- |
| **OpenAI** | `openai/gpt-4o-mini` | `OPENAI_API_KEY` |
| **Anthropic** | `anthropic/claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |
| **Google Gemini** | `gemini/gemini-2.5-flash` | `GEMINI_API_KEY` |
| **Mistral AI** | `mistral/mistral-small-latest` | `MISTRAL_API_KEY` |
| **DeepSeek** | `deepseek/deepseek-chat` | `DEEPSEEK_API_KEY` |
| **Groq** | `groq/llama-3.3-70b-versatile` | `GROQ_API_KEY` |
| **xAI (Grok)** | `xai/grok-3-mini` | `XAI_API_KEY` |
| **OpenRouter** | `openrouter/openai/gpt-4o-mini` | `OPENROUTER_API_KEY` |
| **Together AI** | `together/meta-llama/Llama-3.3-70B-Instruct-Turbo` | `TOGETHER_API_KEY` |
| **Fireworks / Perplexity / Cohere / NVIDIA** | `perplexity/sonar`, `cohere/command-a-03-2025` | `FIREWORKS_API_KEY`, `PERPLEXITY_API_KEY`, `COHERE_API_KEY`, `NVIDIA_API_KEY` |
| **Hugging Face Router** | `hf:google/gemma-3-4b-it` | `HF_TOKEN` |
| **Ollama (Local)** | `ollama/qwen3:8b` | *(none — local `127.0.0.1:11434`)* |
| **LM Studio / vLLM (Local)** | `lmstudio/local-model`, `vllm/default` | *(none — local server)* |
| **Local Direct (GGUF / ONNX / Safetensors)** | `local/auto` | *(none — runs directly from disk)* |
| **Custom OpenAI-Compatible** | `--provider openai-compatible --base-url <url>` | `OM_API_KEY` (optional) |

---

## Programmatic API (1-Line Model Switching)

Every provider returns the exact same standardized response shape (`{ content, provider, model, usage, steps }`), so switching models is always a **one-line change**:

```javascript
import { OM } from 'omega-harness';

// 1-line ask — swap any provider/model without changing code
const res = await OM.ask('openai/gpt-4o-mini', 'Summarize this repository');
console.log(res.content);

// Reusable agent with 1-line mid-session model switching
const agent = new OM('anthropic/claude-sonnet-4-5', { maxSteps: 10 });
await agent.init();

const plan = await agent.run('Inspect package.json and suggest improvements');
agent.use('mistral/mistral-small-latest'); // Swap models in 1 line
const review = await agent.run('Review the plan above for edge cases');

await agent.close();
```

---

## What's Included

- **Effortless Local & Cloud Models** — Unified `provider/model` specs, automatic key resolution (`.env` or encrypted `~/.omega/keys.enc.json`), managed `llama.cpp` GGUF runtime (SHA-256 verified, dynamic CPU/GPU dispatch, vision `--mmproj`, auto local-lite tool profile), plus Safetensors/MLX/ONNX and 20+ cloud providers.
- **Smart Routing & Resilience** — Phase routing, TTFT hedging, EWMA latency tracking, circuit breakers, automatic context compaction, and plain-language actionable error messages.
- **Focused Web UI** — 4 tabs: **Chat**, **Models**, **Skills**, and **Device** (hardware specs, model advisor, and workspace cleanup).
- **Cross-Platform Tools & Safety** — Filesystem, shell, web search (Tavily / Brave / Serper / SearXNG / zero-config fallback), email drafts & SMTP, `.ics` calendar events, native OS notifications, OS sandboxing (`bwrap`, `sandbox-exec`, Windows Job Objects), real-time HITL approvals, snapshots (`/undo`), Git worktrees, LSP code intel, MCP `2025-03-26`, and SQLite vector recall.
- **Enterprise Production Ready (Zero Extra Deps)** — Fail-closed `OM_ENV=production` preflight, OIDC/JWKS (`RS256`/`ES256`) SSO & per-tenant isolation, native HTTPS/mTLS + HSTS, Vault/K8s secret hot-reload, Redis multi-node rate limits & locks, `/healthz`, `/readyz`, `/metrics`, and SHA-256 hash-chained audit logs.

---

## Architecture

![OMega System Architecture](docs/om.architecture.png)

---

## Essential CLI & Slash Commands

| CLI Command | Action |
| :--- | :--- |
| `om setup` · `om init` | Guided key/provider wizard or scaffold a new project |
| `om doctor [--live] [provider/model]` | Diagnose environment, keys, local runtimes, and test live connection |
| `om connect <provider/model> [--live]` | Set your default model in 1 line (and optionally verify it) |
| `om keys <list\|set\|delete>` | Manage encrypted API keys locally (`~/.omega/keys.enc.json`) |
| `om gateway` | Launch the 4-tab Web UI at `http://127.0.0.1:3000` |
| `om eval [--provider <p>] [--model <m>]` | Run the automated task-accuracy eval suite |
| `om service <install\|start\|stop\|restart\|status>` | Run OMega as a native OS service (Linux `systemd`, macOS `launchd`, Windows `schtasks`) |
| `om cleanup` | Clear rollback snapshots & leftover task worktrees |

**Interactive REPL Slash Commands:**
`/provider <name> [model]` · `/model <name>` · `/cloud [model]` · `/local [model]` · `/models [provider]` · `/recommend` · `/strategy` · `/style` · `/skills` · `/setup` · `/cleanup` · `/new` · `/clear` · `/gateway` · `/exit`

---

## Configuration

Copy `.env.example` to `.env`, or run `om setup` to store keys encrypted without plaintext files.

```ini
OM_PROVIDER=auto          # auto | local | ollama | openai | anthropic | gemini | mistral | openrouter | ...
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...
GEMINI_API_KEY=...
MISTRAL_API_KEY=...
TAVILY_API_KEY=...        # Optional: enables Google-grade web search (1,000 free/month)
OM_GATEWAY_PORT=3000
```

---

## Troubleshooting

- **"Missing API key for …"** → Run `om keys set <provider> <YOUR_KEY>`, run `om setup`, or add the printed env var to `.env`.
- **"Could not connect to Ollama / LM Studio"** → Start Ollama (`ollama serve`) or LM Studio's Local Server, then run `om doctor --live`.
- **"HTTP 404 — could not find model"** → Run `om models <provider>` to list valid model IDs for your account.
- **Still stuck?** → Run `om doctor --live` for an exact check-by-check fix list.

---

## Development

```bash
npm test              # Build + full test suite
npm run eval          # Automated task-accuracy eval suite
npm run check:types   # Strict TypeScript check
npm run lint          # Zero-warning oxlint check
npm run test:e2e      # Playwright UI E2E tests
```

All 317 unit & integration tests pass across Linux, macOS, and Windows CI.

## License

MIT
