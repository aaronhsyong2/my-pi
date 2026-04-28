/**
 * Task Orchestrator — Execution progress TUI (live-updating)
 *
 * Interface: /exec-status — shows live progress of the currently executing task
 * Updates every second by reading the tmux log file.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Focusable, Theme } from "@mariozechner/pi-tui";
import { matchesKey, visibleWidth } from "@mariozechner/pi-tui";
import type { Task } from "./types.js";
import { PHASE_LABELS } from "./types.js";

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

		// Poll log file every second for live updates
		this.interval = setInterval(() => this.refreshLog(), 1000);
		this.refreshLog();
	}

	private refreshLog(): void {
		if (!this.logFile || !fs.existsSync(this.logFile)) return;
		try {
			const content = fs.readFileSync(this.logFile, "utf-8");
			this.logLines = content.split("\n").filter(Boolean);
		} catch { /* ignore */ }
	}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || data === "q") {
			this.done(undefined);
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const boxWidth = Math.min(width - 2, 70);
		const inner = boxWidth - 4;
		const lines: string[] = [];

		const row = (content: string, plain: string): string =>
			th.fg("border", "\u2502") + " " + this.pad(content, plain, inner) + " " + th.fg("border", "\u2502");

		const emptyRow = (): string => row("", "");

		const divider = (label: string): string => {
			const labelPlain = ` ${label} `;
			const remaining = boxWidth - 2 - labelPlain.length;
			const left = 2;
			const right = Math.max(0, remaining - left);
			return (
				th.fg("border", "\u251c" + "\u2500".repeat(left)) +
				` ${th.fg("accent", th.bold(label))} ` +
				th.fg("border", "\u2500".repeat(right) + "\u2524")
			);
		};

		// Elapsed time
		const elapsed = Date.now() - this.startTime;
		const mins = Math.floor(elapsed / 60000);
		const secs = Math.floor((elapsed % 60000) / 1000);
		const elapsedStr = `${mins}m ${secs}s`;

		// Parse current state from log
		const lastAgent = this.findLastPattern(/^▶ (\w+):/);
		const lastTool = this.findLastPattern(/^ {2}→ (.+)/);
		const lastDone = this.findLastPattern(/^ {2}✓ (.+)/);
		const verdict = this.findLastPattern(/^[✓✗] Verdict: (.+)/);

		// Top border + title
		lines.push(th.fg("border", "\u256d" + "\u2500".repeat(boxWidth - 2) + "\u256e"));

		const titlePlain = `Executing: ${this.task.id}`;
		lines.push(row(th.fg("accent", th.bold(titlePlain)), titlePlain));

		const descPlain = this.task.title.slice(0, inner);
		lines.push(row(th.fg("text", descPlain), descPlain));

		// Worker section
		lines.push(divider("Worker"));

		const workerActive = lastAgent === "worker" && !lastAgent?.includes("reviewer");
		const workerDone = this.logLines.some((l) => l.includes("✓ worker done"));

		if (workerDone) {
			const doneInfo = this.findLastPattern(/✓ worker done \((.+)\)/);
			lines.push(row(
				th.fg("success", "  \u2713 Complete") + th.fg("dim", doneInfo ? `  ${doneInfo}` : ""),
				`  \u2713 Complete${doneInfo ? `  ${doneInfo}` : ""}`,
			));
		} else if (workerActive || !this.logLines.some((l) => l.includes("reviewer"))) {
			const statusPlain = "  \u25b6 Running";
			lines.push(row(th.fg("warning", statusPlain), statusPlain));

			if (lastTool) {
				const toolPlain = `    ${lastTool}`;
				lines.push(row(th.fg("dim", toolPlain), toolPlain));
			}
		} else {
			lines.push(row(th.fg("dim", "  Waiting..."), "  Waiting..."));
		}

		// Reviewer section
		lines.push(divider("Reviewer"));

		const reviewerActive = lastAgent === "reviewer" || this.logLines.some((l) => l.includes("▶ reviewer"));
		const reviewerDone = this.logLines.some((l) => l.includes("✓ reviewer done"));

		if (reviewerDone) {
			const doneInfo = this.findLastPattern(/✓ reviewer done \((.+)\)/);
			lines.push(row(
				th.fg("success", "  \u2713 Complete") + th.fg("dim", doneInfo ? `  ${doneInfo}` : ""),
				`  \u2713 Complete${doneInfo ? `  ${doneInfo}` : ""}`,
			));
		} else if (reviewerActive) {
			const statusPlain = "  \u25b6 Running";
			lines.push(row(th.fg("warning", statusPlain), statusPlain));

			if (lastTool && !workerActive) {
				const toolPlain = `    ${lastTool}`;
				lines.push(row(th.fg("dim", toolPlain), toolPlain));
			}
		} else {
			lines.push(row(th.fg("dim", "  Waiting for worker..."), "  Waiting for worker..."));
		}

		// Verdict
		if (verdict) {
			lines.push(divider("Verdict"));
			const isApprove = verdict.includes("APPROVE");
			const icon = isApprove ? "\u2713" : "\u2717";
			const verdictStyled = isApprove
				? th.fg("success", `  ${icon} ${verdict}`)
				: th.fg("error", `  ${icon} ${verdict}`);
			lines.push(row(verdictStyled, `  ${icon} ${verdict}`));
		}

		// Footer stats
		lines.push(emptyRow());
		const statsPlain = `Elapsed: ${elapsedStr}  Phase: ${PHASE_LABELS[this.task.phase]}`;
		lines.push(row(
			th.fg("dim", `Elapsed: `) + th.fg("text", elapsedStr) +
			th.fg("dim", `  Phase: `) + th.fg("text", PHASE_LABELS[this.task.phase]),
			statsPlain,
		));

		// Bottom
		lines.push(th.fg("border", "\u2570" + "\u2500".repeat(boxWidth - 2) + "\u256f"));
		lines.push("");
		lines.push(th.fg("muted", " q/Esc") + th.fg("dim", " close (auto-updates)"));

		return lines;
	}

	private findLastPattern(pattern: RegExp): string | null {
		for (let i = this.logLines.length - 1; i >= 0; i--) {
			const match = this.logLines[i].match(pattern);
			if (match) return match[1];
		}
		return null;
	}

	private pad(styled: string, plain: string, targetWidth: number): string {
		const vis = visibleWidth(plain);
		return styled + " ".repeat(Math.max(0, targetWidth - vis));
	}

	invalidate(): void {}

	dispose(): void {
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = null;
		}
	}
}
