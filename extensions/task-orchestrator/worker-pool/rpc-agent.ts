/**
 * Worker Pool — RPC Agent subprocess wrapper
 *
 * Wraps a single `pi --mode rpc` subprocess. Manages the JSON-line protocol
 * over stdin/stdout, tracks state and usage, and provides prompt/kill lifecycle.
 *
 * Unlike direct-exec.ts (one-shot, --mode json), RpcAgent stays alive between
 * prompts and accumulates context across interactions.
 *
 * Adapted from espennilsen-pi's rpc-agent.ts.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, parseFrontmatter } from "@mariozechner/pi-coding-agent";
import type { RpcAgentState, UsageStats, RpcPromptResult } from "./types.js";
import { EMPTY_USAGE } from "./types.js";

export interface RpcAgentOpts {
  readonly cwd: string;
  readonly model?: string;
  readonly tools?: string;
  readonly systemPrompt?: string;
  readonly promptTimeoutMs?: number;
}

export interface AgentConfig {
  readonly name: string;
  readonly model?: string;
  readonly tools?: readonly string[];
  readonly systemPrompt: string;
}

/** Load an agent definition from ~/.pi/agent/agents/<name>.md */
export function loadAgentConfig(name: string): AgentConfig | null {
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

function writeTempFile(
  label: string,
  content: string,
): { dir: string; path: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rpc-"));
  const safe = label.replace(/[^\w.-]+/g, "_");
  const fp = path.join(dir, `prompt-${safe}.md`);
  fs.writeFileSync(fp, content, { encoding: "utf-8", mode: 0o600 });
  return { dir, path: fp };
}

/** Determine how to invoke pi (handles running from source vs installed) */
function getPiCommand(): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtual = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtual && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript] };
  }
  const execName = path.basename(process.execPath).toLowerCase();
  const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
  if (!isGenericRuntime) {
    return { command: process.execPath, args: [] };
  }
  return { command: "pi", args: [] };
}

export class RpcAgent {
  readonly id: string;
  private proc: ChildProcess | null = null;
  private opts: RpcAgentOpts;
  private tmpDir: string | null = null;
  private tmpPath: string | null = null;
  private buffer = "";
  private state_: RpcAgentState = "starting";
  private usage_: UsageStats = { ...EMPTY_USAGE };
  private model_: string | null = null;

  private promptResolve: ((result: RpcPromptResult) => void) | null = null;
  private promptReject: ((err: Error) => void) | null = null;

  private currentMessages: any[] = [];
  private currentTextParts: string[] = [];
  private currentUsage: UsageStats = { ...EMPTY_USAGE };
  private currentModel: string | null = null;
  private currentStopReason: string | null = null;
  private currentErrorMessage: string | null = null;

  /** Optional callback for streaming tool events to tmux pane */
  onToolExecution?: (toolName: string) => void;

  get state(): RpcAgentState {
    return this.state_;
  }
  get usage(): UsageStats {
    return { ...this.usage_ };
  }
  get model(): string | null {
    return this.model_;
  }

  constructor(id: string, opts: RpcAgentOpts) {
    this.id = id;
    this.opts = opts;
  }

  async start(): Promise<void> {
    if (this.proc) throw new Error(`RpcAgent ${this.id} already started`);

    const piCmd = getPiCommand();
    const args = [...piCmd.args, "--mode", "rpc", "--no-session", "-ne"];

    if (this.opts.model) args.push("--model", this.opts.model);
    if (this.opts.tools) args.push("--tools", this.opts.tools);

    if (this.opts.systemPrompt?.trim()) {
      const tmp = writeTempFile(this.id, this.opts.systemPrompt);
      this.tmpDir = tmp.dir;
      this.tmpPath = tmp.path;
      args.push("--append-system-prompt", tmp.path);
    }

    this.proc = spawn(piCmd.command, args, {
      cwd: this.opts.cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stdout!.on("data", (data: Buffer) => {
      this.buffer += data.toString();
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() || "";
      for (const line of lines) this.processLine(line);
    });

    this.proc.stderr!.on("data", () => {
      // Collect stderr but don't flood memory
    });

    this.proc.on("close", (code) => {
      this.state_ = "dead";
      if (this.promptReject) {
        this.promptReject(
          new Error(`RPC agent ${this.id} exited with code ${code}`),
        );
        this.promptResolve = null;
        this.promptReject = null;
      }
    });

    this.proc.on("error", (err) => {
      this.state_ = "dead";
      if (this.promptReject) {
        this.promptReject(err);
        this.promptResolve = null;
        this.promptReject = null;
      }
    });

    this.state_ = "idle";
  }

  async prompt(message: string): Promise<RpcPromptResult> {
    if (!this.proc || this.state_ === "dead") {
      throw new Error(`RpcAgent ${this.id} is not running`);
    }
    if (this.state_ === "streaming") {
      throw new Error(`RpcAgent ${this.id} is already processing a prompt`);
    }

    this.currentMessages = [];
    this.currentTextParts = [];
    this.currentUsage = { ...EMPTY_USAGE };
    this.currentModel = null;
    this.currentStopReason = null;
    this.currentErrorMessage = null;

    this.state_ = "streaming";

    const timeoutMs = this.opts.promptTimeoutMs ?? 600_000;

    return new Promise<RpcPromptResult>((resolve, reject) => {
      this.promptResolve = resolve;
      this.promptReject = reject;

      const cmd = JSON.stringify({ type: "prompt", message }) + "\n";
      this.proc!.stdin!.write(cmd);

      if (timeoutMs > 0) {
        let graceTimer: ReturnType<typeof setTimeout> | null = null;
        const timer = setTimeout(() => {
          if (this.state_ === "streaming") {
            this.proc!.stdin!.write(JSON.stringify({ type: "abort" }) + "\n");
            graceTimer = setTimeout(() => {
              if (this.promptReject) {
                this.promptReject(
                  new Error(`Prompt timed out after ${timeoutMs}ms`),
                );
                this.promptResolve = null;
                this.promptReject = null;
                this.state_ = "idle";
              }
            }, 5000);
          }
        }, timeoutMs);
        timer.unref();

        const origResolve = this.promptResolve;
        this.promptResolve = (result) => {
          clearTimeout(timer);
          if (graceTimer) clearTimeout(graceTimer);
          origResolve(result);
        };
        const origReject = this.promptReject;
        this.promptReject = (err) => {
          clearTimeout(timer);
          if (graceTimer) clearTimeout(graceTimer);
          origReject(err);
        };
      }
    });
  }

  kill(): void {
    if (this.proc && this.state_ !== "dead") {
      this.proc.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (this.proc && !this.proc.killed) this.proc.kill("SIGKILL");
      }, 5000);
      killTimer.unref();
    }
    this.state_ = "dead";
    this.cleanupTmp();
  }

  private cleanupTmp(): void {
    if (this.tmpPath) {
      try {
        fs.unlinkSync(this.tmpPath);
      } catch {
        /* ignore */
      }
      this.tmpPath = null;
    }
    if (this.tmpDir) {
      try {
        fs.rmdirSync(this.tmpDir);
      } catch {
        /* ignore */
      }
      this.tmpDir = null;
    }
  }

  private processLine(line: string): void {
    if (!line.trim()) return;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }

    if (ev.type === "response") return;

    if (ev.type === "message_end" && ev.message) {
      const msg = ev.message;
      this.currentMessages.push(msg);

      if (msg.role === "assistant") {
        this.currentUsage = {
          ...this.currentUsage,
          turns: this.currentUsage.turns + 1,
          input: this.currentUsage.input + (msg.usage?.input || 0),
          output: this.currentUsage.output + (msg.usage?.output || 0),
          cacheRead: this.currentUsage.cacheRead + (msg.usage?.cacheRead || 0),
          cacheWrite:
            this.currentUsage.cacheWrite + (msg.usage?.cacheWrite || 0),
          cost:
            this.currentUsage.cost +
            ((msg.usage?.cost?.input || 0) +
              (msg.usage?.cost?.output || 0) +
              (msg.usage?.cost?.cacheRead || 0) +
              (msg.usage?.cost?.cacheWrite || 0)),
        };

        if (!this.currentModel && msg.model) this.currentModel = msg.model;
        if (msg.stopReason) this.currentStopReason = msg.stopReason;
        if (msg.errorMessage) this.currentErrorMessage = msg.errorMessage;

        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block.type === "text") this.currentTextParts.push(block.text);
          }
        }
      }
    }

    if (ev.type === "tool_execution_start") {
      const name = ev.toolName || ev.name || "tool";
      this.onToolExecution?.(name);
    }

    if (ev.type === "agent_end") {
      this.usage_ = {
        input: this.usage_.input + this.currentUsage.input,
        output: this.usage_.output + this.currentUsage.output,
        cacheRead: this.usage_.cacheRead + this.currentUsage.cacheRead,
        cacheWrite: this.usage_.cacheWrite + this.currentUsage.cacheWrite,
        cost: this.usage_.cost + this.currentUsage.cost,
        turns: this.usage_.turns + this.currentUsage.turns,
      };
      if (this.currentModel) this.model_ = this.currentModel;

      this.state_ = "idle";

      if (this.promptResolve) {
        const result: RpcPromptResult = {
          response: this.currentTextParts.join("") || "(no response)",
          messages: this.currentMessages,
          usage: { ...this.currentUsage },
          model: this.currentModel,
          stopReason: this.currentStopReason,
          errorMessage: this.currentErrorMessage,
        };
        this.promptResolve(result);
        this.promptResolve = null;
        this.promptReject = null;
      }
    }
  }
}
