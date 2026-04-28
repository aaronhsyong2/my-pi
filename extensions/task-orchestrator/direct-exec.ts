/**
 * Task Orchestrator — Direct agent execution via worker pool
 *
 * Spawns agents through an AgentPool (RPC-based, long-lived processes)
 * instead of one-shot subprocesses. Provides the same runTaskChain()
 * interface but with proper state tracking and usage metrics.
 */

import type { AgentPool } from "./worker-pool/pool.js";
import { loadAgentConfig, type AgentConfig } from "./worker-pool/rpc-agent.js";
import type { RpcPromptResult } from "./worker-pool/types.js";
import type { TmuxPane } from "./tmux-pane.js";

export type { AgentConfig };
export { loadAgentConfig };

export interface AgentResult {
  readonly agent: string;
  readonly exitCode: number;
  readonly output: string;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cost: number;
}

function toAgentResult(agent: string, result: RpcPromptResult): AgentResult {
  return {
    agent,
    exitCode: result.errorMessage ? 1 : 0,
    output: result.response,
    turns: result.usage.turns,
    inputTokens: result.usage.input,
    outputTokens: result.usage.output,
    cost: result.usage.cost,
  };
}

function errorAgentResult(agent: string, message: string): AgentResult {
  return {
    agent,
    exitCode: 1,
    output: message,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cost: 0,
  };
}

/**
 * Run a worker → reviewer chain using the pool. Returns the reviewer verdict.
 *
 * Both agents are spawned in the pool with unique IDs per task.
 * After the chain completes, both agents are killed (cleaned up).
 *
 * If worktreeCwd is provided, both agents run in the worktree directory
 * instead of the main project directory (isolation for safe parallel work).
 */
export async function runTaskChain(
  pool: AgentPool,
  taskId: string,
  taskPrompt: string,
  cwd: string,
  pane: TmuxPane | null,
  signal?: AbortSignal,
  worktreeCwd?: string,
): Promise<{
  workerResult: AgentResult;
  reviewerResult: AgentResult;
  verdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCK" | "ERROR";
}> {
  const workerConfig = loadAgentConfig("worker");
  const reviewerConfig = loadAgentConfig("reviewer");
  const execCwd = worktreeCwd ?? cwd;

  if (!workerConfig || !reviewerConfig) {
    const missing = !workerConfig ? "worker" : "reviewer";
    const result = errorAgentResult(
      missing,
      `Agent "${missing}" not found in ~/.pi/agent/agents/`,
    );
    return {
      workerResult: result,
      reviewerResult: result,
      verdict: "ERROR",
    };
  }

  const workerId = `${taskId}-worker`;
  const reviewerId = `${taskId}-reviewer`;

  // Abort handling — kill pool agents if signal fires
  const abortCleanup = () => {
    pool.kill(workerId).catch(() => {});
    pool.kill(reviewerId).catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      return {
        workerResult: errorAgentResult("worker", "Aborted"),
        reviewerResult: errorAgentResult("reviewer", "Aborted"),
        verdict: "ERROR",
      };
    }
    signal.addEventListener("abort", abortCleanup, { once: true });
  }

  try {
    // Step 1: Worker — spawn in pool, blocking
    if (pane?.active) {
      pane.writeLine(`\n▶ worker: implementing...`);
      if (worktreeCwd) pane.writeLine(`  cwd: ${worktreeCwd}`);
    }

    let workerRpcResult: RpcPromptResult;
    try {
      workerRpcResult = await pool.spawn(
        workerId,
        workerConfig,
        taskPrompt,
        execCwd,
        pane,
      );
    } catch (err: any) {
      if (pane?.active) pane.writeLine(`  ✗ worker failed: ${err?.message}`);
      const result = errorAgentResult("worker", err?.message ?? String(err));
      return { workerResult: result, reviewerResult: result, verdict: "ERROR" };
    }

    const workerResult = toAgentResult("worker", workerRpcResult);

    if (pane?.active) {
      pane.writeLine(
        `  ✓ worker done (${workerResult.turns} turns, $${workerResult.cost.toFixed(4)})`,
      );
    }

    // Step 2: Reviewer — spawn in pool, blocking
    const reviewerPrompt =
      `Review the changes made by the worker agent.\n\n` +
      `Worker output:\n${workerResult.output}\n\n` +
      `Run all quality gates (build, lint, types, tests, secret scan) and provide your verdict.`;

    if (pane?.active) pane.writeLine(`\n▶ reviewer: validating...`);

    let reviewerRpcResult: RpcPromptResult;
    try {
      reviewerRpcResult = await pool.spawn(
        reviewerId,
        reviewerConfig,
        reviewerPrompt,
        execCwd,
        pane,
      );
    } catch (err: any) {
      if (pane?.active) pane.writeLine(`  ✗ reviewer failed: ${err?.message}`);
      const result = errorAgentResult("reviewer", err?.message ?? String(err));
      return { workerResult, reviewerResult: result, verdict: "ERROR" };
    }

    const reviewerResult = toAgentResult("reviewer", reviewerRpcResult);

    if (pane?.active) {
      pane.writeLine(
        `  ✓ reviewer done (${reviewerResult.turns} turns, $${reviewerResult.cost.toFixed(4)})`,
      );
    }

    // Parse verdict from reviewer output
    let verdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCK" | "ERROR" = "ERROR";
    const output = reviewerResult.output.toUpperCase();
    if (
      output.includes("APPROVE") &&
      !output.includes("REQUEST CHANGES") &&
      !output.includes("BLOCK")
    ) {
      verdict = "APPROVE";
    } else if (
      output.includes("REQUEST CHANGES") ||
      output.includes("REQUEST_CHANGES")
    ) {
      verdict = "REQUEST_CHANGES";
    } else if (output.includes("BLOCK")) {
      verdict = "BLOCK";
    }

    if (pane?.active) {
      const icon = verdict === "APPROVE" ? "✓" : "✗";
      pane.writeLine(`\n${icon} Verdict: ${verdict}`);
    }

    return { workerResult, reviewerResult, verdict };
  } finally {
    // Cleanup: kill both agents from pool
    if (signal) {
      signal.removeEventListener("abort", abortCleanup);
    }
    await pool.kill(workerId).catch(() => {});
    await pool.kill(reviewerId).catch(() => {});
  }
}
