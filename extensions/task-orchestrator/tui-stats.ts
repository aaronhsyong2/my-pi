/**
 * Task Orchestrator — Stats dashboard TUI
 *
 * Interface: /stats — bordered card with bar charts for success rate, gate failures, recent tasks
 */

import type { Focusable, Theme } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import type { OutcomeStats } from "./outcome-store.js";
import { BoxFrame } from "./tui-frame.js";

export class StatsDashboardComponent implements Focusable {
  focused = false;

  constructor(
    private stats: OutcomeStats,
    private theme: Theme,
    private done: (result: undefined) => void,
  ) {}

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.done(undefined);
    }
  }

  render(width: number): string[] {
    const th = this.theme;
    const s = this.stats;
    const f = new BoxFrame(Math.min(width - 2, 60), th);
    const lines: string[] = [];

    lines.push(f.topBorder());

    const titlePlain = `Task Stats (${s.totalTasks} tasks)`;
    lines.push(f.row(th.fg("accent", th.bold(titlePlain)), titlePlain));

    if (s.totalTasks === 0) {
      lines.push(f.emptyRow());
      lines.push(
        f.row(
          th.fg("dim", "No completed tasks yet."),
          "No completed tasks yet.",
        ),
      );
      lines.push(f.emptyRow());
      lines.push(...f.hintBar([{ key: "q/Esc", label: "close" }]));
      return lines;
    }

    lines.push(f.emptyRow());

    // Success/rework bars
    const barWidth = f.inner - 22;
    const successPct = Math.round((s.approved / s.totalTasks) * 100);
    const rejectPct =
      s.totalTasks > 0
        ? Math.round((s.rejected / s.totalTasks) * 100)
        : 0;

    lines.push(
      f.row(...this.barLine("Success", successPct, barWidth, "success")),
    );
    lines.push(
      f.row(...this.barLine("Rework", rejectPct, barWidth, "error")),
    );

    // Averages
    lines.push(f.emptyRow());
    const avgDur =
      s.avgDurationMs > 0
        ? `${Math.round(s.avgDurationMs / 60000)}m`
        : "n/a";
    const avgPlain = `Avg duration: ${avgDur}  Avg retries: ${s.avgRetries}`;
    lines.push(
      f.row(
        th.fg("dim", "Avg duration: ") +
          th.fg("text", avgDur) +
          th.fg("dim", "  Avg retries: ") +
          th.fg("text", `${s.avgRetries}`),
        avgPlain,
      ),
    );

    // Quality gates
    const gateEntries = Object.entries(s.gateFailRates);
    if (gateEntries.length > 0) {
      lines.push(f.divider("Quality Gates"));
      for (const [gate, rate] of gateEntries) {
        const color =
          rate > 20 ? "error" : rate > 0 ? "warning" : "success";
        lines.push(
          f.row(
            ...this.barLine(this.capitalize(gate), rate, barWidth, color),
          ),
        );
      }
    }

    // Recent tasks
    if (s.recentOutcomes.length > 0) {
      lines.push(f.divider("Recent"));
      for (const o of s.recentOutcomes) {
        const icon =
          o.reviewerVerdict === "APPROVE" ? "\u2713" : "\u2717";
        const iconColor =
          o.reviewerVerdict === "APPROVE" ? "success" : "error";
        const dur = o.durationMs
          ? `${Math.round(o.durationMs / 60000)}m`
          : "?";
        const retries =
          o.retryCount > 0 ? `${o.retryCount} retry` : "0 retries";

        const plain = `${icon} ${o.taskId}  ${dur}  ${retries}`;
        const styled =
          th.fg(iconColor, icon) +
          " " +
          th.fg("text", o.taskId) +
          "  " +
          th.fg("dim", dur) +
          "  " +
          th.fg("dim", retries);
        lines.push(f.row(styled, plain));
      }
    }

    lines.push(f.emptyRow());
    lines.push(...f.hintBar([{ key: "q/Esc", label: "close" }]));

    return lines;
  }

  private barLine(
    label: string,
    pct: number,
    barWidth: number,
    color: string,
  ): [string, string] {
    const filled = Math.round((pct / 100) * barWidth);
    const empty = barWidth - filled;
    const labelPad = 10;

    const plain = `${label.padEnd(labelPad)}${"\u2588".repeat(filled)}${"\u2591".repeat(empty)}  ${pct}%`;
    const styled =
      this.theme.fg("text", label.padEnd(labelPad)) +
      this.theme.fg(color, "\u2588".repeat(filled)) +
      this.theme.fg("dim", "\u2591".repeat(empty)) +
      "  " +
      this.theme.fg("text", `${pct}%`);

    return [styled, plain];
  }

  private capitalize(s: string): string {
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  invalidate(): void {}
  dispose(): void {}
}
