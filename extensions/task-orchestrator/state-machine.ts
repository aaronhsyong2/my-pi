/**
 * Task Orchestrator — State machine for phase transitions
 *
 * Defines valid transitions and guards (e.g., must have criteria to move to ready).
 */

import type { Phase, Task } from "./types.js";

const VALID_TRANSITIONS: Record<Phase, readonly Phase[]> = {
  backlog: ["ready", "executing", "archived"],
  ready: ["backlog", "executing", "archived"],
  executing: ["backlog", "ready", "complete", "archived"],
  complete: ["ready", "archived"],
  archived: ["backlog"],
};

export interface TransitionResult {
  readonly ok: boolean;
  readonly reason?: string;
}

export function canTransition(task: Task, to: Phase): TransitionResult {
  const allowed = VALID_TRANSITIONS[task.phase];
  if (!allowed.includes(to)) {
    return { ok: false, reason: `Cannot move from ${task.phase} to ${to}` };
  }

  if (to === "ready" && task.acceptanceCriteria.length === 0) {
    return {
      ok: false,
      reason: "Task needs at least one acceptance criterion to move to ready",
    };
  }

  if (
    to === "executing" &&
    task.phase === "backlog" &&
    task.acceptanceCriteria.length === 0
  ) {
    return {
      ok: false,
      reason:
        "Task needs at least one acceptance criterion to execute directly",
    };
  }

  return { ok: true };
}

export function getValidTargets(task: Task): readonly Phase[] {
  return (VALID_TRANSITIONS[task.phase] ?? []).filter(
    (to) => canTransition(task, to).ok,
  );
}
