/**
 * Task Orchestrator — File-backed task store
 *
 * Tasks stored as JSON files in .pi/tasks/<id>.json for simplicity.
 * JSON chosen over YAML to avoid external dependency in a pi extension.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Phase, PhaseTransition, Task, TaskStore } from "./types.js";
import { canTransition } from "./state-machine.js";

const COUNTER_FILE = ".task-counter.json";

function tasksDir(cwd: string): string {
  return path.join(cwd, ".pi", "tasks");
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function taskPath(cwd: string, id: string): string {
  return path.join(tasksDir(cwd), `${id}.json`);
}

function readCounter(cwd: string): number {
  const p = path.join(tasksDir(cwd), COUNTER_FILE);
  if (!fs.existsSync(p)) return 0;
  try {
    const data = JSON.parse(fs.readFileSync(p, "utf-8"));
    return typeof data.counter === "number" ? data.counter : 0;
  } catch {
    return 0;
  }
}

function writeCounter(cwd: string, counter: number): void {
  const p = path.join(tasksDir(cwd), COUNTER_FILE);
  ensureDir(tasksDir(cwd));
  fs.writeFileSync(p, JSON.stringify({ counter }), "utf-8");
}

function readTask(filePath: string): Task | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as Task;
  } catch {
    return undefined;
  }
}

function writeTask(cwd: string, task: Task): void {
  ensureDir(tasksDir(cwd));
  fs.writeFileSync(
    taskPath(cwd, task.id),
    JSON.stringify(task, null, "\t"),
    "utf-8",
  );
}

export function createTaskStore(cwd: string): TaskStore {
  return {
    list(): readonly Task[] {
      const dir = tasksDir(cwd);
      if (!fs.existsSync(dir)) return [];

      const files = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".json") && f.startsWith("TASK-"));
      const tasks: Task[] = [];
      for (const file of files) {
        const task = readTask(path.join(dir, file));
        if (task) tasks.push(task);
      }
      return tasks.sort((a, b) => a.created.localeCompare(b.created));
    },

    get(id: string): Task | undefined {
      return readTask(taskPath(cwd, id));
    },

    create(title: string, content: string): Task {
      const counter = readCounter(cwd) + 1;
      writeCounter(cwd, counter);
      const now = new Date().toISOString();

      const task: Task = {
        id: `TASK-${counter}`,
        title,
        phase: "backlog",
        content,
        created: now,
        updated: now,
        acceptanceCriteria: [],
        history: [],
      };

      writeTask(cwd, task);
      return task;
    },

    update(
      id: string,
      patch: Partial<Omit<Task, "id" | "created" | "history">>,
    ): Task {
      const existing = readTask(taskPath(cwd, id));
      if (!existing) throw new Error(`Task ${id} not found`);

      const updated: Task = {
        ...existing,
        ...patch,
        id: existing.id,
        created: existing.created,
        history: existing.history,
        updated: new Date().toISOString(),
      };

      writeTask(cwd, updated);
      return updated;
    },

    move(id: string, to: Phase, reason?: string): Task {
      const existing = readTask(taskPath(cwd, id));
      if (!existing) throw new Error(`Task ${id} not found`);

      const check = canTransition(existing, to);
      if (!check.ok) throw new Error(check.reason);

      const transition: PhaseTransition = {
        from: existing.phase,
        to,
        at: new Date().toISOString(),
        reason,
      };

      const updated: Task = {
        ...existing,
        phase: to,
        updated: new Date().toISOString(),
        history: [...existing.history, transition],
      };

      writeTask(cwd, updated);
      return updated;
    },

    remove(id: string): void {
      const p = taskPath(cwd, id);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    },

    nextId(): string {
      return `TASK-${readCounter(cwd) + 1}`;
    },
  };
}
