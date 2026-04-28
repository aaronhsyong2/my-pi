/**
 * Task Orchestrator — Worker pool status TUI (live-updating)
 *
 * Interface: /worker-status — shows live status of all agents in the pool.
 * Queries pool.list() directly instead of parsing log files.
 * Updates every second.
 */

import type { Focusable, Theme } from "@mariozechner/pi-tui";
import { matchesKey } from "@mariozechner/pi-tui";
import type { AgentPool } from "./worker-pool/pool.js";
import type { PoolEntry, RpcAgentState } from "./worker-pool/types.js";
import { BoxFrame } from "./tui-frame.js";

const STATE_LABELS: Record<RpcAgentState, string> = {
  starting: "Starting",
  idle: "Idle",
  streaming: "Running",
  dead: "Dead",
};

const STATE_COLORS: Record<RpcAgentState, "warning" | "success" | "dim" | "error"> = {
  starting: "warning",
  idle: "dim",
  streaming: "warning",
  dead: "error",
};

export class WorkerStatusComponent implements Focusable {
  focused = false;
  private interval: ReturnType<typeof setInterval> | null = null;
  private entries: PoolEntry[] = [];

  constructor(
    private pool: AgentPool,
    private taskTitle: string,
    private theme: Theme,
    private done: (result: undefined) => void,
  ) {
    this.interval = setInterval(() => this.refresh(), 1000);
    this.refresh();
  }

  private refresh(): void {
    this.entries = this.pool.list();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.done(undefined);
    }
  }

  render(width: number): string[] {
    const th = this.theme;
    const f = new BoxFrame(Math.min(width - 2, 74), th);
    const lines: string[] = [];

    lines.push(f.topBorder());

    const titlePlain = `Worker Pool: ${this.taskTitle.slice(0, f.inner - 14)}`;
    lines.push(f.row(th.fg("accent", th.bold(titlePlain)), titlePlain));

    if (this.entries.length === 0) {
      lines.push(f.emptyRow());
      const msg = "  No agents in pool";
      lines.push(f.row(th.fg("dim", msg), msg));
      lines.push(f.emptyRow());
    } else {
      for (const entry of this.entries) {
        lines.push(f.divider(entry.agentName));

        // State
        const stateLabel = STATE_LABELS[entry.state];
        const stateColor = STATE_COLORS[entry.state];
        const icon =
          entry.state === "streaming"
            ? "\u25b6"
            : entry.state === "idle"
              ? "\u25cb"
              : entry.state === "dead"
                ? "\u2717"
                : "\u2026";
        const statePlain = `  ${icon} ${stateLabel}  [${entry.id}]`;
        lines.push(f.row(th.fg(stateColor, statePlain), statePlain));

        // Task preview
        const taskPreview = entry.task.slice(0, f.inner - 4);
        const taskPlain = `    ${taskPreview}`;
        lines.push(f.row(th.fg("dim", taskPlain), taskPlain));

        // Elapsed time
        const elapsed = Date.now() - entry.startedAt;
        const mins = Math.floor(elapsed / 60000);
        const secs = Math.floor((elapsed % 60000) / 1000);
        const elapsedStr = `${mins}m ${secs}s`;

        // Usage stats
        const costStr = `$${entry.usage.cost.toFixed(4)}`;
        const tokensStr = `${entry.usage.input + entry.usage.output} tok`;
        const turnsStr = `${entry.usage.turns} turns`;

        const statsPlain = `    ${elapsedStr}  ${costStr}  ${tokensStr}  ${turnsStr}`;
        lines.push(
          f.row(
            th.fg("dim", "    ") +
              th.fg("text", elapsedStr) +
              th.fg("dim", "  ") +
              th.fg("text", costStr) +
              th.fg("dim", "  ") +
              th.fg("text", tokensStr) +
              th.fg("dim", "  ") +
              th.fg("text", turnsStr),
            statsPlain,
          ),
        );

        if (entry.model) {
          const modelPlain = `    model: ${entry.model}`;
          lines.push(f.row(th.fg("dim", modelPlain), modelPlain));
        }
      }
    }

    // Pool totals
    lines.push(f.emptyRow());
    const total = this.pool.totalUsage();
    const pending = this.pool.pendingCount;
    const totalPlain = `Agents: ${this.entries.length}  Pending: ${pending}  Cost: $${total.cost.toFixed(4)}  Tokens: ${total.input + total.output}`;
    lines.push(
      f.row(
        th.fg("dim", "Agents: ") +
          th.fg("text", String(this.entries.length)) +
          th.fg("dim", "  Pending: ") +
          th.fg("text", String(pending)) +
          th.fg("dim", "  Cost: ") +
          th.fg("text", `$${total.cost.toFixed(4)}`) +
          th.fg("dim", "  Tokens: ") +
          th.fg("text", String(total.input + total.output)),
        totalPlain,
      ),
    );

    lines.push(...f.hintBar([{ key: "q/Esc", label: "close (auto-updates)" }]));

    return lines;
  }

  invalidate(): void {}

  dispose(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
}
