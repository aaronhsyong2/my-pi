# my-pi

A lightweight coding agent and task orchestrator for [pi](https://github.com/badlogic/pi-mono), the minimal terminal coding harness.

38 files, ~5,400 lines of TypeScript, 5 agents, 6 workflow prompts, 12 commands.

## Agents

Specialized agent definitions that run as isolated pi processes.

| Agent | Model | Purpose |
|-------|-------|---------|
| **scout** | Haiku | Fast codebase recon, returns compressed context for handoff |
| **planner** | Sonnet | Read-only implementation plans from scout findings |
| **worker** | Sonnet | Implements code with continuous verification, WIP commits, progress tracking |
| **reviewer** | Sonnet | Quality gates (build, lint, types, tests, secrets), squash-commits on approval |
| **tester** | Sonnet | TDD — writes failing tests first, mutation verification |

## Workflow Prompts

| Command | Chain | Use For |
|---------|-------|---------|
| `/build <desc>` | scout → planner → worker → reviewer | New features (asks clarifying questions first) |
| `/fix <desc>` | scout → worker → reviewer | Bug fixes |
| `/tdd <desc>` | scout → tester → worker → reviewer | Test-driven development |
| `/refactor <desc>` | scout → planner → worker → reviewer | Refactoring with full review |
| `/review` | reviewer | Review recent changes |
| `/quick <desc>` | worker → reviewer | Trivial fixes, no planning |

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

## Features

### Core
- 5-phase pipeline: backlog → ready → executing → complete → archived
- State machine with transition guards (need criteria to move to ready)
- JSON file-backed task store in `.pi/tasks/`
- FIFO queue with WIP=1 and auto-dispatch on completion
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
- `keybindings.json` → `~/.pi/agent/keybindings.json`
- `commands/plan-tasks.md` → `~/.claude/commands/plan-tasks.md`

Uninstall: `bash install.sh --uninstall`

After installing, run `/reload` in pi.

## Prerequisites

- [pi](https://github.com/badlogic/pi-mono) installed and authenticated
- The [subagent extension](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent/examples/extensions/subagent) installed

## Workflow

```
Claude Code (Opus):                     Pi (Sonnet/Haiku):
  /plan-tasks add rate limiting    →    /board shows tasks in Ready
                                        /queue start auto-executes
                                        worker → reviewer → done
```

Or interactively in pi:
```
/task create Add input validation       # create task
/board                                  # open kanban
  p → plan task (scout → planner)
  e → execute (worker → reviewer in worktree)
  x → cancel executing task
  m → move between phases
/worker-status                          # watch live pool status
/stats                                  # see metrics
/pr                                     # create PR
```

Cross-project:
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
- **Parallel execution (WIP > 1)** — Queue limited to 1 concurrent task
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
│   └── subagent/          → symlink → pi-mono examples
└── keybindings.json     → symlink → my-pi/keybindings.json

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
