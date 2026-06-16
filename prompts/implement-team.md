---
description: Execute an agent-tagged plan by delegating each task to its assigned domain agent, validating after each
---
# Implement (Orchestrator)

Execute a plan file step-by-step with continuous validation. Every change is verified immediately — never accumulate broken state.

**Core Philosophy**: Validation loops catch mistakes early. Run checks after every change.

**Golden Rule**: If a validation fails, fix it before moving on. Never accumulate broken state.

**Orchestrator Rule**: The orchestrator does NOT edit files. It delegates each task to the assigned domain agent, validates the result, and re-delegates on failure.

---

## Phase 0 — DETECT

### Package Manager Detection

| File Exists | Package Manager | Runner |
|---|---|---|
| `bun.lockb` | bun | `bun run` |
| `pnpm-lock.yaml` | pnpm | `pnpm run` |
| `yarn.lock` | yarn | `yarn` |
| `package-lock.json` | npm | `npm run` |
| `pyproject.toml` or `requirements.txt` | uv / pip | `uv run` or `python -m` |
| `Cargo.toml` | cargo | `cargo` |
| `go.mod` | go | `go` |

Note available validation commands: type-check, lint, test, build.

---

## Phase 1 — LOAD

Read the plan file from the arguments.

Extract: Summary, Concern → Path Map, Patterns to Mirror, Files to Change, Step-by-Step Tasks (with agent/scope/validation metadata), Agent Assignments, Validation Commands, Acceptance Criteria.

If the file doesn't exist or isn't a valid plan:
```
Error: Plan file not found or invalid.
Run /plan-team <feature-description> to create a plan first.
```

---

## Phase 2 — PREPARE

### Git State

```bash
git branch --show-current
git status --porcelain
```

| Current State | Action |
|---|---|
| On feature branch | Use current branch |
| On main, clean working tree | Create feature branch: `git checkout -b feat/{plan-name}` |
| On main, dirty working tree | **STOP** — Ask user to stash or commit first |

---

## Phase 3 — EXECUTE

**CRITICAL: You are the ORCHESTRATOR. You must NOT use write or edit tools yourself. You MUST
delegate every implementation task to a domain agent using the subagent tool. If you catch
yourself about to edit a file, STOP — that is the agent's job.**

### Parse Tasks

From the plan's Step-by-Step Tasks section, collect all Task blocks in document order. Parse the YAML metadata (id, agent, scope, depends_on, validation, parallelizable) and the prose fields (Goal, Mirror, Acceptance).

### Delegation Loop

Build a task graph from the plan's `depends_on` fields. Repeat the following until every task is `done`:

#### Step A — Compute the READY frontier

A task is READY when it is not yet `done` and every task listed in its `depends_on` is `done`. Collect all READY tasks.

#### Step B — Partition the frontier

Split the READY frontier into two groups:

| Group | Condition |
|---|---|
| **parallel candidates** | `parallelizable: true` AND their `scope` globs are DISJOINT from every other candidate's globs (no overlapping paths) |
| **serial queue** | `parallelizable: false`, OR scope globs overlap with another candidate's globs, OR only one task is ready |

Scope disjointness check: for each pair of parallel candidates, verify that no glob in one task's `scope` can match any path also matched by a glob in the other task's `scope`. If there is any potential overlap, move both tasks to the serial queue for this round.

#### Step C — Dispatch parallel candidates

If there are two or more parallel candidates, take up to `MAX_PARALLEL_TASKS` of them and fire a **single `subagent` call in `parallel` mode**:

```
subagent(
  mode: "parallel",
  tasks: [
    {
      agent: "<agent-for-task-N>",
      task: "Task <id>: <heading>\nGoal: <Goal>\nScope (you may ONLY modify these paths): <scope globs>\nMirror these patterns: <Mirror>\nAcceptance criteria: <Acceptance bullets>\nValidation command: <validation>\nWhen done, report files changed, validation result, and any OPEN QUESTION."
    },
    ...one entry per parallel candidate, up to MAX_PARALLEL_TASKS...
  ]
)
```

**Do NOT implement any task yourself. Only use the subagent tool.**

If more parallel candidates remain beyond `MAX_PARALLEL_TASKS`, leave them READY — they will be picked up in the next frontier round.

#### Step D — Validate each parallel result independently

When the parallel batch returns, validate EACH task's result on its own:

1. Run the task's `validation` command.
2. Run the plan's global validation levels (static → unit → build → integration → edge).
3. Run `git diff --name-only` and confirm every changed path matches THAT task's `scope` globs.
4. **Pass:** mark the task `done`.
5. **Fail / out-of-scope / OPEN QUESTION:** re-delegate the SAME task to the SAME agent with the failure detail appended. After 2 retries, stop and surface to user. Do not block passing tasks — mark those `done` immediately.
   - Files outside scope: revert those files (`git checkout -- <file>`), re-delegate with scope reminder.
   - OPEN QUESTION: surface to user, do not proceed with that task until resolved.

#### Step E — Dispatch serial queue

For each task remaining in the serial queue (one at a time, in document order):

1. **Delegate** — Use the **subagent tool** with `mode: "single"` and the task's `agent` field. Pass this prompt:

   ```
   Task <id>: <heading>
   Goal: <Goal>
   Scope (you may ONLY modify these paths): <scope globs>
   Mirror these patterns: <Mirror>
   Acceptance criteria: <Acceptance bullets>
   Validation command: <validation>
   When done, report files changed, validation result, and any OPEN QUESTION.
   ```

   **Do NOT implement the task yourself. Only use the subagent tool.**

   > Single mode is the fallback for any task that is `parallelizable: false`, has a dependency not yet satisfied, or whose scope overlaps with another ready task's scope.

2. **Validate** — After the agent returns:
   - Run the task's `validation` command.
   - Run the plan's global validation levels (static → unit → build → integration → edge).
   - Run `git diff --name-only` and confirm every changed path matches the task's `scope` globs.
   - **Pass:** mark the task `done`.
   - **Fail / out-of-scope / OPEN QUESTION:** re-delegate the SAME task to the SAME agent with the failure detail appended. After 2 retries, stop and surface to user.
   - Files outside scope: revert those files (`git checkout -- <file>`), re-delegate with scope reminder.
   - OPEN QUESTION: surface to user, do not proceed until resolved.

3. **Track progress** — Log after every completed task (parallel or serial):

   ```
   [done] Task <id>: <heading> — agent: <agent> — complete
   ```

#### Step F — Advance

After Steps D and E complete, recompute the READY frontier (Step A) and repeat until all tasks are `done`.

### Handling Agent Responses

- OPEN QUESTION: surface to user, do not proceed with the affected task until resolved.
- Files outside scope: revert those files (`git checkout -- <file>`), re-delegate with scope reminder.

---

## Phase 4 — VALIDATE

Run all validation levels. Fix issues at each level before proceeding.

1. **Static Analysis** — Type checking + linting (zero errors)
2. **Unit Tests** — All tests pass, new tests written
3. **Build** — Zero errors
4. **Integration Tests** — If applicable
5. **Edge Cases** — From the plan's testing strategy

For failures, identify which agent's concern the failure falls under and delegate the fix to that agent.

---

## Phase 5 — REPORT

Write report to `.pi/plans/reports/{plan-name}-report.md`:

```markdown
# Implementation Report: [Feature Name]

## Tasks Completed

| # | Task | Agent | Status | Notes |
|---|---|---|---|---|

## Validation Results

| Level | Status | Notes |
|---|---|---|

## Files Changed

| File | Action | Lines | Agent |
|---|---|---|---|

## Deviations from Plan
[List or "None"]

## Issues Encountered
[List or "None"]
```

---

## Phase 6 — OUTPUT

Report to user:

```
## Implementation Complete

- **Plan**: [plan file path]
- **Branch**: [current branch name]
- **Status**: All tasks complete

### Validation Summary
| Check | Status |
|---|---|
| Type Check | ✓ |
| Lint | ✓ |
| Tests | ✓ (N written) |
| Build | ✓ |

### Agent Summary
| Agent | Tasks | Status |
|---|---|---|
| database | N | ✓ |
| backend | N | ✓ |
| frontend | N | ✓ |
| test-writer | N | ✓ |
| docs | N | ✓ |

### Files Changed
- [N] files created, [M] files updated

### Deviations
[Summary or "None — implemented exactly as planned"]

> Next step: Run /review to review changes, or /pr to create a pull request.
```

---

## Success Criteria

- **TASKS_COMPLETE**: All tasks executed via domain agents
- **TYPES_PASS**: Zero type errors
- **LINT_PASS**: Zero lint errors
- **TESTS_PASS**: All tests green, new tests written
- **BUILD_PASS**: Build succeeds
- **SCOPE_CLEAN**: All edits within declared task scopes
- **REPORT_CREATED**: Implementation report saved

$@
