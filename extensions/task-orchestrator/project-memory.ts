/**
 * Task Orchestrator — Project memory (cross-session learning)
 *
 * Records co-edit patterns, failure lessons, and reviewer feedback.
 * Injects relevant memories into future task contexts.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface MemoryEntry {
	readonly type: "co-edit" | "failure" | "lesson";
	readonly createdAt: string;
	readonly taskId: string;
	readonly content: string;
	readonly files?: readonly string[]; // relevant file paths for matching
}

function memoryPath(cwd: string): string {
	return path.join(cwd, ".pi", "tasks", "memory.jsonl");
}

export function addMemory(cwd: string, entry: MemoryEntry): void {
	const dir = path.join(cwd, ".pi", "tasks");
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	fs.appendFileSync(memoryPath(cwd), JSON.stringify(entry) + "\n", "utf-8");
}

export function readMemories(cwd: string): readonly MemoryEntry[] {
	const p = memoryPath(cwd);
	if (!fs.existsSync(p)) return [];

	const lines = fs.readFileSync(p, "utf-8").split("\n").filter(Boolean);
	const entries: MemoryEntry[] = [];
	for (const line of lines) {
		try {
			entries.push(JSON.parse(line) as MemoryEntry);
		} catch { /* skip */ }
	}
	return entries;
}

/** Find memories relevant to a set of file paths or keywords */
export function findRelevantMemories(cwd: string, context: string, maxResults: number = 5): readonly MemoryEntry[] {
	const all = readMemories(cwd);
	if (all.length === 0) return [];

	const contextLower = context.toLowerCase();
	const scored = all.map((entry) => {
		let score = 0;
		// File path match
		if (entry.files) {
			for (const f of entry.files) {
				if (contextLower.includes(f.toLowerCase())) score += 3;
				// Match directory
				const dir = path.dirname(f);
				if (dir !== "." && contextLower.includes(dir.toLowerCase())) score += 1;
			}
		}
		// Content keyword overlap
		const words = entry.content.toLowerCase().split(/\s+/);
		for (const word of words) {
			if (word.length > 4 && contextLower.includes(word)) score += 0.5;
		}
		// Recency bonus
		const ageMs = Date.now() - new Date(entry.createdAt).getTime();
		const ageDays = ageMs / (1000 * 60 * 60 * 24);
		if (ageDays < 7) score += 2;
		else if (ageDays < 30) score += 1;

		return { entry, score };
	});

	return scored
		.filter((s) => s.score > 0)
		.sort((a, b) => b.score - a.score)
		.slice(0, maxResults)
		.map((s) => s.entry);
}

/** Extract co-edit patterns from git log */
export function extractCoEditPattern(filesChanged: readonly string[]): string | null {
	if (filesChanged.length < 2) return null;
	return `Files commonly edited together: ${filesChanged.join(", ")}`;
}

/** Format memories for injection into agent context */
export function formatMemoriesForPrompt(memories: readonly MemoryEntry[]): string {
	if (memories.length === 0) return "";

	const lines = ["## Project Patterns (from previous tasks)", ""];
	for (const m of memories) {
		const icon = m.type === "co-edit" ? "🔗" : m.type === "failure" ? "⚠" : "💡";
		lines.push(`- ${icon} ${m.content}`);
	}
	lines.push("");
	return lines.join("\n");
}
