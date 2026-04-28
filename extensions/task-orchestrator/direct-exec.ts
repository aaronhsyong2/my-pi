/**
 * Task Orchestrator — Direct agent execution
 *
 * Spawns pi processes directly instead of routing through the main LLM.
 * Eliminates 2-3 unnecessary LLM reasoning calls per task execution.
 *
 * Based on the subagent extension's runSingleAgent() pattern.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@mariozechner/pi-coding-agent";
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

/** Determine how to invoke pi (handles running from source vs installed) */
function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) {
    return { command: process.execPath, args };
  }
  return { command: "pi", args };
}

/** Write a system prompt to a temp file for --append-system-prompt */
async function writeTempPrompt(
  agentName: string,
  prompt: string,
): Promise<{ dir: string; filePath: string }> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-task-"));
  const filePath = path.join(tmpDir, `prompt-${agentName}.md`);
  await fs.promises.writeFile(filePath, prompt, {
    encoding: "utf-8",
    mode: 0o600,
  });
  return { dir: tmpDir, filePath };
}

/** Get the final text output from JSON event stream messages */
function extractFinalOutput(messages: any[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (part.type === "text") return part.text;
      }
    }
  }
  return "";
}

/**
 * Spawn a pi process for an agent and return the result.
 * Streams progress to the tmux pane if provided.
 */
export async function runAgent(
  agent: AgentConfig,
  task: string,
  cwd: string,
  pane: TmuxPane | null,
  signal?: AbortSignal,
): Promise<AgentResult> {
  const args: string[] = ["--mode", "json", "-p", "--no-session"];
  if (agent.model) args.push("--model", agent.model);
  if (agent.tools && agent.tools.length > 0)
    args.push("--tools", agent.tools.join(","));

  let tmpDir: string | null = null;
  let tmpFile: string | null = null;

  const result: {
    messages: any[];
    stderr: string;
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cost: number;
  } = {
    messages: [],
    stderr: "",
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cost: 0,
  };

  try {
    if (agent.systemPrompt.trim()) {
      const tmp = await writeTempPrompt(agent.name, agent.systemPrompt);
      tmpDir = tmp.dir;
      tmpFile = tmp.filePath;
      args.push("--append-system-prompt", tmpFile);
    }

    args.push(`Task: ${task}`);

    let wasAborted = false;

    const exitCode = await new Promise<number>((resolve) => {
      const invocation = getPiInvocation(args);
      const proc = spawn(invocation.command, invocation.args, {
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
              result.cost += usage.cost?.total || 0;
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
          if (
            event.type === "message_update" &&
            event.assistantMessageEvent?.type === "text_delta"
          ) {
            // Don't flood the pane — only log substantial deltas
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
      output: extractFinalOutput(result.messages),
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
  }
}

/**
 * Run a worker → reviewer chain directly. Returns the reviewer verdict.
 * This replaces the sendUserMessage → main LLM → subagent tool flow.
 *
 * If worktreeCwd is provided, both agents run in the worktree directory
 * instead of the main project directory (isolation for safe parallel work).
 */
export async function runTaskChain(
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

  // Step 1: Worker — runs in worktree if available
  if (pane?.active) {
    pane.writeLine(`\n▶ worker: implementing...`);
    if (worktreeCwd) pane.writeLine(`  cwd: ${worktreeCwd}`);
  }
  const workerResult = await runAgent(
    worker,
    taskPrompt,
    execCwd,
    pane,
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

  // Step 2: Reviewer — also runs in worktree to see worker's changes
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
