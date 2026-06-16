/**
 * Task Orchestrator — Fuzzy picker TUI
 *
 * Filterable list overlay for selecting from a set of string options.
 * Supports typing to filter, vim nav (j/k), Enter to select, Esc to cancel.
 */

import type { Focusable, Theme } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import { BoxFrame } from "./tui-frame.js";

export interface PickerResult {
  readonly type: "select" | "cancel";
  readonly value?: string;
}

export class PickerComponent implements Focusable {
  focused = false;
  private selected = 0;
  private filter = "";
  private filtered: string[];

  constructor(
    private readonly items: readonly string[],
    private readonly title: string,
    private readonly theme: Theme,
    private readonly done: (result: PickerResult) => void,
  ) {
    this.filtered = [...items];
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) {
      this.done({ type: "cancel" });
      return;
    }

    if (matchesKey(data, "return")) {
      const item = this.filtered[this.selected];
      if (item) {
        this.done({ type: "select", value: item });
      }
      return;
    }

    if (matchesKey(data, "up") || (data === "k" && this.filter === "")) {
      this.selected = Math.max(0, this.selected - 1);
      return;
    }

    if (matchesKey(data, "down") || (data === "j" && this.filter === "")) {
      this.selected = Math.min(this.filtered.length - 1, this.selected + 1);
      return;
    }

    if (matchesKey(data, "backspace")) {
      if (this.filter.length > 0) {
        this.filter = this.filter.slice(0, -1);
        this.applyFilter();
      }
      return;
    }

    // Printable character — append to filter
    if (data.length === 1 && data >= " ") {
      this.filter += data;
      this.applyFilter();
    }
  }

  private applyFilter(): void {
    const lower = this.filter.toLowerCase();
    this.filtered = this.items.filter((item) =>
      item.toLowerCase().includes(lower),
    );
    this.selected = Math.min(this.selected, Math.max(0, this.filtered.length - 1));
  }

  render(width: number): string[] {
    const th = this.theme;
    const f = new BoxFrame(Math.min(width - 2, 70), th);
    const maxVisible = 15;
    const lines: string[] = [];

    lines.push(f.topBorder());

    const titlePlain = this.title;
    lines.push(f.row(th.fg("accent", th.bold(titlePlain)), titlePlain));

    // Filter input row
    const filterDisplay = this.filter || "";
    const promptPlain = `> ${filterDisplay}_`;
    const promptStyled =
      th.fg("muted", "> ") +
      th.fg("text", filterDisplay) +
      th.fg("dim", "_");
    lines.push(f.row(promptStyled, promptPlain));

    lines.push(f.divider());

    if (this.filtered.length === 0) {
      lines.push(f.row(th.fg("dim", "No matches"), "No matches"));
    } else {
      // Scroll window around selected item
      const start = Math.max(
        0,
        Math.min(
          this.selected - Math.floor(maxVisible / 2),
          this.filtered.length - maxVisible,
        ),
      );
      const end = Math.min(start + maxVisible, this.filtered.length);

      for (let i = start; i < end; i++) {
        const item = this.filtered[i];
        const isSelected = i === this.selected;
        const home = process.env.HOME || "";
        const display = home ? item.replace(home, "~") : item;
        const prefix = isSelected ? "\u25b6 " : "  ";
        const plain = `${prefix}${display}`;

        const truncated =
          plain.length > f.inner
            ? plain.slice(0, f.inner - 1) + "\u2026"
            : plain;
        const truncDisplay = truncated.slice(prefix.length);

        let styled: string;
        if (isSelected) {
          styled = th.fg("accent", th.bold(prefix)) + th.fg("text", truncDisplay);
        } else {
          styled = th.fg("dim", prefix) + th.fg("text", truncDisplay);
        }

        const padded = f.pad(styled, truncated);
        if (isSelected) {
          lines.push(
            th.fg("border", "\u2502") +
              " " +
              `\x1b[7m${padded}\x1b[27m` +
              " " +
              th.fg("border", "\u2502"),
          );
        } else {
          lines.push(f.row(styled, truncated));
        }
      }

      // Scroll indicator
      if (this.filtered.length > maxVisible) {
        const indicator = `${start + 1}-${end} of ${this.filtered.length}`;
        lines.push(
          f.row(th.fg("dim", `  ${indicator}`), `  ${indicator}`),
        );
      }
    }

    lines.push(f.emptyRow());
    lines.push(
      ...f.hintBar([
        { key: "type", label: "filter" },
        { key: "\u2191\u2193", label: "nav" },
        { key: "Enter", label: "select" },
        { key: "Esc", label: "cancel" },
      ]),
    );

    return lines;
  }

  invalidate(): void {}
  dispose(): void {}
}
