/**
 * Task Orchestrator — Project dashboard TUI
 *
 * Interface: /projects — bordered overlay with per-project task counts and navigation
 */

import type { Focusable, Theme } from "@mariozechner/pi-tui";
import { matchesKey, visibleWidth } from "@mariozechner/pi-tui";
import type { Phase } from "./types.js";
import { PHASE_LABELS } from "./types.js";

interface ProjectSummary {
	readonly path: string;
	readonly name: string;
	readonly counts: Record<Phase, number>;
	readonly total: number;
}

export interface ProjectAction {
	readonly type: "select" | "quit";
	readonly projectPath?: string;
}

export class ProjectDashboardComponent implements Focusable {
	focused = false;
	private selected = 0;

	constructor(
		private projects: readonly ProjectSummary[],
		private theme: Theme,
		private done: (result: ProjectAction) => void,
	) {}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || data === "q") {
			this.done({ type: "quit" });
			return;
		}

		if (data === "j" || matchesKey(data, "down")) {
			this.selected = Math.min(this.projects.length - 1, this.selected + 1);
		} else if (data === "k" || matchesKey(data, "up")) {
			this.selected = Math.max(0, this.selected - 1);
		} else if (matchesKey(data, "return")) {
			const p = this.projects[this.selected];
			if (p) this.done({ type: "select", projectPath: p.path });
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

		// Top
		lines.push(th.fg("border", "\u256d" + "\u2500".repeat(boxWidth - 2) + "\u256e"));

		const titlePlain = `Projects (${this.projects.length})`;
		lines.push(row(th.fg("accent", th.bold(titlePlain)), titlePlain));

		if (this.projects.length === 0) {
			lines.push(emptyRow());
			lines.push(row(
				th.fg("dim", "No projects registered. Use /projects add <path>"),
				"No projects registered. Use /projects add <path>",
			));
			lines.push(emptyRow());
			lines.push(th.fg("border", "\u2570" + "\u2500".repeat(boxWidth - 2) + "\u256f"));
			lines.push("");
			lines.push(th.fg("muted", " q/Esc") + th.fg("dim", " close"));
			return lines;
		}

		lines.push(emptyRow());

		for (let i = 0; i < this.projects.length; i++) {
			const p = this.projects[i];
			const isSelected = i === this.selected;
			const active = p.counts.backlog + p.counts.ready + p.counts.executing;
			const done = p.counts.complete;

			// Project name row
			const prefix = isSelected ? "\u25b6 " : "  ";
			const execBadge = p.counts.executing > 0 ? " [exec]" : "";
			const namePlain = `${prefix}${p.name}${execBadge}  ${active} active  ${done} done`;

			let nameStyled: string;
			if (isSelected) {
				nameStyled =
					th.fg("accent", th.bold(`${prefix}${p.name}`)) +
					(p.counts.executing > 0 ? th.fg("warning", " [exec]") : "") +
					th.fg("dim", `  ${active} active  ${done} done`);
			} else {
				nameStyled =
					th.fg("text", `${prefix}${p.name}`) +
					(p.counts.executing > 0 ? th.fg("warning", " [exec]") : "") +
					th.fg("dim", `  ${active} active  ${done} done`);
			}

			const paddedName = this.pad(nameStyled, namePlain, inner);
			lines.push(
				th.fg("border", "\u2502") + " " +
				(isSelected ? `\x1b[7m${paddedName}\x1b[27m` : paddedName) +
				" " + th.fg("border", "\u2502"),
			);

			// Path row
			const homePath = p.path.replace(process.env.HOME || "", "~");
			const pathPlain = `    ${homePath}`;
			lines.push(row(th.fg("dim", pathPlain), pathPlain));

			// Phase counts row
			const phases: string[] = [];
			const phasesPlain: string[] = [];
			for (const phase of ["backlog", "ready", "executing", "complete"] as Phase[]) {
				if (p.counts[phase] > 0) {
					const label = PHASE_LABELS[phase].toLowerCase();
					phases.push(th.fg("muted", `${label}:`) + th.fg("text", `${p.counts[phase]}`));
					phasesPlain.push(`${label}:${p.counts[phase]}`);
				}
			}
			if (phases.length > 0) {
				const countsPlain = `    [${phasesPlain.join("  ")}]`;
				const countsStyled = `    [${phases.join("  ")}]`;
				lines.push(row(countsStyled, countsPlain));
			}

			// Spacer between projects
			if (i < this.projects.length - 1) {
				lines.push(emptyRow());
			}
		}

		// Bottom
		lines.push(emptyRow());
		lines.push(th.fg("border", "\u2570" + "\u2500".repeat(boxWidth - 2) + "\u256f"));
		lines.push("");
		lines.push(
			th.fg("muted", " jk") + th.fg("dim", " nav  ") +
			th.fg("muted", "Enter") + th.fg("dim", " open board  ") +
			th.fg("muted", "q/Esc") + th.fg("dim", " close"),
		);

		return lines;
	}

	private pad(styled: string, plain: string, targetWidth: number): string {
		const vis = visibleWidth(plain);
		return styled + " ".repeat(Math.max(0, targetWidth - vis));
	}

	invalidate(): void {}
	dispose(): void {}
}
