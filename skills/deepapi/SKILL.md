---
name: deepapi
description: Fast, structured web extraction, scraping, and live API querying using the lowest-overhead tool first.
disable-model-invocation: false
triggers: [user, model]
---

# DeepAPI Workflow

Always pick the **fastest, lowest-token tool** that can retrieve the target data, and return clean structured output.

## Tool Escalation Ladder (Fast → Heavy)
1. **`http_request`** (preferred): Use first for REST, GraphQL, JSON, XML, or RSS endpoints. Set explicit `Accept: application/json` headers and inspect HTTP status + `Content-Type`.
2. **`fetch_page`**: Use for static HTML pages, documentation, or articles when no API endpoint exists.
3. **`browser_inspect` → `browser_act` → `browser_close`**: Use **only** for JS-rendered SPAs or interactive flows. Always call `browser_close` when finished.

## Execution Rules
1. Check `browse-web.md` and `scraping.md` in this skill's `references/` only when you need custom payload or rate-limit templates.
2. **Rate limits & retries**: On HTTP `429` or `503`, respect `Retry-After` (or brief backoff) up to 2 retries. If gated by login or CAPTCHA, stop and report the block clearly — never attempt to bypass it.
3. **No raw HTML dumps**: Extract only the fields requested by the user into concise, valid JSON (or a compact summary table).
4. **Pagination**: Follow `next` / cursor / page links only up to the requested limit (default max 3 pages unless asked for more).

## Output Format
- **Source**: Endpoint or URL queried + HTTP status.
- **Data**: Clean JSON block (or concise structured bullet list) with only the requested fields.
- **Notes**: Rate limits, truncation, or missing fields (omit if none).
