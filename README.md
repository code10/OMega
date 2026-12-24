<p align="center">
  <img src="src/gateway/public/omega-wordmark.svg" alt="OMEGA" width="360" />
</p>

# OMega

[![npm version](https://img.shields.io/npm/v/omega-harness.svg)](https://www.npmjs.com/package/omega-harness)
[![Downloads](https://img.shields.io/npm/dt/omega-harness.svg?label=downloads&color=brightgreen)](https://www.npmjs.com/package/omega-harness)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.19.0-brightgreen.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-325%20passed-success.svg)](tests/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg)](README.md)

Local-first AI agent harness for cloud and local models (`OpenAI`, `Anthropic`, `Gemini`, `Mistral`, `DeepSeek`, `Groq`, `xAI`, `OpenRouter`, `Ollama`, `LM Studio`, `GGUF`, `Safetensors`, `UQFF`, `ONNX`).

## Install & Run

Requires **Node.js `>= 20.19.0`**.

```bash
# npm / npx
npm install -g omega-harness
om setup
om gateway          # http://127.0.0.1:3000

# Docker Compose
docker compose up -d
```

Connect any model in one line:

```bash
om keys set openai sk-...
om connect openai/gpt-4o-mini     # cloud
om connect ollama/qwen3:8b        # local Ollama
om connect local/auto             # direct local weights (GGUF / Safetensors / UQFF / ONNX)
om pull hf:unsloth/Qwen3-8B-GGUF  # download from Hugging Face
```

Run tasks:

```bash
om doctor --live                  # check setup & test live connection
om "Summarize this repository"    # one-shot
om                                # interactive REPL
om -m anthropic/claude-sonnet-4-5 "Refactor src/app.ts"
```

## Architecture

![OMega System Architecture](docs/om.architecture.png)

## Providers

| Provider | Example | Env / Key |
| :--- | :--- | :--- |
| **OpenAI** | `openai/gpt-4o-mini`, `openai/o3` | `OPENAI_API_KEY` |
| **Anthropic** | `anthropic/claude-sonnet-4-5` | `ANTHROPIC_API_KEY` |
| **Google Gemini** | `gemini/gemini-2.5-flash` | `GEMINI_API_KEY` |
| **Mistral** | `mistral/mistral-small-latest` | `MISTRAL_API_KEY` |
| **DeepSeek** | `deepseek/deepseek-chat` | `DEEPSEEK_API_KEY` |
| **Groq / xAI / OpenRouter** | `groq/llama-3.3-70b-versatile`, `xai/grok-3-mini` | `GROQ_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY` |
| **Together / Fireworks / Perplexity / Cohere / NVIDIA** | `perplexity/sonar`, `cohere/command-a-03-2025` | `<PROVIDER>_API_KEY` |
| **Hugging Face Router** | `hf:google/gemma-3-4b-it` | `HF_TOKEN` |
| **Ollama / LM Studio / vLLM** | `ollama/qwen3:8b`, `lmstudio/local-model` | *(none)* |
| **Local Direct** | `local/auto`, `local/<model-id>` | *(none — `llama.cpp`, `mistral.rs`, `onnxruntime-node`)* |
| **Custom OpenAI-Compatible** | `--provider openai-compatible --base-url <url>` | `OM_API_KEY` (optional) |

## SDK

```javascript
import { OM } from 'omega-harness';

const res = await OM.ask('openai/gpt-4o-mini', 'Summarize this repository');
console.log(res.content);

const agent = new OM('anthropic/claude-sonnet-4-5', { maxSteps: 10 });
await agent.init();
await agent.run('Inspect package.json');
agent.use('local/auto');
await agent.run('Review the plan above');
await agent.close();
```

## CLI Commands

| Command | Action |
| :--- | :--- |
| `om setup` · `om init` | Setup wizard or scaffold project |
| `om doctor [--live] [provider/model]` | Verify environment & test connection |
| `om connect <provider/model>` | Set default model |
| `om models [provider]` | List cloud or discovered local models |
| `om pull hf:<org>/<repo>` | Download model weights |
| `om keys <list\|set\|delete>` | Manage encrypted keys (`~/.omega/keys.enc.json`) |
| `om gateway` | Launch Web UI & `/v1/chat/completions` (`:3000`) |
| `om service <install\|start\|stop\|restart\|status>` | Run as OS service (`systemd`, `launchd`, `schtasks`) |
| `om eval` | Run accuracy evaluation suite |
| `om cleanup` | Remove snapshots & leftover worktrees |

**REPL:** `/provider` · `/model` · `/cloud` · `/local` · `/models` · `/recommend` · `/strategy` · `/style` · `/skills` · `/undo` · `/setup` · `/cleanup` · `/new` · `/clear` · `/gateway` · `/exit`

## Configuration

Copy `.env.example` to `.env`, or use `om setup` (encrypted vault).

```ini
OM_PROVIDER=auto
OPENAI_API_KEY=...
ANTHROPIC_API_KEY=...
GEMINI_API_KEY=...
MISTRAL_API_KEY=...
TAVILY_API_KEY=...
OM_GATEWAY_PORT=3000
```

## Development

```bash
npm test              # build + hermetic tests
npm run test:coverage # coverage report
npm run eval          # 11-task eval suite
npm run check:types   # strict TypeScript check
npm run lint          # oxlint (--deny-warnings)
npm run docs:check    # README sync check
```

All 325 unit & integration tests pass across Linux, macOS, and Windows CI.

## License

MIT
