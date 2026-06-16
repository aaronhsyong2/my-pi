# my-pi

A lightweight coding agent and task orchestrator for [pi](https://github.com/badlogic/pi-mono), the minimal terminal coding harness.

40 files, ~5,800 lines of TypeScript, 10 agents, 18 workflow prompts, 12 commands.

## Agents

Specialized agent definitions that run as isolated pi processes.

### Pipeline Agents (execution chain)

| Agent | Model | Purpose |
|-------|-------|---------|
| **scout** | Haiku | Fast codebase recon, returns compressed context for handoff |
| **planner** | Sonnet | Read-only implementation plans from scout findings |
| **worker** | Sonnet | Implements code with continuous verification, WIP commits, progress tracking |
| **reviewer** | Sonnet | Quality gates (build, lint, types, tests, secrets), squash-commits on approval |
| **tester** | Sonnet | TDD — writes failing tests first, mutation verification |

### Domain Agents (agent-tagged plans)

Ported from [claude-config](https://github.com/ayong/claude-config). Used by `/plan-team` and `/implement-team` for delegated implementation.

| Agent | Model | Purpose |
|-------|-------|---------|
| **backend** | Sonnet | Server-side logic, APIs, services |
| **frontend** | Sonnet | Client/UI code, components, pages |
| **database** | Sonnet | Schema, migrations, data layer |
| **test-writer** | Sonnet | Test writing — unit, integration, e2e |
| **docs** | Sonnet | Documentation updates (no bash) |

## Workflow Prompts

### Execution Chains (Pi-native)

| Command | Chain | Use For |
|---------|-------|---------|
| `/build <desc>` | scout → planner → worker → reviewer | New features (asks clarifying questions first) |
| `/fix <desc>` | scout → worker → reviewer | Bug fixes |
| `/tdd <desc>` | scout → tester → worker → reviewer | Test-driven development |
| `/refactor <desc>` | scout → planner → worker → reviewer | Refactoring with full review |
| `/review` | reviewer | Review recent changes |
| `/quick <desc>` | worker → reviewer | Trivial fixes, no planning |

### Agent-Delegated Workflows (ported from claude-config)

| Command | Purpose | Use For |
|---------|---------|---------|
| `/plan-team <desc>` | Create agent-tagged implementation plan | Features with clear scope |
| `/implement-team <plan>` | Execute plan by delegating to domain agents | After `/plan-team` produces a plan |

### Idea-to-Implementation Pipeline (ported from claude-config)

| Command | Purpose | Use For |
|---------|---------|---------|
| `/grill-me` | Stress-test a plan or design | Before committing to an approach |
| `/grill-with-docs` | Grill against domain model, update CONTEXT.md/ADRs | When domain language matters |
| `/to-prd` | Synthesize conversation into PRD (GitHub issue) | After grilling reaches consensus |
| `/to-issues` | Break PRD into vertical slice issues | After PRD is published |
| `/triage` | Classify + write agent brief on GitHub issues | Incoming bugs and feature requests |
| `/pick-up #N` | Route triaged issue to right workflow | Starting work on an issue |
| `/diagnose` | 6-phase bug diagnosis loop | Hard bugs and regressions |

### Methodology & Architecture (ported from claude-config)

| Command | Purpose | Use For |
|---------|---------|---------|
| `/tdd-guide` | Interactive TDD methodology (red-green-refactor) | When user drives TDD interactively |
| `/improve-architecture` | Find deepening opportunities in codebase | Architecture improvement |
| `/zoom-out` | Step back, get higher-level perspective | Unfamiliar code areas |
| `/project-docs` | Manage docs/ with consistent structure | Documentation lifecycle |

## Commands

| Command | Type | Description |
|---------|------|-------------|
| `/board` | TUI | Kanban board with vim keys (hjkl) |
| `/worker-status` | TUI (live) | Worker pool agent status, usage, auto-updates |
| `/stats` | TUI | Outcome metrics with bar charts |
| `/projects` | TUI | Project dashboard with fuzzy picker, cross-project board |
| `/context` | TUI | Token usage visualization |
| `/task` | Text | Task CRUD (create, list, show, plan, exec, move) |
| `/queue` | Text | Queue automation (start, stop, status) |
| `/quick` | Action | Single worker+reviewer, no planning |
| `/route` | Text | Auto-classify task complexity |
| `/memory` | Text | View project memories |
| `/cancel` | Action | Cancel the currently executing agent |
| `/pr` | Action | Create GitHub PR from completed task |

## Observability

Passive live telemetry for pi sessions. Captures turns, tool calls, tokens, and cost with zero prompt overhead. A swimlane view lets you watch 2-3 concurrent agents side by side in real time.

**How it works:** The `observability` extension auto-starts a standalone collector process (`collector.ts`) when the first pi session opens and self-stops when the last session closes (10 s grace + 35 s crash-reaper). Multiple concurrent pi sessions share one collector; events are keyed by `(session_id, seq)` so they never collide.

**Dashboard:** Open `http://127.0.0.1:7333/` (or your `OBS_PORT`) in any browser. The SSE stream replays the last 200 events on connect, then pushes live.

**Config:** Set `OBS_PORT` env to override the default port (7333), or `OBS_DB` to relocate the database (default `~/.pi/obs/obs.db`; an override is honored only if it resolves under your home dir). On reconnect the dashboard replays only recent (last 30 min) or still-live sessions; the collector prunes events older than 24h on startup, so the view and DB stay bounded.

**Security:** The collector binds `127.0.0.1` only. The destructive endpoints (`/shutdown`, `/clear`) require an `X-Obs-Token` header; the token is generated once at `~/.pi/obs/token` (mode 0600) and read by the extension automatically — `/observe stop|clear` handle it for you. The SSE feed is capped at 50 clients. System prompts are redacted by default; set `OBS_CAPTURE_PROMPT=1` to store raw prompt text.

**Grouping & lifecycle:** Sessions carry an `agent` label and a `root` (the main session that spawned them). The swimlane groups by root (toggle Root / Project / Flat); each main session pins first with its subagents nested beneath. Liveness is lease-based (presence), and ended sessions retire to a collapsible "Ended" drawer.

**Control commands:**

| Command | Description |
|---------|-------------|
| `/observe status` | Print port, pid, uptime, active lease count, session IDs, and total event count. Prints "collector not running" if unreachable. |
| `/observe stop` | POST `/shutdown` to end the collector immediately (instead of waiting for the idle reaper). |
| `/observe open` | Print the dashboard URL and best-effort launch `xdg-open` / `open` without blocking. |
| `/observe clear` | POST `/clear` to wipe all events + leases and reset connected dashboards. |

See [`extensions/observability/README.md`](extensions/observability/README.md) for the full usage guide (architecture, dashboard grouping, config, security, troubleshooting).

## Features

### Core
- 5-phase pipeline: backlog → ready → executing → complete → archived
- State machine with transition guards (need criteria to move to ready)
- JSON file-backed task store in `.pi/tasks/`
- FIFO queue with parallel execution across projects and auto-dispatch on completion
- Task breakdown into subtasks with auto-archive of parent
- **Stateless store pattern** — no singleton state; every operation creates a fresh store scoped to the correct project cwd

### Execution
- **Background execution** — Tasks run in the background; user retains full session control. Completion notifications via file-based pickup on `/board` open and session start
- **Worker pool** — RPC-based agent pool with persistent context, proper state tracking (starting/idle/streaming/dead), and per-agent usage metrics
- **Direct execution** — Spawns worker/reviewer through pool, bypasses main LLM (40-50% token savings)
- **Git worktree isolation** — Each task runs in `../project-worktrees/TASK-N/`, squash-merge on approve
- **WIP commits** — Worker commits incrementally, reviewer squashes into one clean commit
- **Progress tracking** — Worker writes `<TASK-ID>-progress.md` for crash recovery
- **Stuck detection** — Tasks executing > 30min flagged on board open
- **Domain agent delegation** — `/implement-team` delegates to specialized agents (backend, frontend, database, test-writer, docs) with scope enforcement

### Quality
- **Reviewer gates** — Build, lint, types, tests, secret scan must all pass
- **Worker verification loop** — Tests after each step, 30 tool call guard
- **Mutation testing** — Tester generates targeted mutations to verify test quality
- **Secret scanning** — Checks for leaked credentials in changed files

### Intelligence
- **Repo map** — File/import graph via find+grep, cached per git commit, injected into context
- **Project memory** — Cross-session co-edit patterns and failure lessons (JSONL)
- **Outcome tracking** — Task metrics: success rate, duration, gate failures, retries
- **Intelligent routing** — Heuristic classifier suggests workflow per task

### TUI
- **Kanban board** — 4-column board, vim keys, bordered task detail with fixed-height scroll
- **Worker pool status** — Live-updating overlay querying pool state directly (no log parsing)
- **Stats dashboard** — Bar charts for success rate and gate failures
- **Project dashboard** — Cross-project view with per-project task counts, fuzzy picker for adding projects
- **Context visualization** — Token usage breakdown with colored bars
- **Shared BoxFrame** — Reusable box-drawing primitives (row, divider, hintBar) across all TUI components
- **tmux pane** — Side pane streams agent activity during execution

### Integration
- **Cross-project registry** — Register projects via fuzzy picker, navigate and execute from any project
- **Shared board actions** — Board action handling (create, move, exec, cancel, plan, break) extracted into shared module used by both `/board` and `/projects`
- **GitHub PR** — `/pr` creates PR from completed task via `gh` CLI
- **Claude Code** — `/plan-tasks` command for Opus-level planning
- **Auto-registration** — Projects registered on pi session start

## Install

```bash
git clone <this-repo> ~/github/personal/my-pi
cd ~/github/personal/my-pi
bash install.sh
```

Symlinks into pi's discovery paths:
- `agents/*.md` → `~/.pi/agent/agents/`
- `prompts/*.md` → `~/.pi/agent/prompts/`
- `extensions/task-orchestrator/` → `~/.pi/agent/extensions/task-orchestrator`
- `extensions/observability/` → `~/.pi/agent/extensions/observability`
- `keybindings.json` → `~/.pi/agent/keybindings.json`
- `commands/plan-tasks.md` → `~/.claude/commands/plan-tasks.md`

Uninstall: `bash install.sh --uninstall`

After installing, run `/reload` in pi.

## Prerequisites

- [pi](https://github.com/badlogic/pi-mono) installed and authenticated
- The [subagent extension](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent/examples/extensions/subagent) installed

## Workflow

### Pi-native execution
```
/task create Add input validation       # create task
/board                                  # open kanban
  p → plan task (scout → planner)
  e → execute (worker → reviewer in worktree)
/worker-status                          # watch live pool status
/stats                                  # see metrics
/pr                                     # create PR
```

### Idea-to-implementation pipeline (ported from Claude Code)
```
/grill-me        → stress-test the idea (conversation)
/to-prd          → synthesize into PRD (GitHub issue)
/to-issues       → break into vertical slices (GitHub issues)
/triage          → classify + write agent brief (labels + comment)
/pick-up #N      → route to right workflow:
  ├── bug        → /diagnose (6-phase loop)
  └── enhancement
      ├── clear  → /plan-team → /implement-team (delegated to domain agents)
      └── unclear → /build (interactive)
```

### Claude Code planning → Pi execution
```
Claude Code (Opus):                     Pi (Sonnet/Haiku):
  /plan-tasks add rate limiting    →    /board shows tasks in Ready
                                        /queue start auto-executes
                                        worker → reviewer → done
```

### Cross-project
```
/projects                               # open project dashboard
  a → add project (fuzzy picker)
  d → remove project
  Enter → open project board
    e → execute in that project's cwd
    q → back to project dashboard
```

## Execution Flow

```
/board → press 'e' → launchExecution() [background]
                      ├── executeTaskDirectly(taskId, cwd)
                      │   ├── createTaskStore(cwd)     → fresh store for correct project
                      │   ├── worktree.create(taskId)  → ../project-worktrees/TASK-N/
                      │   ├── openTaskPane()            → tmux side pane
                      │   ├── runTaskChain(pool, ...)
                      │   │   ├── pool.spawn(worker)    → pi --mode rpc (in worktree)
                      │   │   └── pool.spawn(reviewer)  → pi --mode rpc (in worktree)
                      │   ├── verdict == APPROVE?
                      │   │   ├── yes → squash-merge → complete → record outcome → next task
                      │   │   └── no  → back to ready, worktree preserved for rework
                      │   └── writeExecResult() → .pi/tasks/last-exec-result.json
                      └── session continues (non-blocking)
```

## Not Yet Implemented

### High Priority
- **Real token counts** — `/context` uses estimates, not actual pi state values
- **End-to-end testing** — Full flow hasn't been tested as a complete workflow

### Medium Priority
- **Stack auto-detection** — Auto-configure reviewer gates per project language/framework
- **Handoff prompts** — Generate continuation context for fresh sessions
- **Provider failover** — Retry with backoff, circuit breaker
- **Token budget enforcement** — Hard per-agent limits (guidance only today)
- **Path validation** — Validate cross-project paths against allowed directories
- **Project context events** — Emit events on project focus/exec for extension interop

### Low Priority
- **Web UI** — Browser-based kanban and execution streaming
- **A2A protocol** — Agent-to-agent communication with human approval
- **Prompt optimization** — Automatic prompt tuning from outcome data
- **Full tree-sitter repo map** — AST-parsed symbol graph with PageRank
- **File locking** — Single-owner per file for parallel execution

## Architecture

```
~/.pi/agent/
├── agents/              → symlink → my-pi/agents/
├── prompts/             → symlink → my-pi/prompts/
├── extensions/
│   ├── task-orchestrator/ → symlink → my-pi/extensions/task-orchestrator/
│   ├── observability/     → symlink → my-pi/extensions/observability/
│   └── subagent/          → symlink → pi-mono examples
└── keybindings.json     → symlink → my-pi/keybindings.json

~/.pi/obs/
├── obs.db               # SQLite event store (WAL mode)
└── spawn.lock           # O_EXCL lock used during collector startup

~/.claude/commands/
└── plan-tasks.md        → symlink → my-pi/commands/plan-tasks.md

Per-project:
<project>/.pi/tasks/
├── TASK-N.json            # task data
├── TASK-N-progress.md     # crash recovery
├── TASK-N-live.log        # tmux pane log
├── last-exec-result.json  # background execution result (consumed on next board/session)
├── .task-counter.json     # ID counter
├── outcomes.jsonl         # completion metrics
├── memory.jsonl           # co-edit patterns
└── .repo-map-cache.json   # file graph cache

<project>/.pi/plans/       # agent-tagged plans from /plan-team
├── feature-name.plan.md
└── reports/
    └── feature-name-report.md

Extension modules:
extensions/task-orchestrator/
├── index.ts               # entry point, commands, tools, event handlers
├── board-actions.ts       # shared board action handler (create, move, exec, cancel, plan, break)
├── board.ts               # KanbanBoard TUI component
├── tui-frame.ts           # BoxFrame — shared box-drawing primitives
├── tui-projects.ts        # ProjectDashboardComponent
├── tui-picker.ts          # PickerComponent — fuzzy filterable list
├── tui-worker-status.ts   # WorkerStatusComponent — live pool status
├── tui-stats.ts           # StatsDashboardComponent
├── context-viz.ts         # ContextVizComponent — token usage
├── worker-pool/
│   ├── types.ts           # RpcAgentState, UsageStats, PoolEntry, etc.
│   ├── rpc-agent.ts       # RpcAgent — pi --mode rpc subprocess wrapper
│   └── pool.ts            # AgentPool — spawn, send, kill, list, usage tracking
├── task-store.ts          # file-backed TaskStore (stateless, cwd per call)
├── state-machine.ts       # phase transition guards
├── queue-manager.ts       # FIFO dispatcher (in-memory, WIP=1)
├── direct-exec.ts         # runTaskChain via worker pool
├── project-registry.ts    # cross-project registry (~/.pi/projects.json)
├── outcome-store.ts       # completion metrics (outcomes.jsonl)
├── project-memory.ts      # co-edit pattern extraction
├── repo-map.ts            # file/import graph builder
├── worktree.ts            # git worktree create/merge/cleanup
├── tmux-pane.ts           # tmux side pane management
├── github-pr.ts           # PR creation via gh CLI
└── types.ts               # shared type definitions
```

## License

MIT
