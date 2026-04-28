/**
 * Task Orchestrator — tmux pane integration
 *
 * Spawns a tmux pane to display subagent progress when a task executes.
 * Falls back silently if not running inside tmux.
 */

import { execSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface TmuxPane {
	/** Write a line to the pane's log file (appears in the pane via tail) */
	writeLine(text: string): void;
	/** Close the pane and clean up */
	close(): void;
	/** Whether the pane was actually created (false if not in tmux) */
	readonly active: boolean;
}

function isInTmux(): boolean {
	return Boolean(process.env.TMUX);
}

function tmuxExec(cmd: string): string {
	try {
		return execSync(`tmux ${cmd}`, { encoding: "utf-8", timeout: 5000 }).trim();
	} catch {
		return "";
	}
}

/**
 * Open a tmux pane that tails a log file. Returns a handle to write to it.
 * If not in tmux, returns a no-op handle.
 */
export function openTaskPane(cwd: string, taskId: string, title: string): TmuxPane {
	if (!isInTmux()) {
		return { writeLine: () => {}, close: () => {}, active: false };
	}

	const logDir = path.join(cwd, ".pi", "tasks");
	if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
	const logFile = path.join(logDir, `${taskId}-live.log`);

	// Clear or create the log file
	fs.writeFileSync(logFile, `--- ${taskId}: ${title} ---\n`, "utf-8");

	// Split a new pane to the right (30% width) running tail -f on the log
	const paneId = tmuxExec(`split-window -h -l 40% -P -F "#{pane_id}" "tail -f '${logFile}' 2>/dev/null; read"`);

	if (!paneId) {
		return { writeLine: () => {}, close: () => {}, active: false };
	}

	// Set the pane title
	tmuxExec(`select-pane -t "${paneId}" -T "${taskId}: ${title}"`);

	// Focus back to the original pane
	tmuxExec("last-pane");

	return {
		active: true,

		writeLine(text: string): void {
			try {
				fs.appendFileSync(logFile, text + "\n", "utf-8");
			} catch { /* ignore */ }
		},

		close(): void {
			// Kill the pane
			if (paneId) {
				tmuxExec(`kill-pane -t "${paneId}"`);
			}
			// Clean up log file
			try {
				if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
			} catch { /* ignore */ }
		},
	};
}
