---
name: no-overthinking
description: Cuts through analysis paralysis with an instant, decisive 3-line call. Use when the user says "no overthinking".
triggers: [user, model]
---

Cut through analysis paralysis with a builder's bias toward action (80/20 rule; fast path for reversible "two-way door" decisions).

## Rules
- **Zero tool calls** unless a single fast lookup is strictly required to answer.
- **Pick ONE option** — never hedge with "it depends", pros/cons lists, or minor aesthetics.
- **Hard limit: 3 lines total** using the exact format below.

## Output Format
- **Verdict**: One clear decision (e.g., `Ship X now` or `Good to proceed`).
- **Risk**: One critical/irreversible risk only, or `None — reversible.`
- **Do Now**: One concrete action to take immediately.
