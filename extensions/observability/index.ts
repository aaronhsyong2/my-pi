/**
 * Observability extension — emit-only entry point.
 *
 * Subscribes to pi lifecycle hooks, builds canonical ObsEvent envelopes,
 * and flushes them in batches to the standalone collector process over HTTP.
 *
 * This file contains NO LLM calls and NEVER throws — all errors are swallowed
 * so telemetry cannot crash the agent.
 *
 * Hooks subscribed (confirmed present in task-orchestrator patterns):
 *   session_start, session_shutdown, before_agent_start,
 *   tool_execution_start, tool_execution_end, agent_end
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as childProcess from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type {
  ObsEvent,
  RegisterMsg,
  HeartbeatMsg,
  DeregisterMsg,
  HealthInfo,
} from "./types.js";
export { HEALTH } from "./types.js";

// ─── Config ──────────────────────────────────────────────────────────────────

const PORT = Number(process.env.OBS_PORT) || 7333;
const STATE_DIR = path.join(os.homedir(), ".pi", "obs");
const LOCK_PATH = path.join(STATE_DIR, "spawn.lock");
const TOKEN_PATH = path.join(STATE_DIR, "token");
const COLLECTOR_PATH = path.join(__dirname, "collector.ts");
const FLUSH_INTERVAL_MS = 500;
const FLUSH_BATCH_SIZE = 50;
const HEARTBEAT_INTERVAL_MS = 15_000;
const HEALTH_POLL_INTERVAL_MS = 300;
const HEALTH_POLL_TIMEOUT_MS = 3_000;
const BASE_URL = `http://127.0.0.1:${PORT}`;

// ─── Helpers: HTTP ───────────────────────────────────────────────────────────

/** Fire-and-forget JSON POST. Never throws. */
function postJson(endpoint: string, body: unknown): void {
  try {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: PORT,
        path: endpoint,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(data),
        },
      },
      (res) => {
        // drain response to free socket
        res.resume();
      },
    );
    req.on("error", () => {
      /* swallow — collector may be down, retry on next flush */
    });
    req.write(data);
    req.end();
  } catch {
    /* swallow all errors — telemetry must never crash the agent */
  }
}

/** GET a JSON endpoint and return parsed body, or null on any error. */
function getJson(url: string): Promise<unknown | null> {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port) || 80,
          path: parsed.pathname,
          method: "GET",
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString()));
            } catch {
              resolve(null);
            }
          });
          res.on("error", () => resolve(null));
        },
      );
      req.on("error", () => resolve(null));
      req.setTimeout(2_000, () => {
        req.destroy();
        resolve(null);
      });
      req.end();
    } catch {
      resolve(null);
    }
  });
}

/** Read the shared auth token written by the collector, or null if absent. */
function readToken(): string | null {
  try {
    const t = fs.readFileSync(TOKEN_PATH, "utf8").trim();
    return t || null;
  } catch {
    return null;
  }
}

/** POST to a JSON endpoint; returns true on 2xx, false on any error. */
function postJsonRpc(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const token = readToken();
      const headers: Record<string, number | string> = { "Content-Length": 0 };
      if (token) headers["X-Obs-Token"] = token;
      const req = http.request(
        {
          hostname: parsed.hostname,
          port: Number(parsed.port) || 80,
          path: parsed.pathname,
          method: "POST",
          headers,
        },
        (res) => {
          res.resume();
          res.on("end", () =>
            resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300),
          );
          res.on("error", () => resolve(false));
        },
      );
      req.on("error", () => resolve(false));
      req.setTimeout(2_000, () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    } catch {
      resolve(false);
    }
  });
}

/** GET /health and return parsed body, or null on any error. */
function getHealth(): Promise<HealthInfo | null> {
  return new Promise((resolve) => {
    try {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: PORT,
          path: "/health",
          method: "GET",
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString());
              resolve(parsed as HealthInfo);
            } catch {
              resolve(null);
            }
          });
          res.on("error", () => resolve(null));
        },
      );
      req.on("error", () => resolve(null));
      req.setTimeout(1_000, () => {
        req.destroy();
        resolve(null);
      });
      req.end();
    } catch {
      resolve(null);
    }
  });
}

/** Poll /health until it responds with the right signature or timeout elapses. */
async function pollUntilHealthy(): Promise<boolean> {
  const deadline = Date.now() + HEALTH_POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const h = await getHealth();
    if (h?.name === "my-pi-obs") return true;
    await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
  }
  return false;
}

// ─── Helpers: FS ─────────────────────────────────────────────────────────────

/** Ensure STATE_DIR exists. Never throws. */
function ensureStateDir(): void {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
  } catch {
    /* already exists or permission error — proceed */
  }
}

/** Try to acquire the spawn lock (O_EXCL). Returns the fd on success, -1 if already held. */
function tryAcquireLock(): number {
  try {
    return fs.openSync(LOCK_PATH, "wx");
  } catch (err: any) {
    if (err?.code === "EEXIST") return -1;
    return -1;
  }
}

/** Release (close + delete) the spawn lock. Never throws. */
function releaseLock(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    /* ignore */
  }
  try {
    fs.unlinkSync(LOCK_PATH);
  } catch {
    /* already gone */
  }
}

// ─── Collector lifecycle ──────────────────────────────────────────────────────

/**
 * Ensure the collector is running and reachable.
 * Logic:
 *   1. GET /health → if valid signature, we're done.
 *   2. Otherwise try to be the spawner via O_EXCL lock.
 *      a. Lock acquired → spawn collector detached; poll /health up to 3 s; release lock.
 *      b. Lock already held → another session is spawning; just poll /health up to 3 s.
 */
async function ensureCollectorRunning(): Promise<void> {
  // Fast path: already running
  const existing = await getHealth();
  if (existing?.name === "my-pi-obs") return;

  ensureStateDir();

  const lockFd = tryAcquireLock();

  if (lockFd !== -1) {
    // We won the lock — spawn the collector.
    // Node 24 supports direct .ts execution via built-in type-stripping, so we
    // can simply pass the .ts path as a positional argument.
    try {
      const child = childProcess.spawn(
        process.execPath,
        [COLLECTOR_PATH],
        {
          detached: true,
          stdio: "ignore",
          env: { ...process.env, OBS_PORT: String(PORT) },
        },
      );
      // Guard against an async spawn 'error' becoming an uncaughtException —
      // telemetry must never crash the host agent.
      child.on("error", () => {});
      child.unref();
    } catch {
      /* spawn failed — collector unavailable; extension continues without it */
    }

    await pollUntilHealthy();
    releaseLock(lockFd);
  } else {
    // Another session is spawning — wait for it
    await pollUntilHealthy();
  }
}

// ─── Session state ────────────────────────────────────────────────────────────

interface SessionState {
  session_id: string;
  project: string;
  agent: string;
  root: string;
  isRoot: boolean;
  model?: string;
  seq: number;
  buffer: ObsEvent[];
  flushTimer: ReturnType<typeof setInterval> | null;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
}

/** Known pipeline + domain agent names, used to label sessions from their system prompt. */
const KNOWN_AGENTS = [
  "scout", "planner", "worker", "reviewer", "tester",
  "backend", "frontend", "database", "test-writer", "docs",
];

/** Derive a human-readable agent label from the session's system prompt. */
function deriveAgentLabel(systemPrompt: string | undefined): string {
  const explicitAgent = process.env["OBS_AGENT"]?.trim();
  if (explicitAgent) return explicitAgent.slice(0, 40);

  if (!systemPrompt) return "main";
  const prompt = systemPrompt.slice(0, 8192).toLowerCase();
  for (const k of KNOWN_AGENTS) {
    if (
      prompt.includes(`you are the ${k}`) ||
      prompt.includes(`you are a ${k}`) ||
      prompt.includes(`# ${k}`) ||
      prompt.includes(`${k} agent`)
    ) {
      return k;
    }
  }
  for (const k of KNOWN_AGENTS) {
    if (prompt.includes(k)) return k;
  }

  const firstLine = systemPrompt.split("\n").map((l) => l.trim()).find(Boolean);
  if (!firstLine) return "main";

  // The default pi system prompt starts with generic text like this; using it as
  // a lane label makes every session look identical. Treat generic fallbacks as
  // unknown and let session_start root/subagent handling choose a concise label.
  const normalized = firstLine.replace(/^#+\s*/, "").trim();
  if (/^you are (an? )?(expert )?coding assistant\b/i.test(normalized)) return "main";
  return normalized.slice(0, 40);
}

/** Resolve {systemPrompt, model, agent} from the session context. Never throws. */
async function deriveIdentity(
  ctx: Record<string, unknown>,
): Promise<{ systemPrompt?: string; model?: string; agent: string }> {
  let systemPrompt: string | undefined;
  try {
    const gsp = ctx["getSystemPrompt"];
    if (typeof gsp === "function") {
      const r = await (gsp as () => unknown).call(ctx);
      if (typeof r === "string") systemPrompt = r.slice(0, 8192);
    } else if (typeof ctx["systemPrompt"] === "string") {
      systemPrompt = (ctx["systemPrompt"] as string).slice(0, 8192);
    }
  } catch {
    /* ignore */
  }
  let model: string | undefined;
  try {
    const m = ctx["model"];
    if (typeof m === "string") model = m;
    else if (m && typeof m === "object" && "id" in (m as Record<string, unknown>))
      model = String((m as Record<string, unknown>)["id"]);
  } catch {
    /* ignore */
  }
  return { systemPrompt, model, agent: deriveAgentLabel(systemPrompt) };
}

/** Mutable singleton — one session per extension instance. */
let session: SessionState | null = null;

// ─── Event construction ───────────────────────────────────────────────────────

function nextSeq(): number {
  if (!session) return 0;
  session = { ...session, seq: session.seq + 1 };
  return session.seq;
}

function makeEnvelope(type: string): import("./types.js").ObsEnvelope {
  return {
    session_id: session?.session_id ?? "unknown",
    seq: nextSeq(),
    ts: Date.now(),
    project: session?.project ?? "unknown",
    agent: session?.agent ?? "main",
    model: session?.model,
    root: session?.root ?? session?.session_id ?? "unknown",
    is_root: session?.isRoot ?? true,
    type,
  };
}

// ─── Buffer + flush ───────────────────────────────────────────────────────────

function pushEvent(event: ObsEvent): void {
  if (!session) return;
  session.buffer.push(event);
  if (session.buffer.length >= FLUSH_BATCH_SIZE) {
    flushBuffer();
  }
}

function flushBuffer(): void {
  if (!session || session.buffer.length === 0) return;
  const batch = session.buffer.slice();
  session.buffer = [];
  // Piggyback heartbeat
  postJson("/heartbeat", { session_id: session.session_id } as HeartbeatMsg);
  postJson("/events", batch);
}

// ─── Boot snapshot ────────────────────────────────────────────────────────────

function buildBootSnapshot(
  ctx: Record<string, unknown>,
  identity: { systemPrompt?: string; model?: string; agent: string },
): ObsEvent {
  const ctxKeys = Object.keys(ctx);

  // Prefer the resolved system prompt (via ctx.getSystemPrompt()); fall back to a
  // plain string field if present.
  const systemPromptRaw =
    identity.systemPrompt ??
    (typeof ctx["systemPrompt"] === "string"
      ? (ctx["systemPrompt"] as string).slice(0, 8192)
      : undefined);

  let toolNames: string[] | undefined;
  try {
    const tools = ctx["tools"];
    if (Array.isArray(tools)) {
      toolNames = tools
        .map((t: unknown) =>
          typeof t === "object" && t !== null && "name" in t
            ? String((t as Record<string, unknown>)["name"])
            : null,
        )
        .filter((n): n is string => n !== null);
    }
  } catch {
    /* ignore */
  }

  let contextFiles: string[] | undefined;
  try {
    const cf = ctx["contextFiles"];
    if (Array.isArray(cf)) {
      contextFiles = cf
        .map((f: unknown) => (typeof f === "string" ? f : String(f)))
        .slice(0, 100);
    }
  } catch {
    /* ignore */
  }

  // SECURITY: the assembled system prompt can contain sensitive/derived context.
  // It is persisted to SQLite and streamed over the (unauthenticated, localhost)
  // SSE feed, so do NOT store the raw text unless the operator explicitly opts in
  // via OBS_CAPTURE_PROMPT=1. Default to a redacted marker that still carries a
  // length-based drift signal.
  const captureFull = process.env["OBS_CAPTURE_PROMPT"] === "1";
  const systemPromptField = systemPromptRaw
    ? captureFull
      ? systemPromptRaw
      : `[redacted — len:${systemPromptRaw.length}; set OBS_CAPTURE_PROMPT=1 to capture]`
    : undefined;

  return {
    ...makeEnvelope("boot_snapshot"),
    type: "boot_snapshot" as const,
    payload: {
      systemPromptPreview: systemPromptField,
      toolNames,
      contextFiles,
      ctxKeys,
      model: identity.model,
      agent: identity.agent,
    },
  };
}

// ─── Extension entry point ────────────────────────────────────────────────────

export default function (pi: ExtensionAPI): void {
  // ── session_start ──────────────────────────────────────────────────
  pi.on("session_start", async (_event: unknown, ctx: Record<string, unknown>) => {
    try {
      const session_id = crypto.randomUUID();
      const project = path.basename(
        typeof ctx["cwd"] === "string" ? ctx["cwd"] : process.cwd(),
      );

      // Root/parent detection: a subagent pi process inherits OBS_ROOT from the
      // main session that spawned it (the subagent spawn inherits parent env).
      // If OBS_ROOT is unset, this IS a root session — claim it and export it so
      // any subagents we later spawn inherit our id as their root.
      const existingRoot =
        typeof process.env["OBS_ROOT"] === "string" && process.env["OBS_ROOT"]
          ? process.env["OBS_ROOT"]
          : null;
      const isRoot = !existingRoot;
      const root = existingRoot ?? session_id;
      if (isRoot) process.env["OBS_ROOT"] = root;

      // Initialise session state synchronously BEFORE any await, so a hook that
      // fires during the awaits below sees a live seq counter instead of seq=0.
      session = {
        session_id,
        project,
        agent: "main",
        root,
        isRoot,
        model: undefined,
        seq: 0,
        buffer: [],
        flushTimer: null,
        heartbeatTimer: null,
      };

      // Resolve agent identity (explicit OBS_AGENT/env → system prompt → fallback),
      // then patch. Root sessions are always labelled "main"; otherwise a generic
      // "main" fallback means "unknown subagent", not a real main lane.
      const identity = await deriveIdentity(ctx);
      const displayAgent = isRoot ? "main" : identity.agent === "main" ? "agent" : identity.agent;
      const displayIdentity = { ...identity, agent: displayAgent };
      session = { ...session, agent: displayAgent, model: identity.model };

      // Ensure collector is running before emitting anything
      await ensureCollectorRunning();

      // Register lease
      postJson("/register", {
        session_id,
        project,
        pid: process.pid,
        agent: displayAgent,
        root,
        is_root: isRoot,
      } as RegisterMsg);

      // Emit session_start event
      const startEvent: ObsEvent = {
        ...makeEnvelope("session_start"),
        type: "session_start" as const,
        payload: {
          cwd: typeof ctx["cwd"] === "string" ? ctx["cwd"] : process.cwd(),
          pid: process.pid,
        },
      };
      pushEvent(startEvent);

      // Emit boot_snapshot
      pushEvent(buildBootSnapshot(ctx, displayIdentity));

      // Flush timer: POST /events every 500 ms
      const flushTimer = setInterval(() => {
        try {
          flushBuffer();
        } catch {
          /* swallow */
        }
      }, FLUSH_INTERVAL_MS);
      if (typeof flushTimer.unref === "function") flushTimer.unref();

      // Heartbeat timer: POST /heartbeat every 15 s
      const heartbeatTimer = setInterval(() => {
        if (!session) return;
        try {
          postJson("/heartbeat", {
            session_id: session.session_id,
          } as HeartbeatMsg);
        } catch {
          /* swallow */
        }
      }, HEARTBEAT_INTERVAL_MS);
      if (typeof heartbeatTimer.unref === "function") heartbeatTimer.unref();

      session = { ...session, flushTimer, heartbeatTimer };
    } catch {
      /* never crash the agent */
    }
  });

  // ── before_agent_start ─────────────────────────────────────────────
  pi.on(
    "before_agent_start",
    async (
      _event: unknown,
      _ctx: Record<string, unknown>,
    ): Promise<{ systemPrompt: string } | undefined> => {
      try {
        if (!session) return undefined;
        const agentStartEvent: ObsEvent = {
          ...makeEnvelope("agent_start"),
          type: "agent_start" as const,
          payload: {},
        };
        pushEvent(agentStartEvent);
      } catch {
        /* swallow */
      }
      // Do not inject any system prompt — emit-only
      return undefined;
    },
  );

  // ── tool_execution_start ───────────────────────────────────────────
  pi.on("tool_execution_start", async (event: Record<string, unknown>) => {
    try {
      if (!session) return;
      const toolEvent: ObsEvent = {
        ...makeEnvelope("tool_call"),
        type: "tool_call" as const,
        payload: {
          toolCallId:
            typeof event["toolCallId"] === "string"
              ? event["toolCallId"]
              : String(event["toolCallId"] ?? ""),
          toolName:
            typeof event["toolName"] === "string" ? event["toolName"] : "",
          inputJson: (() => {
            try {
              return JSON.stringify(event["input"] ?? {});
            } catch {
              return "{}";
            }
          })(),
        },
      };
      pushEvent(toolEvent);
    } catch {
      /* swallow */
    }
  });

  // ── tool_execution_end ─────────────────────────────────────────────
  pi.on("tool_execution_end", async (event: Record<string, unknown>) => {
    try {
      if (!session) return;

      // Extract first text content block preview
      let resultPreview = "";
      try {
        const result = event["result"] as Record<string, unknown> | undefined;
        const content = result?.["content"];
        if (Array.isArray(content) && content.length > 0) {
          const first = content[0] as Record<string, unknown>;
          if (first?.["type"] === "text" && typeof first["text"] === "string") {
            resultPreview = (first["text"] as string).slice(0, 2048);
          }
        }
      } catch {
        /* ignore extraction failure */
      }

      const toolResultEvent: ObsEvent = {
        ...makeEnvelope("tool_result"),
        type: "tool_result" as const,
        payload: {
          toolCallId:
            typeof event["toolCallId"] === "string"
              ? event["toolCallId"]
              : String(event["toolCallId"] ?? ""),
          toolName:
            typeof event["toolName"] === "string" ? event["toolName"] : "",
          isError:
            typeof event["isError"] === "boolean" ? event["isError"] : false,
          resultPreview,
        },
      };
      pushEvent(toolResultEvent);
    } catch {
      /* swallow */
    }
  });

  // ── agent_end ──────────────────────────────────────────────────────
  pi.on("agent_end", async () => {
    try {
      if (!session) return;
      const agentEndEvent: ObsEvent = {
        ...makeEnvelope("agent_end"),
        type: "agent_end" as const,
        payload: {},
      };
      pushEvent(agentEndEvent);
    } catch {
      /* swallow */
    }
  });

  // ── /observe — control commands ────────────────────────────────────

  pi.registerCommand("observe", {
    description: "Observability control: status, stop, open",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const sub = args.trim().split(/\s+/)[0] ?? "";

      if (sub === "status") {
        const result = await getJson(`${BASE_URL}/status`);
        if (result === null) {
          ctx.ui.notify("collector not running", "info");
          return;
        }
        const s = result as {
          ok: boolean;
          port: number;
          pid: number;
          uptime_s: number;
          leases: number;
          sessions: string[];
          events: number;
        };
        ctx.ui.notify(
          `Observability collector\n` +
            `  port:    ${s.port}\n` +
            `  pid:     ${s.pid}\n` +
            `  uptime:  ${s.uptime_s}s\n` +
            `  leases:  ${s.leases}\n` +
            `  sessions: ${s.sessions.length > 0 ? s.sessions.join(", ") : "(none)"}\n` +
            `  events:  ${s.events}`,
          "info",
        );
        return;
      }

      if (sub === "stop") {
        const ok = await postJsonRpc(`${BASE_URL}/shutdown`);
        if (!ok) {
          ctx.ui.notify("collector not running", "info");
        } else {
          ctx.ui.notify("collector stopped", "info");
        }
        return;
      }

      if (sub === "clear") {
        const ok = await postJsonRpc(`${BASE_URL}/clear`);
        ctx.ui.notify(
          ok ? "collector data cleared" : "collector not running",
          "info",
        );
        return;
      }

      if (sub === "open") {
        const url = `${BASE_URL}/`;
        ctx.ui.notify(`Dashboard: ${url}`, "info");
        // Best-effort opener — never throws
        try {
          const opener =
            process.platform === "darwin"
              ? "open"
              : process.platform === "win32"
                ? "cmd"
                : "xdg-open";
          const openerArgs =
            process.platform === "win32" ? ["/c", "start", url] : [url];
          const child = childProcess.spawn(opener, openerArgs, {
            detached: true,
            stdio: "ignore",
          });
          // A missing opener (e.g. no xdg-open on WSL) emits an async 'error'
          // event that becomes an uncaughtException if unhandled. Swallow it —
          // the URL is already printed above.
          child.on("error", () => {});
          child.unref();
        } catch {
          /* no opener available — URL already printed above */
        }
        return;
      }

      ctx.ui.notify("Usage: /observe status|stop|open|clear", "info");
    },
  });

  // ── session_shutdown ───────────────────────────────────────────────
  pi.on("session_shutdown", async () => {
    try {
      if (!session) return;

      // Emit shutdown event before flushing
      const shutdownEvent: ObsEvent = {
        ...makeEnvelope("session_shutdown"),
        type: "session_shutdown" as const,
        payload: {
          cwd: process.cwd(),
          pid: process.pid,
        },
      };
      pushEvent(shutdownEvent);

      // Stop timers
      if (session.flushTimer) clearInterval(session.flushTimer);
      if (session.heartbeatTimer) clearInterval(session.heartbeatTimer);

      // Final flush (synchronous-style: fire-and-forget but called before deregister)
      flushBuffer();

      // Release lease
      postJson("/deregister", {
        session_id: session.session_id,
      } as DeregisterMsg);

      session = null;
    } catch {
      /* swallow — never crash during shutdown */
    }
  });
}
