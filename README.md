<p align="center">
  <img src="src/gateway/public/omega-wordmark.svg" alt="OMEGA" width="380" />
</p>

# OMega

[![npm version](https://img.shields.io/npm/v/omega-harness.svg)](https://www.npmjs.com/package/omega-harness)
[![Downloads](https://img.shields.io/npm/dt/omega-harness.svg?label=downloads&color=brightgreen)](https://www.npmjs.com/package/omega-harness)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.19.0-brightgreen.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-324%20passed-success.svg)](tests/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](README.md)

**OMega** is a local-first, **100% Python-free**, cross-platform AI agent harness for running **any cloud or local model** (`OpenAI`, `Anthropic`, `Gemini`, `Mistral`, `DeepSeek`, `Groq`, `xAI`, `OpenRouter`, `Ollama`, `LM Studio`, `GGUF`, `Safetensors`, `UQFF`, `ONNX`) from one CLI, Node.js SDK, OpenAI-compatible API, and 4-tab Web UI (`Chat`, `Models`, `Skills`, `Device`).

---

## 5-Minute Quick Start

Requires **Node.js `>= 20.19.0`** (Windows, macOS, or Linux — zero Python required).

### 1. Install
```bash
npm install -g omega-harness
# Or run without installing: npx omega-harness ...
```

### 2. Connect Any Model in 1 Line
Pick **one** option below — OMega automatically resolves the provider, base URL, API key, or local runtime binary:

```bash
# Option A — Interactive 60-second setup wizard (encrypted AES-256-GCM key vault)
om setup

# Option B — Cloud provider (store key once, then connect in 1 line)
om keys set openai sk-...             # or anthropic, gemini, mistral, groq, deepseek, xai, openrouter
om connect openai/gpt-4o-mini

# Option C — Local with Ollama (zero API keys)
ollama pull qwen3:8b
om connect ollama/qwen3:8b

# Option D — Zero-Python local models from disk (auto-scans GGUF, Safetensors, UQFF, ONNX, LM Studio, HF Cache & Ollama blobs)
om connect local/auto
# Or pull weights directly from Hugging Face:
om pull hf:unsloth/Qwen3-8B-GGUF
```

### 3. Verify & Run Your First Task
```bash
om doctor --live                      # Verifies Node, config, keys/local runtime & runs a live test call
om "Summarize this repository"        # One-shot task with live progress
om                                    # Interactive CLI REPL
om gateway                            # 4-tab Web UI dashboard at http://127.0.0.1:3000
```

> **Swap models anytime in 1 flag** — no config edits or code changes needed:
> ```bash
> om -m openai/gpt-4o-mini "Explain this error"
> om -m anthropic/claude-sonnet-4-5 "Refactor src/app.ts"
> om -m gemini/gemini-2.5-flash "Review git diff"
> om -m local/auto "Search this codebase offline"
> ```

---

## Supported Providers (Zero-Friction Reference)

Pass `-m <provider>/<model>` (or bare model IDs like `gpt-4o-mini`, `claude-sonnet-4-5`, `mistral-large-latest` — OMega infers the provider automatically):

| Provider | Example (`-m` / `OM.ask`) | Env Variable (or `om keys set <id>`) |
| :--- | :--- | :--- |
| **OpenAI** | `openai/gpt-4o-mini`, `openai/o3` | `OPENAI_API_KEY` |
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
| **Ollama (Local Server)** | `ollama/qwen3:8b` | *(none — local `127.0.0.1:11434`)* |
| **LM Studio / vLLM (Local Server)** | `lmstudio/local-model`, `vllm/default` | *(none — local OpenAI-compatible server)* |
| **Local Direct (GGUF / Safetensors / UQFF / ONNX)** | `local/auto` or `local/<model-id>` | *(none — Python-free C++ `llama.cpp`, Rust `mistral.rs` & `onnxruntime-node`)* |
| **Custom OpenAI-Compatible** | `--provider openai-compatible --base-url <url>` | `OM_API_KEY` (optional) |

---

## Programmatic API (1-Line Model Switching)

Every provider returns the exact same standardized response shape (`{ content, provider, model, usage, steps }`), so switching models is always a **one-line change**:

```javascript
import { OM } from 'omega-harness';

// 1-line ask — swap any cloud or local provider/model without changing code
const res = await OM.ask('openai/gpt-4o-mini', 'Summarize this repository');
console.log(res.content);

// Reusable agent with 1-line mid-session model switching
const agent = new OM('anthropic/claude-sonnet-4-5', { maxSteps: 10 });
await agent.init();

const plan = await agent.run('Inspect package.json and suggest improvements');
agent.use('local/auto'); // Swap from cloud to native local inference in 1 line
const review = await agent.run('Review the plan above for edge cases');

await agent.close();
```

---

## Architecture & How OMega Works

![OMega System Architecture](docs/om.architecture.png)

1. **Entrypoints & Surfaces (`bin/om.js`, `src/gateway/`, `OM` SDK)** — The CLI/TUI, 4-tab Web UI (`Chat`, `Models`, `Skills`, `Device`), `/v1/chat/completions` OpenAI-compatible endpoint, and `OM` Node.js SDK all attach to one shared `HarnessRuntime` with exclusive per-session concurrency queues.
2. **Core Agent Runtime (`src/agent/`, `src/vectorStore/`, `src/mcp/`)** — `OMAgent` executes an autonomous multi-step ReAct loop backed by `SystemOne` failure triage and argument self-healing, `node:sqlite` Float32 semantic vector recall, Compiler-API AST repository maps, move-aware stale-read eviction, lossless tool-output compression, small-model lite tool shortlisting (`load_tool`), hot-reloaded `SKILL.md` workflows, and `MCP 2025-03-26`.
3. **Smart Router & Zero-Python Inference (`src/providers/`, `src/modelService/`)** — `ModelRouter` combines phase/hardware/complexity routing, winner-gated speculative TTFT hedging, EWMA latency circuit breakers, and strict `local_only` cloud-escalation redaction. For offline/local execution, the **Universal PC Model Scanner** inspects file headers & magic bytes across `Desktop`, `Downloads`, `~/models`, LM Studio, Jan, GPT4All, Hugging Face cache, and offline Ollama `sha256-*` blobs—routing `.gguf` (including multimodal `--mmproj` vision) to native C++ `llama.cpp`, `.safetensors`/`.uqff`/`.ggml` to native Rust `mistral.rs` (with automatic In-Situ Quantization), and `.onnx` to in-process `onnxruntime-node` with zero Python dependencies.
4. **Tools, Worktrees & Sandboxed I/O (`src/skills/`, `src/execution/`, `src/worktreePool.ts`)** — Every tool invocation flows through `ToolExecutionPipeline` with hashline-anchored `patch_file`, pre-mutation rollback snapshots (`/undo`), idempotency-gated transient retries, live LSP code intelligence, warm Git worktree isolation, session-scoped subagents, local or remote Docker/SSH execution backends, and kernel/OS process sandboxes (Linux `bwrap`, macOS `sandbox-exec`, Windows Job Objects).
5. **Safety, Key Vault & Verification (`src/audit.ts`, `src/utils/keyVault.ts`, `src/eval/`)** — Interactive HITL policy gates, `.env`/`.git`/`skills` write guards, async DNS-rebinding SSRF checks, AES-256-GCM encrypted local credentials (`~/.omega/keys.enc.json`), an $O(1)$ tail-cached SHA-256 hash-chained audit ledger, `om doctor --live` diagnostics, an 8-task accuracy evaluation suite, and 324 hermetic tests keep every layer verified.

---

## Essential CLI & Slash Commands

| CLI Command | Action |
| :--- | :--- |
| `om setup` · `om init` | Guided key/provider wizard or scaffold a new project |
| `om doctor [--live] [provider/model]` | Diagnose environment, keys, local runtimes, and test live connection |
| `om connect <provider/model> [--live]` | Set your default cloud or local model in 1 line (and optionally verify it) |
| `om models [provider]` | List available cloud models or all auto-discovered local models on your PC |
| `om pull hf:<org>/<repo>` | Download GGUF (best quant + `mmproj`), Safetensors, UQFF, or ONNX weights |
| `om keys <list\|set\|delete>` | Manage AES-256-GCM encrypted API keys locally (`~/.omega/keys.enc.json`) |
| `om gateway` | Launch the 4-tab Web UI & OpenAI-compatible API at `http://127.0.0.1:3000` |
| `om eval [--provider <p>] [--model <m>]` | Run the 8-task automated accuracy evaluation suite |
| `om service <install\|start\|stop\|restart\|status>` | Run OMega as a native OS service (Linux `systemd`, macOS `launchd`, Windows `schtasks`) |
| `om cleanup` | Clear rollback snapshots & leftover task worktrees |

**Interactive REPL Slash Commands:**
`/provider <name> [model]` · `/model <name>` · `/cloud [model]` · `/local [model]` · `/models [provider]` · `/recommend` · `/strategy` · `/style` · `/skills` · `/undo` · `/setup` · `/cleanup` · `/new` · `/clear` · `/gateway` · `/exit`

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
- **"Local model not found"** → Run `om models local` to view every GGUF / Safetensors / UQFF / ONNX / Ollama model detected on your PC, or pull one with `om pull hf:<org>/<repo>`.
- **"Could not connect to Ollama / LM Studio"** → Start Ollama (`ollama serve`) or LM Studio's Local Server, or use `om connect local/auto` to run local weights directly without any background server.
- **"HTTP 404 — could not find model"** → Run `om models <provider>` to list valid model IDs for your account.
- **Still stuck?** → Run `om doctor --live` for an exact check-by-check fix list.

---

## Development

```bash
npm test              # Build + full hermetic test suite
npm run test:coverage # Full test suite + code coverage report
npm run eval          # Automated 8-task accuracy eval suite
npm run check:types   # Strict TypeScript + public SDK type check
npm run lint          # Zero-warning oxlint check across 186 files
npm run docs:check    # Verify README badges & prose stay in sync
npm run test:e2e      # Playwright UI E2E tests
```

All 324 unit & integration tests pass across Linux, macOS, and Windows CI.

## License

MIT
