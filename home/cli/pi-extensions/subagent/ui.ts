/**
 * TUI visualization components for Pi Subagents:
 * - Live `aboveEditor` dock widget (1 compact row per active run)
 * - Interactive floating inspector overlay (`Alt+A` / `/subagents`)
 * - Terse inline transcript receipt (`Ctrl+O` expands full timeline + Markdown)
 * - Animated `/subagents demo` preview generator
 */

import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
	Container,
	Markdown,
	Spacer,
	Text,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
	cleanSingleLine,
	emptyUsage,
	formatDuration,
	formatUsage,
	isTerminalStatus,
	type LiveSubagentRun,
	type RunStatus,
	type SubagentDetails,
	type SubagentRunSummary,
} from "./types.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function statusGlyph(status: RunStatus, frameIndex = 0): { glyph: string; color: ThemeColor } {
	switch (status) {
		case "queued":
			return { glyph: "○", color: "muted" };
		case "running":
			return { glyph: SPINNER_FRAMES[frameIndex % SPINNER_FRAMES.length]!, color: "accent" };
		case "done":
			return { glyph: "✓", color: "success" };
		case "failed":
			return { glyph: "✗", color: "error" };
		case "aborted":
			return { glyph: "⊘", color: "warning" };
		case "timeout":
			return { glyph: "⏱", color: "warning" };
	}
}

export function displayRunName(run: Pick<LiveSubagentRun, "agent" | "label" | "background">): string {
	const base = run.label ? `${run.agent}:${run.label}` : run.agent;
	return run.background ? `${base}[bg]` : base;
}

function padRight(text: string, width: number): string {
	const vis = visibleWidth(text);
	if (vis >= width) return truncateToWidth(text, width, "…");
	return text + " ".repeat(width - vis);
}

/**
 * Compact 1-line-per-run `aboveEditor` dock widget shown while ≥1 Subagent Run is active.
 */
export function createDockWidget(
	tui: TUI,
	theme: Theme,
	getActiveRuns: () => readonly LiveSubagentRun[],
	onInspect: (runId?: number) => void,
	nowFn: () => number = () => Date.now(),
): Component {
	let rowHits: { y: number; runId?: number }[] = [];

	return {
		invalidate() {},
		render(width: number): string[] {
			rowHits = [];
			const runs = getActiveRuns();
			if (runs.length === 0) return [];

			const now = nowFn();
			const frame = Math.floor(now / 100) % SPINNER_FRAMES.length;
			const paint = (s: string, color: ThemeColor, bold = false) => theme.style(s, { fg: color, bold });
			const edge = (s: string) => theme.fg("borderMuted", s);

			if (width < 28) {
				const activeCount = runs.filter((r) => r.status === "running").length;
				const short = `${SPINNER_FRAMES[frame]} ${runs.length} subagent${runs.length === 1 ? "" : "s"} (${activeCount} active)`;
				rowHits.push({ y: 0, runId: undefined });
				return [truncateToWidth(paint(short, "accent"), width, "…")];
			}

			const inner = width - 4;
			const row = (content: string, highlight = false) =>
				edge("│") +
				theme.bg(highlight ? "selectedBg" : "toolPendingBg", " " + padRight(truncateToWidth(content, inner, "…"), inner) + " ") +
				edge("│");

			const runningCount = runs.filter((r) => r.status === "running").length;
			const queuedCount = runs.filter((r) => r.status === "queued").length;
			const isDemo = runs.some((r) => r.demo);
			const countText =
				queuedCount > 0 ? `${runningCount} active, ${queuedCount} queued` : `${runningCount || runs.length} active`;
			const leftTitle =
				paint("Subagents ", "toolTitle", true) +
				paint(`(${countText}${isDemo ? " · demo" : ""})`, "muted");
			const rightHint = width >= 48 ? paint("Alt+A inspect", "muted") : "";
			const headerGap = Math.max(1, inner - visibleWidth(leftTitle) - visibleWidth(rightHint));
			const headerLine = rightHint ? leftTitle + " ".repeat(headerGap) + rightHint : leftTitle;

			const maxRows = Math.min(6, Math.max(2, Math.floor((tui.terminal.rows || 24) / 4)));
			const visibleRuns = runs.slice(0, maxRows);
			const overflow = runs.length - visibleRuns.length;

			const out: string[] = [];
			out.push(edge("╭" + "─".repeat(width - 2) + "╮"));
			rowHits.push({ y: out.length, runId: undefined });
			out.push(row(headerLine));

			for (const run of visibleRuns) {
				const { glyph, color } = statusGlyph(run.status, frame);
				const elapsed = formatDuration((run.endedAt ?? now) - run.startedAt);
				const name = cleanSingleLine(displayRunName(run));
				const taskSnippet = cleanSingleLine(run.task);
				const actionSnippet = cleanSingleLine(run.currentAction || run.phase);

				const metricsParts: string[] = [elapsed];
				if (run.usage.turns > 0) metricsParts.push(`${run.usage.turns}t`);
				if (run.toolCount > 0) metricsParts.push(`${run.toolCount} tools`);
				const rightMeta = paint(metricsParts.join(" · "), "muted");
				const rightWidth = visibleWidth(rightMeta);

				const prefix =
					paint(glyph, color, true) +
					" " +
					paint(`#${run.id}`, "dim") +
					" " +
					paint(name, "accent", true);
				const prefixWidth = visibleWidth(prefix);

				const middleBudget = Math.max(8, inner - prefixWidth - rightWidth - 4);
				const sep = paint(" · ", "dim");

				let middle = "";
				if (middleBudget >= 34) {
					const taskBudget = Math.min(26, Math.floor(middleBudget * 0.38));
					const actionBudget = Math.max(10, middleBudget - taskBudget - 3);
					const shortTask = truncateToWidth(taskSnippet, taskBudget, "…");
					const shortAction = truncateToWidth(actionSnippet, actionBudget, "…");
					middle = sep + paint(shortTask, "muted") + sep + paint(shortAction, run.phase === "retrying" ? "warning" : "text");
				} else {
					const shortAction = truncateToWidth(actionSnippet || taskSnippet, middleBudget, "…");
					middle = sep + paint(shortAction, run.phase === "retrying" ? "warning" : "text");
				}

				const left = truncateToWidth(prefix + middle, Math.max(1, inner - rightWidth - 1), "…");
				const pad = Math.max(1, inner - visibleWidth(left) - rightWidth);
				rowHits.push({ y: out.length, runId: run.id });
				out.push(row(left + " ".repeat(pad) + rightMeta));
			}

			if (overflow > 0) {
				rowHits.push({ y: out.length, runId: undefined });
				out.push(row(paint(`+${overflow} more active · press Alt+A to inspect all`, "muted")));
			}

			out.push(edge("╰" + "─".repeat(width - 2) + "╯"));
			return out;
		},
		handleMouse(event: TuiMouseEvent) {
			if (event.type === "click" && event.button === "left") {
				const hit = rowHits.find((h) => h.y === event.y);
				if (hit) {
					onInspect(hit.runId);
					return { handled: true };
				}
			}
			return undefined;
		},
	};
}

export type InspectorTab = "timeline" | "output" | "stderr";

export interface InspectorOverlayOptions {
	tui: TUI;
	theme: Theme;
	getRuns: () => readonly LiveSubagentRun[];
	subscribe: (listener: () => void) => () => void;
	onCancelRun: (runId: number) => boolean;
	done: () => void;
	onDispose?: () => void;
	initialRunId?: number;
	nowFn?: () => number;
}

/**
 * Interactive floating modal overlay for inspecting active and historical Subagent Runs,
 * viewing live streaming tool timelines / output / stderr, and cancelling individual runs.
 */
export class SubagentInspectorOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly getRuns: () => readonly LiveSubagentRun[];
	private readonly onCancelRun: (runId: number) => boolean;
	private readonly done: () => void;
	private readonly onDispose?: () => void;
	private readonly nowFn: () => number;
	private readonly unsubscribe: () => void;

	private selectedRunId: number | undefined;
	private activeTab: InspectorTab = "timeline";
	private scrollOffset = 0;
	private maxScroll = 0;
	private lastDetailHeight = 10;
	private tickTimer: ReturnType<typeof setInterval> | undefined;
	private closed = false;
	private statusFlash: string | undefined;

	constructor(options: InspectorOverlayOptions) {
		this.tui = options.tui;
		this.theme = options.theme;
		this.getRuns = options.getRuns;
		this.onCancelRun = options.onCancelRun;
		this.done = options.done;
		this.onDispose = options.onDispose;
		this.nowFn = options.nowFn ?? (() => Date.now());
		this.selectedRunId = options.initialRunId;

		this.unsubscribe = options.subscribe(() => {
			this.syncTick();
			this.tui.requestRender();
		});
		this.syncTick();
	}

	private orderedRuns(): LiveSubagentRun[] {
		const runs = [...this.getRuns()];
		// Active (running/queued) first by ID ascending, then settled runs newest-first.
		const active = runs.filter((r) => !isTerminalStatus(r.status)).sort((a, b) => a.id - b.id);
		const settled = runs.filter((r) => isTerminalStatus(r.status)).sort((a, b) => b.id - a.id);
		return [...active, ...settled];
	}

	private resolveSelected(runs: readonly LiveSubagentRun[]): LiveSubagentRun | undefined {
		if (runs.length === 0) return undefined;
		if (this.selectedRunId !== undefined) {
			const match = runs.find((r) => r.id === this.selectedRunId);
			if (match) return match;
		}
		this.selectedRunId = runs[0]!.id;
		return runs[0];
	}

	private syncTick(): void {
		const hasActive = this.getRuns().some((r) => !isTerminalStatus(r.status));
		if (hasActive && !this.tickTimer && !this.closed) {
			this.tickTimer = setInterval(() => this.tui.requestRender(), 120);
			this.tickTimer.unref();
		} else if (!hasActive && this.tickTimer) {
			clearInterval(this.tickTimer);
			this.tickTimer = undefined;
		}
	}

	private close(): void {
		if (this.closed) return;
		this.dispose();
		this.done();
	}

	dispose(): void {
		if (this.closed) return;
		this.closed = true;
		if (this.tickTimer) {
			clearInterval(this.tickTimer);
			this.tickTimer = undefined;
		}
		this.unsubscribe();
		this.onDispose?.();
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (this.closed) return;
		if (isKeyRelease(data)) return;

		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "ctrl+c") ||
			matchesKey(data, "alt+a") ||
			data === "q" ||
			data === "Q"
		) {
			this.close();
			return;
		}

		const runs = this.orderedRuns();
		const selected = this.resolveSelected(runs);

		if (matchesKey(data, "up") || data === "[") {
			if (runs.length > 0 && selected) {
				const idx = runs.findIndex((r) => r.id === selected.id);
				const prev = runs[(idx - 1 + runs.length) % runs.length]!;
				this.selectedRunId = prev.id;
				this.scrollOffset = 0;
				this.statusFlash = undefined;
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, "down") || data === "]") {
			if (runs.length > 0 && selected) {
				const idx = runs.findIndex((r) => r.id === selected.id);
				const next = runs[(idx + 1) % runs.length]!;
				this.selectedRunId = next.id;
				this.scrollOffset = 0;
				this.statusFlash = undefined;
				this.tui.requestRender();
			}
			return;
		}

		if (matchesKey(data, "tab")) {
			const tabs: InspectorTab[] = ["timeline", "output", "stderr"];
			this.activeTab = tabs[(tabs.indexOf(this.activeTab) + 1) % tabs.length]!;
			this.scrollOffset = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "1") {
			this.activeTab = "timeline";
			this.scrollOffset = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "2") {
			this.activeTab = "output";
			this.scrollOffset = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "3") {
			this.activeTab = "stderr";
			this.scrollOffset = 0;
			this.tui.requestRender();
			return;
		}

		if (data === "j" || matchesKey(data, "ctrl+n")) {
			this.scrollOffset = Math.min(this.maxScroll, this.scrollOffset + 1);
			this.tui.requestRender();
			return;
		}
		if (data === "k" || matchesKey(data, "ctrl+p")) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
			this.scrollOffset = Math.min(this.maxScroll, this.scrollOffset + Math.max(3, this.lastDetailHeight - 2));
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
			this.scrollOffset = Math.max(0, this.scrollOffset - Math.max(3, this.lastDetailHeight - 2));
			this.tui.requestRender();
			return;
		}
		if (data === "g") {
			this.scrollOffset = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "G") {
			this.scrollOffset = this.maxScroll;
			this.tui.requestRender();
			return;
		}

		if (data === "x" || data === "X") {
			if (selected && !isTerminalStatus(selected.status)) {
				const ok = this.onCancelRun(selected.id);
				this.statusFlash = ok ? `Cancelling #${selected.id}…` : `Run #${selected.id} cannot be cancelled`;
				this.tui.requestRender();
			} else if (selected) {
				this.statusFlash = `Run #${selected.id} is already ${selected.status}`;
				this.tui.requestRender();
			}
			return;
		}
	}

	handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
		if (event.type === "wheel" && this.maxScroll > 0) {
			const next = Math.max(0, Math.min(this.maxScroll, this.scrollOffset + (event.wheelDelta ?? 0)));
			if (next !== this.scrollOffset) {
				this.scrollOffset = next;
				this.tui.requestRender();
				return { handled: true };
			}
		}
		return undefined;
	}

	private buildDetailLines(run: LiveSubagentRun, innerWidth: number, frame: number, now: number): string[] {
		const paint = (s: string, color: ThemeColor, bold = false) => this.theme.style(s, { fg: color, bold });
		const lines: string[] = [];

		if (this.activeTab === "timeline") {
			if (run.timeline.length === 0) {
				lines.push(
					paint(
						isTerminalStatus(run.status) ? "(no tool calls recorded)" : `Waiting… (${run.currentAction})`,
						"muted",
					),
				);
			} else {
				for (const item of run.timeline) {
					const icon =
						item.status === "running"
							? paint(SPINNER_FRAMES[frame]!, "accent", true)
							: item.status === "error"
								? paint("✗", "error", true)
								: paint("✓", "success");
					const dur =
						item.durationMs !== undefined
							? formatDuration(item.durationMs)
							: formatDuration(now - item.startedAt);
					const header = `${icon} ${paint(item.summary, item.status === "error" ? "error" : "text")} ${paint(`(${dur})`, "dim")}`;
					lines.push(...wrapTextWithAnsi(header, innerWidth));
					if (item.outputPreview) {
						const preview = cleanSingleLine(item.outputPreview).slice(0, 140);
						if (preview) {
							lines.push(...wrapTextWithAnsi(paint(`    ${preview}`, "muted"), innerWidth));
						}
					}
				}
			}

			if (!isTerminalStatus(run.status)) {
				lines.push("");
				lines.push(paint(`▸ Live phase: ${run.currentAction}`, run.phase === "retrying" ? "warning" : "accent", true));
				if (run.liveThinking.trim()) {
					const snippet = run.liveThinking.trim().slice(-320);
					lines.push(paint("  Thinking preview:", "muted"));
					for (const rawLine of snippet.split("\n").slice(-6)) {
						lines.push(...wrapTextWithAnsi(paint(`  ${rawLine}`, "thinkingText"), innerWidth));
					}
				}
				if (run.liveText.trim()) {
					const snippet = run.liveText.trim().slice(-400);
					lines.push(paint("  Response preview:", "muted"));
					for (const rawLine of snippet.split("\n").slice(-8)) {
						lines.push(...wrapTextWithAnsi(paint(`  ${rawLine}`, "toolOutput"), innerWidth));
					}
				}
			} else if (run.errorMessage) {
				lines.push("");
				lines.push(...wrapTextWithAnsi(paint(`Error: ${run.errorMessage}`, "error", true), innerWidth));
			}
		} else if (this.activeTab === "output") {
			const content = run.finalText.trim() || run.liveText.trim();
			if (!content) {
				lines.push(
					paint(
						run.liveThinking.trim()
							? "(still thinking — no final response text yet)"
							: "(no response text yet)",
						"muted",
					),
				);
				if (run.liveThinking.trim()) {
					lines.push("");
					for (const rawLine of run.liveThinking.trim().split("\n").slice(-20)) {
						lines.push(...wrapTextWithAnsi(paint(rawLine, "thinkingText"), innerWidth));
					}
				}
			} else {
				for (const rawLine of content.split("\n")) {
					if (rawLine === "") {
						lines.push("");
					} else {
						lines.push(...wrapTextWithAnsi(this.theme.fg("text", rawLine), innerWidth));
					}
				}
			}
		} else {
			const errText = run.stderr.trim();
			if (!errText) {
				lines.push(paint("(no stderr output)", "muted"));
			} else {
				for (const rawLine of errText.split("\n")) {
					lines.push(...wrapTextWithAnsi(paint(rawLine, "warning"), innerWidth));
				}
			}
		}

		return lines;
	}

	render(width: number): string[] {
		const now = this.nowFn();
		const frame = Math.floor(now / 120) % SPINNER_FRAMES.length;
		const safeWidth = Math.max(36, width);
		const inner = safeWidth - 4;
		const edge = (s: string) => this.theme.fg("borderAccent", s);
		const rule = (s: string) => this.theme.fg("borderMuted", s);
		const paint = (s: string, color: ThemeColor, bold = false) => this.theme.style(s, { fg: color, bold });
		const row = (content: string, selectedBg = false) =>
			edge("│") +
			this.theme.bg(selectedBg ? "selectedBg" : "customMessageBg", " " + padRight(truncateToWidth(content, inner, "…"), inner) + " ") +
			edge("│");

		const runs = this.orderedRuns();
		const selected = this.resolveSelected(runs);
		const activeCount = runs.filter((r) => !isTerminalStatus(r.status)).length;

		const totalRows = Math.max(16, Math.min(34, (this.tui.terminal.rows || 28) - 4));
		const out: string[] = [];

		// Top border & title bar
		out.push(edge("╭" + "─".repeat(safeWidth - 2) + "╮"));
		const titleLeft =
			paint("Subagent Inspector", "accent", true) +
			paint(`  ·  ${activeCount} active / ${runs.length} total`, "muted");
		const titleRight = this.statusFlash ? paint(this.statusFlash, "warning") : paint("Esc close", "muted");
		const gap = Math.max(1, inner - visibleWidth(titleLeft) - visibleWidth(titleRight));
		out.push(row(titleLeft + " ".repeat(gap) + titleRight));
		out.push(rule("├" + "─".repeat(safeWidth - 2) + "┤"));

		if (runs.length === 0 || !selected) {
			out.push(row(paint("No Subagent Runs in this session branch yet.", "muted")));
			out.push(row(paint("Tip: ask Pi to delegate work via `subagent`, or run `/subagents demo`.", "dim")));
			out.push(edge("╰" + "─".repeat(safeWidth - 2) + "╯"));
			this.maxScroll = 0;
			return out;
		}

		// Run selector strip (up to 5 rows)
		const listCapacity = Math.min(5, runs.length);
		const selectedIdx = Math.max(0, runs.findIndex((r) => r.id === selected.id));
		let listStart = 0;
		if (selectedIdx >= listCapacity) {
			listStart = Math.min(runs.length - listCapacity, selectedIdx - listCapacity + 1);
		}
		const visibleList = runs.slice(listStart, listStart + listCapacity);

		for (const run of visibleList) {
			const isSelected = run.id === selected.id;
			const { glyph, color } = statusGlyph(run.status, frame);
			const elapsed = formatDuration((run.endedAt ?? now) - run.startedAt);
			const pointer = isSelected ? paint("▸ ", "accent", true) : "  ";
			const name = paint(`#${run.id} ${displayRunName(run)}`, isSelected ? "accent" : "toolTitle", isSelected);
			const right = paint(`${elapsed} · ${run.toolCount}t`, "muted");
			const middleBudget = Math.max(8, inner - visibleWidth(pointer) - visibleWidth(name) - visibleWidth(right) - 6);
			const summary = cleanSingleLine(isTerminalStatus(run.status) ? run.task : run.currentAction || run.task);
			const left = `${pointer}${paint(glyph, color, true)} ${name}${paint(" · ", "dim")}${paint(truncateToWidth(summary, middleBudget, "…"), isSelected ? "text" : "muted")}`;
			const pad = Math.max(1, inner - visibleWidth(left) - visibleWidth(right));
			out.push(row(left + " ".repeat(pad) + right, isSelected));
		}

		if (runs.length > listCapacity) {
			out.push(row(paint(`Showing ${listStart + 1}–${listStart + listCapacity} of ${runs.length} runs (↑/↓ to navigate)`, "dim")));
		}

		out.push(rule("├" + "─".repeat(safeWidth - 2) + "┤"));

		// Selected run metadata header
		const { glyph, color } = statusGlyph(selected.status, frame);
		const elapsed = formatDuration((selected.endedAt ?? now) - selected.startedAt);
		const metaParts = [
			paint(`${glyph} #${selected.id} ${displayRunName(selected)}`, color, true),
			paint(`(${selected.source})`, "dim"),
			paint(selected.status, color),
			paint(elapsed, "muted"),
		];
		const usageStr = formatUsage(selected.usage, selected.model);
		if (usageStr) metaParts.push(paint(usageStr, "muted"));
		out.push(row(metaParts.join(paint(" · ", "dim"))));

		const taskLine = paint("Task: ", "muted", true) + paint(cleanSingleLine(selected.task), "text");
		out.push(row(taskLine));

		// Tab bar
		const tabLabel = (id: InspectorTab, key: string, label: string) =>
			this.activeTab === id
				? paint(`[${key}] ${label}`, "accent", true)
				: paint(` ${key}  ${label}`, "muted");
		const tabsLine = [
			tabLabel("timeline", "1", `Timeline (${selected.timeline.length})`),
			tabLabel("output", "2", "Output"),
			tabLabel("stderr", "3", selected.stderr.trim() ? "Stderr (!)" : "Stderr"),
		].join("   ");
		out.push(row(tabsLine));
		out.push(rule("├" + "─".repeat(safeWidth - 2) + "┤"));

		// Detail viewport
		const detailLines = this.buildDetailLines(selected, inner, frame, now);
		const detailHeight = Math.max(5, totalRows - out.length - 3);
		this.lastDetailHeight = detailHeight;
		this.maxScroll = Math.max(0, detailLines.length - detailHeight);
		if (this.scrollOffset > this.maxScroll) this.scrollOffset = this.maxScroll;

		const slice = detailLines.slice(this.scrollOffset, this.scrollOffset + detailHeight);
		for (const line of slice) {
			out.push(row(line));
		}
		for (let i = slice.length; i < detailHeight; i++) {
			out.push(row(""));
		}

		// Footer controls bar
		out.push(rule("├" + "─".repeat(safeWidth - 2) + "┤"));
		const canCancel = !isTerminalStatus(selected.status);
		const hints = [
			"↑↓ run",
			"Tab/1-3 view",
			"j/k scroll",
			...(canCancel ? ["x cancel"] : []),
			"Esc close",
		].join("  ·  ");
		const scrollMeta =
			this.maxScroll > 0
				? `${this.scrollOffset + 1}–${Math.min(detailLines.length, this.scrollOffset + detailHeight)}/${detailLines.length}`
				: `${detailLines.length}L`;
		const footerLeft = paint(hints, "muted");
		const footerRight = paint(scrollMeta, "dim");
		const footerGap = Math.max(1, inner - visibleWidth(footerLeft) - visibleWidth(footerRight));
		out.push(row(footerLeft + " ".repeat(footerGap) + footerRight));
		out.push(edge("╰" + "─".repeat(safeWidth - 2) + "╯"));

		return out;
	}
}

/**
 * Terse inline transcript receipt renderer.
 * Collapsed: 1 crisp line per run; Expanded (`Ctrl+O`): full timeline, usage, and Markdown output.
 */
export function renderSubagentResult(
	details: SubagentDetails | undefined,
	fallbackText: string,
	expanded: boolean,
	isError: boolean,
	theme: Theme,
	outputPad: number,
): Component {
	const runs = details?.runs ?? [];
	if (runs.length === 0) {
		return new Text(theme.fg(isError ? "error" : "muted", fallbackText || "Subagent finished"), outputPad, 0);
	}

	if (!expanded) {
		const lines = runs.map((run) => formatReceiptLine(run, theme));
		return new Text(lines.join("\n"), outputPad, 0);
	}

	const container = new Container();
	const mdTheme = getMarkdownTheme();
	const modeHeader = `${details?.mode ?? "single"} (${runs.length} run${runs.length === 1 ? "" : "s"})`;
	container.addChild(new Text(theme.fg("accent", theme.bold(`Subagent · ${modeHeader}`)), outputPad, 0));

	for (const run of runs) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(formatReceiptLine(run, theme, true), outputPad, 0));
		container.addChild(new Text(theme.fg("muted", `Task: ${cleanSingleLine(run.task)}`), outputPad, 0));

		const usage = formatUsage(run.usage, run.model);
		if (usage) {
			container.addChild(new Text(theme.fg("dim", `Usage: ${usage}`), outputPad, 0));
		}

		if (run.timeline.length > 0) {
			const traceLines = run.timeline.map((item) => {
				const icon = item.status === "error" ? theme.fg("error", "✗") : theme.fg("success", "✓");
				const dur = item.durationMs !== undefined ? theme.fg("dim", ` (${formatDuration(item.durationMs)})`) : "";
				return `  ${icon} ${theme.fg("toolOutput", item.summary)}${dur}`;
			});
			container.addChild(new Text(traceLines.join("\n"), outputPad, 0));
		}

		if (run.errorMessage) {
			container.addChild(new Text(theme.fg("error", `Error: ${run.errorMessage}`), outputPad, 0));
		}

		if (run.finalText.trim()) {
			container.addChild(new Spacer(1));
			container.addChild(new Markdown(run.finalText.trim(), outputPad, 0, mdTheme));
		}

		if (run.stderr.trim() && run.status !== "done") {
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("warning", `stderr:\n${run.stderr.trim()}`), outputPad, 0));
		}
	}

	return container;
}

export function formatReceiptLine(run: SubagentRunSummary, theme: Theme, includeSource = false): string {
	const { glyph, color } = statusGlyph(run.status, 0);
	const elapsed = formatDuration((run.endedAt ?? run.startedAt) - run.startedAt);
	const taskSnippet = cleanSingleLine(run.task);
	const shortTask = taskSnippet.length > 48 ? `${taskSnippet.slice(0, 47)}…` : taskSnippet;

	const meta: string[] = [];
	if (run.usage.turns > 0) meta.push(`${run.usage.turns}t`);
	if (run.toolCount > 0) meta.push(`${run.toolCount} tool${run.toolCount === 1 ? "" : "s"}`);
	meta.push(elapsed);
	if (includeSource && run.usage.cost > 0) {
		meta.push(`$${run.usage.cost < 0.01 ? run.usage.cost.toFixed(4) : run.usage.cost.toFixed(3)}`);
	}
	if (run.errorMessage && run.status !== "done") {
		const err = cleanSingleLine(run.errorMessage);
		meta.push(err.length > 36 ? `${err.slice(0, 35)}…` : err);
	}

	const namePart = includeSource ? `${displayRunName(run)} (${run.source})` : displayRunName(run);
	const idPart = includeSource ? `${theme.fg("dim", `#${run.id}`)} ` : "";
	return (
		theme.fg(color, glyph) +
		" " +
		idPart +
		theme.fg("toolTitle", theme.bold(namePart)) +
		theme.fg("dim", " · ") +
		theme.fg("muted", shortTask) +
		theme.fg("dim", ` · ${meta.join(" · ")}`)
	);
}

/**
 * Create an animated `/subagents demo` batch that steps through realistic live states
 * without invoking any real model or spending tokens.
 */
export function startDemoBatch(
	allocateId: () => number,
	onChange: () => void,
	onComplete: () => void,
): { runs: LiveSubagentRun[]; stop: () => void } {
	const now = Date.now();
	const makeDemo = (agent: string, label: string, task: string, model: string): LiveSubagentRun => ({
		id: allocateId(),
		agent,
		label,
		source: "user",
		task,
		cwd: process.cwd(),
		model,
		mcp: false,
		status: "running",
		phase: "thinking",
		currentAction: "Thinking…",
		startedAt: now,
		exitCode: null,
		usage: emptyUsage(),
		toolCount: 0,
		timeline: [],
		activeTools: new Map(),
		finalText: "",
		liveText: "",
		liveThinking: "Planning steps to gather evidence cleanly…",
		stderr: "",
		demo: true,
	});

	const r1 = makeDemo("scout", "auth", "Map extension loading and session lifecycle hooks", "litellm/gemini-4-neon");
	const r2 = makeDemo("reviewer", "parity", "Audit agent-parity-check.nix for Darwin & worker gaps", "litellm/gemini-4-carbon");
	const r3 = makeDemo("researcher", "tui", "Check Pi 1.10 overlay & widget layout constraints", "litellm/gemini-4-neon");
	const runs = [r1, r2, r3];

	let stopped = false;
	const timers: ReturnType<typeof setTimeout>[] = [];

	const schedule = (ms: number, fn: () => void) => {
		const t = setTimeout(() => {
			if (stopped) return;
			fn();
			onChange();
		}, ms);
		t.unref();
		timers.push(t);
	};

	const stop = () => {
		if (stopped) return;
		stopped = true;
		for (const t of timers) clearTimeout(t);
		timers.length = 0;
		for (const run of runs) {
			if (!isTerminalStatus(run.status)) {
				run.status = "aborted";
				run.phase = "aborted";
				run.endedAt = Date.now();
				run.currentAction = "Demo stopped";
			}
			run.cancel = undefined;
		}
		onChange();
	};

	for (const run of runs) {
		run.cancel = () => {
			if (isTerminalStatus(run.status)) return;
			run.status = "aborted";
			run.phase = "aborted";
			run.endedAt = Date.now();
			run.currentAction = "Cancelled";
			run.errorMessage = "Cancelled in demo";
			run.cancel = undefined;
			onChange();
		};
	}

	schedule(400, () => {
		const t = { id: "d1", name: "code_search", summary: "code_search /setWidget/ in home/cli", status: "running" as const, startedAt: Date.now() };
		r1.toolCount++;
		r1.timeline.push(t);
		r1.phase = "tool";
		r1.currentAction = t.summary;

		const t2 = { id: "d2", name: "read", summary: "read home/cli/agent-parity-check.nix:1-120", status: "running" as const, startedAt: Date.now() };
		r2.toolCount++;
		r2.timeline.push(t2);
		r2.phase = "tool";
		r2.currentAction = t2.summary;
	});

	schedule(1800, () => {
		if (r1.timeline[0]) {
			r1.timeline[0].status = "done";
			r1.timeline[0].durationMs = 420;
		}
		const t = { id: "d3", name: "read", summary: "read home/cli/pi.nix:480-560", status: "running" as const, startedAt: Date.now() };
		r1.toolCount++;
		r1.timeline.push(t);
		r1.currentAction = t.summary;
		r1.usage.turns = 1;
		r1.usage.input = 3200;
		r1.usage.output = 410;

		const t3 = { id: "d4", name: "read", summary: "read docs/extensions.md:2950-3150", status: "running" as const, startedAt: Date.now() };
		r3.toolCount++;
		r3.timeline.push(t3);
		r3.phase = "tool";
		r3.currentAction = t3.summary;
	});

	schedule(3600, () => {
		if (!isTerminalStatus(r1.status)) {
			if (r1.timeline[1]) {
				r1.timeline[1].status = "done";
				r1.timeline[1].durationMs = 510;
			}
			r1.phase = "writing";
			r1.currentAction = "Writing: Found 4 directory extensions…";
			r1.liveText = "Found 4 directory extensions (`race`, `usage-footer`, `work-plan`, `elevate`) wired into `home/cli/pi.nix`.";
		}
		if (r2.timeline[0]) {
			r2.timeline[0].status = "done";
			r2.timeline[0].durationMs = 980;
		}
		if (!isTerminalStatus(r2.status)) {
			const t = { id: "d5", name: "bash", summary: "$ nix eval --raw .#checks.x86_64-linux.agent-desktop-parity", status: "running" as const, startedAt: Date.now() };
			r2.toolCount++;
			r2.timeline.push(t);
			r2.currentAction = t.summary;
		}
	});

	schedule(5500, () => {
		if (!isTerminalStatus(r1.status)) {
			r1.status = "done";
			r1.phase = "done";
			r1.endedAt = Date.now();
			r1.usage.turns = 2;
			r1.usage.output = 890;
			r1.finalText = r1.liveText;
			r1.currentAction = "Completed";
			r1.cancel = undefined;
		}
		if (!isTerminalStatus(r3.status)) {
			if (r3.timeline[0]) {
				r3.timeline[0].status = "done";
				r3.timeline[0].durationMs = 640;
			}
			r3.status = "done";
			r3.phase = "done";
			r3.endedAt = Date.now();
			r3.usage.turns = 1;
			r3.usage.input = 2400;
			r3.usage.output = 520;
			r3.finalText = "Verified `setWidget` (`aboveEditor`) and `ctx.ui.custom(..., { overlay: true })` coexist cleanly.";
			r3.currentAction = "Completed";
			r3.cancel = undefined;
		}
	});

	schedule(8000, () => {
		if (!isTerminalStatus(r2.status)) {
			if (r2.timeline[1]) {
				r2.timeline[1].status = "done";
				r2.timeline[1].durationMs = 1850;
			}
			r2.status = "done";
			r2.phase = "done";
			r2.endedAt = Date.now();
			r2.usage.turns = 2;
			r2.usage.input = 5100;
			r2.usage.output = 740;
			r2.finalText = "Parity check passes across `workstation`, `prl-dev-vm`, `workstation-worker`, and `mac-work`.";
			r2.currentAction = "Completed";
			r2.cancel = undefined;
		}
		onComplete();
	});

	return { runs, stop };
}
