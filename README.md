# my-pi

A lightweight coding agent and task orchestrator for [pi](https://github.com/badlogic/pi-mono), the minimal terminal coding harness.

35 files, ~4,300 lines of TypeScript, 5 agents, 6 workflow prompts, 12 commands.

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
| `/board-all` | Text | Cross-project tasks by phase |
| `/exec-status` | TUI (live) | Worker/reviewer progress, auto-updates |
| `/stats` | TUI | Outcome metrics with bar charts |
| `/projects` | TUI | Project dashboard with navigation |
| `/context` | TUI | Token usage visualization |
| `/task` | Text | Task CRUD (create, list, show, plan, exec, move) |
| `/queue` | Text | Queue automation (start, stop, status) |
| `/quick` | Action | Single worker+reviewer, no planning |
| `/route` | Text | Auto-classify task complexity |
| `/memory` | Text | View project memories |
| `/pr` | Action | Create GitHub PR from completed task |

## Features

### Core
- 5-phase pipeline: backlog → ready → executing → complete → archived
- State machine with transition guards (need criteria to move to ready)
- JSON file-backed task store in `.pi/tasks/`
- FIFO queue with WIP=1 and auto-dispatch on completion
- Task breakdown into subtasks with auto-archive of parent

### Execution
- **Direct execution** — Spawns worker/reviewer processes directly, bypasses main LLM (40-50% token savings)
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
- **Execution progress** — Live-updating overlay with worker/reviewer status
- **Stats dashboard** — Bar charts for success rate and gate failures
- **Project dashboard** — Cross-project view with per-project task counts
- **Context visualization** — Token usage breakdown with colored bars
- **tmux pane** — Side pane streams agent activity during execution

### Integration
- **Cross-project registry** — Register projects, unified view via `/board-all`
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
  m → move between phases
/exec-status                            # watch live progress
/stats                                  # see metrics
/pr                                     # create PR
```

## Execution Flow

```
/board → press 'e' → executeTaskDirectly()
                      ├── worktree.create(taskId)     → ../project-worktrees/TASK-N/
                      ├── openTaskPane()              → tmux side pane
                      ├── runTaskChain()
                      │   ├── runAgent(worker)        → pi --mode json (in worktree)
                      │   └── runAgent(reviewer)      → pi --mode json (in worktree)
                      ├── verdict == APPROVE?
                      │   ├── yes → squash-merge → complete → record outcome → next task
                      │   └── no  → back to ready, worktree preserved for rework
                      └── closePane()
```

## Not Yet Implemented

### High Priority
- **Background execution** — Tasks block the main session (worktrees enable it, async dispatch not wired)
- **Parallel execution (WIP > 1)** — Queue limited to 1 concurrent task
- **Real token counts** — `/context` uses estimates, not actual pi state values
- **End-to-end testing** — Full flow hasn't been tested as a complete workflow

### Medium Priority
- **Stack auto-detection** — Auto-configure reviewer gates per project language/framework
- **Notifications** — Alert when tasks complete (terminal bell, tmux, Telegram)
- **Handoff prompts** — Generate continuation context for fresh sessions
- **Provider failover** — Retry with backoff, circuit breaker
- **Token budget enforcement** — Hard per-agent limits (guidance only today)

### Low Priority
- **Web UI** — Browser-based kanban and execution streaming
- **Subagent pool** — Long-lived agents on Unix sockets (no cold start)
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
├── .task-counter.json     # ID counter
├── outcomes.jsonl         # completion metrics
├── memory.jsonl           # co-edit patterns
└── .repo-map-cache.json   # file graph cache
```

## License

MIT
