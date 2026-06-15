---
description: Create agent-aware implementation plan with codebase analysis, Concern→Path Map, and agent-tagged tasks
---
# Plan (Agent-Aware)

Create a detailed, self-contained implementation plan that captures all codebase patterns, conventions, and context needed to implement a feature in a single pass. Tasks are tagged with domain agent assignments.

**Core Philosophy**: A great plan contains everything needed to implement without asking further questions.

**Golden Rule**: If you would need to search the codebase during implementation, capture that knowledge NOW.

---

## Phase 0 — DETECT

Determine input type from the arguments:

| Input Pattern | Action |
|---|---|
| Path ending in `.prd.md` | Parse PRD, find next pending phase |
| Path to `.md` with "Implementation Phases" | Parse phases, find next pending |
| Free-form text | Proceed directly to Phase 1 |
| Empty / blank | Ask user what feature to plan |

---

## Phase 1 — PARSE

Extract and clarify the feature requirements:

- **What** is being built
- **Why** it matters
- **Who** uses it
- **Where** it fits in the codebase

### Complexity Assessment

| Level | Indicators |
|---|---|
| **Small** | Single file, isolated change, <100 lines |
| **Medium** | Multiple files, follows existing patterns, 100-500 lines |
| **Large** | Cross-cutting concerns, new patterns, 500+ lines |
| **XL** | Architectural changes, new subsystems, consider splitting |

### Ambiguity Gate

If any of these are unclear, **STOP and ask the user**:
- The core deliverable is vague
- Success criteria are undefined
- There are multiple valid interpretations
- Technical approach has major unknowns

---

## Phase 2 — EXPLORE

Use the "scout" agent via the subagent tool to gather codebase intelligence across 8 categories:

1. Similar implementations
2. Naming conventions
3. Error handling
4. Logging patterns
5. Type definitions
6. Test patterns
7. Configuration
8. Dependencies

Then trace 5 analysis paths: entry points, data flow, state changes, contracts, patterns.

### Concern → Path Map

Map this repo's layout to the five domain agent concerns:

| concern      | paths (globs)                                  |
|-------------|------------------------------------------------|
| database    | [resolved from repo]                            |
| backend     | [resolved from repo]                            |
| frontend    | [resolved from repo]                            |
| test-writer | [resolved from repo]                            |
| docs        | [resolved from repo]                            |

This map feeds the `scope:` field on every task.

---

## Phase 3 — RESEARCH

If the feature involves external libraries or unfamiliar technology, research docs and best practices. Skip if using established internal patterns.

---

## Phase 4 — DESIGN

Document UX before/after (or "N/A — internal change").

---

## Phase 5 — ARCHITECT

- **Approach**: High-level strategy
- **Alternatives Considered**: What was rejected and why
- **Scope**: What WILL be built
- **NOT Building**: Explicit out-of-scope list

---

## Phase 6 — GENERATE

Write the full plan to `.pi/plans/{kebab-case-feature-name}.plan.md`:

```bash
mkdir -p .pi/plans
```

### Task Format

Each task uses this structure:

```markdown
### Task T1 — [Name]
```yaml
id: T1
agent: database | backend | frontend | test-writer | docs
scope:
  - "[globs from Concern → Path Map]"
depends_on: []
validation: "[command]"
parallelizable: false
```
**Goal:** [What to do and why]

**Mirror:** [Pattern to follow, with file:lines]

**Acceptance:**
- [Criterion 1]
- [Criterion 2]

**IMPORTS**: [Required imports]
**GOTCHA**: [Known pitfall to avoid]
```

Order tasks by dependency: database → backend → frontend → test-writer → docs.

Include an Agent Assignments summary table:

| task | agent       | scope           | depends_on | validation |
|------|-------------|-----------------|------------|------------|
| T1   | [agent]     | [scope globs]   | —          | [command]  |
| T2   | [agent]     | [scope globs]   | T1         | [command]  |

---

## Output

Report to user:

```
## Plan Created

- **File**: .pi/plans/{name}.plan.md
- **Complexity**: [level]
- **Scope**: [N files, M tasks]
- **Key Patterns**: [top 3 discovered patterns]
- **Confidence Score**: [1-10]
- **Agent Distribution**: [e.g. "2 backend, 1 database, 1 test-writer, 1 docs"]

> Next step: Run `/implement-team .pi/plans/{name}.plan.md` to execute this plan.
```

---

## Verification

Before finalizing, verify:

- [ ] Every task has id, agent, scope, depends_on, validation, Goal, Mirror, Acceptance
- [ ] No task requires additional codebase searching
- [ ] Import paths are specified
- [ ] Every task's scope ⊆ its agent's Concern → Path Map row
- [ ] Agent Assignments table matches task blocks
- [ ] Tasks ordered by dependency
- [ ] A developer unfamiliar with this codebase could implement using ONLY this plan

$@
