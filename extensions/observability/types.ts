/**
 * Observability extension — shared type definitions.
 *
 * ObsEvent is a discriminated union over ~16 lifecycle event types.
 * All events share a common envelope; per-type payloads live in `payload`.
 *
 * Also exports the lease/control message types used between the extension
 * (T1) and the collector (T2), plus the HealthInfo signature the collector
 * returns on GET /health.
 */

// ─── Common envelope ────────────────────────────────────────────────────────

/** Fields present on every ObsEvent. */
export interface ObsEnvelope {
  /** Stable UUID for this pi session, generated at session_start. */
  session_id: string;
  /** Monotonically increasing counter per session (1-based). */
  seq: number;
  /** Wall-clock timestamp in epoch milliseconds. */
  ts: number;
  /** basename(ctx.cwd) at session start. */
  project: string;
  /** Discriminant: one of the ~16 type literals below. */
  type: string;
  /** Model identifier if known (e.g. "claude-sonnet-4-6"). Optional. */
  model?: string;
  /** Provider identifier if known (e.g. "anthropic"). Optional. */
  provider?: string;
  /** Derived agent label (e.g. "backend", "main"), so lanes are identifiable. */
  agent?: string;
  /** session_id of the root (main) session that spawned this one (self if root). */
  root?: string;
  /** True when this is a top-level (main) session, false for spawned subagents. */
  is_root?: boolean;
}

// ─── Per-type payload interfaces ────────────────────────────────────────────

export interface SessionStartPayload {
  cwd: string;
  pid: number;
}

export interface SessionShutdownPayload {
  cwd: string;
  pid: number;
}

export interface AgentStartPayload {
  /** Injected system-prompt snippet returned by the before_agent_start handler (if any). */
  systemPromptSnippet?: string;
}

export interface AgentEndPayload {
  /** No fields from the hook — recorded as a fence event. */
  dummy?: never;
}

export interface TurnStartPayload {
  turnIndex: number;
}

export interface TurnEndPayload {
  turnIndex: number;
  /** Total tokens used in this turn if the runtime exposes it. */
  tokens?: number;
  /** Estimated cost in USD if the runtime exposes it. */
  costUsd?: number;
}

export interface UserMessagePayload {
  /** Truncated to 4 KB max — observability only. */
  textPreview: string;
}

export interface AssistantMessagePayload {
  /** Truncated to 4 KB max. */
  textPreview: string;
}

export interface ThinkingPayload {
  /** Truncated thinking block, if extended thinking is active. */
  thinkingPreview: string;
}

export interface ToolCallPayload {
  toolCallId: string;
  toolName: string;
  /** Full input object serialised to JSON (may be large — collector can truncate on store). */
  inputJson: string;
}

export interface ToolResultPayload {
  toolCallId: string;
  toolName: string;
  /** Whether the tool returned isError = true. */
  isError: boolean;
  /** First text content block, truncated to 2 KB. */
  resultPreview: string;
  /** Execution wall-clock time in ms (end.ts - matching start.ts). */
  durationMs?: number;
}

export interface ModelChangePayload {
  fromModel?: string;
  toModel: string;
  fromProvider?: string;
  toProvider?: string;
}

export interface CompactionPayload {
  /** Context window usage before compaction (tokens), if available. */
  tokensBefore?: number;
  /** Context window usage after compaction (tokens), if available. */
  tokensAfter?: number;
}

export interface BranchNavPayload {
  /** Git ref / branch navigated to, if determinable. */
  ref?: string;
  cwd: string;
}

export interface ErrorPayload {
  message: string;
  /** Optional stack trace, truncated. */
  stack?: string;
  /** Which hook / subsystem originated the error. */
  origin?: string;
}

export interface BootSnapshotPayload {
  /** Assembled system prompt text, truncated to 8 KB. */
  systemPromptPreview?: string;
  /** Names of tools registered at session start. */
  toolNames?: string[];
  /** Context files loaded at session start. */
  contextFiles?: string[];
  /** Raw ctx fields available at session_start. */
  ctxKeys: string[];
  /** Model identifier resolved at session start. */
  model?: string;
  /** Derived agent label (e.g. "backend", "main"). */
  agent?: string;
}

export interface CustomPayload {
  [key: string]: unknown;
}

// ─── Discriminated union ─────────────────────────────────────────────────────

export type ObsEvent =
  | (ObsEnvelope & { type: "session_start"; payload: SessionStartPayload })
  | (ObsEnvelope & { type: "session_shutdown"; payload: SessionShutdownPayload })
  | (ObsEnvelope & { type: "agent_start"; payload: AgentStartPayload })
  | (ObsEnvelope & { type: "agent_end"; payload: AgentEndPayload })
  | (ObsEnvelope & { type: "turn_start"; payload: TurnStartPayload })
  | (ObsEnvelope & { type: "turn_end"; payload: TurnEndPayload })
  | (ObsEnvelope & { type: "user_message"; payload: UserMessagePayload })
  | (ObsEnvelope & { type: "assistant_message"; payload: AssistantMessagePayload })
  | (ObsEnvelope & { type: "thinking"; payload: ThinkingPayload })
  | (ObsEnvelope & { type: "tool_call"; payload: ToolCallPayload })
  | (ObsEnvelope & { type: "tool_result"; payload: ToolResultPayload })
  | (ObsEnvelope & { type: "model_change"; payload: ModelChangePayload })
  | (ObsEnvelope & { type: "compaction"; payload: CompactionPayload })
  | (ObsEnvelope & { type: "branch_nav"; payload: BranchNavPayload })
  | (ObsEnvelope & { type: "error"; payload: ErrorPayload })
  | (ObsEnvelope & { type: "boot_snapshot"; payload: BootSnapshotPayload })
  | (ObsEnvelope & { type: "custom"; payload: CustomPayload });

// ─── Lease / control message types (used by POST /register, /heartbeat, /deregister) ──

/** Sent by the extension on session_start to claim a lease on the collector. */
export interface RegisterMsg {
  session_id: string;
  project: string;
  pid: number;
  /** Derived agent label, so /status and the dashboard can name the session. */
  agent?: string;
  /** Root (main) session id this session belongs to. */
  root?: string;
  /** True for a top-level main session. */
  is_root?: boolean;
}

/** Sent periodically (every 15 s) and piggybacked on event flushes. */
export interface HeartbeatMsg {
  session_id: string;
}

/** Sent on session_shutdown to release the lease. */
export interface DeregisterMsg {
  session_id: string;
}

// ─── Collector health signature ───────────────────────────────────────────────

/**
 * Shape returned by GET /health.
 * The `name` field is the fingerprint used by the extension to confirm it is
 * talking to the real my-pi collector and not some unrelated HTTP server on the
 * same port.
 */
export interface HealthInfo {
  name: "my-pi-obs";
  version: string;
}

/**
 * Singleton health response value.
 * Exported from types.ts (dependency-free) so both the extension (index.ts)
 * and the standalone collector can import it without pulling in each other's
 * dependencies.
 */
export const HEALTH: HealthInfo = { name: "my-pi-obs", version: "1.0.0" };
