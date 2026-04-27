/**
 * Task Orchestrator — Lightweight repo map
 *
 * Builds a cached file/import graph using find+grep (no tree-sitter dependency).
 * Provides a condensed overview of project structure for agent context.
 */

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

interface FileInfo {
	readonly path: string;
	readonly lines: number;
	readonly exports: readonly string[];
	readonly imports: readonly string[];
}

interface RepoMapCache {
	readonly generatedAt: string;
	readonly gitHash: string;
	readonly files: readonly FileInfo[];
}

function cachePath(cwd: string): string {
	return path.join(cwd, ".pi", "tasks", ".repo-map-cache.json");
}

function currentGitHash(cwd: string): string {
	try {
		return execSync("git rev-parse HEAD", { cwd, encoding: "utf-8" }).trim();
	} catch {
		return "unknown";
	}
}

function isCacheValid(cwd: string): RepoMapCache | null {
	const p = cachePath(cwd);
	if (!fs.existsSync(p)) return null;
	try {
		const cache = JSON.parse(fs.readFileSync(p, "utf-8")) as RepoMapCache;
		if (cache.gitHash === currentGitHash(cwd)) return cache;
		return null;
	} catch {
		return null;
	}
}

function findSourceFiles(cwd: string): string[] {
	try {
		const result = execSync(
			`find . -type f \\( -name "*.ts" -o -name "*.tsx" -o -name "*.js" -o -name "*.jsx" -o -name "*.py" -o -name "*.go" -o -name "*.rs" \\) ` +
			`-not -path "*/node_modules/*" -not -path "*/.git/*" -not -path "*/dist/*" -not -path "*/build/*" -not -path "*/.pi/*" ` +
			`| head -500`,
			{ cwd, encoding: "utf-8", timeout: 10000 },
		);
		return result.split("\n").filter(Boolean).map((f) => f.replace(/^\.\//, ""));
	} catch {
		return [];
	}
}

function extractExportsAndImports(cwd: string, filePath: string): { exports: string[]; imports: string[] } {
	const exports: string[] = [];
	const imports: string[] = [];

	try {
		const content = fs.readFileSync(path.join(cwd, filePath), "utf-8");
		const lines = content.split("\n").slice(0, 100); // Only scan first 100 lines for imports

		for (const line of lines) {
			// TypeScript/JavaScript exports
			const exportMatch = line.match(/export\s+(?:default\s+)?(?:function|class|const|type|interface|enum)\s+(\w+)/);
			if (exportMatch) exports.push(exportMatch[1]);

			// TypeScript/JavaScript imports
			const importMatch = line.match(/(?:import|from)\s+['"]([^'"]+)['"]/);
			if (importMatch) imports.push(importMatch[1]);

			// Python imports
			const pyImport = line.match(/^(?:from\s+(\S+)\s+import|import\s+(\S+))/);
			if (pyImport) imports.push(pyImport[1] || pyImport[2]);

			// Go imports
			const goImport = line.match(/^\s+"([^"]+)"/);
			if (goImport && imports.length < 20) imports.push(goImport[1]);
		}
	} catch {
		// file read failed — skip
	}

	return { exports: exports.slice(0, 10), imports: imports.slice(0, 20) };
}

export function buildRepoMap(cwd: string): RepoMapCache {
	const cached = isCacheValid(cwd);
	if (cached) return cached;

	const sourceFiles = findSourceFiles(cwd);
	const files: FileInfo[] = [];

	for (const filePath of sourceFiles) {
		try {
			const stat = fs.statSync(path.join(cwd, filePath));
			const content = fs.readFileSync(path.join(cwd, filePath), "utf-8");
			const lineCount = content.split("\n").length;
			const { exports, imports } = extractExportsAndImports(cwd, filePath);

			files.push({
				path: filePath,
				lines: lineCount,
				exports,
				imports,
			});
		} catch {
			// skip unreadable files
		}
	}

	const cache: RepoMapCache = {
		generatedAt: new Date().toISOString(),
		gitHash: currentGitHash(cwd),
		files,
	};

	// Write cache
	const dir = path.join(cwd, ".pi", "tasks");
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(cachePath(cwd), JSON.stringify(cache), "utf-8");

	return cache;
}

/** Format repo map as a condensed string for agent context (within token budget) */
export function formatRepoMap(cache: RepoMapCache, maxTokens: number = 1500): string {
	const lines: string[] = ["## Repo Map", ""];

	// Group by directory
	const dirs = new Map<string, FileInfo[]>();
	for (const file of cache.files) {
		const dir = path.dirname(file.path);
		if (!dirs.has(dir)) dirs.set(dir, []);
		dirs.get(dir)!.push(file);
	}

	// Sort directories by total lines (most code first)
	const sortedDirs = [...dirs.entries()]
		.map(([dir, files]) => ({ dir, files, totalLines: files.reduce((sum, f) => sum + f.lines, 0) }))
		.sort((a, b) => b.totalLines - a.totalLines);

	let tokenEstimate = 20; // header

	for (const { dir, files } of sortedDirs) {
		const dirLine = `${dir}/  (${files.length} files, ${files.reduce((s, f) => s + f.lines, 0)} lines)`;
		const dirTokens = Math.ceil(dirLine.length / 4);

		if (tokenEstimate + dirTokens > maxTokens) break;

		lines.push(dirLine);
		tokenEstimate += dirTokens;

		// Show files with exports
		for (const file of files.sort((a, b) => b.lines - a.lines)) {
			const exports = file.exports.length > 0 ? ` → ${file.exports.join(", ")}` : "";
			const fileLine = `  ${path.basename(file.path)} (${file.lines}L)${exports}`;
			const fileTokens = Math.ceil(fileLine.length / 4);

			if (tokenEstimate + fileTokens > maxTokens) break;

			lines.push(fileLine);
			tokenEstimate += fileTokens;
		}
	}

	lines.push("");
	return lines.join("\n");
}
