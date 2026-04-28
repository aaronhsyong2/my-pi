/**
 * Task Orchestrator — Execution progress TUI (live-updating)
 *
 * Interface: /exec-status — shows live progress of the currently executing task
 * Updates every second by reading the tmux log file.
 */

import * as fs from "node:fs";
import type { Focusable, Theme } from "@mariozechner/pi-tui";
import { matchesKey } from "@mariozechner/pi-tui";
import type { Task } from "./types.js";
import { PHASE_LABELS } from "./types.js";
import { BoxFrame } from "./tui-frame.js";

export class ExecStatusComponent implements Focusable {
  focused = false;
  private interval: ReturnType<typeof setInterval> | null = null;
  private logLines: string[] = [];
  private startTime: number;

  constructor(
    private task: Task,
    private logFile: string | null,
    private theme: Theme,
    private done: (result: undefined) => void,
  ) {
    this.startTime = task.executionStartedAt
      ? new Date(task.executionStartedAt).getTime()
      : Date.now();

    this.interval = setInterval(() => this.refreshLog(), 1000);
    this.refreshLog();
  }

  private refreshLog(): void {
    if (!this.logFile || !fs.existsSync(this.logFile)) return;
    try {
      const content = fs.readFileSync(this.logFile, "utf-8");
      this.logLines = content.split("\n").filter(Boolean);
    } catch {
      /* ignore */
    }
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.done(undefined);
    }
  }

  render(width: number): string[] {
    const th = this.theme;
    const f = new BoxFrame(Math.min(width - 2, 70), th);
    const lines: string[] = [];

    // Elapsed time
    const elapsed = Date.now() - this.startTime;
    const mins = Math.floor(elapsed / 60000);
    const secs = Math.floor((elapsed % 60000) / 1000);
    const elapsedStr = `${mins}m ${secs}s`;

    // Parse current state from log
    const lastAgent = this.findLastPattern(/^▶ (\w+):/);
    const lastTool = this.findLastPattern(/^ {2}→ (.+)/);
    const verdict = this.findLastPattern(/^[✓✗] Verdict: (.+)/);

    // Top border + title
    lines.push(f.topBorder());

    const titlePlain = `Executing: ${this.task.id}`;
    lines.push(f.row(th.fg("accent", th.bold(titlePlain)), titlePlain));

    const descPlain = this.task.title.slice(0, f.inner);
    lines.push(f.row(th.fg("text", descPlain), descPlain));

    // Worker section
    lines.push(f.divider("Worker"));

    const workerActive =
      lastAgent === "worker" && !lastAgent?.includes("reviewer");
    const workerDone = this.logLines.some((l) =>
      l.includes("\u2713 worker done"),
    );

    if (workerDone) {
      const doneInfo = this.findLastPattern(/✓ worker done \((.+)\)/);
      lines.push(
        f.row(
          th.fg("success", "  \u2713 Complete") +
            th.fg("dim", doneInfo ? `  ${doneInfo}` : ""),
          `  \u2713 Complete${doneInfo ? `  ${doneInfo}` : ""}`,
        ),
      );
    } else if (
      workerActive ||
      !this.logLines.some((l) => l.includes("reviewer"))
    ) {
      const statusPlain = "  \u25b6 Running";
      lines.push(f.row(th.fg("warning", statusPlain), statusPlain));

      if (lastTool) {
        const toolPlain = `    ${lastTool}`;
        lines.push(f.row(th.fg("dim", toolPlain), toolPlain));
      }
    } else {
      lines.push(f.row(th.fg("dim", "  Waiting..."), "  Waiting..."));
    }

    // Reviewer section
    lines.push(f.divider("Reviewer"));

    const reviewerActive =
      lastAgent === "reviewer" ||
      this.logLines.some((l) => l.includes("\u25b6 reviewer"));
    const reviewerDone = this.logLines.some((l) =>
      l.includes("\u2713 reviewer done"),
    );

    if (reviewerDone) {
      const doneInfo = this.findLastPattern(/✓ reviewer done \((.+)\)/);
      lines.push(
        f.row(
          th.fg("success", "  \u2713 Complete") +
            th.fg("dim", doneInfo ? `  ${doneInfo}` : ""),
          `  \u2713 Complete${doneInfo ? `  ${doneInfo}` : ""}`,
        ),
      );
    } else if (reviewerActive) {
      const statusPlain = "  \u25b6 Running";
      lines.push(f.row(th.fg("warning", statusPlain), statusPlain));

      if (lastTool && !workerActive) {
        const toolPlain = `    ${lastTool}`;
        lines.push(f.row(th.fg("dim", toolPlain), toolPlain));
      }
    } else {
      lines.push(
        f.row(
          th.fg("dim", "  Waiting for worker..."),
          "  Waiting for worker...",
        ),
      );
    }

    // Verdict
    if (verdict) {
      lines.push(f.divider("Verdict"));
      const isApprove = verdict.includes("APPROVE");
      const icon = isApprove ? "\u2713" : "\u2717";
      const verdictStyled = isApprove
        ? th.fg("success", `  ${icon} ${verdict}`)
        : th.fg("error", `  ${icon} ${verdict}`);
      lines.push(f.row(verdictStyled, `  ${icon} ${verdict}`));
    }

    // Footer stats
    lines.push(f.emptyRow());
    const statsPlain = `Elapsed: ${elapsedStr}  Phase: ${PHASE_LABELS[this.task.phase]}`;
    lines.push(
      f.row(
        th.fg("dim", "Elapsed: ") +
          th.fg("text", elapsedStr) +
          th.fg("dim", "  Phase: ") +
          th.fg("text", PHASE_LABELS[this.task.phase]),
        statsPlain,
      ),
    );

    lines.push(
      ...f.hintBar([{ key: "q/Esc", label: "close (auto-updates)" }]),
    );

    return lines;
  }

  private findLastPattern(pattern: RegExp): string | null {
    for (let i = this.logLines.length - 1; i >= 0; i--) {
      const match = this.logLines[i].match(pattern);
      if (match) return match[1];
    }
    return null;
  }

  invalidate(): void {}

  dispose(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }
}
