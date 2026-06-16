/**
 * Task Orchestrator — Worker pool status TUI (live-updating)
 *
 * Interface: /worker-status — shows live status of all agents in the pool.
 * Queries pool.list() directly instead of parsing log files.
 * Updates every second via TUI requestRender().
 */

import type { Focusable, TUI, Theme } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import type { AgentPool } from "./worker-pool/pool.js";
import type { PoolEntry, RpcAgentState } from "./worker-pool/types.js";
import { BoxFrame } from "./tui-frame.js";

const STATE_ICON: Record<RpcAgentState, string> = {
  starting: "\u2026",
  idle: "\u25cb",
  streaming: "\u25b6",
  dead: "\u2717",
};

const STATE_LABEL: Record<RpcAgentState, string> = {
  starting: "Starting",
  idle: "Idle",
  streaming: "Running",
  dead: "Dead",
};

const STATE_COLOR: Record<RpcAgentState, "warning" | "dim" | "error"> = {
  starting: "warning",
  idle: "dim",
  streaming: "warning",
  dead: "error",
};

export class WorkerStatusComponent implements Focusable {
  focused = false;
  private interval: ReturnType<typeof setInterval> | null = null;
  private entries: PoolEntry[] = [];
  private maxRenderedHeight = 0;

  constructor(
    private tui: TUI,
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
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.done(undefined);
    }
  }

  private styledRow(f: BoxFrame, plain: string, color: string): string {
    return f.row(this.theme.fg(color, plain), plain);
  }

  render(width: number): string[] {
    const th = this.theme;
    const f = new BoxFrame(Math.min(width - 2, 60), th);
    const lines: string[] = [];

    lines.push(f.topBorder());

    const title = `Worker Pool: ${this.taskTitle.slice(0, f.inner - 14)}`;
    lines.push(f.row(th.fg("accent", th.bold(title)), title));

    if (this.entries.length === 0) {
      lines.push(f.emptyRow());
      lines.push(this.styledRow(f, "  No agents in pool", "dim"));
      lines.push(f.emptyRow());
    } else {
      for (const entry of this.entries) {
        lines.push(f.divider(entry.agentName));

        const status = `  ${STATE_ICON[entry.state]} ${STATE_LABEL[entry.state]}  [${entry.id}]`;
        lines.push(this.styledRow(f, status, STATE_COLOR[entry.state]));

        const taskOneLine = entry.task.replace(/[\n\r]+/g, " ").trim();
        const task = `    ${taskOneLine.slice(0, f.inner - 4)}`;
        lines.push(this.styledRow(f, task, "dim"));

        const elapsed = Date.now() - entry.startedAt;
        const m = Math.floor(elapsed / 60000);
        const s = Math.floor((elapsed % 60000) / 1000);
        const stats = `    ${m}m ${s}s  $${entry.usage.cost.toFixed(4)}  ${entry.usage.turns} turns`;
        lines.push(this.styledRow(f, stats, "dim"));
      }
    }

    lines.push(f.emptyRow());

    const total = this.pool.totalUsage();
    const summary = `Agents: ${this.entries.length}  Cost: $${total.cost.toFixed(4)}`;
    lines.push(this.styledRow(f, summary, "dim"));

    lines.push(...f.hintBar([{ key: "q/Esc", label: "close" }]));

    if (lines.length > this.maxRenderedHeight) {
      this.maxRenderedHeight = lines.length;
    }
    while (lines.length < this.maxRenderedHeight) {
      lines.push("");
    }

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
