/**
 * Worker Pool — Agent pool manager
 *
 * Manages a flat pool of RPC agents for task execution.
 * Supports blocking and non-blocking spawn/send, with usage tracking.
 *
 * Adapted from espennilsen-pi's AgentPool (flat pool mode, no orchestrator/IPC).
 */

import { RpcAgent, type AgentConfig } from "./rpc-agent.js";
import type {
  PoolAgentNode,
  PoolEntry,
  PoolSettings,
  PendingOpResult,
  RpcPromptResult,
  UsageStats,
} from "./types.js";
import { DEFAULT_POOL_SETTINGS, EMPTY_USAGE } from "./types.js";
import type { TmuxPane } from "../tmux-pane.js";

interface InternalPendingOp {
  opId: number;
  agentId: string;
  type: "spawn" | "send";
  startedAt: number;
  settled: boolean;
  result?: RpcPromptResult;
  error?: Error;
  promise: Promise<void>;
}

export class AgentPool {
  private agents = new Map<string, { rpc: RpcAgent; node: PoolAgentNode }>();
  private settings: PoolSettings;
  private disposed = false;
  private pendingOps = new Map<number, InternalPendingOp>();
  private nextOpId = 1;

  constructor(settings?: Partial<PoolSettings>) {
    this.settings = { ...DEFAULT_POOL_SETTINGS, ...settings };
  }

  /**
   * Spawn a new agent in the pool (blocking — waits for initial task to complete).
   * Streams tool execution events to the tmux pane if provided.
   */
  async spawn(
    id: string,
    agent: AgentConfig,
    task: string,
    cwd: string,
    pane?: TmuxPane | null,
  ): Promise<RpcPromptResult> {
    const { rpc, node } = await this.setupAgent(id, agent, task, cwd, pane);
    try {
      const result = await rpc.prompt(`Task: ${task}`);
      this.syncUsage(id);
      return result;
    } catch (err: any) {
      node.state = "dead";
      throw err;
    }
  }

  /** Spawn a new agent in the background (non-blocking — returns opId). */
  async spawnAsync(
    id: string,
    agent: AgentConfig,
    task: string,
    cwd: string,
    pane?: TmuxPane | null,
  ): Promise<number> {
    const { rpc, node } = await this.setupAgent(id, agent, task, cwd, pane);
    node.state = "streaming";

    const opId = this.nextOpId++;
    const op: InternalPendingOp = {
      opId,
      agentId: id,
      type: "spawn",
      startedAt: Date.now(),
      settled: false,
      promise: null!,
    };

    op.promise = rpc
      .prompt(`Task: ${task}`)
      .then((result) => {
        this.syncUsage(id);
        op.settled = true;
        op.result = result;
      })
      .catch((err) => {
        op.settled = true;
        op.error = err instanceof Error ? err : new Error(String(err));
        node.state = "dead";
      });

    this.pendingOps.set(opId, op);
    return opId;
  }

  /** Send a follow-up message to an existing agent (blocking). */
  async send(targetId: string, message: string): Promise<RpcPromptResult> {
    const entry = this.agents.get(targetId);
    if (!entry) throw new Error(`Agent "${targetId}" not found in pool`);
    if (entry.node.state === "dead")
      throw new Error(`Agent "${targetId}" is dead`);
    if (entry.node.state === "streaming")
      throw new Error(`Agent "${targetId}" is busy`);

    const result = await entry.rpc.prompt(message);
    this.syncUsage(targetId);
    return result;
  }

  /** Return all completed async operations and remove them from pending. */
  poll(): PendingOpResult[] {
    const settled: PendingOpResult[] = [];
    for (const [opId, op] of this.pendingOps) {
      if (op.settled) {
        settled.push({
          opId: op.opId,
          agentId: op.agentId,
          type: op.type,
          startedAt: op.startedAt,
          response: op.result?.response,
          error: op.error?.message,
        });
        this.pendingOps.delete(opId);
      }
    }
    return settled;
  }

  /** Wait until at least one async operation completes, then return all completed. */
  async waitAny(timeout?: number): Promise<PendingOpResult[]> {
    const alreadySettled = this.poll();
    if (alreadySettled.length > 0) return alreadySettled;
    if (this.pendingOps.size === 0) return [];

    const ops = [...this.pendingOps.values()];
    const racePromises = ops.map((op) => op.promise);

    if (timeout && timeout > 0) {
      let timer: ReturnType<typeof setTimeout>;
      const timeoutPromise = new Promise<void>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Wait timed out after ${timeout}ms`)),
          timeout,
        );
      });
      try {
        await Promise.race([...racePromises, timeoutPromise]);
      } catch (err: any) {
        if (err?.message?.startsWith("Wait timed out")) {
          const partial = this.poll();
          if (partial.length > 0) return partial;
          throw err;
        }
      } finally {
        clearTimeout(timer!);
      }
    } else {
      try {
        await Promise.race(racePromises);
      } catch {
        // Op failure — settled with error, that's fine
      }
    }

    return this.poll();
  }

  /** List all agents in the pool. */
  list(): PoolEntry[] {
    return Array.from(this.agents.values()).map(({ node }) => ({
      id: node.id,
      agentName: node.agentName,
      state: node.state,
      startedAt: node.startedAt,
      usage: { ...node.usage },
      model: node.model,
      task: node.task,
    }));
  }

  /** Get a specific agent's info. */
  get(id: string): PoolEntry | null {
    const entry = this.agents.get(id);
    if (!entry) return null;
    const { node } = entry;
    return {
      id: node.id,
      agentName: node.agentName,
      state: node.state,
      startedAt: node.startedAt,
      usage: { ...node.usage },
      model: node.model,
      task: node.task,
    };
  }

  /** Kill a specific agent. */
  async kill(id: string): Promise<void> {
    const entry = this.agents.get(id);
    if (!entry) return;

    entry.rpc.kill();
    entry.node.state = "dead";
    this.agents.delete(id);
  }

  /** Kill all agents and shut down the pool. */
  async killAll(): Promise<void> {
    for (const [, entry] of this.agents) {
      entry.rpc.kill();
      entry.node.state = "dead";
    }
    this.agents.clear();
  }

  /** Total usage across all agents (alive and dead snapshots). */
  totalUsage(): UsageStats {
    let input = 0,
      output = 0,
      cacheRead = 0,
      cacheWrite = 0,
      cost = 0,
      turns = 0;
    for (const { node } of this.agents.values()) {
      input += node.usage.input;
      output += node.usage.output;
      cacheRead += node.usage.cacheRead;
      cacheWrite += node.usage.cacheWrite;
      cost += node.usage.cost;
      turns += node.usage.turns;
    }
    return { input, output, cacheRead, cacheWrite, cost, turns };
  }

  get size(): number {
    return this.agents.size;
  }

  get pendingCount(): number {
    let count = 0;
    for (const op of this.pendingOps.values()) {
      if (!op.settled) count++;
    }
    return count;
  }

  /** Full teardown. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.killAll();
  }

  // ── Internal ─────────────────────────────────────────────────

  private async setupAgent(
    id: string,
    agent: AgentConfig,
    task: string,
    cwd: string,
    pane?: TmuxPane | null,
  ): Promise<{ rpc: RpcAgent; node: PoolAgentNode }> {
    if (this.disposed) throw new Error("Pool is disposed");
    if (this.agents.has(id))
      throw new Error(`Agent "${id}" already exists in pool`);
    if (this.agents.size >= this.settings.maxPoolSize) {
      throw new Error(`Pool is full (${this.settings.maxPoolSize} agents max)`);
    }

    const model = this.settings.model ?? agent.model ?? undefined;

    const rpc = new RpcAgent(id, {
      cwd,
      model,
      tools: agent.tools?.join(","),
      systemPrompt: agent.systemPrompt.trim() || undefined,
      promptTimeoutMs: this.settings.timeoutMs,
    });

    // Stream tool execution events to tmux pane
    if (pane?.active) {
      rpc.onToolExecution = (toolName) => {
        pane.writeLine(`  → ${toolName}`);
      };
    }

    const node: PoolAgentNode = {
      id,
      agentName: agent.name,
      state: "starting",
      startedAt: Date.now(),
      usage: { ...EMPTY_USAGE },
      model: model ?? null,
      task,
    };

    this.agents.set(id, { rpc, node });

    await rpc.start();
    node.state = "idle";

    return { rpc, node };
  }

  private syncUsage(id: string): void {
    const entry = this.agents.get(id);
    if (!entry) return;
    entry.node.usage = entry.rpc.usage;
    if (entry.rpc.model) entry.node.model = entry.rpc.model;
    entry.node.state = entry.rpc.state;
  }
}
