/**
 * Worker Pool — Agent tracking for the TUI
 *
 * Thin tracking layer on top of one-shot agent processes.
 * Tracks which agents are running, their state, and usage stats.
 * Does NOT manage processes — that's done by direct-exec.ts.
 */

import type {
  PoolEntry,
  UsageStats,
  RpcAgentState,
} from "./types.js";
import { EMPTY_USAGE } from "./types.js";

interface TrackedAgent {
  readonly id: string;
  readonly agentName: string;
  readonly task: string;
  readonly startedAt: number;
  state: RpcAgentState;
  usage: UsageStats;
  model: string | null;
}

export class AgentPool {
  private agents = new Map<string, TrackedAgent>();

  /** Register an agent as starting. Call before spawning the process. */
  track(id: string, agentName: string, task: string): void {
    this.agents.set(id, {
      id,
      agentName,
      task,
      startedAt: Date.now(),
      state: "streaming",
      usage: { ...EMPTY_USAGE },
      model: null,
    });
  }

  /** Update an agent's state. */
  setState(id: string, state: RpcAgentState): void {
    const agent = this.agents.get(id);
    if (agent) agent.state = state;
  }

  /** Update an agent's usage stats. */
  setUsage(id: string, usage: UsageStats, model?: string | null): void {
    const agent = this.agents.get(id);
    if (!agent) return;
    agent.usage = { ...usage };
    if (model) agent.model = model;
  }

  /** Mark an agent as complete and remove it from tracking. */
  complete(id: string): void {
    this.agents.delete(id);
  }

  /** List all tracked agents. */
  list(): PoolEntry[] {
    return Array.from(this.agents.values()).map((a) => ({
      id: a.id,
      agentName: a.agentName,
      state: a.state,
      startedAt: a.startedAt,
      usage: { ...a.usage },
      model: a.model,
      task: a.task,
    }));
  }

  /** Total usage across all tracked agents. */
  totalUsage(): UsageStats {
    let input = 0,
      output = 0,
      cacheRead = 0,
      cacheWrite = 0,
      cost = 0,
      turns = 0;
    for (const a of this.agents.values()) {
      input += a.usage.input;
      output += a.usage.output;
      cacheRead += a.usage.cacheRead;
      cacheWrite += a.usage.cacheWrite;
      cost += a.usage.cost;
      turns += a.usage.turns;
    }
    return { input, output, cacheRead, cacheWrite, cost, turns };
  }

  get size(): number {
    return this.agents.size;
  }

  /** Clear all tracked agents. */
  clear(): void {
    this.agents.clear();
  }

  async dispose(): Promise<void> {
    this.agents.clear();
  }
}
