/**
 * Task Orchestrator — Context token visualization
 *
 * Interface (narrow): /context renders a token usage breakdown
 * Implementation (deep): estimates tokens across categories, renders bar chart
 */

import type { Focusable, Theme } from "@mariozechner/pi-tui";
import { matchesKey, visibleWidth } from "@mariozechner/pi-tui";

export interface TokenBreakdown {
	readonly systemPrompt: number;
	readonly tools: number;
	readonly conversationHistory: number;
	readonly freeSpace: number;
	readonly contextWindow: number;
}

/** Rough token estimation: ~4 chars per token for English text */
function estimateTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/** Estimate token breakdown from the current agent state */
export function estimateBreakdown(
	systemPromptLength: number,
	toolDefinitionsLength: number,
	messageHistoryLength: number,
	contextWindow: number,
): TokenBreakdown {
	const systemPrompt = estimateTokens("x".repeat(systemPromptLength));
	const tools = estimateTokens("x".repeat(toolDefinitionsLength));
	const conversationHistory = estimateTokens("x".repeat(messageHistoryLength));
	const used = systemPrompt + tools + conversationHistory;
	const freeSpace = Math.max(0, contextWindow - used);

	return { systemPrompt, tools, conversationHistory, freeSpace, contextWindow };
}

interface BarSegment {
	readonly label: string;
	readonly tokens: number;
	readonly color: string;
}

export class ContextVizComponent implements Focusable {
	focused = false;

	constructor(
		private breakdown: TokenBreakdown,
		private theme: Theme,
		private done: (result: undefined) => void,
	) {}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || data === "q") {
			this.done(undefined);
		}
	}

	render(width: number): string[] {
		const th = this.theme;
		const b = this.breakdown;
		const boxWidth = Math.min(width - 2, 80);
		const inner = boxWidth - 4;
		const lines: string[] = [];

		const used = b.systemPrompt + b.tools + b.conversationHistory;
		const usedPct = Math.round((used / b.contextWindow) * 100);
		const freePct = 100 - usedPct;

		// Box top
		lines.push(th.fg("border", "\u256d" + "\u2500".repeat(boxWidth - 2) + "\u256e"));

		const row = (content: string, plain: string): string =>
			th.fg("border", "\u2502") + " " + this.pad(content, plain, inner) + " " + th.fg("border", "\u2502");

		const emptyRow = (): string => row("", "");

		// Title
		lines.push(row(th.fg("accent", th.bold("Context Window Usage")), "Context Window Usage"));
		const summaryPlain = `${this.formatTokens(used)} / ${this.formatTokens(b.contextWindow)} tokens (${usedPct}% used)`;
		lines.push(row(
			th.fg("text", `${this.formatTokens(used)}`) + th.fg("dim", " / ") +
			th.fg("text", this.formatTokens(b.contextWindow)) + th.fg("dim", ` tokens (`) +
			(usedPct > 80 ? th.fg("error", `${usedPct}%`) : usedPct > 60 ? th.fg("warning", `${usedPct}%`) : th.fg("success", `${usedPct}%`)) +
			th.fg("dim", " used)"),
			summaryPlain,
		));

		lines.push(emptyRow());

		// Bar chart
		const barWidth = inner - 2;
		const segments: BarSegment[] = [
			{ label: "System", tokens: b.systemPrompt, color: "accent" },
			{ label: "Tools", tokens: b.tools, color: "warning" },
			{ label: "History", tokens: b.conversationHistory, color: "text" },
			{ label: "Free", tokens: b.freeSpace, color: "success" },
		];

		let bar = " ";
		for (const seg of segments) {
			const segWidth = Math.max(0, Math.round((seg.tokens / b.contextWindow) * barWidth));
			if (segWidth > 0) {
				bar += th.fg(seg.color, "\u2588".repeat(segWidth));
			}
		}
		lines.push(row(bar, " " + "x".repeat(barWidth)));

		lines.push(emptyRow());

		// Legend with details
		const dividerPlain = "\u2500".repeat(inner);
		lines.push(row(th.fg("border", dividerPlain), dividerPlain));

		for (const seg of segments) {
			const pct = Math.round((seg.tokens / b.contextWindow) * 100);
			const tokStr = this.formatTokens(seg.tokens);
			const plain = `  \u2588 ${seg.label}: ${tokStr} (${pct}%)`;
			const styled = `  ${th.fg(seg.color, "\u2588")} ${th.fg("text", seg.label)}: ${th.fg("text", tokStr)} ${th.fg("dim", `(${pct}%)`)}`;
			lines.push(row(styled, plain));
		}

		lines.push(emptyRow());

		// Warning if high usage
		if (usedPct > 80) {
			const warnPlain = "  ! Context is > 80% full. Consider /compact or starting a new session.";
			lines.push(row(th.fg("error", warnPlain), warnPlain));
			lines.push(emptyRow());
		}

		// Box bottom
		lines.push(th.fg("border", "\u2570" + "\u2500".repeat(boxWidth - 2) + "\u256f"));
		lines.push("");
		lines.push(th.fg("muted", " q/Esc") + th.fg("dim", " close"));

		return lines;
	}

	private formatTokens(n: number): string {
		if (n < 1000) return `${n}`;
		if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
		if (n < 1000000) return `${Math.round(n / 1000)}k`;
		return `${(n / 1000000).toFixed(1)}M`;
	}

	private pad(styled: string, plain: string, targetWidth: number): string {
		const vis = visibleWidth(plain);
		return styled + " ".repeat(Math.max(0, targetWidth - vis));
	}

	invalidate(): void {}
	dispose(): void {}
}
