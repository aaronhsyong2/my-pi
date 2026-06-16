# Observability Extension

Passive live telemetry for pi sessions. Captures session lifecycle, agent turns,
tool calls, and identity with **zero prompt overhead** — the extension only emits
events, it never injects into the model context. A swimlane dashboard lets you
watch 2–3 concurrent agents (a main session and its subagents) side by side in
real time.

---

## Architecture

```
 pi session ──hooks──▶  index.ts (emit-only)
                          │ batched ObsEvent[] over HTTP (127.0.0.1)
                          ▼
                      collector.ts  ──────▶  node:sqlite  (~/.pi/obs/obs.db)
                   (standalone Node proc)        │
                          │ SSE                   │
                          ▼                       │
                   public/ dashboard ◀───────────┘
```

| Piece | File | Role |
|---|---|---|
| Extension | `index.ts` | Subscribes to pi lifecycle hooks, builds `ObsEvent` envelopes, batches them to the collector. Never throws — telemetry can't crash the agent. |
| Collector | `collector.ts` | Standalone Node process. `node:http` + `node:sqlite` + SSE. One per machine, shared by all sessions. |
| Dashboard | `public/` | Vanilla-JS SSE client. Swimlane grouping, live/ended lanes. |
| Types | `types.ts` | `ObsEvent` discriminated union + RPC message shapes. |

No build step — Node 24 strips the TypeScript at runtime.

---

## Lifecycle (auto start/stop)

You don't start or stop anything manually. The extension manages the collector:

1. **First** pi session to open spawns the collector (detached, behind an
   `O_EXCL` lock so concurrent sessions don't race).
2. Every session **registers a lease** and heartbeats every 15 s.
3. The collector **self-exits** when the last lease is gone: 10 s idle grace +
   a 35 s reaper that evicts leases from crashed sessions.

So the collector lives exactly as long as you have a pi session open, and leaves
no lingering process behind.

---

## Dashboard

Open **`http://127.0.0.1:7333/`** in any browser (use your `OBS_PORT` if set), or
run `/observe open` to launch it.

- **Swimlanes** — one lane per session. The SSE stream replays the last 200
  events on connect, then pushes live.
- **Grouping toggle** — `Root` / `Project` / `Flat`:
  - **Root** (default): each main session pins first, with the subagents it
    spawned nested beneath it.
  - **Project**: group by repo/cwd.
  - **Flat**: every session in a flat list.
- **Liveness** is lease-based (the collector broadcasts a presence frame every
  5 s) — not guessed from the absence of a shutdown event.
- **Ended drawer** — finished sessions retire to a collapsible "Ended" drawer
  after ~15 s so live lanes stay uncluttered.

### Agent labels & parenting

Each session is labelled with an `agent` derived from its system prompt
(`scout`, `planner`, `worker`, `backend`, … or `main`). Subagents inherit their
parent's id via the `OBS_ROOT` env var (the subagent spawn inherits parent env),
which is what powers Root grouping.

---

## Commands

| Command | Description |
|---|---|
| `/observe status` | Print port, pid, uptime, active lease count, session list, total event count. Says "collector not running" if unreachable. |
| `/observe open` | Print the dashboard URL and best-effort launch the browser (`xdg-open` / `open`), non-blocking. |
| `/observe stop` | Immediately shut the collector down (instead of waiting for the idle reaper). Sends the auth token automatically. |
| `/observe clear` | Wipe all events + leases and reset connected dashboards. Sends the auth token automatically. |

---

## Configuration

| Env var | Default | Effect |
|---|---|---|
| `OBS_PORT` | `7333` | Collector listen port (always `127.0.0.1`). |
| `OBS_DB` | `~/.pi/obs/obs.db` | SQLite path. Honored only if it resolves **under your home dir**; otherwise the default is used and a warning is printed. |
| `OBS_CAPTURE_PROMPT` | unset | Set to `1` to store raw system-prompt text. Off by default (a redacted length-only marker is stored instead). |

**Retention:** on reconnect the dashboard replays only recent (last 30 min) or
still-live sessions, and the collector prunes events older than 24 h on startup —
so both the view and the DB stay bounded. Force a wipe with `/observe clear` (or
delete `~/.pi/obs/obs.db*` while no session is running).

---

## Security

This is a localhost dev tool, hardened accordingly:

- Collector **binds `127.0.0.1` only** — never exposed off-box.
- **Destructive endpoints** (`/shutdown`, `/clear`) require an `X-Obs-Token`
  header. The token is generated once at `~/.pi/obs/token` (mode `0600`,
  created with `O_EXCL`) and read automatically by the extension — the
  `/observe stop|clear` commands handle it for you.
- **SSE feed capped at 50 clients** to bound file descriptors / memory.
- **System prompts redacted by default** (see `OBS_CAPTURE_PROMPT`).
- Request bodies capped at 4 MB; static serving is path-traversal guarded; SSE
  broadcasts a whitelisted projection, never raw ingested input.

See `.claude/reviews/observability-local-review.md` for the full review and the
remaining LOW-severity deferrals.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Dashboard shows nothing | Confirm a pi session is open and `/observe status` reports a live lease. Check the port matches `OBS_PORT`. |
| `/observe stop` says "not running" | Collector already exited (no active sessions) — expected. |
| Stale/dead lanes after a crash | The 35 s reaper clears crashed leases; the lane retires to the Ended drawer shortly after. |
| Want a clean slate | `/observe clear`, or stop all sessions and `rm ~/.pi/obs/obs.db*`. |
| Schema/code changed | `./install.sh` → `/reload` → `/observe stop` (respawns the collector with the new code). |

---

## Endpoints (reference)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | — | Liveness signature. |
| GET | `/status` | — | Lease + event counts, session list. |
| GET | `/stream` | — | SSE event stream (scoped replay + live). |
| POST | `/events` | — | Ingest `ObsEvent[]` (extension → collector). |
| POST | `/register` `/heartbeat` `/deregister` | — | Lease lifecycle. |
| POST | `/shutdown` | `X-Obs-Token` | Exit the collector. |
| POST | `/clear` | `X-Obs-Token` | Wipe events + leases. |
