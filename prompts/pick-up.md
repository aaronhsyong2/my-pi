---
description: Pick up a triaged GitHub issue and route to the right plan/execute workflow
---
# Pick Up

Take a triaged issue off the board and route it to the right workflow based on its labels and agent brief.

Use `gh` CLI for all GitHub issue operations.

## Process

### 1. Fetch the issue

Read the argument as an issue reference (number, URL, or path). Fetch via `gh issue view`.

If no argument given, query for issues labeled `ready-for-agent` or `ready-for-human`, present them, and let the user pick.

### 2. Validate triage state

The issue must have both a category label and a state label:

- **Category:** `bug` or `enhancement`
- **State:** `ready-for-agent` or `ready-for-human`

If either label is missing, stop and tell the user to run `/triage` on the issue first.

### 3. Find the agent brief

Look for an "Agent Brief" comment on the issue. Extract: summary, current/desired behavior, acceptance criteria, out of scope.

If no agent brief exists, ask the user whether to proceed with just the issue body or run `/triage` first.

### 4. Check blockers

Read the issue body for a "Blocked by" section. If blocking issues are still open, warn the user and ask whether to proceed anyway.

### 5. Route

| Category | State | Route | Why |
|----------|-------|-------|-----|
| `bug` | `ready-for-agent` | `/diagnose` | Self-contained 6-phase loop. Runs autonomously. |
| `bug` | `ready-for-human` | `/diagnose` | Same loop. Pauses at checkpoints needing human input. |
| `enhancement` | `ready-for-agent` | `/plan-team` → `/implement-team` | Clear acceptance criteria and scope. Plans with agent tags, delegates to domain agents. |
| `enhancement` | `ready-for-human` | `/build` | Triage flagged judgment calls needed. Build's interactive phases resolve ambiguity. |

Present the recommended route and reasoning. Wait for confirmation before invoking.

### 6. Invoke

#### → `/diagnose`
Pass: agent brief summary, current behavior, desired behavior, reproduction steps, acceptance criteria.

#### → `/plan-team`
Pass: agent brief summary as the feature description, acceptance criteria, out of scope, key interfaces.
After `/plan-team` produces a plan file: present plan summary, wait for user confirmation, then invoke `/implement-team <plan-path>`.

#### → `/build`
Pass: full agent brief, why it's `ready-for-human`, acceptance criteria, out of scope.

## Pipeline Context

```
/grill-me        → stress-test the idea (conversation)
/to-prd          → synthesize into PRD (GitHub issue)
/to-issues       → break into vertical slices (GitHub issues)
/triage          → classify + write agent brief (labels + comment)
/pick-up #N      → route to right workflow (this prompt)
  ├── bug        → /diagnose
  └── enhancement
      ├── clear  → /plan-team → /implement-team
      └── unclear → /build
```

$@
