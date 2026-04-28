/**
 * Worker Pool — Type definitions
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

export interface PoolEntry {
  readonly id: string;
  readonly agentName: string;
  readonly state: RpcAgentState;
  readonly startedAt: number;
  readonly usage: UsageStats;
  readonly model: string | null;
  readonly task: string;
}
