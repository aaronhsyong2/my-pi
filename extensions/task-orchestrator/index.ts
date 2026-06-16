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
import * as os from "node:os";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createTaskStore } from "./task-store.js";
import { createQueueManager } from "./queue-manager.js";
import { KanbanBoard } from "./board.js";
import {
  PHASE_LABELS,
  type Phase,
  PHASES,
  STUCK_TIMEOUT_MS,
  type Task,
} from "./types.js";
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
import { type TmuxPane, openTaskPane } from "./tmux-pane.js";
import { runTaskChain } from "./direct-exec.js";
import { AgentPool } from "./worker-pool/pool.js";
import { createProjectRegistry } from "./project-registry.js";
import { createWorktreeManager } from "./worktree.js";
import { ContextVizComponent, estimateBreakdown } from "./context-viz.js";
import { createPR } from "./github-pr.js";
import { WorkerStatusComponent } from "./tui-worker-status.js";
import { StatsDashboardComponent } from "./tui-stats.js";
import { ProjectDashboardComponent } from "./tui-projects.js";
import { PickerComponent } from "./tui-picker.js";
import { handleBoardActionAsync, type BoardContext } from "./board-actions.js";

export default function (pi: ExtensionAPI) {
  const activeExecutions = new Map<
    string,
    {
      taskId: string;
      projectCwd: string;
      abort: AbortController;
      pane: TmuxPane | null;
      promise: Promise<void>;
    }
  >();
  const registry = createProjectRegistry();
  const worktree = createWorktreeManager();
  const pool = new AgentPool();

  function execKey(cwd: string, taskId: string): string {
    return `${cwd}::${taskId}`;
  }

  /** Cancel a specific execution by key, or all if no key given. */
  function cancelExecution(key?: string): void {
    if (key) {
      const exec = activeExecutions.get(key);
      if (!exec) return;
      exec.abort.abort();
      if (exec.pane?.active) exec.pane.close();
      activeExecutions.delete(key);
    } else {
      for (const [k, exec] of activeExecutions) {
        exec.abort.abort();
        if (exec.pane?.active) exec.pane.close();
        activeExecutions.delete(k);
      }
    }
  }

  /** Scan for git repos under home (up to 4 levels deep). */
  function scanGitRepos(): string[] {
    try {
      const { execSync } = require("node:child_process");
      const home = process.env.HOME ?? os.homedir();
      const raw = execSync(
        `find "${home}" -maxdepth 4 -name .git -type d 2>/dev/null | sed 's|/\\.git$||' | sort`,
        { encoding: "utf-8", timeout: 10000 },
      ).trim();
      return raw ? raw.split("\n") : [];
    } catch {
      return [];
    }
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
  function findStuckTasks(cwd: string): Array<{
    id: string;
    title: string;
    minutesElapsed: number;
  }> {
    const s = createTaskStore(cwd);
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

  /** Build the task prompt (content + plan + criteria + progress) for the worker agent */
  function buildTaskPrompt(taskId: string, cwd: string): string {
    const task = createTaskStore(cwd).get(taskId);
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
      ? `\nPREVIOUS PROGRESS (from interrupted run):\n${progress}\nResume from where the previous run left off.\n`
      : "";

    return `${task.id}: ${task.title}\n${task.content}${planContext}${criteriaContext}${progressContext}`;
  }

  /** Path to the completion result file for post-handler notifications. */
  function lastExecResultPath(cwd: string): string {
    return path.join(cwd, ".pi", "tasks", "last-exec-result.json");
  }

  /** Write execution result for pickup by /board or session_start. */
  function writeExecResult(
    cwd: string,
    result: {
      taskId: string;
      title: string;
      verdict: string;
      cost?: number;
      error?: string;
    },
  ): void {
    try {
      const dir = path.join(cwd, ".pi", "tasks");
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        lastExecResultPath(cwd),
        JSON.stringify({ ...result, completedAt: new Date().toISOString() }),
      );
    } catch {
      /* best effort */
    }
  }

  /** Read and consume (delete) the last exec result, if any. */
  function consumeExecResult(cwd: string): {
    taskId: string;
    title: string;
    verdict: string;
    cost?: number;
    error?: string;
    completedAt?: string;
  } | null {
    const p = lastExecResultPath(cwd);
    if (!fs.existsSync(p)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(p, "utf-8"));
      fs.unlinkSync(p);
      return data;
    } catch {
      return null;
    }
  }

  /** Wrap a notify callback so it never throws (safe for background use). */
  function safeNotify(
    notify: (msg: string, level: "info" | "error") => void,
  ): (msg: string, level: "info" | "error") => void {
    return (msg, level) => {
      try {
        notify(msg, level);
      } catch {
        /* command context may have expired — swallow */
      }
    };
  }

  /**
   * Execute a task directly: spawn worker → reviewer processes, handle state transitions.
   * No main LLM involved — the extension orchestrates everything.
   */
  async function executeTaskDirectly(
    taskId: string,
    cwd: string,
    notify: (msg: string, level: "info" | "error") => void,
  ): Promise<void> {
    const safe = safeNotify(notify);
    const s = createTaskStore(cwd);
    const q = createQueueManager(s);
    const task = s.get(taskId);
    if (!task) {
      safe(`Task ${taskId} not found`, "error");
      return;
    }

    const taskPrompt = buildTaskPrompt(taskId, cwd);
    if (!taskPrompt) {
      safe(`Could not build prompt for ${taskId}`, "error");
      return;
    }

    // Create worktree for isolation
    let wtCwd: string | undefined;
    try {
      wtCwd = worktree.create(taskId, cwd);
      safe(`Worktree: ${wtCwd}`, "info");
    } catch (err: any) {
      safe(`Worktree failed (running in main dir): ${err.message}`, "error");
    }

    // Each execution gets its own pane and abort controller
    const key = execKey(cwd, taskId);
    const entry = activeExecutions.get(key);
    const pane = openTaskPane(cwd, taskId, task.title);
    const abort = entry?.abort ?? new AbortController();
    if (entry) entry.pane = pane;

    safe(`Executing ${taskId}: ${task.title}`, "info");

    const { workerResult, reviewerResult, verdict } = await runTaskChain(
      pool,
      taskId,
      taskPrompt,
      cwd,
      pane,
      abort.signal,
      wtCwd,
    );

    if (verdict === "APPROVE") {
      // Squash-merge worktree back to main branch
      if (wtCwd) {
        const mergeResult = worktree.merge(taskId, cwd);
        if (mergeResult.merged) {
          safe(`Merged: ${mergeResult.message}`, "info");
          worktree.cleanup(taskId, cwd);
        } else {
          safe(
            `Merge issue: ${mergeResult.message}. Worktree preserved.`,
            "error",
          );
        }
      }

      // Move to complete
      try {
        s.move(
          taskId,
          "complete",
          `approved: ${reviewerResult.output.slice(0, 100)}`,
        );
        q.complete(false);
      } catch {
        /* already moved */
      }

      // Clean up progress file
      const pf = progressFilePath(cwd, taskId);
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
      recordOutcome(cwd, {
        taskId,
        title: task.title,
        workflow: "direct",
        completedAt: new Date().toISOString(),
        executionStartedAt: task.executionStartedAt,
        durationMs,
        reviewerVerdict: "APPROVE",
        retryCount,
        filesChanged: 0,
        qualityGates: {},
      });

      // Extract memory
      try {
        const { execSync } = await import("node:child_process");
        const diff = execSync(
          "git diff --name-only HEAD~1 2>/dev/null || true",
          { cwd, encoding: "utf-8" },
        );
        const changedFiles = diff.split("\n").filter(Boolean);
        const coEdit = extractCoEditPattern(changedFiles);
        if (coEdit) {
          addMemory(cwd, {
            type: "co-edit",
            createdAt: new Date().toISOString(),
            taskId,
            content: coEdit,
            files: changedFiles,
          });
        }
      } catch {
        /* ignore */
      }

      const totalCost = workerResult.cost + reviewerResult.cost;
      safe(
        `${taskId} completed ($${totalCost.toFixed(4)}, ${workerResult.turns + reviewerResult.turns} turns)`,
        "info",
      );
      writeExecResult(cwd, {
        taskId,
        title: task.title,
        verdict: "APPROVE",
        cost: totalCost,
      });

      // Auto-dispatch next if queue is running
      const nextId = q.pick();
      if (nextId) {
        const next = s.get(nextId);
        if (next) {
          s.move(nextId, "executing", "queue auto-dispatch");
          s.update(nextId, { executionStartedAt: new Date().toISOString() });
          safe(`Queue: dispatching ${next.id}: ${next.title}`, "info");
          await executeTaskDirectly(nextId, cwd, notify);
          return;
        }
      }
    } else if (verdict === "REQUEST_CHANGES" || verdict === "BLOCK") {
      // Keep worktree — WIP commits serve as checkpoint for rework
      if (wtCwd) {
        safe(`Worktree preserved at ${wtCwd} for rework`, "info");
      }

      try {
        s.move(taskId, "ready", `rework: reviewer ${verdict}`);
        q.complete(false);
      } catch {
        /* already moved */
      }

      recordOutcome(cwd, {
        taskId,
        title: task.title,
        workflow: "direct",
        completedAt: new Date().toISOString(),
        executionStartedAt: task.executionStartedAt,
        durationMs: task.executionStartedAt
          ? Date.now() - new Date(task.executionStartedAt).getTime()
          : undefined,
        reviewerVerdict:
          verdict === "REQUEST_CHANGES" ? "REQUEST_CHANGES" : "BLOCK",
        retryCount: task.history.filter(
          (h) => h.from === "ready" && h.to === "executing",
        ).length,
        filesChanged: 0,
        qualityGates: {},
      });

      safe(`${taskId} sent back to Ready: ${verdict}`, "error");
      writeExecResult(cwd, {
        taskId,
        title: task.title,
        verdict,
      });
    } else {
      // Error — cleanup worktree, leave task in executing for user to decide
      if (wtCwd) worktree.cleanup(taskId, cwd);
      // Show last 300 chars of reviewer output to capture the verdict section
      const reviewerTail = reviewerResult.output.slice(-300).trim();
      const errorDetail = `Verdict not found in reviewer output (exit ${reviewerResult.exitCode}). Tail: ${reviewerTail}`;
      safe(`${taskId} execution error: ${errorDetail}`, "error");
      writeExecResult(cwd, {
        taskId,
        title: task.title,
        verdict: "ERROR",
        error: errorDetail,
      });
    }

    // Close tmux pane after a delay
    if (pane?.active) {
      setTimeout(() => {
        pane?.close();
      }, 5000);
    }
  }

  /**
   * Launch task execution in the background with safety guards.
   * Returns true if execution was launched, false if blocked.
   */
  function launchExecution(
    taskId: string,
    cwd: string,
    notify: (msg: string, level: "info" | "error") => void,
  ): boolean {
    const key = execKey(cwd, taskId);
    if (activeExecutions.has(key)) {
      notify(`${taskId} is already executing in this project.`, "error");
      return false;
    }

    const abort = new AbortController();

    const promise = executeTaskDirectly(taskId, cwd, notify)
      .catch((err) => {
        const safe = safeNotify(notify);
        safe(`${taskId} execution failed: ${err?.message ?? err}`, "error");
        writeExecResult(cwd, {
          taskId,
          title: taskId,
          verdict: "ERROR",
          error: err?.message ?? String(err),
        });
        try {
          const s = createTaskStore(cwd);
          const task = s.get(taskId);
          if (task?.phase === "executing") {
            s.move(taskId, "ready", "execution error");
          }
        } catch {
          /* best effort */
        }
      })
      .finally(() => {
        activeExecutions.delete(key);
      });

    activeExecutions.set(key, {
      taskId,
      projectCwd: cwd,
      abort,
      pane: null,
      promise,
    });
    return true;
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
      const s = createTaskStore(ctx.cwd);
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
      const s = createTaskStore(ctx.cwd);
      const q = createQueueManager(createTaskStore(ctx.cwd));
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

      // Clean up progress file and tmux pane
      const pf = progressFilePath(ctx.cwd, params.taskId);
      if (fs.existsSync(pf))
        try {
          fs.unlinkSync(pf);
        } catch {
          /* ignore */
        }
      // Close tmux pane for this task's execution
      const execKey_ = execKey(ctx.cwd, params.taskId);
      const execEntry = activeExecutions.get(execKey_);
      if (execEntry?.pane?.active) {
        execEntry.pane.writeLine(`\n✓ ${params.taskId} completed.`);
        const p = execEntry.pane;
        setTimeout(() => p.close(), 3000);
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

      return {
        content: [{ type: "text", text: `Completed ${params.taskId}.` }],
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
      const s = createTaskStore(ctx.cwd);
      const q = createQueueManager(createTaskStore(ctx.cwd));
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
      const s = createTaskStore(ctx.cwd);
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
      const s = createTaskStore(ctx.cwd);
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
      const executing = createTaskStore(ctx.cwd)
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
  // tmux pane: stream subagent activity to a side pane
  // ═══════════════════════════════════════════════════════════════════

  /** Write to all active tmux panes. */
  function writeAllPanes(text: string): void {
    for (const exec of activeExecutions.values()) {
      if (exec.pane?.active) exec.pane.writeLine(text);
    }
  }

  pi.on("tool_execution_start", async (event) => {
    if (activeExecutions.size === 0) return;
    if (event.toolName === "subagent") {
      const args = event.input as Record<string, any>;
      if (args.agent) {
        writeAllPanes(`\n▶ ${args.agent}: ${(args.task ?? "").slice(0, 80)}`);
      } else if (args.chain) {
        const steps = (args.chain as any[])
          .map((s: any) => s.agent)
          .join(" → ");
        writeAllPanes(`\n▶ chain: ${steps}`);
      } else if (args.tasks) {
        const agents = (args.tasks as any[])
          .map((t: any) => t.agent)
          .join(", ");
        writeAllPanes(`\n▶ parallel: ${agents}`);
      }
    } else {
      writeAllPanes(`  → ${event.toolName}`);
    }
  });

  pi.on("tool_execution_end", async (event) => {
    if (activeExecutions.size === 0) return;
    if (event.toolName === "subagent") {
      const text = event.result?.content?.[0];
      if (text && text.type === "text") {
        const preview = text.text.slice(0, 200).replace(/\n/g, " ");
        writeAllPanes(
          `  ✓ done: ${preview}${text.text.length > 200 ? "..." : ""}`,
        );
      }
    }
  });

  pi.on("agent_end", async () => {
    writeAllPanes("\n--- agent turn ended ---");
  });

  // ═══════════════════════════════════════════════════════════════════
  // Slash Commands
  // ═══════════════════════════════════════════════════════════════════

  pi.registerCommand("board", {
    description: "Open kanban board (vim keys: hjkl, q to quit)",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const s = createTaskStore(ctx.cwd);

      // ── Stuck task detection ──
      const stuck = findStuckTasks(ctx.cwd);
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

      // Show completion result from background execution
      const execResult = consumeExecResult(ctx.cwd);
      if (execResult) {
        const icon = execResult.verdict === "APPROVE" ? "\u2713" : "\u2717";
        const cost = execResult.cost ? ` ($${execResult.cost.toFixed(4)})` : "";
        ctx.ui.notify(
          `${icon} ${execResult.taskId}: ${execResult.verdict}${cost} — ${execResult.title}`,
          execResult.verdict === "APPROVE" ? "info" : "error",
        );
      }

      const bctx: BoardContext = {
        store: s,
        cwd: ctx.cwd,
        notify: (msg, level) => ctx.ui.notify(msg, level),
        input: (prompt) => ctx.ui.input(prompt),
        pi,
        launchExecution,
        cancelExecution: () => cancelExecution(),
      };

      while (true) {
        const tasks = s.list();
        const action = await ctx.ui.custom(
          (tui, theme, _kb, done) => {
            tui.setClearOnShrink(true);
            return new KanbanBoard(tasks, theme, done);
          },
          { overlay: true },
        );

        if (!action) break;
        const result = await handleBoardActionAsync(action, bctx);
        if (result === "break" || result === "return") break;
      }
    },
  });

  pi.registerCommand("task", {
    description: "Task management: create, list, show, plan, exec, move",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const s = createTaskStore(ctx.cwd);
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

        launchExecution(task.id, ctx.cwd, (msg, level) =>
          ctx.ui.notify(msg, level),
        );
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
      const q = createQueueManager(createTaskStore(ctx.cwd));
      const sub = args.trim().split(/\s+/)[0] ?? "status";

      if (sub === "start") {
        q.start();
        ctx.ui.notify("Queue started. Ready tasks will auto-dispatch.", "info");
        const taskId = q.pick();
        if (taskId) {
          const s = createTaskStore(ctx.cwd);
          const task = s.get(taskId);
          if (task) {
            s.update(taskId, { executionStartedAt: new Date().toISOString() });
            launchExecution(taskId, ctx.cwd, (msg, level) =>
              ctx.ui.notify(msg, level),
            );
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
      const s = createTaskStore(ctx.cwd);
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

  // ── /cancel & /worker-status — Execution control ──────────────────

  pi.registerCommand("cancel", {
    description:
      "Cancel executing agent(s). Usage: /cancel [TASK-ID] or /cancel all",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      if (activeExecutions.size === 0) {
        ctx.ui.notify("No tasks currently executing.", "info");
        return;
      }

      const arg = args.trim().toUpperCase();

      if (arg === "ALL") {
        const count = activeExecutions.size;
        for (const [, exec] of activeExecutions) {
          try {
            const s = createTaskStore(exec.projectCwd);
            const t = s.get(exec.taskId);
            if (t?.phase === "executing")
              s.move(exec.taskId, "ready", "cancelled by user");
          } catch {
            /* best effort */
          }
        }
        cancelExecution();
        ctx.ui.notify(`Cancelled ${count} executing task(s).`, "info");
        return;
      }

      // Find by task ID or cancel the only one if just one running
      let key: string | undefined;
      if (arg) {
        for (const [k, exec] of activeExecutions) {
          if (exec.taskId === arg) {
            key = k;
            break;
          }
        }
        if (!key) {
          ctx.ui.notify(`${arg} is not currently executing.`, "error");
          return;
        }
      } else if (activeExecutions.size === 1) {
        key = activeExecutions.keys().next().value;
      } else {
        const running = [...activeExecutions.values()]
          .map((e) => e.taskId)
          .join(", ");
        ctx.ui.notify(
          `Multiple tasks running (${running}). Specify task ID or use /cancel all.`,
          "error",
        );
        return;
      }

      const exec = activeExecutions.get(key!);
      if (!exec) return;

      cancelExecution(key);

      try {
        const s = createTaskStore(exec.projectCwd);
        const t = s.get(exec.taskId);
        if (t?.phase === "executing")
          s.move(exec.taskId, "ready", "cancelled by user");
      } catch {
        /* best effort */
      }

      ctx.ui.notify(`Cancelled ${exec.taskId}`, "info");
    },
  });

  pi.registerCommand("worker-status", {
    description: "Show live worker pool status for executing agents",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const s = createTaskStore(ctx.cwd);
      const executing = s.list().filter((t) => t.phase === "executing");
      const taskTitle =
        executing.length > 0 ? executing[0].title : "(no active task)";

      if (pool.size === 0 && executing.length === 0) {
        ctx.ui.notify("No agents in pool and no task executing.", "info");
        return;
      }

      await ctx.ui.custom(
        (tui, theme, _kb, done) => {
          tui.setClearOnShrink(true);
          return new WorkerStatusComponent(tui, pool, taskTitle, theme, done);
        },
        { overlay: true },
      );
    },
  });

  // ── /stats — Task outcome metrics ─────────────────────────────────

  pi.registerCommand("stats", {
    description: "Show task outcome dashboard",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const stats = computeStats(ctx.cwd);
      await ctx.ui.custom(
        (tui, theme, _kb, done) => {
          tui.setClearOnShrink(true);
          return new StatsDashboardComponent(stats, theme, done);
        },
        { overlay: true },
      );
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

  // ── /context — Token usage visualization ───────────────────────────

  pi.registerCommand("context", {
    description: "Visualize context window token usage",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      // Estimate token usage from current state
      const s = createTaskStore(ctx.cwd);
      const tasks = s.list();
      const executing = tasks.filter((t) => t.phase === "executing");

      // Rough estimates based on typical pi session components
      const systemPromptChars = 3000; // base system prompt + our orchestrator injection
      const toolDefsChars = 8000; // ~5 tools * ~1600 chars each
      const messageHistoryChars = ctx.isIdle ? 0 : 20000; // rough estimate

      // Default context window for common models
      const contextWindow = 200000; // 200k for Sonnet/Opus

      const breakdown = estimateBreakdown(
        systemPromptChars,
        toolDefsChars,
        messageHistoryChars,
        contextWindow,
      );

      await ctx.ui.custom(
        (tui, theme, _kb, done) => {
          tui.setClearOnShrink(true);
          return new ContextVizComponent(breakdown, theme, done);
        },
        { overlay: true },
      );
    },
  });

  // ── /projects — Cross-project registry ────────────────────────────

  pi.registerCommand("projects", {
    description: "Project dashboard: list, add, remove",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const parts = args.trim().split(/\s+/);
      const sub = parts[0] || "list";

      if (sub === "add") {
        const projectPath = parts[1] || ctx.cwd;
        const entry = registry.register(projectPath);
        ctx.ui.notify(`Registered: ${entry.name} (${entry.path})`, "info");
        return;
      }

      if (sub === "remove") {
        const projectPath = parts[1];
        if (!projectPath) {
          ctx.ui.notify("Usage: /projects remove <path>", "error");
          return;
        }
        registry.unregister(projectPath);
        ctx.ui.notify(`Removed: ${projectPath}`, "info");
        return;
      }

      // Projects dashboard and project board run as sequential phases,
      // never nested. "select" breaks the projects loop, runs the board,
      // then re-enters the projects loop. "exec" returns from the handler
      // immediately so pi can repaint cleanly.

      // eslint-disable-next-line no-constant-condition
      projects: while (true) {
        // ── Phase 1: Projects dashboard ──
        let selectedPath: string | null = null;

        while (true) {
          registry.sync();
          const projects = registry.list();

          const action = await ctx.ui.custom(
            (tui, theme, _kb, done) => {
              tui.setClearOnShrink(true);
              return new ProjectDashboardComponent(projects, theme, done);
            },
            { overlay: true },
          );

          if (!action || action.type === "quit") return;

          if (action.type === "add") {
            const repos = scanGitRepos();
            if (repos.length === 0) {
              ctx.ui.notify("No git repos found.", "error");
              continue;
            }

            const pick = await ctx.ui.custom(
              (tui, theme, _kb, done) => {
                tui.setClearOnShrink(true);
                return new PickerComponent(repos, "Add Project", theme, done);
              },
              { overlay: true },
            );

            if (pick?.type === "select" && pick.value) {
              const entry = registry.register(pick.value);
              ctx.ui.notify(
                `Registered: ${entry.name} (${entry.path})`,
                "info",
              );
            }
            continue;
          }

          if (action.type === "remove" && action.projectPath) {
            const homePath = action.projectPath.replace(
              process.env.HOME || "",
              "~",
            );
            const confirm = await ctx.ui.confirm("Remove project?", homePath);
            if (confirm) {
              registry.unregister(action.projectPath);
              ctx.ui.notify(`Removed: ${homePath}`, "info");
            }
            continue;
          }

          if (action.type === "select" && action.projectPath) {
            selectedPath = action.projectPath;
            break; // exit projects loop, enter board phase
          }
        }

        // ── Phase 2: Project board (separate overlay) ──
        if (!selectedPath) continue;
        const projectStore = createTaskStore(selectedPath);
        const projectCwd = selectedPath;

        const tasks = projectStore.list();
        if (tasks.length === 0) {
          ctx.ui.notify(
            `No tasks in ${projectCwd.replace(process.env.HOME || "", "~")}`,
            "info",
          );
          continue projects;
        }

        const bctx: BoardContext = {
          store: projectStore,
          cwd: projectCwd,
          notify: (msg, level) => ctx.ui.notify(msg, level),
          input: (prompt) => ctx.ui.input(prompt),
          pi,
          launchExecution,
          cancelExecution: () => cancelExecution(),
        };

        while (true) {
          const freshTasks = projectStore.list();
          const boardAction = await ctx.ui.custom(
            (tui, theme, _kb, done) => {
              tui.setClearOnShrink(true);
              return new KanbanBoard(freshTasks, theme, done);
            },
            { overlay: true },
          );

          if (!boardAction) {
            continue projects;
          }

          const result = await handleBoardActionAsync(boardAction, bctx);
          if (result === "return") return;
          if (result === "break") {
            continue projects;
          }
        }
      }
    },
  });

  // ── /pr — GitHub PR creation ───────────────────────────────────────

  pi.registerCommand("pr", {
    description: "Create a GitHub PR from a completed task",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      const s = createTaskStore(ctx.cwd);
      const taskId = args.trim().toUpperCase();

      if (!taskId) {
        // Find most recently completed task
        const tasks = s.list();
        const completed = tasks
          .filter((t) => t.phase === "complete")
          .sort((a, b) => b.updated.localeCompare(a.updated));

        if (completed.length === 0) {
          ctx.ui.notify("No completed tasks. Usage: /pr <TASK-ID>", "error");
          return;
        }

        const task = completed[0];
        const confirm = await ctx.ui.confirm(
          "Create PR?",
          `${task.id}: ${task.title}`,
        );
        if (!confirm) return;

        const result = createPR(task, ctx.cwd);
        ctx.ui.notify(result.message, result.created ? "info" : "error");
        return;
      }

      const task = s.get(taskId);
      if (!task) {
        ctx.ui.notify(`Task ${taskId} not found`, "error");
        return;
      }

      const result = createPR(task, ctx.cwd);
      ctx.ui.notify(result.message, result.created ? "info" : "error");
    },
  });

  // ── Auto-register project on first task creation ──────────────────

  pi.on("session_start", async (_event, ctx) => {
    registry.ensureRegistered(ctx.cwd);

    // Show completion result from a previous background execution
    const result = consumeExecResult(ctx.cwd);
    if (result) {
      const icon = result.verdict === "APPROVE" ? "\u2713" : "\u2717";
      const cost = result.cost ? ` ($${result.cost.toFixed(4)})` : "";
      ctx.ui.notify(
        `${icon} ${result.taskId}: ${result.verdict}${cost} — ${result.title}`,
        result.verdict === "APPROVE" ? "info" : "error",
      );
    }
  });

  // ── Cleanup on session shutdown ──────────────────────────────────

  pi.on("session_shutdown", async () => {
    cancelExecution();
    await pool.dispose();
  });
}
