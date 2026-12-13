<p align="center">
  <img src="src/gateway/public/omega-wordmark.svg" alt="OMEGA" width="380" />
</p>

# OMega

[![npm version](https://img.shields.io/npm/v/omega-harness.svg)](https://www.npmjs.com/package/omega-harness)
[![Downloads](https://img.shields.io/npm/dt/omega-harness.svg?label=downloads&color=brightgreen)](https://www.npmjs.com/package/omega-harness)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.19.0-brightgreen.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-290%20passed-success.svg)](tests/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](README.md)

**OMega** is a lightweight, local-first AI model harness for running **local** (`GGUF`, `Safetensors`, `MLX`, `ONNX`) and **cloud** models from one CLI and 4-tab Web UI (`Chat`, `Models`, `Skills`, `Device`).

---

## Quick Start

Requires **Node.js `>= 20.19.0`**.

```bash
# Run with zero setup
npx omega-harness --provider ollama --model qwen3:8b

# Or install globally (`omega` / `om`)
npm install -g omega-harness
om                              # Interactive CLI
om "Summarize this repo"        # One-shot task
om gateway                      # Web UI at http://127.0.0.1:3000
om cleanup                      # Clear .om_snapshots & .om-worktrees
```

### Run Local or Cloud Models

```bash
# Local GGUF / Safetensors (zero-config managed llama.cpp runtime)
npx omega-harness --provider local --model auto
npx omega-harness run hf:google/gemma-4-26B-A4B-it

# Ollama / LM Studio / OpenRouter
npx omega-harness --provider ollama --model qwen3:8b
npx omega-harness --provider lmstudio --model local-model
OPENROUTER_API_KEY=sk-or-... npx omega-harness --provider openrouter --model openrouter/free
```

---

## What's Included

- **Local & Cloud Models** — Managed `llama.cpp` GGUF runtime (SHA-256 verified, dynamic CPU/GPU dispatch, `--mmproj` vision), local Safetensors/MLX/ONNX with format badges & VRAM fit advisor, plus Ollama, OpenAI, Anthropic, Gemini, OpenRouter, Hugging Face, DeepSeek, Kimi, Qwen, GLM, LM Studio, and vLLM.
- **Smart Routing** — Phase routing, TTFT hedging, EWMA latency tracking, circuit breakers, tool compression, and mid-session model switching.
- **Focused Web UI** — 4 tabs: **Chat**, **Models**, **Skills**, and **Device** (hardware specs, model advisor, and workspace cleanup).
- **Tools & Safety** — OS sandboxing (`bwrap`, `sandbox-exec`, Windows Job Objects), HITL approvals, Git worktrees, LSP code intel, MCP `2025-03-26`, SQLite vector recall, and SHA-256 hash-chained audit logs.

---

## Architecture

![OMega System Architecture](docs/om.architecture.png)

---

## Configuration

Copy `.env.example` to `.env` for API keys, or run `om setup` for the encrypted key wizard.

```ini
OM_PROVIDER=auto          # local | ollama | openrouter | openai | anthropic | gemini | lmstudio | vllm
OPENROUTER_API_KEY=...
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...
GEMINI_API_KEY=...
OM_GATEWAY_PORT=3000
```

---

## CLI Slash Commands

| Command | Action |
| :--- | :--- |
| `/cloud [model]` · `/local [model]` | Switch between cloud and local models |
| `/provider [name] [model]` · `/model <name>` | Switch active provider or model |
| `/models [provider]` · `/recommend [hf-repo]` | List models or get hardware fit recommendations |
| `/strategy` · `/style` · `/sticky` · `/compression` | Tune routing & context controls |
| `/skills` · `/setup` · `/cleanup` | Inspect skills, configure keys, or clean workspace artifacts |
| `/new` · `/clear` · `/gateway` · `/exit` | Manage sessions, open Web UI, or exit |

---

## Programmatic API

```javascript
import { OM } from 'omega-harness';

const agent = new OM({ provider: 'ollama', model: 'qwen3:8b', maxSteps: 10 });
await agent.init();
const res = await agent.run('Summarize this repository');
console.log(res.content);
await agent.close();
```

---

## Development

```bash
npm test              # Build + full test suite
npm run check:types   # Strict TypeScript check
npm run lint          # Zero-warning oxlint check
npm run test:e2e      # Playwright UI E2E tests
```

All 290 unit & integration tests pass across Linux, macOS, and Windows CI.

## License

MIT
