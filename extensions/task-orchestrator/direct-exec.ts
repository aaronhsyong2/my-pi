/**
 * Task Orchestrator — Direct agent execution
 *
 * Spawns pi processes in --mode json (one-shot, proven pattern from
 * espennilsen-pi's runner.ts). Uses AgentPool for TUI status tracking only.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type { AgentPool } from "./worker-pool/pool.js";
import type { UsageStats } from "./worker-pool/types.js";
import type { TmuxPane } from "./tmux-pane.js";

export interface AgentConfig {
  readonly name: string;
  readonly model?: string;
  readonly tools?: readonly string[];
  readonly systemPrompt: string;
}

export interface AgentResult {
  readonly agent: string;
  readonly exitCode: number;
  readonly output: string;
  readonly stderr: string;
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cost: number;
}

/** Load an agent definition from ~/.pi/agent/agents/<name>.md */
export function loadAgent(name: string): AgentConfig | null {
  const agentDir = path.join(getAgentDir(), "agents");
  const filePath = path.join(agentDir, `${name}.md`);
  if (!fs.existsSync(filePath)) return null;

  const content = fs.readFileSync(filePath, "utf-8");
  const { frontmatter, body } =
    parseFrontmatter<Record<string, string>>(content);

  if (!frontmatter.name) return null;

  const tools = frontmatter.tools
    ?.split(",")
    .map((t: string) => t.trim())
    .filter(Boolean);

  return {
    name: frontmatter.name,
    model: frontmatter.model,
    tools: tools && tools.length > 0 ? tools : undefined,
    systemPrompt: body,
  };
}

/** Write a system prompt to a temp file for --append-system-prompt */
function writeTempPrompt(
  label: string,
  content: string,
): { dir: string; path: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-task-"));
  const safe = label.replace(/[^\w.-]+/g, "_");
  const fp = path.join(dir, `prompt-${safe}.md`);
  fs.writeFileSync(fp, content, { encoding: "utf-8", mode: 0o600 });
  return { dir, path: fp };
}

/**
 * Spawn a pi process for an agent and return the result.
 * One-shot --mode json, same pattern as espennilsen-pi's runner.ts.
 * Streams tool execution events to the tmux pane if provided.
 * Updates pool tracking for TUI status display.
 */
export async function runAgent(
  agent: AgentConfig,
  task: string,
  cwd: string,
  pane: TmuxPane | null,
  pool: AgentPool | null,
  trackingId: string | null,
  signal?: AbortSignal,
): Promise<AgentResult> {
  const args: string[] = ["--mode", "json", "-p", "--no-session", "-ne"];
  if (agent.model) args.push("--model", agent.model);
  if (agent.tools && agent.tools.length > 0)
    args.push("--tools", agent.tools.join(","));

  let tmpDir: string | null = null;
  let tmpFile: string | null = null;

  const result = {
    messages: [] as any[],
    textParts: [] as string[],
    stderr: "",
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cost: 0,
    model: null as string | null,
  };

  // Track this agent in the pool for /worker-status TUI
  if (pool && trackingId) {
    pool.track(trackingId, agent.name, task.slice(0, 100));
  }
  const updatePool = pool && trackingId;

  try {
    if (agent.systemPrompt.trim()) {
      const tmp = writeTempPrompt(agent.name, agent.systemPrompt);
      tmpDir = tmp.dir;
      tmpFile = tmp.path;
      args.push("--append-system-prompt", tmpFile);
    }

    args.push(`Task: ${task}`);

    let wasAborted = false;

    const exitCode = await new Promise<number>((resolve) => {
      const proc = spawn("pi", args, {
        cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let buffer = "";

      const processLine = (line: string) => {
        if (!line.trim()) return;
        let event: any;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }

        if (event.type === "message_end" && event.message) {
          const msg = event.message;
          result.messages.push(msg);

          if (msg.role === "assistant") {
            result.turns++;
            const usage = msg.usage;
            if (usage) {
              result.inputTokens += usage.input || 0;
              result.outputTokens += usage.output || 0;
              if (usage.cost) {
                result.cost +=
                  (usage.cost.input || 0) +
                  (usage.cost.output || 0) +
                  (usage.cost.cacheRead || 0) +
                  (usage.cost.cacheWrite || 0);
              }
            }
            if (!result.model && msg.model) result.model = msg.model;

            if (Array.isArray(msg.content)) {
              for (const block of msg.content) {
                if (block.type === "text") result.textParts.push(block.text);
              }
            }

            // Update pool tracking with live usage
            if (updatePool) {
              pool.setUsage(
                trackingId,
                {
                  input: result.inputTokens,
                  output: result.outputTokens,
                  cacheRead: 0,
                  cacheWrite: 0,
                  cost: result.cost,
                  turns: result.turns,
                },
                result.model,
              );
            }
          }
        }

        if (event.type === "tool_result_end" && event.message) {
          result.messages.push(event.message);
        }

        // Stream to tmux pane
        if (pane?.active) {
          if (event.type === "tool_execution_start") {
            const name = event.toolName || event.name || "tool";
            pane.writeLine(`  → ${name}`);
          }
        }
      };

      proc.stdout.on("data", (data: Buffer) => {
        buffer += data.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) processLine(line);
      });

      proc.stderr.on("data", (data: Buffer) => {
        result.stderr += data.toString();
      });

      proc.on("close", (code) => {
        if (buffer.trim()) processLine(buffer);
        resolve(code ?? 0);
      });

      proc.on("error", () => resolve(1));

      if (signal) {
        const killProc = () => {
          wasAborted = true;
          proc.kill("SIGTERM");
          setTimeout(() => {
            if (!proc.killed) proc.kill("SIGKILL");
          }, 5000);
        };
        if (signal.aborted) killProc();
        else signal.addEventListener("abort", killProc, { once: true });
      }
    });

    return {
      agent: agent.name,
      exitCode: wasAborted ? 1 : exitCode,
      output: result.textParts.join("") || "(no response)",
      stderr: result.stderr,
      turns: result.turns,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      cost: result.cost,
    };
  } finally {
    if (tmpFile)
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        /* ignore */
      }
    if (tmpDir)
      try {
        fs.rmdirSync(tmpDir);
      } catch {
        /* ignore */
      }
    if (pool && trackingId) {
      pool.complete(trackingId);
    }
  }
}

/**
 * Run a worker → reviewer chain. Returns the reviewer verdict.
 * Uses proven one-shot spawning with pool tracking for TUI status.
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
  const worker = loadAgent("worker");
  const reviewer = loadAgent("reviewer");
  const execCwd = worktreeCwd ?? cwd;

  if (!worker || !reviewer) {
    const missing = !worker ? "worker" : "reviewer";
    const errorResult: AgentResult = {
      agent: missing,
      exitCode: 1,
      output: `Agent "${missing}" not found in ~/.pi/agent/agents/`,
      stderr: "",
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    };
    return {
      workerResult: errorResult,
      reviewerResult: errorResult,
      verdict: "ERROR",
    };
  }

  // Unique tracking IDs include project name to avoid cross-project collisions
  const project = path.basename(cwd);
  const workerTrackId = `${project}/${taskId}-worker`;
  const reviewerTrackId = `${project}/${taskId}-reviewer`;

  // Step 1: Worker
  if (pane?.active) {
    pane.writeLine(`\n▶ worker: implementing...`);
    if (worktreeCwd) pane.writeLine(`  cwd: ${worktreeCwd}`);
  }
  const workerResult = await runAgent(
    worker,
    taskPrompt,
    execCwd,
    pane,
    pool,
    workerTrackId,
    signal,
  );

  if (workerResult.exitCode !== 0) {
    if (pane?.active)
      pane.writeLine(`  ✗ worker failed (exit ${workerResult.exitCode})`);
    return { workerResult, reviewerResult: workerResult, verdict: "ERROR" };
  }

  if (pane?.active) {
    pane.writeLine(
      `  ✓ worker done (${workerResult.turns} turns, $${workerResult.cost.toFixed(4)})`,
    );
  }

  // Step 2: Reviewer
  const reviewerPrompt =
    `Review the changes made by the worker agent.\n\n` +
    `Worker output:\n${workerResult.output}\n\n` +
    `Run all quality gates (build, lint, types, tests, secret scan) and provide your verdict.`;

  if (pane?.active) pane.writeLine(`\n▶ reviewer: validating...`);
  const reviewerResult = await runAgent(
    reviewer,
    reviewerPrompt,
    execCwd,
    pane,
    pool,
    reviewerTrackId,
    signal,
  );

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
}
