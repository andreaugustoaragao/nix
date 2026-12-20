/**
 * Pi extension: `/context` token & context-window breakdown inspector.
 *
 * Visualizes where tokens go across the system prompt (base, AGENTS.md,
 * skills), active tool schemas, user turns, assistant responses, and tool
 * results — highlighting the heaviest schemas and tool outputs.
 */

import type { ExtensionAPI, ExtensionContext, Theme, ToolInfo } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";

export interface ContextSlice {
	label: string;
	tokens: number;
	detail?: string;
}

export interface ContextBreakdown {
	modelLabel: string;
	reportedTokens?: number;
	contextWindow?: number;
	estimatedTotal: number;
	categories: ContextSlice[];
	systemSections: ContextSlice[];
	topTools: Array<{ name: string; tokens: number }>;
	topToolResults: Array<{ name: string; count: number; tokens: number }>;
	activeToolCount: number;
	totalToolCount: number;
}

/** Fast deterministic token estimator (~3.8 chars/token for mixed code + prose). */
export function estimateTokens(text: string): number {
	if (!text) return 0;
	return Math.max(1, Math.ceil(text.length / 3.8));
}

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
	return String(Math.round(n));
}

function extractXmlTagSpan(text: string, tag: string): number {
	const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "g");
	let chars = 0;
	for (const match of text.matchAll(re)) chars += match[0].length;
	return chars;
}

function contentChars(content: unknown): { textChars: number; toolCallChars: number; imageCount: number } {
	if (typeof content === "string") return { textChars: content.length, toolCallChars: 0, imageCount: 0 };
	if (!Array.isArray(content)) return { textChars: 0, toolCallChars: 0, imageCount: 0 };
	let textChars = 0;
	let toolCallChars = 0;
	let imageCount = 0;
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const block = item as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") {
			textChars += block.text.length;
		} else if (block.type === "toolCall") {
			toolCallChars += JSON.stringify(block.arguments ?? {}).length + String(block.name ?? "").length + 24;
		} else if (block.type === "image") {
			imageCount++;
		}
	}
	return { textChars, toolCallChars, imageCount };
}

export function analyzeContext(input: {
	modelLabel: string;
	systemPrompt: string;
	activeToolNames: readonly string[];
	allTools: readonly ToolInfo[];
	branchEntries: readonly unknown[];
	reportedTokens?: number;
	contextWindow?: number;
}): ContextBreakdown {
	const sys = input.systemPrompt ?? "";
	const projectChars = extractXmlTagSpan(sys, "project_context");
	const skillsChars = extractXmlTagSpan(sys, "skills");
	const docsChars = extractXmlTagSpan(sys, "docs");
	const rulesChars = extractXmlTagSpan(sys, "rules");
	const toolsSummaryChars = extractXmlTagSpan(sys, "tools");
	const accounted = projectChars + skillsChars + docsChars + rulesChars + toolsSummaryChars;
	const baseChars = Math.max(0, sys.length - accounted);

	const systemSections: ContextSlice[] = [
		{ label: "AGENTS.md / project_context", tokens: estimateTokens("x".repeat(projectChars)) },
		{ label: "Skills metadata", tokens: estimateTokens("x".repeat(skillsChars)) },
		{ label: "Rules & harness prompt", tokens: estimateTokens("x".repeat(baseChars + rulesChars + toolsSummaryChars)) },
		{ label: "Docs references", tokens: estimateTokens("x".repeat(docsChars)) },
	].filter((s) => s.tokens > 0);
	const systemTokens = estimateTokens(sys);

	const activeSet = new Set(input.activeToolNames);
	const toolSizes: Array<{ name: string; tokens: number }> = [];
	let schemaTokens = 0;
	for (const tool of input.allTools) {
		if (!activeSet.has(tool.name)) continue;
		const serialized = JSON.stringify({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		});
		const tok = estimateTokens(serialized);
		schemaTokens += tok;
		toolSizes.push({ name: tool.name, tokens: tok });
	}
	toolSizes.sort((a, b) => b.tokens - a.tokens);

	let userTokens = 0;
	let userCount = 0;
	let assistantTokens = 0;
	let assistantCount = 0;
	let toolResultTokens = 0;
	let toolResultCount = 0;
	let imageTokens = 0;
	let imageCount = 0;
	const byToolResult = new Map<string, { count: number; tokens: number }>();

	// Find latest compaction boundary so we only count live context messages.
	let startIdx = 0;
	for (let i = input.branchEntries.length - 1; i >= 0; i--) {
		const entry = input.branchEntries[i] as { type?: string };
		if (entry.type === "compaction") {
			startIdx = i;
			break;
		}
	}

	for (let i = startIdx; i < input.branchEntries.length; i++) {
		const entry = input.branchEntries[i] as {
			type?: string;
			summary?: string;
			message?: { role?: string; content?: unknown; toolName?: string };
		};
		if (entry.type === "compaction" && typeof entry.summary === "string") {
			assistantTokens += estimateTokens(entry.summary);
			continue;
		}
		if (entry.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		const measured = contentChars(entry.message.content);
		if (measured.imageCount > 0) {
			imageCount += measured.imageCount;
			imageTokens += measured.imageCount * 1_600;
		}
		if (role === "user") {
			userCount++;
			userTokens += estimateTokens("x".repeat(measured.textChars));
		} else if (role === "assistant") {
			assistantCount++;
			assistantTokens += estimateTokens("x".repeat(measured.textChars + measured.toolCallChars));
		} else if (role === "toolResult") {
			toolResultCount++;
			const tok = estimateTokens("x".repeat(measured.textChars));
			toolResultTokens += tok;
			const name = entry.message.toolName || "unknown";
			const prev = byToolResult.get(name) ?? { count: 0, tokens: 0 };
			prev.count++;
			prev.tokens += tok;
			byToolResult.set(name, prev);
		}
	}

	const topToolResults = [...byToolResult.entries()]
		.map(([name, v]) => ({ name, count: v.count, tokens: v.tokens }))
		.sort((a, b) => b.tokens - a.tokens);

	const categories: ContextSlice[] = [
		{ label: "System prompt", tokens: systemTokens, detail: `${systemSections.length} sections` },
		{
			label: "Tool schemas",
			tokens: schemaTokens,
			detail: `${input.activeToolNames.length} active / ${input.allTools.length} total`,
		},
		{ label: "Tool results", tokens: toolResultTokens, detail: `${toolResultCount} calls` },
		{ label: "Assistant turns", tokens: assistantTokens, detail: `${assistantCount} msgs` },
		{ label: "User turns", tokens: userTokens, detail: `${userCount} msgs` },
		...(imageTokens > 0 ? [{ label: "Images (est.)", tokens: imageTokens, detail: `${imageCount} attached` }] : []),
	];

	const estimatedTotal = categories.reduce((sum, c) => sum + c.tokens, 0);

	return {
		modelLabel: input.modelLabel,
		reportedTokens: input.reportedTokens,
		contextWindow: input.contextWindow,
		estimatedTotal,
		categories,
		systemSections,
		topTools: toolSizes.slice(0, 8),
		topToolResults: topToolResults.slice(0, 8),
		activeToolCount: input.activeToolNames.length,
		totalToolCount: input.allTools.length,
	};
}

function miniBar(ratio: number, barW: number, theme: Theme): string {
	const clamped = Math.max(0, Math.min(1, ratio));
	const filled = Math.round(clamped * barW);
	const tone = clamped >= 0.8 ? "error" : clamped >= 0.5 ? "warning" : "accent";
	return theme.fg(tone, "█".repeat(filled)) + theme.fg("dim", "░".repeat(Math.max(0, barW - filled)));
}

export class ContextViewOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly data: ContextBreakdown;
	private readonly done: () => void;
	private scrollOffset = 0;
	private lastMaxScroll = 0;

	constructor(tui: TUI, theme: Theme, data: ContextBreakdown, done: () => void) {
		this.tui = tui;
		this.theme = theme;
		this.data = data;
		this.done = done;
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "ctrl+c") ||
			matchesKey(data, "enter") ||
			data === "\r" ||
			data === "\n" ||
			data === "q"
		) {
			this.done();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.scrollOffset = Math.min(this.lastMaxScroll, this.scrollOffset + 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown") || data === " ") {
			this.scrollOffset = Math.min(this.lastMaxScroll, this.scrollOffset + 10);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 10);
			this.tui.requestRender();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.theme;
		const panelW = Math.max(46, width);
		const innerW = panelW - 4;
		const d = this.data;

		const border = (s: string) => theme.fg("accent", s);
		const padRow = (content: string) => {
			const trimmed = truncateToWidth(content, innerW, "…");
			const pad = Math.max(0, innerW - visibleWidth(trimmed));
			return `${border("│")} ${trimmed}${" ".repeat(pad)} ${border("│")}`;
		};
		const rule = (left: string, right: string, title?: string) => {
			const span = innerW + 2;
			if (!title) return border(`${left}${"─".repeat(span)}${right}`);
			const clean = truncateToWidth(title, Math.max(1, span - 4), "…");
			const tail = Math.max(0, span - visibleWidth(clean) - 3);
			return `${border(`${left}─ `)}${clean}${border(` ${"─".repeat(tail)}${right}`)}`;
		};

		const total = Math.max(1, d.reportedTokens ?? d.estimatedTotal);
		const windowSize = d.contextWindow ?? 0;
		const pct = windowSize > 0 ? Math.min(100, (total / windowSize) * 100) : 0;

		const body: string[] = [];
		const usageSummary = windowSize > 0
			? `${formatTokens(total)} / ${formatTokens(windowSize)} (${pct.toFixed(1)}%)`
			: `${formatTokens(d.estimatedTotal)} est. tokens`;
		body.push(`${theme.bold(d.modelLabel)}  ${theme.fg("muted", usageSummary)}`);
		if (windowSize > 0) {
			body.push(miniBar(total / windowSize, Math.min(48, innerW), theme));
		}
		body.push("");
		body.push(theme.bold(theme.fg("toolTitle", "Breakdown (estimated)")));

		const denom = Math.max(1, d.estimatedTotal);
		for (const cat of d.categories) {
			const share = (cat.tokens / denom) * 100;
			const bar = miniBar(cat.tokens / denom, 14, theme);
			const label = cat.label.padEnd(18);
			const tok = formatTokens(cat.tokens).padStart(7);
			const pctStr = `${share.toFixed(0)}%`.padStart(4);
			const detail = cat.detail ? theme.fg("muted", `  ${cat.detail}`) : "";
			body.push(`${label} ${bar} ${tok} ${theme.fg("muted", pctStr)}${detail}`);
		}

		if (d.systemSections.length > 0) {
			body.push("");
			body.push(theme.bold(theme.fg("toolTitle", "System Prompt Sections")));
			for (const sec of d.systemSections) {
				body.push(`  ${sec.label.padEnd(30)} ${formatTokens(sec.tokens).padStart(7)} tok`);
			}
		}

		if (d.topToolResults.length > 0) {
			body.push("");
			body.push(theme.bold(theme.fg("toolTitle", "Heaviest Tool Results (live branch)")));
			for (const tr of d.topToolResults) {
				body.push(
					`  ${tr.name.padEnd(24)} ${formatTokens(tr.tokens).padStart(7)} tok  ${theme.fg("muted", `(${tr.count} calls)`)}`,
				);
			}
		}

		if (d.topTools.length > 0) {
			body.push("");
			body.push(theme.bold(theme.fg("toolTitle", `Largest Active Tool Schemas (${d.activeToolCount}/${d.totalToolCount})`)));
			for (const t of d.topTools) {
				body.push(`  ${t.name.padEnd(24)} ${formatTokens(t.tokens).padStart(7)} tok`);
			}
		}

		const maxBodyRows = 22;
		this.lastMaxScroll = Math.max(0, body.length - maxBodyRows);
		this.scrollOffset = Math.min(this.scrollOffset, this.lastMaxScroll);
		const visible = body.slice(this.scrollOffset, this.scrollOffset + maxBodyRows);

		const lines = [rule("╭", "╮", theme.bold(theme.fg("toolTitle", "Context Breakdown")))];
		for (const row of visible) lines.push(padRow(row));
		const scrollHint = this.lastMaxScroll > 0 ? " · ↑↓/PgUp/PgDn scroll" : "";
		lines.push(rule("╰", "╯", theme.fg("muted", `Esc/Enter/q close${scrollHint}`)));
		return lines;
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("context", {
		description: "Inspect context window breakdown (system prompt, AGENTS.md, tool schemas, turns)",
		handler: async (_args: string, ctx: ExtensionContext) => {
			const usage = ctx.getContextUsage();
			const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no active model";
			const breakdown = analyzeContext({
				modelLabel,
				systemPrompt: ctx.getSystemPrompt(),
				activeToolNames: pi.getActiveTools(),
				allTools: pi.getAllTools(),
				branchEntries: ctx.sessionManager.getBranch(),
				reportedTokens: usage?.tokens ?? undefined,
				contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow,
			});

			if (!ctx.hasUI || ctx.mode !== "tui") {
				const summary = breakdown.categories
					.map((c) => `${c.label}: ${formatTokens(c.tokens)}`)
					.join(" | ");
				ctx.ui.notify(`${modelLabel} — ${summary}`, "info");
				return;
			}

			await ctx.ui.custom<void>(
				(tui, theme, _kb, done) => new ContextViewOverlay(tui, theme, breakdown, done),
				{
					overlay: true,
					overlayOptions: {
						width: "80%",
						maxHeight: "86%",
						anchor: "center",
					},
				},
			);
		},
	});
}
