/**
 * Task Orchestrator — Git worktree isolation
 *
 * Interface (narrow):
 *   worktree.create(taskId)   — creates worktree, returns path
 *   worktree.cwd(taskId)      — returns worktree path
 *   worktree.merge(taskId)    — squash-merge back to current branch
 *   worktree.cleanup(taskId)  — remove worktree
 *
 * Implementation (deep):
 *   Creates ../project-worktrees/TASK-ID/ for each executing task.
 *   Worker and reviewer run in the worktree, not the main directory.
 *   Merge squashes all worktree commits into one on the main branch.
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface Worktree {
	create(taskId: string, cwd: string): string;
	cwd(taskId: string, cwd: string): string | null;
	merge(taskId: string, cwd: string): { merged: boolean; message: string };
	cleanup(taskId: string, cwd: string): void;
	exists(taskId: string, cwd: string): boolean;
}

function worktreeDir(cwd: string): string {
	const projectName = path.basename(cwd);
	return path.join(path.dirname(cwd), `${projectName}-worktrees`);
}

function worktreePath(taskId: string, cwd: string): string {
	return path.join(worktreeDir(cwd), taskId);
}

function branchName(taskId: string): string {
	return `task/${taskId.toLowerCase()}`;
}

function git(cmd: string, cwd: string): string {
	try {
		return execSync(`git ${cmd}`, { cwd, encoding: "utf-8", timeout: 30000 }).trim();
	} catch (err: any) {
		throw new Error(`git ${cmd.split(" ")[0]} failed: ${err.stderr || err.message}`);
	}
}

function currentBranch(cwd: string): string {
	return git("rev-parse --abbrev-ref HEAD", cwd);
}

export function createWorktreeManager(): Worktree {
	return {
		create(taskId: string, cwd: string): string {
			const wtPath = worktreePath(taskId, cwd);
			const branch = branchName(taskId);

			// Ensure parent directory exists
			const parentDir = worktreeDir(cwd);
			if (!fs.existsSync(parentDir)) {
				fs.mkdirSync(parentDir, { recursive: true });
			}

			// Clean up if a stale worktree exists
			if (fs.existsSync(wtPath)) {
				try {
					git(`worktree remove "${wtPath}" --force`, cwd);
				} catch { /* ignore */ }
			}

			// Delete stale branch if it exists
			try {
				git(`branch -D "${branch}"`, cwd);
			} catch { /* branch didn't exist */ }

			// Create worktree with new branch from current HEAD
			git(`worktree add -b "${branch}" "${wtPath}"`, cwd);

			return wtPath;
		},

		cwd(taskId: string, cwd: string): string | null {
			const wtPath = worktreePath(taskId, cwd);
			return fs.existsSync(wtPath) ? wtPath : null;
		},

		merge(taskId: string, cwd: string): { merged: boolean; message: string } {
			const wtPath = worktreePath(taskId, cwd);
			const branch = branchName(taskId);
			const mainBranch = currentBranch(cwd);

			if (!fs.existsSync(wtPath)) {
				return { merged: false, message: `Worktree for ${taskId} not found` };
			}

			// Check if there are any commits on the task branch beyond main
			let commitCount: number;
			try {
				const count = git(`rev-list --count "${mainBranch}..${branch}"`, cwd);
				commitCount = parseInt(count, 10);
			} catch {
				return { merged: false, message: `Could not count commits on ${branch}` };
			}

			if (commitCount === 0) {
				return { merged: false, message: "No commits to merge" };
			}

			// Squash merge into main branch
			try {
				git(`merge --squash "${branch}"`, cwd);
				// The merge stages changes but doesn't commit — caller (reviewer) commits
				return { merged: true, message: `Squash-merged ${commitCount} commits from ${branch}` };
			} catch (err: any) {
				// Merge conflict
				try {
					git("merge --abort", cwd);
				} catch { /* ignore */ }
				return { merged: false, message: `Merge conflict: ${err.message}` };
			}
		},

		cleanup(taskId: string, cwd: string): void {
			const wtPath = worktreePath(taskId, cwd);
			const branch = branchName(taskId);

			// Remove worktree
			if (fs.existsSync(wtPath)) {
				try {
					git(`worktree remove "${wtPath}" --force`, cwd);
				} catch { /* ignore */ }
			}

			// Delete branch
			try {
				git(`branch -D "${branch}"`, cwd);
			} catch { /* branch didn't exist */ }
		},

		exists(taskId: string, cwd: string): boolean {
			return fs.existsSync(worktreePath(taskId, cwd));
		},
	};
}
