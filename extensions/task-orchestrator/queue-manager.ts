/**
 * Task Orchestrator — Queue manager
 *
 * FIFO dispatcher that picks the oldest ready task and dispatches it for execution.
 * Runs as a simple in-memory state tracked alongside the extension lifecycle.
 */

import type { QueueState, TaskStore } from "./types.js";

export interface QueueManager {
	state(): QueueState;
	start(): void;
	stop(): void;
	/** Pick next ready task and return its ID, or null if none available. */
	pick(): string | null;
	/** Mark current task as done (or failed). Clears currentTaskId. */
	complete(rework?: boolean): void;
}

export function createQueueManager(store: TaskStore): QueueManager {
	let running = false;
	let currentTaskId: string | null = null;

	return {
		state(): QueueState {
			return { running, currentTaskId };
		},

		start(): void {
			running = true;
		},

		stop(): void {
			running = false;
		},

		pick(): string | null {
			if (!running) return null;
			if (currentTaskId !== null) return null; // WIP limit = 1

			const tasks = store.list();
			const ready = tasks.filter((t) => t.phase === "ready");
			if (ready.length === 0) return null;

			// FIFO: pick oldest by created date
			const next = ready[0];
			currentTaskId = next.id;
			return next.id;
		},

		complete(rework?: boolean): void {
			if (currentTaskId && rework) {
				try {
					store.move(currentTaskId, "ready", "rework: reviewer flagged issues");
				} catch {
					// Task may have been moved already
				}
			}
			currentTaskId = null;
		},
	};
}
