# Proposal: Add `omega` (OMega) to `ollama launch`

## Summary
Add **OMega** (`omega-harness`), a local-first open-source AI engineering agent harness, to `ollama launch` (`ollama launch omega` / `ollama launch omega --config`).

## Why OMega Fits `ollama launch`
- **Native Ollama `/api/chat` support:** Built-in `OllamaProvider` using `/api/chat` with NDJSON streaming, structured tool calling, vision attachments, `/api/tags` + `/api/show` discovery, and explicit `options.num_ctx` sizing (defaulting to `65536`, overridable via `OLLAMA_NUM_CTX` or `--context-length`).
- **Deterministic launcher contract:**
  - Global config path: `~/.omega/config.json` (overridable via `OM_CONFIG_PATH` or `--config`)
  - Environment overrides: `OM_PROVIDER=ollama`, `OM_MODEL`, `OLLAMA_HOST` / `OLLAMA_BASE_URL`, `OLLAMA_NUM_CTX`, `OM_CONTEXT_LENGTH`
  - CLI flags: `--provider ollama`, `--model <name>`, `--base-url <url>`, `--context-length <tokens>`, `--version`, `--json`
- **Zero-friction install:** Published on npm as [`omega-harness`](https://www.npmjs.com/package/omega-harness) (`v1.2.0+`):
  - `npm install -g omega-harness` (exposes `omega` / `om`)
  - or zero-install via `npx -y omega-harness --provider ollama --model <model>`
- **Ecosystem standards:** Implements ACP v1 (`omega --acp`, submitted to `agentclientprotocol/registry#839`), MCP client support, isolated git worktrees, and rollback snapshots.

## Integration Design (`cmd/launch/omega.go`)
- **Config file (`Edit`):** Reads/creates `~/.omega/config.json` and writes:
  ```json
  {
    "provider": "ollama",
    "model": "<selected-model>",
    "contextLength": 65536,
    "providers": {
      "ollama": {
        "baseUrl": "http://127.0.0.1:11434",
        "model": "<selected-model>"
      }
    }
  }
  ```
- **Launch (`Run`):** Checks for `omega` (or `om`) on `PATH` (falling back to `npx -y omega-harness`), sets `OM_PROVIDER=ollama`, `OM_MODEL=<model>`, `OLLAMA_HOST=<host>`, and `OLLAMA_NUM_CTX=<ctx>`, and spawns the interactive CLI.

## Links
- **Repository:** https://github.com/code10/OMega
- **npm Package:** https://www.npmjs.com/package/omega-harness
- **ACP Registry PR:** https://github.com/agentclientprotocol/registry/pull/839
- **Icon assets:** Full-color SVG/PNG available in `src/gateway/public/om.svg` and `src/gateway/public/om.png`

If the maintainers are open to including OMega in `ollama launch`, I'm happy to open a PR implementing `cmd/launch/omega.go` and golden tests.
