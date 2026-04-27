/**
 * Task Orchestrator — Pi extension entry point
 *
 * Registers:
 *   LLM-callable tools: save_plan, task_complete, task_move, create_subtask, list_tasks
 *   Slash commands: /board, /task, /queue, /quick
 *
 * Workflow: Worker makes WIP commits → Reviewer validates all gates → Squash on approve / leave on reject
 * Progress: Worker writes .pi/tasks/<ID>-progress.md for crash recovery
 * Stuck detection: Board open checks for tasks stuck in executing > 30 min
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import { createTaskStore } from "./task-store.js";
import { createQueueManager } from "./queue-manager.js";
import { KanbanBoard } from "./board.js";
import { PHASE_LABELS, type Phase, PHASES, STUCK_TIMEOUT_MS } from "./types.js";
import { canTransition } from "./state-machine.js";
import {
  type TaskOutcome,
  recordOutcome,
  computeStats,
} from "./outcome-store.js";
import {
  addMemory,
  findRelevantMemories,
  formatMemoriesForPrompt,
  extractCoEditPattern,
} from "./project-memory.js";
import { buildRepoMap, formatRepoMap } from "./repo-map.js";

export default function (pi: ExtensionAPI) {
  let store: ReturnType<typeof createTaskStore> | null = null;
  let queue: ReturnType<typeof createQueueManager> | null = null;

  function getStore(ctx: { cwd: string }) {
    if (!store) store = createTaskStore(ctx.cwd);
    return store;
  }

  function getQueue(ctx: { cwd: string }) {
    if (!queue) queue = createQueueManager(getStore(ctx));
    return queue;
  }

  function progressFilePath(cwd: string, taskId: string): string {
    return path.join(cwd, ".pi", "tasks", `${taskId}-progress.md`);
  }

  function readProgressFile(cwd: string, taskId: string): string | null {
    const p = progressFilePath(cwd, taskId);
    if (!fs.existsSync(p)) return null;
    try {
      return fs.readFileSync(p, "utf-8");
    } catch {
      return null;
    }
  }

  /** Check for tasks stuck in executing longer than STUCK_TIMEOUT_MS */
  function findStuckTasks(ctx: {
    cwd: string;
  }): Array<{ id: string; title: string; minutesElapsed: number }> {
    const s = getStore(ctx);
    const now = Date.now();
    const stuck: Array<{ id: string; title: string; minutesElapsed: number }> =
      [];
    for (const task of s.list()) {
      if (task.phase !== "executing") continue;
      if (!task.executionStartedAt) continue;
      const elapsed = now - new Date(task.executionStartedAt).getTime();
      if (elapsed > STUCK_TIMEOUT_MS) {
        stuck.push({
          id: task.id,
          title: task.title,
          minutesElapsed: Math.round(elapsed / 60000),
        });
      }
    }
    return stuck;
  }

  /** Build the execution prompt for a task (used by board, /task exec, and /queue) */
  function buildExecPrompt(taskId: string, cwd: string): string {
    const s = getStore({ cwd });
    const task = s.get(taskId);
    if (!task) return "";

    const planContext = task.plan
      ? `\nPlan: ${task.plan.goal}\nSteps:\n${task.plan.steps.map((st, i) => `${i + 1}. ${st}`).join("\n")}`
      : "";
    const criteriaContext =
      task.acceptanceCriteria.length > 0
        ? `\nAcceptance Criteria:\n${task.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`
        : "";

    const progress = readProgressFile(cwd, task.id);
    const progressContext = progress
      ? `\nPREVIOUS PROGRESS (from interrupted run):\n${progress}\nResume from where the previous run left off. Check the code and git log to verify what was actually completed.\n`
      : "";

    return (
      `Execute task ${task.id} "${task.title}":\n` +
      `${task.content}${planContext}${criteriaContext}${progressContext}\n\n` +
      `Use the subagent tool with a chain:\n` +
      `1. "worker" implements the task. Worker will make WIP commits and track progress in .pi/tasks/${task.id}-progress.md\n` +
      `2. "reviewer" reviews all changes, runs build/lint/types/tests/secret-scan. On approval, reviewer squashes WIP commits into one clean commit. On rejection, WIP commits stay as checkpoints.\n\n` +
      `Then: if reviewer approves (APPROVE verdict), call task_complete with taskId="${task.id}".\n` +
      `If reviewer rejects (REQUEST CHANGES/BLOCK), call task_move with taskId="${task.id}" phase="ready" reason="rework: <summary of issues>".`
    );
  }

  // ═══════════════════════════════════════════════════════════════════
  // LLM-Callable Tools
  // ═══════════════════════════════════════════════════════════════════

  pi.registerTool({
    name: "save_plan",
    label: "Save Plan",
    description: [
      "Save an implementation plan and acceptance criteria to a task.",
      "Call this after a planner subagent produces a plan.",
      "Automatically promotes the task to 'ready' if it was in 'backlog'.",
    ].join(" "),
    parameters: Type.Object({
      taskId: Type.String({ description: 'Task ID (e.g. "TASK-1")' }),
      goal: Type.String({ description: "High-level goal of the plan" }),
      steps: Type.Array(Type.String(), {
        description: "Ordered implementation steps",
      }),
      validation: Type.Array(Type.String(), {
        description: "How to verify the plan was executed correctly",
      }),
      acceptanceCriteria: Type.Array(Type.String(), {
        description: "Criteria that must be true when task is complete",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const s = getStore(ctx);
      const task = s.get(params.taskId);
      if (!task) {
        return {
          content: [
            {
              type: "text",
              text: `Task ${params.taskId} not found. Use list_tasks to see available tasks.`,
            },
          ],
          isError: true,
        };
      }

      if (params.acceptanceCriteria.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: `At least one acceptance criterion is required. Extract testable criteria from the plan before calling save_plan.`,
            },
          ],
          isError: true,
        };
      }

      const updated = s.update(params.taskId, {
        plan: {
          goal: params.goal,
          steps: params.steps,
          validation: params.validation,
        },
        acceptanceCriteria: params.acceptanceCriteria,
      });

      let promoted = false;
      if (updated.phase === "backlog" && params.acceptanceCriteria.length > 0) {
        try {
          s.move(params.taskId, "ready", "auto-promote after planning");
          promoted = true;
        } catch {
          /* leave in backlog */
        }
      }

      const status = promoted
        ? "Planned and promoted to Ready"
        : `Plan saved (phase: ${updated.phase})`;
      return {
        content: [
          {
            type: "text",
            text: `${status}: ${updated.id} — ${params.goal} (${params.steps.length} steps, ${params.acceptanceCriteria.length} criteria)`,
          },
        ],
      };
    },
  });

  pi.registerTool({
    name: "task_complete",
    label: "Complete Task",
    description: [
      "Mark a task as complete after successful execution and review.",
      "Call this when the reviewer APPROVES and all quality gates pass.",
      "If the reviewer found issues, use task_move to send back to 'ready' instead.",
    ].join(" "),
    parameters: Type.Object({
      taskId: Type.String({ description: 'Task ID (e.g. "TASK-1")' }),
      summary: Type.Optional(
        Type.String({ description: "Brief summary of what was accomplished" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const s = getStore(ctx);
      const q = getQueue(ctx);
      const task = s.get(params.taskId);
      if (!task) {
        return {
          content: [
            {
              type: "text",
              text: `Task ${params.taskId} not found. Use list_tasks to see available tasks.`,
            },
          ],
          isError: true,
        };
      }

      if (task.phase !== "executing" && task.phase !== "complete") {
        return {
          content: [
            {
              type: "text",
              text: `Task ${params.taskId} is in '${task.phase}', not 'executing'. Move it to executing first with task_move.`,
            },
          ],
          isError: true,
        };
      }

      try {
        s.move(params.taskId, "complete", params.summary ?? "task completed");
        q.complete(false);
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Cannot complete: ${err.message}` }],
          isError: true,
        };
      }

      // Clean up progress file
      const pf = progressFilePath(ctx.cwd, params.taskId);
      if (fs.existsSync(pf))
        try {
          fs.unlinkSync(pf);
        } catch {
          /* ignore */
        }

      // Record outcome
      const retryCount = task.history.filter(
        (h) => h.from === "ready" && h.to === "executing",
      ).length;
      const durationMs = task.executionStartedAt
        ? Date.now() - new Date(task.executionStartedAt).getTime()
        : undefined;
      recordOutcome(ctx.cwd, {
        taskId: params.taskId,
        title: task.title,
        workflow: "manual",
        completedAt: new Date().toISOString(),
        executionStartedAt: task.executionStartedAt,
        durationMs,
        reviewerVerdict: "APPROVE",
        retryCount,
        filesChanged: 0,
        qualityGates: {},
      });

      // Extract memory: co-edit patterns from git
      try {
        const { execSync } = await import("node:child_process");
        const diff = execSync(
          "git diff --name-only HEAD~1 2>/dev/null || true",
          { cwd: ctx.cwd, encoding: "utf-8" },
        );
        const changedFiles = diff.split("\n").filter(Boolean);
        const coEdit = extractCoEditPattern(changedFiles);
        if (coEdit) {
          addMemory(ctx.cwd, {
            type: "co-edit",
            createdAt: new Date().toISOString(),
            taskId: params.taskId,
            content: coEdit,
            files: changedFiles,
          });
        }
      } catch {
        /* git not available or no commits */
      }

      // If queue is running, try to pick next task
      const nextId = q.pick();
      let nextMsg = "";
      if (nextId) {
        const next = s.get(nextId);
        if (next)
          nextMsg = `\nQueue: next task dispatched — ${next.id}: ${next.title}`;
      }

      return {
        content: [
          { type: "text", text: `Completed ${params.taskId}.${nextMsg}` },
        ],
      };
    },
  });

  pi.registerTool({
    name: "task_move",
    label: "Move Task",
    description: [
      "Move a task to a different phase.",
      "Use this to send a task back to 'ready' for rework after a failed review.",
      "Transitions are guarded: moving to 'ready' requires acceptance criteria. Call save_plan first if needed.",
    ].join(" "),
    parameters: Type.Object({
      taskId: Type.String({ description: 'Task ID (e.g. "TASK-1")' }),
      phase: Type.Union(
        PHASES.map((p) => Type.Literal(p)),
        {
          description:
            "Target phase: backlog, ready, executing, complete, archived",
        },
      ),
      reason: Type.Optional(
        Type.String({
          description:
            "Why the task is being moved (e.g. 'rework: tests failing')",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const s = getStore(ctx);
      const q = getQueue(ctx);
      const task = s.get(params.taskId);
      if (!task) {
        return {
          content: [
            {
              type: "text",
              text: `Task ${params.taskId} not found. Use list_tasks to see available tasks.`,
            },
          ],
          isError: true,
        };
      }

      try {
        const updated = s.move(
          params.taskId,
          params.phase as Phase,
          params.reason,
        );
        if (task.phase === "executing" && params.phase === "ready") {
          q.complete(false);
        }
        return {
          content: [
            {
              type: "text",
              text: `Moved ${updated.id} from ${PHASE_LABELS[task.phase]} to ${PHASE_LABELS[params.phase as Phase]}`,
            },
          ],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text", text: `Cannot move: ${err.message}` }],
          isError: true,
        };
      }
    },
  });

  pi.registerTool({
    name: "create_subtask",
    label: "Create Subtask",
    description: [
      "Create a child task under a parent task for breaking down large work.",
      "Include acceptanceCriteria so the subtask can be executed directly without a separate planning step.",
    ].join(" "),
    parameters: Type.Object({
      parentId: Type.String({ description: "Parent task ID" }),
      title: Type.String({ description: "Subtask title" }),
      content: Type.String({ description: "Subtask description" }),
      acceptanceCriteria: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Acceptance criteria (include these so the task can skip planning)",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const s = getStore(ctx);
      const parent = s.get(params.parentId);
      if (!parent) {
        return {
          content: [
            {
              type: "text",
              text: `Parent task ${params.parentId} not found. Use list_tasks to verify the ID.`,
            },
          ],
          isError: true,
        };
      }

      const child = s.create(params.title, params.content);
      s.update(child.id, {
        parentId: params.parentId,
        acceptanceCriteria: params.acceptanceCriteria ?? [],
      });

      const existingChildren = parent.childIds ?? [];
      s.update(params.parentId, { childIds: [...existingChildren, child.id] });

      return {
        content: [
          {
            type: "text",
            text: `Created subtask ${child.id}: ${child.title} (parent: ${params.parentId})`,
          },
        ],
      };
    },
  });

  pi.registerTool({
    name: "list_tasks",
    label: "List Tasks",
    description:
      "List all tasks grouped by phase. Use this to see current task board state.",
    parameters: Type.Object({
      phase: Type.Optional(
        Type.Union(
          PHASES.map((p) => Type.Literal(p)),
          { description: "Filter to a specific phase" },
        ),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const s = getStore(ctx);
      let tasks = [...s.list()];
      if (params.phase) tasks = tasks.filter((t) => t.phase === params.phase);

      if (tasks.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: params.phase ? `No tasks in ${params.phase}` : "No tasks",
            },
          ],
        };
      }

      const lines: string[] = [];
      for (const phase of PHASES) {
        const phaseTasks = tasks.filter((t) => t.phase === phase);
        if (phaseTasks.length === 0) continue;
        lines.push(`## ${PHASE_LABELS[phase]} (${phaseTasks.length})`);
        for (const t of phaseTasks) {
          const criteria = t.acceptanceCriteria.length;
          const plan = t.plan ? " [planned]" : "";
          const parent = t.parentId ? ` (child of ${t.parentId})` : "";
          lines.push(
            `- ${t.id}: ${t.title} (${criteria} criteria${plan})${parent}`,
          );
        }
        lines.push("");
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  });

  // ═══════════════════════════════════════════════════════════════════
  // System prompt snippet
  // ═══════════════════════════════════════════════════════════════════

  pi.on("before_agent_start", async (_event, ctx) => {
    let prompt =
      `## Task Orchestrator\n` +
      `You have task management tools: save_plan, task_complete, task_move, create_subtask, list_tasks.\n` +
      `After subagent chains, use these tools to update task state — never edit .pi/tasks/ files directly.\n` +
      `- After planning: call save_plan with the plan + criteria\n` +
      `- After successful review (APPROVE): call task_complete\n` +
      `- After failed review (REQUEST CHANGES/BLOCK): call task_move to 'ready' with reason\n` +
      `- To break down a task: call create_subtask for each piece\n` +
      `\nWorkflow: Worker makes WIP commits → Reviewer runs build/lint/types/tests/secrets → Squash on approve\n`;

    // Inject repo map
    try {
      const repoMap = buildRepoMap(ctx.cwd);
      const mapText = formatRepoMap(repoMap, 1000);
      if (mapText) prompt += `\n${mapText}`;
    } catch {
      /* repo map failed — skip */
    }

    // Inject relevant project memories
    try {
      const executing = getStore(ctx)
        .list()
        .filter((t) => t.phase === "executing");
      if (executing.length > 0) {
        const taskContext = executing
          .map((t) => `${t.title} ${t.content}`)
          .join(" ");
        const memories = findRelevantMemories(ctx.cwd, taskContext);
        const memText = formatMemoriesForPrompt(memories);
        if (memText) prompt += `\n${memText}`;
      }
    } catch {
      /* memory load failed — skip */
    }

    return { systemPrompt: prompt };
  });

  // ═══════════════════════════════════════════════════════════════════
  // Slash Commands
  // ═══════════════════════════════════════════════════════════════════

  pi.registerCommand("board", {
    description: "Open kanban board (vim keys: hjkl, q to quit)",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const s = getStore(ctx);

      // ── Stuck task detection ──
      const stuck = findStuckTasks(ctx);
      if (stuck.length > 0) {
        for (const st of stuck) {
          const recover = await ctx.ui.confirm(
            `Stuck task: ${st.id}`,
            `"${st.title}" has been executing for ${st.minutesElapsed} minutes. Move back to ready?`,
          );
          if (recover) {
            try {
              s.move(st.id, "ready", `stuck recovery (${st.minutesElapsed}m)`);
              ctx.ui.notify(`${st.id} moved back to Ready`, "info");
            } catch (err: any) {
              ctx.ui.notify(
                `Could not recover ${st.id}: ${err.message}`,
                "error",
              );
            }
          }
        }
      }

      while (true) {
        const tasks = s.list();
        const action = await ctx.ui.custom(
          (_tui, theme, _kb, done) => new KanbanBoard(tasks, theme, done),
          { overlay: true },
        );

        if (!action || action.type === "quit") break;

        if (action.type === "create") {
          const title = await ctx.ui.input("Task title:");
          if (!title) continue;
          const content = await ctx.ui.input("Description (one line):");
          const task = s.create(title, content ?? "");
          ctx.ui.notify(`Created ${task.id}: ${task.title}`, "info");
          continue;
        }

        if (action.type === "move") {
          try {
            const task = s.move(action.taskId, action.to);
            ctx.ui.notify(
              `Moved ${task.id} to ${PHASE_LABELS[action.to]}`,
              "info",
            );
          } catch (err: any) {
            ctx.ui.notify(err.message, "error");
          }
          continue;
        }

        if (action.type === "plan") {
          const task = s.get(action.taskId);
          if (!task) continue;
          pi.sendUserMessage(
            `Plan task ${task.id} "${task.title}":\n` +
              `Use the subagent tool with a chain:\n` +
              `1. "scout" finds code relevant to: ${task.title} — ${task.content}\n` +
              `2. "planner" creates an implementation plan using {previous}\n\n` +
              `Then call the save_plan tool with the task ID, goal, steps, validation, and acceptance criteria from the planner's output.`,
          );
          break;
        }

        if (action.type === "exec") {
          const task = s.get(action.taskId);
          if (!task) continue;

          if (task.phase !== "executing") {
            try {
              s.move(task.id, "executing", "manual exec");
              s.update(task.id, {
                executionStartedAt: new Date().toISOString(),
              });
            } catch (err: any) {
              ctx.ui.notify(err.message, "error");
              continue;
            }
          }

          pi.sendUserMessage(buildExecPrompt(task.id, ctx.cwd));
          break;
        }

        if (action.type === "break") {
          const task = s.get(action.taskId);
          if (!task) continue;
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
          break;
        }

        if (action.type === "detail") continue;
      }
    },
  });

  pi.registerCommand("task", {
    description: "Task management: create, list, show, plan, exec, move",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const s = getStore(ctx);
      const parts = args.trim().split(/\s+/);
      const sub = parts[0] ?? "list";

      if (sub === "create") {
        const title =
          parts.slice(1).join(" ") || (await ctx.ui.input("Task title:"));
        if (!title) return;
        const content = (await ctx.ui.input("Description:")) ?? "";
        const task = s.create(title, content);
        ctx.ui.notify(`Created ${task.id}: ${task.title}`, "info");
        return;
      }

      if (sub === "list") {
        const tasks = s.list();
        if (tasks.length === 0) {
          ctx.ui.notify(
            "No tasks. Use /task create <title> to add one.",
            "info",
          );
          return;
        }
        const lines: string[] = [];
        for (const phase of PHASES) {
          const phaseTasks = tasks.filter((t) => t.phase === phase);
          if (phaseTasks.length === 0) continue;
          lines.push(`\n**${PHASE_LABELS[phase]}** (${phaseTasks.length})`);
          for (const t of phaseTasks) {
            const criteria = t.acceptanceCriteria.length;
            const plan = t.plan ? " [planned]" : "";
            lines.push(`  ${t.id}: ${t.title} (${criteria} criteria${plan})`);
          }
        }
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      if (sub === "show") {
        const id = parts[1];
        if (!id) {
          ctx.ui.notify("Usage: /task show <id>", "error");
          return;
        }
        const task = s.get(id.toUpperCase());
        if (!task) {
          ctx.ui.notify(`Task ${id} not found`, "error");
          return;
        }
        const lines = [
          `**${task.id}: ${task.title}**`,
          `Phase: ${PHASE_LABELS[task.phase]}  Created: ${task.created.slice(0, 10)}`,
          "",
          task.content,
        ];
        if (task.acceptanceCriteria.length > 0) {
          lines.push("", "**Acceptance Criteria**");
          for (const c of task.acceptanceCriteria) lines.push(`- ${c}`);
        }
        if (task.plan) {
          lines.push("", `**Plan:** ${task.plan.goal}`);
          for (let i = 0; i < task.plan.steps.length; i++)
            lines.push(`${i + 1}. ${task.plan.steps[i]}`);
        }
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      if (sub === "move") {
        const id = parts[1];
        const target = parts[2] as Phase | undefined;
        if (!id || !target || !PHASES.includes(target)) {
          ctx.ui.notify(
            `Usage: /task move <id> <${PHASES.join("|")}>`,
            "error",
          );
          return;
        }
        try {
          const task = s.move(id.toUpperCase(), target);
          ctx.ui.notify(`Moved ${task.id} to ${PHASE_LABELS[target]}`, "info");
        } catch (err: any) {
          ctx.ui.notify(err.message, "error");
        }
        return;
      }

      if (sub === "plan") {
        const id = parts[1];
        if (!id) {
          ctx.ui.notify("Usage: /task plan <id>", "error");
          return;
        }
        const task = s.get(id.toUpperCase());
        if (!task) {
          ctx.ui.notify(`Task ${id} not found`, "error");
          return;
        }
        pi.sendUserMessage(
          `Plan task ${task.id} "${task.title}":\n` +
            `Use the subagent tool with a chain:\n` +
            `1. "scout" finds code relevant to: ${task.title} — ${task.content}\n` +
            `2. "planner" creates an implementation plan using {previous}\n\n` +
            `Then call save_plan with the task ID, goal, steps, validation, and acceptance criteria.`,
        );
        return;
      }

      if (sub === "exec") {
        const id = parts[1];
        if (!id) {
          ctx.ui.notify("Usage: /task exec <id>", "error");
          return;
        }
        const task = s.get(id.toUpperCase());
        if (!task) {
          ctx.ui.notify(`Task ${id} not found`, "error");
          return;
        }

        if (task.phase !== "executing") {
          try {
            s.move(task.id, "executing", "manual exec");
            s.update(task.id, { executionStartedAt: new Date().toISOString() });
          } catch (err: any) {
            ctx.ui.notify(err.message, "error");
            return;
          }
        }

        pi.sendUserMessage(buildExecPrompt(task.id, ctx.cwd));
        return;
      }

      ctx.ui.notify(
        "Usage: /task <create|list|show|plan|exec|move> [args]",
        "info",
      );
    },
  });

  pi.registerCommand("queue", {
    description: "Queue automation: start, stop, status",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const q = getQueue(ctx);
      const sub = args.trim().split(/\s+/)[0] ?? "status";

      if (sub === "start") {
        q.start();
        ctx.ui.notify("Queue started. Ready tasks will auto-dispatch.", "info");
        const taskId = q.pick();
        if (taskId) {
          const s = getStore(ctx);
          const task = s.get(taskId);
          if (task) {
            s.update(taskId, { executionStartedAt: new Date().toISOString() });
            ctx.ui.notify(`Dispatching ${task.id}: ${task.title}`, "info");
            pi.sendUserMessage(buildExecPrompt(task.id, ctx.cwd));
          }
        }
        return;
      }

      if (sub === "stop") {
        q.stop();
        ctx.ui.notify("Queue stopped.", "info");
        return;
      }

      const state = q.state();
      const s = getStore(ctx);
      const tasks = s.list();
      const counts = PHASES.map(
        (p) =>
          `${PHASE_LABELS[p]}: ${tasks.filter((t) => t.phase === p).length}`,
      );
      ctx.ui.notify(
        `Queue: ${state.running ? "RUNNING" : "STOPPED"}\n` +
          `Current: ${state.currentTaskId ?? "none"}\n` +
          counts.join("  "),
        "info",
      );
    },
  });

  // ── /quick — Single-agent fast path for trivial tasks ────────────

  pi.registerCommand("quick", {
    description:
      "Quick exec: single worker agent, no scout/planner chain. For trivial fixes.",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const description = args.trim();
      if (!description) {
        ctx.ui.notify("Usage: /quick <what to do>", "error");
        return;
      }

      pi.sendUserMessage(
        `Quick task (no planning needed):\n${description}\n\n` +
          `Use the subagent tool to invoke "worker" with this task directly.\n` +
          `The worker should: implement the change, make a WIP commit, run tests.\n` +
          `Then use the subagent tool to invoke "reviewer" to validate using {previous}.\n` +
          `Reviewer squashes WIP commits on approval.\n\n` +
          `No task tracking needed — this is a one-off quick fix.`,
      );
    },
  });

  // ── /stats — Task outcome metrics ─────────────────────────────────

  pi.registerCommand("stats", {
    description:
      "Show task outcome metrics (success rate, duration, gate failures)",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const stats = computeStats(ctx.cwd);

      if (stats.totalTasks === 0) {
        ctx.ui.notify(
          "No completed tasks yet. Stats will appear after tasks are completed via task_complete.",
          "info",
        );
        return;
      }

      const successRate =
        stats.totalTasks > 0
          ? Math.round((stats.approved / stats.totalTasks) * 100)
          : 0;
      const avgDuration =
        stats.avgDurationMs > 0
          ? `${Math.round(stats.avgDurationMs / 60000)}m`
          : "n/a";

      const lines = [
        `**Task Stats** (${stats.totalTasks} tasks)`,
        "",
        `| Metric | Value |`,
        `|--------|-------|`,
        `| Success rate | ${successRate}% (${stats.approved}/${stats.totalTasks}) |`,
        `| Rejected | ${stats.rejected} |`,
        `| Avg duration | ${avgDuration} |`,
        `| Avg retries | ${stats.avgRetries} |`,
      ];

      const gateEntries = Object.entries(stats.gateFailRates);
      if (gateEntries.length > 0) {
        lines.push("", "**Gate Failure Rates**");
        for (const [gate, rate] of gateEntries) {
          lines.push(`  ${gate}: ${rate}% fail`);
        }
      }

      if (stats.recentOutcomes.length > 0) {
        lines.push("", "**Recent Tasks**");
        for (const o of stats.recentOutcomes) {
          const verdict = o.reviewerVerdict === "APPROVE" ? "OK" : "FAIL";
          const dur = o.durationMs
            ? `${Math.round(o.durationMs / 60000)}m`
            : "?";
          lines.push(
            `  ${o.taskId}: ${verdict} (${dur}, ${o.retryCount} retries)`,
          );
        }
      }

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // ── /route — Intelligent task routing ─────────────────────────────

  pi.registerCommand("route", {
    description: "Auto-classify task complexity and suggest the best workflow",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const description = args.trim();
      if (!description) {
        ctx.ui.notify("Usage: /route <task description>", "error");
        return;
      }

      // Heuristic classification based on description
      const lower = description.toLowerCase();
      const wordCount = description.split(/\s+/).length;

      let tier: "trivial" | "standard" | "complex" = "standard";
      let workflow = "/build";
      let reason = "";

      // Trivial indicators
      const trivialPatterns = [
        /^(fix|rename|update|change|remove|delete|add)\s+(a\s+)?typo/i,
        /^(rename|update)\s+\w+\s+(to|from)/i,
        /^(remove|delete)\s+(unused|dead)/i,
        /^(update|bump)\s+(version|dep)/i,
        /^(fix|correct)\s+(import|typo|spelling)/i,
      ];

      // Complex indicators
      const complexPatterns = [
        /refactor/i,
        /architect/i,
        /redesign/i,
        /migrate/i,
        /rewrite/i,
        /multi.?file/i,
        /across.*(?:module|package|service)/i,
        /add.*(?:auth|database|api|endpoint|service)/i,
      ];

      if (trivialPatterns.some((p) => p.test(lower)) || wordCount <= 8) {
        tier = "trivial";
        workflow = "/quick";
        reason =
          "Short description or pattern match (rename, typo, bump). Single worker is enough.";
      } else if (complexPatterns.some((p) => p.test(lower)) || wordCount > 40) {
        tier = "complex";
        workflow = "/build";
        reason =
          "Complex pattern detected (refactor, migrate, multi-file). Full pipeline with interview step.";
      } else {
        tier = "standard";
        workflow = "/fix";
        reason = "Standard task. Scout + worker chain.";
      }

      // Check if TDD is indicated
      if (/test/i.test(lower) || /tdd/i.test(lower)) {
        workflow = "/tdd";
        reason += " TDD keyword detected.";
      }

      ctx.ui.notify(
        `**Routing: ${tier.toUpperCase()}**\n` +
          `Suggested workflow: \`${workflow} ${description}\`\n` +
          `Reason: ${reason}\n\n` +
          `Run it? Type the command above, or choose a different workflow.`,
        "info",
      );
    },
  });

  // ── /memory — View project memories ───────────────────────────────

  pi.registerCommand("memory", {
    description: "View project memories (co-edit patterns, failure lessons)",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const memories = findRelevantMemories(ctx.cwd, args || "", 20);

      if (memories.length === 0) {
        ctx.ui.notify(
          "No project memories yet. Memories are recorded when tasks complete.",
          "info",
        );
        return;
      }

      const lines = [`**Project Memories** (${memories.length})`, ""];
      for (const m of memories) {
        const icon =
          m.type === "co-edit"
            ? "link"
            : m.type === "failure"
              ? "warn"
              : "info";
        const date = m.createdAt.slice(0, 10);
        lines.push(`  [${icon}] ${date} (${m.taskId}): ${m.content}`);
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
