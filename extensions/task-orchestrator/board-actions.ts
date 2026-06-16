/**
 * Task Orchestrator — Shared board action handler
 *
 * Handles KanbanBoard actions (create, move, exec, cancel, plan, break)
 * for both the local /board command and the cross-project /projects board.
 * Every call receives an explicit store and cwd — no singleton state.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BoardAction, TaskStore } from "./types.js";
import { PHASE_LABELS } from "./types.js";

export type ActionResult = "continue" | "break" | "return";

export interface BoardContext {
  readonly store: TaskStore;
  readonly cwd: string;
  readonly notify: (msg: string, level: "info" | "error") => void;
  readonly input: (prompt: string) => Promise<string | undefined>;
  readonly pi: ExtensionAPI;
  readonly launchExecution: (
    taskId: string,
    cwd: string,
    notify: (msg: string, level: "info" | "error") => void,
  ) => boolean;
  readonly cancelExecution: () => void;
}

/**
 * Handle a single board action. Returns:
 * - "continue" — re-render the board
 * - "break" — exit the board loop (quit, plan, break-task)
 * - "return" — exit the entire command handler (exec)
 */
export async function handleBoardActionAsync(
  action: BoardAction,
  bctx: BoardContext,
): Promise<ActionResult> {
  const { store: s, cwd, notify, pi } = bctx;

  if (action.type === "quit") return "break";

  if (action.type === "create") {
    const title = await bctx.input("Task title:");
    if (!title) return "continue";
    const content = (await bctx.input("Description (one line):")) ?? "";
    const task = s.create(title, content);
    notify(`Created ${task.id}: ${task.title}`, "info");
    return "continue";
  }

  if (action.type === "move") {
    try {
      const task = s.move(action.taskId, action.to);
      notify(`Moved ${task.id} to ${PHASE_LABELS[action.to]}`, "info");
    } catch (err: any) {
      notify(err.message, "error");
    }
    return "continue";
  }

  if (action.type === "plan") {
    const task = s.get(action.taskId);
    if (!task) return "continue";
    pi.sendUserMessage(
      `Plan task ${task.id} "${task.title}":\n` +
        `Use the subagent tool with a chain:\n` +
        `1. "scout" finds code relevant to: ${task.title} — ${task.content}\n` +
        `2. "planner" creates an implementation plan using {previous}\n\n` +
        `Then call the save_plan tool with the task ID, goal, steps, validation, and acceptance criteria from the planner's output.`,
    );
    return "break";
  }

  if (action.type === "exec") {
    const task = s.get(action.taskId);
    if (!task) return "continue";

    if (task.phase !== "executing") {
      try {
        s.move(task.id, "executing", "manual exec");
        s.update(task.id, {
          executionStartedAt: new Date().toISOString(),
        });
      } catch (err: any) {
        notify(err.message, "error");
        return "continue";
      }
    }

    bctx.launchExecution(task.id, cwd, notify);
    return "return";
  }

  if (action.type === "cancel") {
    const task = s.get(action.taskId);
    if (!task || task.phase !== "executing") return "continue";

    bctx.cancelExecution();

    try {
      s.move(task.id, "ready", "cancelled by user");
    } catch (err: any) {
      notify(err.message, "error");
    }
    notify(`Cancelled ${task.id}: ${task.title}`, "info");
    return "continue";
  }

  if (action.type === "break") {
    const task = s.get(action.taskId);
    if (!task) return "continue";
    try {
      s.move(task.id, "archived", "broken into subtasks");
    } catch {
      /* continue anyway */
    }
    pi.sendUserMessage(
      `Break down task ${task.id} "${task.title}" into 2-5 subtasks:\n` +
        `${task.content}\n\n` +
        `Use the subagent tool to invoke "planner" to analyze and decompose this task.\n` +
        `Then call create_subtask for each piece with parentId="${task.id}".\n` +
        `IMPORTANT: Include acceptanceCriteria for each subtask so they can be executed directly without a separate planning step.`,
    );
    return "break";
  }

  // detail or unknown action
  return "continue";
}
