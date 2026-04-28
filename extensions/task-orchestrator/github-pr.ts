/**
 * Task Orchestrator — GitHub PR integration
 *
 * Interface (narrow):
 *   createPR(taskId, cwd)   — creates PR from completed task
 *
 * Implementation (deep):
 *   Wraps gh CLI. Constructs title, body, labels from task metadata.
 *   No GitHub API token management — gh handles auth.
 */

import { execSync } from "node:child_process";
import type { Task } from "./types.js";

export interface PRResult {
	readonly created: boolean;
	readonly url?: string;
	readonly message: string;
}

function gh(cmd: string, cwd: string): string {
	return execSync(`gh ${cmd}`, { cwd, encoding: "utf-8", timeout: 30000 }).trim();
}

function isGhInstalled(): boolean {
	try {
		execSync("gh --version", { encoding: "utf-8", timeout: 5000 });
		return true;
	} catch {
		return false;
	}
}

function isGhAuthenticated(cwd: string): boolean {
	try {
		gh("auth status", cwd);
		return true;
	} catch {
		return false;
	}
}

function currentBranch(cwd: string): string {
	return execSync("git rev-parse --abbrev-ref HEAD", { cwd, encoding: "utf-8", timeout: 5000 }).trim();
}

function defaultBranch(cwd: string): string {
	try {
		const remote = execSync("git remote show origin 2>/dev/null | grep 'HEAD branch' | awk '{print $NF}'", {
			cwd, encoding: "utf-8", timeout: 10000,
		}).trim();
		return remote || "main";
	} catch {
		return "main";
	}
}

function hasUnpushedCommits(cwd: string): boolean {
	try {
		const branch = currentBranch(cwd);
		const count = execSync(`git rev-list --count origin/${branch}..${branch} 2>/dev/null || echo 0`, {
			cwd, encoding: "utf-8", timeout: 5000,
		}).trim();
		return parseInt(count, 10) > 0;
	} catch {
		return true; // assume yes if we can't check
	}
}

function buildPRBody(task: Task): string {
	const sections: string[] = [];

	sections.push(`## Task: ${task.id}`);
	sections.push("");
	sections.push(task.content);

	if (task.acceptanceCriteria.length > 0) {
		sections.push("");
		sections.push("## Acceptance Criteria");
		for (const c of task.acceptanceCriteria) {
			sections.push(`- [ ] ${c}`);
		}
	}

	if (task.plan) {
		sections.push("");
		sections.push(`## Plan`);
		sections.push(`**Goal:** ${task.plan.goal}`);
		for (let i = 0; i < task.plan.steps.length; i++) {
			sections.push(`${i + 1}. ${task.plan.steps[i]}`);
		}
	}

	return sections.join("\n");
}

export function createPR(task: Task, cwd: string): PRResult {
	if (!isGhInstalled()) {
		return { created: false, message: "gh CLI not installed. Install from https://cli.github.com" };
	}

	if (!isGhAuthenticated(cwd)) {
		return { created: false, message: "gh not authenticated. Run: gh auth login" };
	}

	const branch = currentBranch(cwd);
	const base = defaultBranch(cwd);

	if (branch === base) {
		return { created: false, message: `On ${base} branch — nothing to PR. Did the worktree merge already happen?` };
	}

	// Push if needed
	if (hasUnpushedCommits(cwd)) {
		try {
			execSync(`git push -u origin ${branch}`, { cwd, encoding: "utf-8", timeout: 30000 });
		} catch (err: any) {
			return { created: false, message: `Push failed: ${err.message}` };
		}
	}

	const title = `${task.id}: ${task.title}`;
	const body = buildPRBody(task);

	try {
		const url = gh(
			`pr create --title "${title.replace(/"/g, '\\"')}" --base "${base}" --body "${body.replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`,
			cwd,
		);
		return { created: true, url, message: `PR created: ${url}` };
	} catch (err: any) {
		// PR might already exist
		if (err.message?.includes("already exists")) {
			try {
				const existingUrl = gh(`pr view --json url -q .url`, cwd);
				return { created: false, url: existingUrl, message: `PR already exists: ${existingUrl}` };
			} catch {
				return { created: false, message: `PR already exists for this branch` };
			}
		}
		return { created: false, message: `PR creation failed: ${err.message}` };
	}
}
