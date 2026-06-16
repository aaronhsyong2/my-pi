/**
 * my-pi observability collector — standalone Node process.
 *
 * Run directly: node extensions/observability/collector.ts
 * (Node 24 type-stripping handles TypeScript natively — no compile step.)
 *
 * Endpoints:
 *   GET  /health      → HealthInfo signature
 *   POST /events      → ingest ObsEvent[]
 *   POST /register    → upsert session lease
 *   POST /heartbeat   → refresh lease last_seen
 *   POST /deregister  → remove lease, evaluate shutdown
 *   GET  /stream      → SSE live event stream
 *   *                 → static files from ./public (placeholder if missing)
 *
 * Lifecycle:
 *   - Starts on 127.0.0.1:PORT (default 7333, override with OBS_PORT env).
 *   - EADDRINUSE → another collector is already running → process.exit(0).
 *   - Reaper (10s interval) evicts leases stale > 35s (covers crashed sessions).
 *   - After any deregister or reap, if leaseCount===0: start 10s grace timer;
 *     on expiry re-check leaseCount still 0 → exit(0).
 *   - New register cancels any pending grace timer.
 */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, extname, sep, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

// ─── Config ───────────────────────────────────────────────────────────────────

const PORT = Number(process.env.OBS_PORT) || 7333;
const STATE_DIR = join(homedir(), ".pi", "obs");

/**
 * Resolve the DB path. An OBS_DB override is accepted only if it resolves to an
 * absolute path inside the user's home dir — otherwise an attacker-controlled or
 * stray env var could make the collector read/write arbitrary filesystem paths.
 */
function resolveDbPath(): string {
  const def = join(STATE_DIR, "obs.db");
  const override = process.env.OBS_DB;
  if (!override) return def;
  const abs = isAbsolute(override) ? override : resolve(override);
  const home = homedir();
  if (abs !== home && !abs.startsWith(home + sep)) {
    process.stderr.write(
      `OBS_DB "${abs}" is outside ${home}; falling back to default\n`,
    );
    return def;
  }
  return abs;
}

const DB_PATH = resolveDbPath();
const TOKEN_PATH = join(STATE_DIR, "token");
const VERSION = "1.0.0";

/** SSE connection cap — bound FD/memory against runaway or hostile clients. */
const MAX_SSE_CLIENTS = 50;

/** HEALTH signature — dependency-free copy (avoids importing the extension). */
const HEALTH = { name: "my-pi-obs" as const, version: VERSION };

/** SSE backlog: replay last N events on new client connect. */
const SSE_BACKLOG_LIMIT = 200;
/** Replay only events newer than this (or from still-live sessions) on connect. */
const REPLAY_WINDOW_MS = 30 * 60 * 1000; // 30 minutes
/** On startup, drop events older than this so the table + dashboard stay bounded. */
const RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours

// ─── __dirname shim (works for both CJS and ESM type-stripped .ts) ───────────

const __filename =
  typeof import.meta !== "undefined"
    ? fileURLToPath(import.meta.url)
    : __filename; // CJS already has it
const __dirname = join(__filename, "..");

const PUBLIC_DIR = join(__dirname, "public");

// ─── State dir + DB ──────────────────────────────────────────────────────────

function ensureStateDir(): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true });
  } catch {
    /* already exists */
  }
}

/**
 * Load the shared auth token, or create it (0600) if absent. Gates the
 * destructive /shutdown and /clear endpoints. Clients read the same file.
 * O_EXCL write loses gracefully to a racing collector and re-reads the winner.
 */
function loadOrCreateToken(): string {
  ensureStateDir();
  try {
    const existing = readFileSync(TOKEN_PATH, "utf8").trim();
    if (existing) return existing;
  } catch {
    /* missing — create below */
  }
  const tok = randomBytes(32).toString("hex");
  try {
    writeFileSync(TOKEN_PATH, tok, { flag: "wx", mode: 0o600 });
    return tok;
  } catch {
    // Lost the create race — read whatever the winner wrote.
    try {
      const winner = readFileSync(TOKEN_PATH, "utf8").trim();
      if (winner) return winner;
    } catch {
      /* fall through */
    }
    return tok;
  }
}

/** Constant-time-ish check of the X-Obs-Token header against the shared token. */
function isAuthed(req: IncomingMessage, token: string): boolean {
  const h = req.headers["x-obs-token"];
  return typeof h === "string" && h.length === token.length && h === token;
}

function openDatabase(): DatabaseSync {
  ensureStateDir();
  const db = new DatabaseSync(DB_PATH);

  // WAL mode for concurrent reads
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA synchronous=NORMAL;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      session_id TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      ts         INTEGER NOT NULL,
      project    TEXT,
      type       TEXT,
      model      TEXT,
      provider   TEXT,
      payload    TEXT,
      PRIMARY KEY (session_id, seq)
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS leases (
      session_id TEXT PRIMARY KEY,
      project    TEXT,
      pid        INTEGER,
      agent      TEXT,
      root       TEXT,
      is_root    INTEGER,
      last_seen  INTEGER NOT NULL
    );
  `);

  // Migrations: add columns to a pre-existing leases table (ignore if present).
  for (const col of [
    "ALTER TABLE leases ADD COLUMN agent TEXT;",
    "ALTER TABLE leases ADD COLUMN root TEXT;",
    "ALTER TABLE leases ADD COLUMN is_root INTEGER;",
  ]) {
    try {
      db.exec(col);
    } catch {
      /* column already exists */
    }
  }

  return db;
}

// ─── SSE client registry ─────────────────────────────────────────────────────

interface SseClient {
  res: ServerResponse;
}

const sseClients: Set<SseClient> = new Set();

function broadcastSse(data: string): void {
  const msg = `data: ${data}\n\n`;
  for (const client of sseClients) {
    try {
      client.res.write(msg);
    } catch {
      sseClients.delete(client);
    }
  }
}

// ─── Shutdown / grace timer ──────────────────────────────────────────────────

let gracetimer: ReturnType<typeof setTimeout> | null = null;

function cancelGrace(): void {
  if (gracetimer !== null) {
    clearTimeout(gracetimer);
    gracetimer = null;
  }
}

function evaluateShutdown(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM leases")
    .get() as { cnt: number };
  const leaseCount = row.cnt;

  if (leaseCount > 0) {
    cancelGrace();
    return;
  }

  // 0 leases — start grace if not already running
  if (gracetimer === null) {
    gracetimer = setTimeout(() => {
      // Re-check: leases could have come back during the grace window
      const recheck = db
        .prepare("SELECT COUNT(*) AS cnt FROM leases")
        .get() as { cnt: number };
      if (recheck.cnt === 0) {
        process.exit(0);
      }
      gracetimer = null;
    }, 10_000);
  }
}

// ─── Reaper ──────────────────────────────────────────────────────────────────

function startReaper(db: DatabaseSync): void {
  setInterval(() => {
    const staleThreshold = Date.now() - 35_000;
    try {
      db.prepare("DELETE FROM leases WHERE last_seen < ?").run(staleThreshold);
    } catch {
      /* ignore reaper errors */
    }
    evaluateShutdown(db);
  }, 10_000).unref();
}

// ─── Presence broadcaster ─────────────────────────────────────────────────────
// Pushes the set of currently-leased (live) sessions to SSE clients every 5s, so
// the dashboard marks liveness from real leases instead of guessing from the
// absence of a session_shutdown event.

function startPresence(db: DatabaseSync): void {
  setInterval(() => {
    try {
      const rows = db
        .prepare("SELECT session_id, project, agent, root, is_root FROM leases")
        .all() as Array<{
          session_id: string;
          project: string;
          agent: string;
          root: string;
          is_root: number;
        }>;
      broadcastSse(
        JSON.stringify({
          type: "__presence",
          ts: Date.now(),
          sessions: rows.map((r) => ({
            session_id: r.session_id,
            project: r.project,
            agent: r.agent ?? "main",
            root: r.root ?? r.session_id,
            is_root: !!r.is_root,
          })),
        }),
      );
    } catch {
      /* ignore presence errors */
    }
  }, 5_000).unref();
}

// ─── HTTP body reader ─────────────────────────────────────────────────────────

/** Hard cap on a single request body, to bound memory against a runaway/hostile caller. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ─── JSON response helpers ────────────────────────────────────────────────────

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(res: ServerResponse, status: number, msg: string): void {
  sendJson(res, status, { error: msg });
}

// ─── MIME type map (minimal, for static serving) ─────────────────────────────

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

function getMime(ext: string): string {
  return MIME[ext] ?? "application/octet-stream";
}

// ─── Minimal placeholder HTML (shown if public/ is missing) ─────────────────

const PLACEHOLDER_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><title>my-pi obs</title></head>
<body>
<h1>my-pi Observability Collector</h1>
<p>Collector is running. Dashboard (T3) not yet installed.</p>
<p>Connect via SSE at <code>/stream</code>.</p>
</body>
</html>`;

// ─── Static file handler ─────────────────────────────────────────────────────

function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  const urlPath = req.url?.split("?")[0] ?? "/";

  // Only serve GET requests
  if (req.method !== "GET") return false;

  // If public dir doesn't exist, serve placeholder for root
  if (!existsSync(PUBLIC_DIR)) {
    if (urlPath === "/" || urlPath === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(PLACEHOLDER_HTML);
      return true;
    }
    return false;
  }

  // Resolve file path, defaulting to index.html for "/"
  const safePath = urlPath === "/" ? "/index.html" : urlPath;
  const filePath = join(PUBLIC_DIR, safePath);

  // Prevent directory traversal outside public dir. Compare against PUBLIC_DIR + sep
  // so a sibling like "public-evil/" cannot pass a bare prefix check.
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + sep)) {
    return false;
  }

  try {
    const content = readFileSync(filePath);
    const mime = getMime(extname(filePath));
    res.writeHead(200, { "Content-Type": mime });
    res.end(content);
    return true;
  } catch (err: any) {
    if (err?.code === "ENOENT") return false;
    // Other read error — propagate as 500
    sendError(res, 500, "Static file read error");
    return true;
  }
}

// ─── Route handlers ───────────────────────────────────────────────────────────

function handleHealth(res: ServerResponse): void {
  sendJson(res, 200, HEALTH);
}

function handleStatus(res: ServerResponse, db: DatabaseSync): void {
  const leaseRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM leases")
    .get() as { cnt: number };
  const eventRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM events")
    .get() as { cnt: number };
  const sessionRows = db
    .prepare("SELECT session_id, project, agent, root, is_root FROM leases")
    .all() as Array<{
      session_id: string;
      project: string;
      agent: string;
      root: string;
      is_root: number;
    }>;

  sendJson(res, 200, {
    ok: true,
    port: PORT,
    pid: process.pid,
    uptime_s: Math.floor(process.uptime()),
    leases: leaseRow.cnt,
    sessions: sessionRows.map((r) => ({
      session_id: r.session_id,
      project: r.project,
      agent: r.agent ?? "main",
      root: r.root ?? r.session_id,
      is_root: !!r.is_root,
    })),
    events: eventRow.cnt,
  });
}

function handleShutdown(res: ServerResponse): void {
  sendJson(res, 200, { ok: true });
  // Give the response time to flush before exiting
  res.socket?.end(() => process.exit(0));
  setTimeout(() => process.exit(0), 100);
}

/** Startup retention: drop events older than RETENTION_MS so the table is bounded. */
function pruneOnStartup(db: DatabaseSync): void {
  try {
    const info = db
      .prepare("DELETE FROM events WHERE ts < ?")
      .run(Date.now() - RETENTION_MS);
    if (info.changes) {
      process.stdout.write(`pruned ${info.changes} stale event(s)\n`);
    }
  } catch {
    /* non-fatal */
  }
}

/** POST /clear — wipe all events + leases on demand and tell clients to reset. */
function handleClear(res: ServerResponse, db: DatabaseSync): void {
  let cleared = 0;
  try {
    cleared = (db.prepare("DELETE FROM events").run().changes as number) ?? 0;
    db.prepare("DELETE FROM leases").run();
  } catch {
    /* best effort */
  }
  try {
    broadcastSse(JSON.stringify({ type: "__clear", ts: Date.now() }));
  } catch {
    /* ignore */
  }
  sendJson(res, 200, { ok: true, cleared });
}

async function handleEvents(
  req: IncomingMessage,
  res: ServerResponse,
  db: DatabaseSync,
): Promise<void> {
  let body: string;
  try {
    body = await readBody(req);
  } catch {
    sendError(res, 400, "Failed to read request body");
    return;
  }

  let events: unknown[];
  try {
    events = JSON.parse(body);
    if (!Array.isArray(events)) throw new Error("Expected array");
  } catch {
    sendError(res, 400, "Body must be a JSON array of ObsEvent");
    return;
  }

  const insert = db.prepare(`
    INSERT OR IGNORE INTO events
      (session_id, seq, ts, project, type, model, provider, payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const ev of events) {
    if (typeof ev !== "object" || ev === null) continue;
    const e = ev as Record<string, unknown>;
    try {
      insert.run(
        String(e["session_id"] ?? ""),
        Number(e["seq"] ?? 0),
        Number(e["ts"] ?? Date.now()),
        String(e["project"] ?? ""),
        String(e["type"] ?? ""),
        e["model"] !== undefined ? String(e["model"]) : null,
        e["provider"] !== undefined ? String(e["provider"]) : null,
        e["payload"] !== undefined ? JSON.stringify(e["payload"]) : null,
      );
    } catch {
      /* skip malformed event — don't abort the batch */
    }

    // Broadcast only a whitelisted projection — never relay arbitrary top-level
    // fields from untrusted input to dashboard clients.
    try {
      broadcastSse(
        JSON.stringify({
          session_id: e["session_id"],
          seq: e["seq"],
          ts: e["ts"],
          project: e["project"],
          agent: e["agent"],
          model: e["model"],
          provider: e["provider"],
          root: e["root"],
          is_root: e["is_root"],
          type: e["type"],
          payload: e["payload"],
        }),
      );
    } catch {
      /* swallow broadcast errors */
    }
  }

  sendJson(res, 200, { ok: true });
}

async function handleRegister(
  req: IncomingMessage,
  res: ServerResponse,
  db: DatabaseSync,
): Promise<void> {
  let body: string;
  try {
    body = await readBody(req);
  } catch {
    sendError(res, 400, "Failed to read request body");
    return;
  }

  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(body);
  } catch {
    sendError(res, 400, "Body must be JSON");
    return;
  }

  const session_id = String(msg["session_id"] ?? "");
  if (!session_id) {
    sendError(res, 400, "session_id required");
    return;
  }

  try {
    db.prepare(`
      INSERT INTO leases (session_id, project, pid, agent, root, is_root, last_seen)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        project   = excluded.project,
        pid       = excluded.pid,
        agent     = excluded.agent,
        root      = excluded.root,
        is_root   = excluded.is_root,
        last_seen = excluded.last_seen
    `).run(
      session_id,
      String(msg["project"] ?? ""),
      Number(msg["pid"] ?? 0),
      String(msg["agent"] ?? "main"),
      String(msg["root"] ?? session_id),
      msg["is_root"] ? 1 : 0,
      Date.now(),
    );
  } catch (err) {
    sendError(res, 500, "DB error");
    return;
  }

  // Any new register cancels pending shutdown grace
  cancelGrace();

  sendJson(res, 200, { ok: true });
}

async function handleHeartbeat(
  req: IncomingMessage,
  res: ServerResponse,
  db: DatabaseSync,
): Promise<void> {
  let body: string;
  try {
    body = await readBody(req);
  } catch {
    sendError(res, 400, "Failed to read request body");
    return;
  }

  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(body);
  } catch {
    sendError(res, 400, "Body must be JSON");
    return;
  }

  const session_id = String(msg["session_id"] ?? "");
  if (!session_id) {
    sendError(res, 400, "session_id required");
    return;
  }

  try {
    db.prepare(
      "UPDATE leases SET last_seen = ? WHERE session_id = ?"
    ).run(Date.now(), session_id);
  } catch {
    /* non-fatal — heartbeat is best-effort */
  }

  sendJson(res, 200, { ok: true });
}

async function handleDeregister(
  req: IncomingMessage,
  res: ServerResponse,
  db: DatabaseSync,
): Promise<void> {
  let body: string;
  try {
    body = await readBody(req);
  } catch {
    sendError(res, 400, "Failed to read request body");
    return;
  }

  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(body);
  } catch {
    sendError(res, 400, "Body must be JSON");
    return;
  }

  const session_id = String(msg["session_id"] ?? "");
  if (!session_id) {
    sendError(res, 400, "session_id required");
    return;
  }

  try {
    db.prepare("DELETE FROM leases WHERE session_id = ?").run(session_id);
  } catch {
    /* non-fatal */
  }

  evaluateShutdown(db);
  sendJson(res, 200, { ok: true });
}

async function handleStream(
  req: IncomingMessage,
  res: ServerResponse,
  db: DatabaseSync,
): Promise<void> {
  // Reject before the handshake if we're already at the connection cap.
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("too many SSE clients\n");
    return;
  }

  // SSE handshake
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");

  // Replay recent backlog
  try {
    // Scope replay to events that are either recent OR belong to a still-live
    // (leased) session — so reconnecting does not resurrect ancient dead lanes.
    const rows = db
      .prepare(
        `SELECT session_id, seq, ts, project, type, model, provider, payload
         FROM events
         WHERE ts >= ? OR session_id IN (SELECT session_id FROM leases)
         ORDER BY ts DESC
         LIMIT ?`,
      )
      .all(Date.now() - REPLAY_WINDOW_MS, SSE_BACKLOG_LIMIT) as Array<
        Record<string, unknown>
      >;

    // Reverse so oldest-first in the stream
    rows.reverse();
    for (const row of rows) {
      let payloadParsed: unknown = null;
      try {
        if (typeof row["payload"] === "string") {
          payloadParsed = JSON.parse(row["payload"] as string);
        }
      } catch {
        payloadParsed = row["payload"];
      }
      const event = {
        session_id: row["session_id"],
        seq: row["seq"],
        ts: row["ts"],
        project: row["project"],
        type: row["type"],
        model: row["model"] ?? undefined,
        provider: row["provider"] ?? undefined,
        payload: payloadParsed,
      };
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
  } catch {
    /* non-fatal — backlog replay failure should not drop the client */
  }

  // Register client for live events
  const client: SseClient = { res };
  sseClients.add(client);

  // Keep-alive ping every 20s
  const keepAlive = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(client);
    }
  }, 20_000);

  // Clean up on client disconnect
  req.on("close", () => {
    clearInterval(keepAlive);
    sseClients.delete(client);
  });
}

// ─── Request router ───────────────────────────────────────────────────────────

function createRequestHandler(db: DatabaseSync, token: string) {
  return async function requestHandler(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = req.method ?? "GET";
    const urlPath = req.url?.split("?")[0] ?? "/";

    try {
      if (method === "GET" && urlPath === "/health") {
        handleHealth(res);
        return;
      }

      if (method === "GET" && urlPath === "/status") {
        handleStatus(res, db);
        return;
      }

      if (method === "POST" && urlPath === "/shutdown") {
        if (!isAuthed(req, token)) {
          sendError(res, 401, "Unauthorized");
          return;
        }
        handleShutdown(res);
        return;
      }

      if (method === "POST" && urlPath === "/clear") {
        if (!isAuthed(req, token)) {
          sendError(res, 401, "Unauthorized");
          return;
        }
        handleClear(res, db);
        return;
      }

      if (method === "POST" && urlPath === "/events") {
        await handleEvents(req, res, db);
        return;
      }

      if (method === "POST" && urlPath === "/register") {
        await handleRegister(req, res, db);
        return;
      }

      if (method === "POST" && urlPath === "/heartbeat") {
        await handleHeartbeat(req, res, db);
        return;
      }

      if (method === "POST" && urlPath === "/deregister") {
        await handleDeregister(req, res, db);
        return;
      }

      if (method === "GET" && urlPath === "/stream") {
        await handleStream(req, res, db);
        return;
      }

      // Fallback: try static files
      if (!serveStatic(req, res)) {
        sendError(res, 404, "Not found");
      }
    } catch (err: unknown) {
      // Log detail server-side; return a generic message so file paths / SQL
      // fragments in the error are not leaked to clients.
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`request error: ${msg}\n`);
      try {
        sendError(res, 500, "Internal server error");
      } catch {
        /* response already sent or socket dead */
      }
    }
  };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function main(): void {
  const token = loadOrCreateToken();
  const db = openDatabase();
  pruneOnStartup(db);
  startReaper(db);
  startPresence(db);

  const server = createServer(createRequestHandler(db, token));

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      // Another collector already has the port — exit quietly so the extension
      // continues to use the existing one.
      process.exit(0);
    }
    process.stderr.write(`collector error: ${err.message}\n`);
  });

  server.listen(PORT, "127.0.0.1", () => {
    process.stdout.write(
      `my-pi obs collector listening on 127.0.0.1:${PORT}\n`,
    );
  });
}

main();
