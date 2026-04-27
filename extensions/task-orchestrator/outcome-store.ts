/**
 * Task Orchestrator — Outcome tracking
 *
 * Records structured task outcomes to a JSONL file for metrics and self-improvement.
 * Each line is a JSON object representing one completed/failed task cycle.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface TaskOutcome {
	readonly taskId: string;
	readonly title: string;
	readonly workflow: string; // "build", "fix", "tdd", "quick", "manual"
	readonly completedAt: string; // ISO 8601
	readonly executionStartedAt?: string;
	readonly durationMs?: number;
	readonly reviewerVerdict: "APPROVE" | "REQUEST_CHANGES" | "BLOCK" | "unknown";
	readonly retryCount: number;
	readonly filesChanged: number;
	readonly qualityGates: {
		readonly build?: "PASS" | "FAIL" | "SKIP";
		readonly lint?: "PASS" | "FAIL" | "SKIP";
		readonly types?: "PASS" | "FAIL" | "SKIP";
		readonly tests?: "PASS" | "FAIL" | "SKIP";
		readonly secrets?: "PASS" | "FAIL" | "SKIP";
	};
}

export interface OutcomeStats {
	readonly totalTasks: number;
	readonly approved: number;
	readonly rejected: number;
	readonly avgDurationMs: number;
	readonly avgRetries: number;
	readonly gateFailRates: Record<string, number>;
	readonly recentOutcomes: readonly TaskOutcome[];
}

function outcomesPath(cwd: string): string {
	return path.join(cwd, ".pi", "tasks", "outcomes.jsonl");
}

export function recordOutcome(cwd: string, outcome: TaskOutcome): void {
	const dir = path.join(cwd, ".pi", "tasks");
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	fs.appendFileSync(outcomesPath(cwd), JSON.stringify(outcome) + "\n", "utf-8");
}

export function readOutcomes(cwd: string): readonly TaskOutcome[] {
	const p = outcomesPath(cwd);
	if (!fs.existsSync(p)) return [];

	const lines = fs.readFileSync(p, "utf-8").split("\n").filter(Boolean);
	const outcomes: TaskOutcome[] = [];
	for (const line of lines) {
		try {
			outcomes.push(JSON.parse(line) as TaskOutcome);
		} catch {
			// skip malformed lines
		}
	}
	return outcomes;
}

export function computeStats(cwd: string): OutcomeStats {
	const outcomes = readOutcomes(cwd);
	if (outcomes.length === 0) {
		return {
			totalTasks: 0,
			approved: 0,
			rejected: 0,
			avgDurationMs: 0,
			avgRetries: 0,
			gateFailRates: {},
			recentOutcomes: [],
		};
	}

	const approved = outcomes.filter((o) => o.reviewerVerdict === "APPROVE").length;
	const rejected = outcomes.filter((o) => o.reviewerVerdict === "REQUEST_CHANGES" || o.reviewerVerdict === "BLOCK").length;

	const durations = outcomes.filter((o) => o.durationMs !== undefined).map((o) => o.durationMs!);
	const avgDurationMs = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;
	const avgRetries = outcomes.reduce((sum, o) => sum + o.retryCount, 0) / outcomes.length;

	const gateNames = ["build", "lint", "types", "tests", "secrets"] as const;
	const gateFailRates: Record<string, number> = {};
	for (const gate of gateNames) {
		const withGate = outcomes.filter((o) => o.qualityGates[gate] !== undefined && o.qualityGates[gate] !== "SKIP");
		if (withGate.length > 0) {
			const failed = withGate.filter((o) => o.qualityGates[gate] === "FAIL").length;
			gateFailRates[gate] = Math.round((failed / withGate.length) * 100);
		}
	}

	return {
		totalTasks: outcomes.length,
		approved,
		rejected,
		avgDurationMs: Math.round(avgDurationMs),
		avgRetries: Math.round(avgRetries * 10) / 10,
		gateFailRates,
		recentOutcomes: outcomes.slice(-5),
	};
}
