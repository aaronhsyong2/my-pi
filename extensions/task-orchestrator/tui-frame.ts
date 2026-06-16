/**
 * Task Orchestrator — Shared TUI box-drawing primitives
 *
 * BoxFrame encapsulates single-column bordered box rendering:
 * row, emptyRow, divider, borders, padStyled, and hintBar.
 */

import type { Theme } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";

export interface HintDef {
  readonly key: string;
  readonly label: string;
}

export class BoxFrame {
  readonly inner: number;

  constructor(
    readonly boxWidth: number,
    private readonly th: Theme,
  ) {
    this.inner = boxWidth - 4;
  }

  /** Pad styled text to targetWidth using plain text for width calculation. */
  pad(styled: string, plain: string, targetWidth?: number): string {
    const w = targetWidth ?? this.inner;
    const vis = visibleWidth(plain);
    return styled + " ".repeat(Math.max(0, w - vis));
  }

  /** Bordered row: │ content │ */
  row(content: string, plain: string): string {
    return (
      this.th.fg("border", "\u2502") +
      " " +
      this.pad(content, plain) +
      " " +
      this.th.fg("border", "\u2502")
    );
  }

  /** Empty bordered row. */
  emptyRow(): string {
    return this.row("", "");
  }

  /** Top border: ╭───╮ */
  topBorder(): string {
    return this.th.fg(
      "border",
      "\u256d" + "\u2500".repeat(this.boxWidth - 2) + "\u256e",
    );
  }

  /** Bottom border: ╰───╯ */
  bottomBorder(): string {
    return this.th.fg(
      "border",
      "\u2570" + "\u2500".repeat(this.boxWidth - 2) + "\u256f",
    );
  }

  /** Horizontal divider, optionally with a label: ├── Label ──┤ */
  divider(label?: string): string {
    if (!label) {
      return this.th.fg(
        "border",
        "\u251c" + "\u2500".repeat(this.boxWidth - 2) + "\u2524",
      );
    }
    const labelPlain = ` ${label} `;
    const remaining = this.boxWidth - 2 - labelPlain.length;
    const left = 2;
    const right = Math.max(0, remaining - left);
    return (
      this.th.fg("border", "\u251c" + "\u2500".repeat(left)) +
      ` ${this.th.fg("accent", this.th.bold(label))} ` +
      this.th.fg("border", "\u2500".repeat(right) + "\u2524")
    );
  }

  /** Bordered hint bar: ├───┤ / │ key label  key label │ / ╰───╯ */
  hintBar(hints: readonly HintDef[]): string[] {
    const lines: string[] = [];
    lines.push(this.divider());

    let styled = "";
    let plain = "";
    for (let i = 0; i < hints.length; i++) {
      const sep = i > 0 ? "  " : "";
      styled +=
        sep +
        this.th.fg("muted", hints[i].key) +
        " " +
        this.th.fg("dim", hints[i].label);
      plain += sep + hints[i].key + " " + hints[i].label;
    }

    lines.push(this.row(styled, plain));
    lines.push(this.bottomBorder());
    return lines;
  }

  /** Multi-column box line: left + (fill*colWidth + sep)*count + right */
  multiColLine(
    left: string,
    fill: string,
    colWidth: number,
    count: number,
    sep: string,
    right: string,
  ): string {
    const segments: string[] = [];
    for (let i = 0; i < count; i++) {
      segments.push(fill.repeat(colWidth));
    }
    return left + segments.join(sep) + right;
  }
}
