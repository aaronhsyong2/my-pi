/**
 * Task Orchestrator — Type definitions
 *
 * Inspired by Task Factory's data model, adapted for terminal-native usage.
 */

export type Phase = "backlog" | "ready" | "executing" | "complete" | "archived";

export const PHASES: readonly Phase[] = [
  "backlog",
  "ready",
  "executing",
  "complete",
  "archived",
] as const;

export const PHASE_LABELS: Record<Phase, string> = {
  backlog: "Backlog",
  ready: "Ready",
  executing: "Exec",
  complete: "Done",
  archived: "Archive",
};

export interface TaskPlan {
  readonly goal: string;
  readonly steps: readonly string[];
  readonly validation: readonly string[];
}

export interface PhaseTransition {
  readonly from: Phase;
  readonly to: Phase;
  readonly at: string; // ISO 8601
  readonly reason?: string;
}

export interface Task {
  readonly id: string;
  readonly title: string;
  readonly phase: Phase;
  readonly content: string;
  readonly created: string;
  readonly updated: string;
  readonly acceptanceCriteria: readonly string[];
  readonly plan?: TaskPlan;
  readonly history: readonly PhaseTransition[];
  readonly parentId?: string;
  readonly childIds?: readonly string[];
  readonly executionStartedAt?: string; // ISO 8601 — set when moved to executing
  readonly lockedFiles?: readonly string[]; // Future: file ownership for parallel execution
}

export interface TaskStore {
  list(): readonly Task[];
  get(id: string): Task | undefined;
  create(title: string, content: string): Task;
  update(
    id: string,
    patch: Partial<Omit<Task, "id" | "created" | "history">>,
  ): Task;
  move(id: string, to: Phase, reason?: string): Task;
  remove(id: string): void;
  nextId(): string;
}

export interface QueueState {
  readonly running: boolean;
  readonly currentTaskId: string | null;
}

export type BoardAction =
  | { type: "create" }
  | { type: "plan"; taskId: string }
  | { type: "exec"; taskId: string }
  | { type: "cancel"; taskId: string }
  | { type: "move"; taskId: string; to: Phase }
  | { type: "break"; taskId: string }
  | { type: "detail"; taskId: string }
  | { type: "quit" };

/** How long a task can be in "executing" before it's considered stuck (ms). */
export const STUCK_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
