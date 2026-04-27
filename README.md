# my-pi

A lightweight coding agent and task orchestrator for [pi](https://github.com/badlogic/pi-mono), the minimal terminal coding harness.

## What's Included

### Agents

Specialized agent definitions that run as isolated pi processes via the subagent extension.

| Agent | Model | Role |
|-------|-------|------|
| **scout** | Haiku | Fast codebase recon — returns compressed context for handoff |
| **planner** | Sonnet | Read-only implementation plans from scout findings |
| **worker** | Sonnet | Implements code with continuous verification and WIP commits |
| **reviewer** | Sonnet | Quality gates (build, lint, types, tests, secrets) — squash-commits on approval |
| **tester** | Sonnet | TDD — writes failing tests first, mutation verification |

### Workflow Prompts

Chain templates that orchestrate agents for common tasks.

| Command | Chain | Use For |
|---------|-------|---------|
| `/build <desc>` | scout → planner → worker → reviewer | New features (asks clarifying questions first) |
| `/fix <desc>` | scout → worker → reviewer | Bug fixes |
| `/tdd <desc>` | scout → tester → worker → reviewer | Test-driven development |
| `/refactor <desc>` | scout → planner → worker → reviewer | Refactoring with full review |
| `/review` | reviewer | Review recent changes |
| `/quick <desc>` | worker → reviewer | Trivial fixes, no planning |

### Task Orchestrator Extension

A TUI-based kanban board and task management system.

**Commands:**
- `/board` — Visual kanban board (vim keys: `hjkl` navigate, `Enter` detail, `c` create, `p` plan, `e` execute, `m` move, `b` break down, `q` quit)
- `/task <create|list|show|plan|exec|move>` — Task CRUD
- `/queue <start|stop|status>` — FIFO auto-dispatch
- `/stats` — Task outcome metrics (success rate, duration, gate failures)
- `/route <desc>` — Auto-classify task complexity and suggest workflow
- `/memory [query]` — View project memories (co-edit patterns, failure lessons)

**Pipeline:** backlog → ready → executing → complete → archived

**Features:**
- State machine with transition guards
- Worker makes WIP commits, reviewer squashes on approval
- Crash recovery via per-task progress files
- Stuck detection (30min timeout, prompted on board open)
- Task breakdown into subtasks with auto-archive of parent
- Outcome tracking with JSONL metrics
- Cross-session project memory (co-edit patterns, failure lessons)
- Lightweight repo map (file/import graph, cached per git commit)
- Intelligent routing (heuristic task classifier)

### Claude Code Command

`/plan-tasks <desc>` — Use Claude Code (Opus) for high-level planning, creates task files that pi picks up for execution.

## Install

```bash
git clone <this-repo> ~/github/personal/my-pi
cd ~/github/personal/my-pi
bash install.sh
```

This symlinks everything into pi's discovery paths:
- `agents/*.md` → `~/.pi/agent/agents/`
- `prompts/*.md` → `~/.pi/agent/prompts/`
- `extensions/task-orchestrator/` → `~/.pi/agent/extensions/task-orchestrator`
- `commands/plan-tasks.md` → `~/.claude/commands/plan-tasks.md`

To uninstall: `bash install.sh --uninstall`

After installing, run `/reload` in pi.

## Prerequisites

- [pi](https://github.com/badlogic/pi-mono) installed and authenticated
- The [subagent extension](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent/examples/extensions/subagent) installed (provides process-isolated agent spawning)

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
  e → execute (worker → reviewer)
  m → move between phases
```

## License

MIT
