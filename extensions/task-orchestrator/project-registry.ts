/**
 * Task Orchestrator — Cross-project task registry
 *
 * Interface (narrow):
 *   registry.register(path)   — add a project
 *   registry.list()           — all projects + task counts
 *   registry.allTasks(filter) — tasks across all projects
 *   registry.sync()           — refresh from disk
 *
 * Implementation (deep):
 *   Scans .pi/tasks/*.json across registered projects.
 *   Registry stored as ~/.pi/projects.json.
 *   No database — JSON file scanning on demand.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import type { Phase, Task } from "./types.js";
import { PHASES, PHASE_LABELS } from "./types.js";

interface ProjectEntry {
  readonly path: string;
  readonly name: string;
  readonly registeredAt: string;
}

interface RegistryData {
  readonly projects: readonly ProjectEntry[];
}

interface ProjectSummary {
  readonly path: string;
  readonly name: string;
  readonly counts: Record<Phase, number>;
  readonly total: number;
}

export interface CrossProjectTask extends Task {
  readonly project: string;
  readonly projectPath: string;
}

const REGISTRY_FILE = path.join(os.homedir(), ".pi", "projects.json");

function readRegistry(): RegistryData {
  if (!fs.existsSync(REGISTRY_FILE)) return { projects: [] };
  try {
    return JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf-8")) as RegistryData;
  } catch {
    return { projects: [] };
  }
}

function writeRegistry(data: RegistryData): void {
  const dir = path.dirname(REGISTRY_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(data, null, "\t"), "utf-8");
}

function scanProjectTasks(projectPath: string): Task[] {
  const tasksDir = path.join(projectPath, ".pi", "tasks");
  if (!fs.existsSync(tasksDir)) return [];

  const files = fs
    .readdirSync(tasksDir)
    .filter((f) => f.endsWith(".json") && f.startsWith("TASK-"));
  const tasks: Task[] = [];

  for (const file of files) {
    try {
      const content = fs.readFileSync(path.join(tasksDir, file), "utf-8");
      tasks.push(JSON.parse(content) as Task);
    } catch {
      // skip malformed files
    }
  }

  return tasks;
}

function projectName(projectPath: string): string {
  return path.basename(projectPath);
}

export interface ProjectRegistry {
  register(projectPath: string): ProjectEntry;
  unregister(projectPath: string): void;
  list(): readonly ProjectSummary[];
  allTasks(filter?: { phase?: Phase }): readonly CrossProjectTask[];
  sync(): void;
  ensureRegistered(projectPath: string): void;
}

export function createProjectRegistry(): ProjectRegistry {
  let cache: Map<string, Task[]> = new Map();
  let lastSync = 0;

  function syncIfStale(): void {
    const now = Date.now();
    // Cache for 5 seconds
    if (now - lastSync < 5000 && cache.size > 0) return;

    cache.clear();
    const registry = readRegistry();
    for (const project of registry.projects) {
      if (fs.existsSync(project.path)) {
        cache.set(project.path, scanProjectTasks(project.path));
      }
    }
    lastSync = now;
  }

  return {
    register(projectPath: string): ProjectEntry {
      const expanded = projectPath.startsWith("~")
        ? path.join(os.homedir(), projectPath.slice(1))
        : projectPath;
      const resolved = path.resolve(expanded);
      const registry = readRegistry();
      const existing = registry.projects.find((p) => p.path === resolved);
      if (existing) return existing;

      const entry: ProjectEntry = {
        path: resolved,
        name: projectName(resolved),
        registeredAt: new Date().toISOString(),
      };

      writeRegistry({ projects: [...registry.projects, entry] });
      cache.clear();
      lastSync = 0;
      return entry;
    },

    unregister(projectPath: string): void {
      const resolved = path.resolve(projectPath);
      const registry = readRegistry();
      writeRegistry({
        projects: registry.projects.filter((p) => p.path !== resolved),
      });
      cache.delete(resolved);
    },

    list(): readonly ProjectSummary[] {
      syncIfStale();
      const registry = readRegistry();
      const summaries: ProjectSummary[] = [];

      for (const project of registry.projects) {
        const tasks = cache.get(project.path) ?? [];
        const counts: Record<Phase, number> = {
          backlog: 0,
          ready: 0,
          executing: 0,
          complete: 0,
          archived: 0,
        };
        for (const t of tasks) {
          if (counts[t.phase] !== undefined) counts[t.phase]++;
        }
        summaries.push({
          path: project.path,
          name: project.name,
          counts,
          total: tasks.length,
        });
      }

      return summaries;
    },

    allTasks(filter?: { phase?: Phase }): readonly CrossProjectTask[] {
      syncIfStale();
      const result: CrossProjectTask[] = [];

      for (const [projectPath, tasks] of cache) {
        const name = projectName(projectPath);
        for (const task of tasks) {
          if (filter?.phase && task.phase !== filter.phase) continue;
          result.push({ ...task, project: name, projectPath });
        }
      }

      return result.sort((a, b) => a.created.localeCompare(b.created));
    },

    sync(): void {
      lastSync = 0;
      cache.clear();
      syncIfStale();
    },

    ensureRegistered(projectPath: string): void {
      const resolved = path.resolve(projectPath);
      const registry = readRegistry();
      if (!registry.projects.some((p) => p.path === resolved)) {
        this.register(resolved);
      }
    },
  };
}
