# my-pi

A lightweight coding agent toolkit for [pi](https://github.com/badlogic/pi-mono), the minimal terminal coding harness.

10 agents, 19 workflow prompts, and a passive observability extension.

## Agents

Specialized agent definitions that run as isolated pi processes.

### Pipeline Agents (execution chain)

| Agent | Model | Purpose |
|-------|-------|---------|
| **scout** | Codex GPT-5.5 medium | Fast codebase recon, returns compressed context for handoff |
| **planner** | Codex GPT-5.5 medium | Read-only implementation plans from scout findings |
| **worker** | Codex GPT-5.5 medium | Implements code with continuous verification, WIP commits, progress tracking |
| **reviewer** | Codex GPT-5.5 medium | Quality gates (build, lint, types, tests, secrets), squash-commits on approval |
| **tester** | Codex GPT-5.5 medium | TDD — writes failing tests first, mutation verification |

### Domain Agents (agent-tagged plans)

Ported from [claude-config](https://github.com/ayong/claude-config). Used by `/plan-team` and `/implement-team` for delegated implementation.

| Agent | Model | Purpose |
|-------|-------|---------|
| **backend** | Codex GPT-5.5 medium | Server-side logic, APIs, services |
| **frontend** | Codex GPT-5.5 medium | Client/UI code, components, pages |
| **database** | Codex GPT-5.5 medium | Schema, migrations, data layer |
| **test-writer** | Codex GPT-5.5 medium | Test writing — unit, integration, e2e |
| **docs** | Codex GPT-5.5 medium | Documentation updates (no bash) |

## Workflow Prompts

### Execution Chains (Pi-native)

Each chain spawns agents via the `subagent` tool.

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

## Install

```bash
git clone <this-repo> ~/github/personal/my-pi
cd ~/github/personal/my-pi
bash install.sh
```

Symlinks into pi's discovery paths:
- `agents/*.md` → `~/.pi/agent/agents/`
- `prompts/*.md` → `~/.pi/agent/prompts/`
- `extensions/observability/` → `~/.pi/agent/extensions/observability`
- `keybindings.json` → `~/.pi/agent/keybindings.json`

Uninstall: `bash install.sh --uninstall`

After installing, run `/reload` in pi.

## Prerequisites

- [pi](https://github.com/badlogic/pi-mono) installed and authenticated
- The [subagent extension](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent/examples/extensions/subagent) installed

## Workflow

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

## Architecture

```
~/.pi/agent/
├── agents/              → symlink → my-pi/agents/
├── prompts/             → symlink → my-pi/prompts/
├── extensions/
│   ├── observability/   → symlink → my-pi/extensions/observability/
│   └── subagent/        → symlink → pi-mono examples
└── keybindings.json     → symlink → my-pi/keybindings.json

~/.pi/obs/
├── obs.db               # SQLite event store (WAL mode)
└── spawn.lock           # O_EXCL lock used during collector startup

Extension modules:
extensions/observability/
├── index.ts             # emit-only hooks, /observe commands, collector spawn
├── collector.ts         # standalone Node proc — node:sqlite store + SSE
├── types.ts             # shared event/type definitions
└── public/              # browser dashboard (index.html, app.js, styles.css)
```

## License

MIT
