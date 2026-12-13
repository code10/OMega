---
name: state
description: Workflow skill that recaps what the current thread is doing, % progress, blockers, and next step. Use when the user asks "state".
triggers: [user, model]
---

In plain English, remind me what we're doing in this thread and give a crisp, grounded snapshot of where it stands right now.

## Rules
- **Zero tool calls** when the status is clear from the conversation thread (call `git_status` only if uncommitted workspace state is unclear).
- **Compute `%` from real milestones** (`completed / total`), never a vague guess.
- **Hard limit: 4 lines total** in plain English.

## Output Format
- **Goal**: 1 sentence stating the active objective.
- **Progress**: `N% (X/Y)` — Done: `<brief list>` | Left: `<brief list>`.
- **Blockers**: `None` or 1-line description of what is blocked / waiting on the user.
- **Next**: 1 concrete immediate step.
