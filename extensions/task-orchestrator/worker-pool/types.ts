/**
 * Worker Pool — Type definitions
 *
 * Adapted from espennilsen-pi's pi-subagent types for the task orchestrator.
 */

export type RpcAgentState = "starting" | "idle" | "streaming" | "dead";

export interface UsageStats {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cost: number;
  readonly turns: number;
}

export const EMPTY_USAGE: UsageStats = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
  turns: 0,
};

export interface PoolAgentNode {
  readonly id: string;
  readonly agentName: string;
  state: RpcAgentState;
  readonly startedAt: number;
  usage: UsageStats;
  model: string | null;
  readonly task: string;
}

export interface PoolEntry {
  readonly id: string;
  readonly agentName: string;
  readonly state: RpcAgentState;
  readonly startedAt: number;
  readonly usage: UsageStats;
  readonly model: string | null;
  readonly task: string;
}

export interface RpcPromptResult {
  readonly response: string;
  readonly messages: readonly any[];
  readonly usage: UsageStats;
  readonly model: string | null;
  readonly stopReason: string | null;
  readonly errorMessage: string | null;
}

export interface PendingOpResult {
  readonly opId: number;
  readonly agentId: string;
  readonly type: "spawn" | "send";
  readonly startedAt: number;
  readonly response?: string;
  readonly error?: string;
}

export interface PoolSettings {
  /** Max agents in the pool at once */
  readonly maxPoolSize: number;
  /** Timeout for individual prompts (ms) */
  readonly timeoutMs: number;
  /** Global model override (null = use agent default) */
  readonly model: string | null;
}

export const DEFAULT_POOL_SETTINGS: PoolSettings = {
  maxPoolSize: 8,
  timeoutMs: 600_000,
  model: null,
};
