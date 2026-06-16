/**
 * Task Orchestrator — Kanban board TUI overlay
 *
 * Vim keybindings: h/j/k/l for navigation, Enter for action, Esc to close.
 * Renders a 4-column kanban board (archived accessible via /task list).
 */

import type { Focusable, Theme } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import type { BoardAction, Phase, Task } from "./types.js";
import { PHASE_LABELS } from "./types.js";
import { getValidTargets } from "./state-machine.js";
import { BoxFrame } from "./tui-frame.js";

const BOARD_PHASES: readonly Phase[] = [
  "backlog",
  "ready",
  "executing",
  "complete",
] as const;

type Mode = "board" | "move" | "detail";

export class KanbanBoard implements Focusable {
  focused = false;

  private colIndex = 0;
  private rowIndices: number[];
  private mode: Mode = "board";
  private moveTargets: Phase[] = [];
  private moveIndex = 0;
  private detailScroll = 0;
  private maxRenderedHeight = 0;

  private columns: { phase: Phase; tasks: Task[] }[];

  constructor(
    private tasks: readonly Task[],
    private theme: Theme,
    private done: (result: BoardAction | undefined) => void,
  ) {
    this.columns = BOARD_PHASES.map((phase) => ({
      phase,
      tasks: tasks.filter((t) => t.phase === phase),
    }));
    this.rowIndices = new Array(this.columns.length).fill(0);
  }

  private selectedTask(): Task | undefined {
    const col = this.columns[this.colIndex];
    if (!col || col.tasks.length === 0) return undefined;
    const row = Math.min(this.rowIndices[this.colIndex], col.tasks.length - 1);
    return col.tasks[row];
  }

  handleInput(data: string): void {
    if (this.mode === "move") {
      this.handleMoveInput(data);
      return;
    }
    if (this.mode === "detail") {
      this.handleDetailInput(data);
      return;
    }

    if (matchesKey(data, "escape") || data === "q") {
      this.done({ type: "quit" });
      return;
    }

    if (data === "h" || matchesKey(data, "left")) {
      this.colIndex = Math.max(0, this.colIndex - 1);
    } else if (data === "l" || matchesKey(data, "right")) {
      this.colIndex = Math.min(this.columns.length - 1, this.colIndex + 1);
    } else if (data === "k" || matchesKey(data, "up")) {
      const col = this.columns[this.colIndex];
      if (col && col.tasks.length > 0) {
        this.rowIndices[this.colIndex] = Math.max(
          0,
          this.rowIndices[this.colIndex] - 1,
        );
      }
    } else if (data === "j" || matchesKey(data, "down")) {
      const col = this.columns[this.colIndex];
      if (col && col.tasks.length > 0) {
        this.rowIndices[this.colIndex] = Math.min(
          col.tasks.length - 1,
          this.rowIndices[this.colIndex] + 1,
        );
      }
    } else if (data === "c") {
      this.done({ type: "create" });
    } else if (data === "p") {
      const task = this.selectedTask();
      if (task) this.done({ type: "plan", taskId: task.id });
    } else if (data === "e") {
      const task = this.selectedTask();
      if (task && task.phase !== "complete" && task.phase !== "executing") {
        this.done({ type: "exec", taskId: task.id });
      }
    } else if (data === "x") {
      const task = this.selectedTask();
      if (task && task.phase === "executing") {
        this.done({ type: "cancel", taskId: task.id });
      }
    } else if (data === "m") {
      const task = this.selectedTask();
      if (task) {
        this.moveTargets = [...getValidTargets(task)];
        if (this.moveTargets.length > 0) {
          this.mode = "move";
          this.moveIndex = 0;
        }
      }
    } else if (data === "b") {
      const task = this.selectedTask();
      if (task) this.done({ type: "break", taskId: task.id });
    } else if (matchesKey(data, "return")) {
      const task = this.selectedTask();
      if (task) {
        this.mode = "detail";
        this.detailScroll = 0;
      }
    }
  }

  private handleMoveInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.mode = "board";
      return;
    }
    if (data === "j" || matchesKey(data, "down")) {
      this.moveIndex = Math.min(
        this.moveTargets.length - 1,
        this.moveIndex + 1,
      );
    } else if (data === "k" || matchesKey(data, "up")) {
      this.moveIndex = Math.max(0, this.moveIndex - 1);
    } else if (matchesKey(data, "return")) {
      const task = this.selectedTask();
      const target = this.moveTargets[this.moveIndex];
      if (task && target) {
        this.done({ type: "move", taskId: task.id, to: target });
      }
    }
  }

  private handleDetailInput(data: string): void {
    if (matchesKey(data, "escape") || data === "q") {
      this.mode = "board";
      return;
    }
    if (data === "j" || matchesKey(data, "down")) this.detailScroll++;
    else if (data === "k" || matchesKey(data, "up"))
      this.detailScroll = Math.max(0, this.detailScroll - 1);
  }

  render(width: number): string[] {
    let lines: string[];
    if (this.mode === "detail") lines = this.renderDetail(width);
    else if (this.mode === "move") lines = this.renderWithMoveOverlay(width);
    else lines = this.renderBoard(width);

    // Pad to max height to prevent ghost lines when switching modes
    if (lines.length > this.maxRenderedHeight) {
      this.maxRenderedHeight = lines.length;
    }
    while (lines.length < this.maxRenderedHeight) {
      lines.push("");
    }
    return lines;
  }

  private renderBoard(width: number): string[] {
    const th = this.theme;
    const colCount = this.columns.length;
    const colWidth = Math.max(
      12,
      Math.floor((width - 1 - colCount) / colCount),
    );
    const totalWidth = 1 + colCount * colWidth + colCount;
    const maxRows = 12;
    const lines: string[] = [];

    // Use BoxFrame for hint bar (boxWidth = totalWidth)
    const hintFrame = new BoxFrame(totalWidth, th);

    // ── Top border ──
    lines.push(
      th.fg(
        "border",
        hintFrame.multiColLine(
          "\u256d",
          "\u2500",
          colWidth,
          colCount,
          "\u252c",
          "\u256e",
        ),
      ),
    );

    // ── Header ──
    let header = th.fg("border", "\u2502");
    for (let c = 0; c < colCount; c++) {
      const col = this.columns[c];
      const label = `${PHASE_LABELS[col.phase]} (${col.tasks.length})`;
      const isActive = c === this.colIndex;
      const styled = isActive
        ? th.fg("accent", th.bold(label))
        : th.fg("muted", label);
      header +=
        " " +
        hintFrame.pad(styled, label, colWidth - 2) +
        " " +
        th.fg("border", "\u2502");
    }
    lines.push(header);

    // ── Separator ──
    lines.push(
      th.fg(
        "border",
        hintFrame.multiColLine(
          "\u251c",
          "\u2500",
          colWidth,
          colCount,
          "\u253c",
          "\u2524",
        ),
      ),
    );

    // ── Task rows ──
    for (let r = 0; r < maxRows; r++) {
      let row = th.fg("border", "\u2502");
      for (let c = 0; c < colCount; c++) {
        const col = this.columns[c];
        const task = col.tasks[r];
        const isSelected = c === this.colIndex && r === this.rowIndices[c];

        if (!task) {
          row += " ".repeat(colWidth) + th.fg("border", "\u2502");
        } else {
          const id = task.id;
          const titleMax = Math.max(1, colWidth - id.length - 3);
          const title =
            task.title.length > titleMax
              ? task.title.slice(0, titleMax - 1) + "\u2026"
              : task.title;
          const plain = ` ${id} ${title}`;

          let cell: string;
          if (isSelected) {
            cell =
              th.fg("accent", th.bold(` ${id}`)) + " " + th.fg("text", title);
          } else {
            cell = th.fg("dim", ` ${id}`) + " " + th.fg("text", title);
          }

          const padded = hintFrame.pad(cell, plain, colWidth);
          row +=
            (isSelected ? `\x1b[7m${padded}\x1b[27m` : padded) +
            th.fg("border", "\u2502");
        }
      }
      lines.push(row);
    }

    // ── Bottom of board ──
    lines.push(
      th.fg(
        "border",
        hintFrame.multiColLine(
          "\u251c",
          "\u2500",
          colWidth,
          colCount,
          "\u2534",
          "\u2524",
        ),
      ),
    );

    // ── Status line (inside border) ──
    const selected = this.selectedTask();
    if (selected) {
      const criteria = selected.acceptanceCriteria.length;
      const hasPlan = selected.plan ? "planned" : "no plan";
      const info = `${selected.id}: ${selected.title}  [${hasPlan}, ${criteria} criteria]`;
      lines.push(
        hintFrame.row(
          th.fg("dim", info.slice(0, hintFrame.inner)),
          info.slice(0, hintFrame.inner),
        ),
      );
    } else {
      lines.push(
        hintFrame.row(th.fg("dim", "No task selected"), "No task selected"),
      );
    }

    // ── Keybinding hint bar ──
    lines.push(
      ...hintFrame.hintBar([
        { key: "hjkl", label: "nav" },
        { key: "Enter", label: "detail" },
        { key: "c", label: "create" },
        { key: "p", label: "plan" },
        { key: "e", label: "exec" },
        { key: "x", label: "cancel" },
        { key: "m", label: "move" },
        { key: "b", label: "break" },
        { key: "q", label: "quit" },
      ]),
    );

    return lines;
  }

  private renderWithMoveOverlay(width: number): string[] {
    const board = this.renderBoard(width);
    const th = this.theme;
    const task = this.selectedTask();
    if (!task) return board;

    const overlayFrame = new BoxFrame(Math.min(30, width - 4), th);
    const overlayLines: string[] = [];

    overlayLines.push(overlayFrame.topBorder());
    overlayLines.push(
      overlayFrame.row(th.fg("accent", " Move to:"), " Move to:"),
    );

    for (let i = 0; i < this.moveTargets.length; i++) {
      const target = this.moveTargets[i];
      const label = PHASE_LABELS[target];
      const prefix = i === this.moveIndex ? " \u25b6 " : "   ";
      const plain = prefix + label;
      const styled =
        i === this.moveIndex
          ? th.fg("accent", th.bold(plain))
          : th.fg("text", plain);
      overlayLines.push(overlayFrame.row(styled, plain));
    }

    overlayLines.push(
      ...overlayFrame.hintBar([
        { key: "jk", label: "nav" },
        { key: "Enter", label: "select" },
        { key: "Esc", label: "cancel" },
      ]),
    );

    const startRow = Math.max(
      2,
      Math.floor((board.length - overlayLines.length) / 2),
    );
    const startCol = Math.max(
      0,
      Math.floor((width - overlayFrame.boxWidth) / 2),
    );

    const result = [...board];
    for (let i = 0; i < overlayLines.length; i++) {
      const boardRow = startRow + i;
      if (boardRow < result.length) {
        result[boardRow] = " ".repeat(startCol) + overlayLines[i];
      }
    }
    return result;
  }

  private renderDetail(width: number): string[] {
    const th = this.theme;
    const task = this.selectedTask();
    if (!task) return [th.fg("error", "No task selected")];

    const f = new BoxFrame(Math.min(width - 2, 90), th);

    const wrapText = (text: string, maxWidth: number): string[] => {
      const result: string[] = [];
      for (const rawLine of text.split("\n")) {
        if (rawLine.length <= maxWidth) {
          result.push(rawLine);
        } else {
          let remaining = rawLine;
          while (remaining.length > maxWidth) {
            let breakAt = remaining.lastIndexOf(" ", maxWidth);
            if (breakAt <= 0) breakAt = maxWidth;
            result.push(remaining.slice(0, breakAt));
            remaining = remaining.slice(breakAt).trimStart();
          }
          if (remaining) result.push(remaining);
        }
      }
      return result;
    };

    // ── Pinned header ──
    const header: string[] = [];
    header.push(f.topBorder());

    const titleLine = `${task.id}: ${task.title}`;
    header.push(f.row(th.fg("accent", th.bold(titleLine)), titleLine));

    const phaseBadge = ` ${PHASE_LABELS[task.phase].toUpperCase()} `;
    const metaLine = `[${phaseBadge.trim()}]  Created: ${task.created.slice(0, 10)}`;
    header.push(
      f.row(
        th.fg("muted", "[") +
          th.fg("success", phaseBadge.trim()) +
          th.fg("muted", "]") +
          th.fg("dim", `  Created: ${task.created.slice(0, 10)}`),
        metaLine,
      ),
    );

    // ── Scrollable body ──
    const body: string[] = [];

    // ── Description ──
    body.push(f.divider("Description"));
    for (const line of wrapText(task.content, f.inner)) {
      body.push(f.row(th.fg("text", line), line));
    }

    // ── Acceptance Criteria ──
    if (task.acceptanceCriteria.length > 0) {
      body.push(f.divider("Acceptance Criteria"));
      for (let i = 0; i < task.acceptanceCriteria.length; i++) {
        const c = task.acceptanceCriteria[i];
        const prefix = `${i + 1}. `;
        for (const line of wrapText(prefix + c, f.inner)) {
          body.push(f.row(th.fg("text", line), line));
        }
      }
    }

    // ── Plan ──
    if (task.plan) {
      body.push(f.divider("Plan"));

      const goalLine = `Goal: ${task.plan.goal}`;
      body.push(
        f.row(
          th.fg("muted", "Goal: ") + th.fg("text", task.plan.goal),
          goalLine,
        ),
      );
      body.push(f.emptyRow());

      for (let i = 0; i < task.plan.steps.length; i++) {
        const step = task.plan.steps[i];
        const prefix = `  ${i + 1}. `;
        for (const line of wrapText(prefix + step, f.inner)) {
          body.push(
            f.row(
              th.fg("dim", line.slice(0, prefix.length)) +
                th.fg("text", line.slice(prefix.length)),
              line,
            ),
          );
        }
      }

      if (task.plan.validation.length > 0) {
        body.push(f.emptyRow());
        body.push(f.row(th.fg("muted", "Validation:"), "Validation:"));
        for (const v of task.plan.validation) {
          const line = `  \u2022 ${v}`;
          body.push(f.row(th.fg("dim", "  \u2022 ") + th.fg("text", v), line));
        }
      }
    }

    // ── History ──
    if (task.history.length > 0) {
      body.push(f.divider("History"));
      for (const h of task.history) {
        const date = h.at.slice(0, 16).replace("T", " ");
        const reason = h.reason ? ` (${h.reason})` : "";
        const plain = `${date}  ${h.from} \u2192 ${h.to}${reason}`;
        const styled =
          th.fg("dim", date) +
          "  " +
          th.fg("muted", h.from) +
          " \u2192 " +
          th.fg("accent", h.to) +
          (h.reason ? th.fg("dim", ` (${h.reason})`) : "");
        body.push(f.row(styled, plain));
      }
    }

    // ── Fixed-height viewport ──
    const viewportHeight = 20;

    const scrollMax = Math.max(0, body.length - viewportHeight);
    this.detailScroll = Math.min(this.detailScroll, scrollMax);

    const scrolledBody = body.slice(
      this.detailScroll,
      this.detailScroll + viewportHeight,
    );

    while (scrolledBody.length < viewportHeight) {
      scrolledBody.push(f.row("", ""));
    }

    // ── Pinned footer with scroll info ──
    const scrollInfo =
      body.length > viewportHeight
        ? ` (${this.detailScroll + 1}-${Math.min(this.detailScroll + viewportHeight, body.length)}/${body.length})`
        : "";

    const footer = f.hintBar([
      { key: "jk", label: "scroll" + scrollInfo },
      { key: "q/Esc", label: "back" },
    ]);

    return [...header, ...scrolledBody, ...footer];
  }

  invalidate(): void {}
  dispose(): void {}
}
