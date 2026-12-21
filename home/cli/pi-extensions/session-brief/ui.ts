import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	fallbackTopic,
	mergeCompletedMilestones,
	truncateText,
	type AttentionCue,
	type AttentionKind,
	type BriefRuntimeState,
	type PersistedBrief,
	type SessionFacts,
} from "./model.ts";

export interface BriefViewData {
	cwd: string;
	facts: SessionFacts;
	brief?: PersistedBrief;
	runtime: BriefRuntimeState;
	attention: AttentionCue;
	modelLabel?: string;
}

function attentionColor(kind: AttentionKind): ThemeColor {
	switch (kind) {
		case "working":
			return "accent";
		case "waiting_user":
			return "warning";
		case "error":
			return "error";
		case "awaiting_review":
		case "done":
			return "success";
		default:
			return "muted";
	}
}

function wrapLines(text: string, maxWidth: number): string[] {
	const cleaned = text.trim();
	if (!cleaned) return [];
	if (maxWidth <= 8) return [truncateToWidth(cleaned, Math.max(1, maxWidth), "…")];
	const words = cleaned.split(/\s+/);
	const out: string[] = [];
	let current = "";
	for (const word of words) {
		if (!current) {
			current = visibleWidth(word) > maxWidth ? truncateToWidth(word, maxWidth, "…") : word;
			continue;
		}
		const candidate = `${current} ${word}`;
		if (visibleWidth(candidate) <= maxWidth) {
			current = candidate;
		} else {
			out.push(current);
			current = visibleWidth(word) > maxWidth ? truncateToWidth(word, maxWidth, "…") : word;
		}
	}
	if (current) out.push(current);
	return out;
}

function buildSecondLineSummary(view: BriefViewData): string {
	if (view.brief?.waitingOn) return view.brief.waitingOn;
	if (view.facts.lastAssistantStopReason === "error" && view.facts.lastAssistantError) {
		return view.facts.lastAssistantError;
	}
	if (view.brief?.now) return view.brief.now;
	if (view.brief?.goal) return view.brief.goal;
	const completed = mergeCompletedMilestones(view.brief, view.facts);
	if (completed.length > 0) return completed[completed.length - 1]!;
	if (view.facts.workPlan?.activeStep) return view.facts.workPlan.activeStep;
	if (view.facts.firstUserPrompt) return view.facts.firstUserPrompt;
	return "";
}

export function renderCompactStrip(
	width: number,
	theme: Pick<Theme, "fg" | "bold">,
	view: BriefViewData,
): string[] {
	if (width <= 8 || view.attention.kind === "working") return [];
	const topic = view.brief?.topic || fallbackTopic(view.facts, view.cwd);
	const completed = mergeCompletedMilestones(view.brief, view.facts);

	const statusColor: ThemeColor =
		view.attention.kind === "error"
			? "error"
			: view.attention.kind === "waiting_user"
				? "warning"
				: "dim";

	const statusPart = theme.fg(statusColor, `${view.attention.icon} ${view.attention.label}`);
	const topicMax = Math.max(12, Math.floor(width * 0.36));
	const topicPart = theme.fg("muted", truncateText(topic, topicMax));

	const parts: string[] = [statusPart, topicPart];

	if (completed.length > 0) {
		parts.push(theme.fg("dim", `${completed.length} done`));
	} else if (view.facts.workPlan) {
		parts.push(theme.fg("dim", `${view.facts.workPlan.done}/${view.facts.workPlan.total} steps`));
	} else if (view.facts.touchedFiles.length > 0 && width >= 60) {
		parts.push(theme.fg("dim", `${view.facts.touchedFiles.length} files`));
	}

	const urgentDetail =
		view.attention.kind === "working" ||
		view.attention.kind === "waiting_user" ||
		view.attention.kind === "error";
	if (view.attention.detail && (urgentDetail ? width >= 64 : width >= 96)) {
		parts.push(theme.fg("dim", truncateText(view.attention.detail, 28)));
	}

	if (view.runtime.refreshing) {
		parts.push(theme.fg("dim", "syncing…"));
	}

	const left = parts.join(theme.fg("dim", " · "));
	const right = width >= 44 ? theme.fg("dim", "Alt+S brief") : "";
	const rightW = visibleWidth(right);

	let line1: string;
	if (!right) {
		line1 = truncateToWidth(left, width, "…");
	} else {
		const maxLeftW = Math.max(10, width - rightW - 2);
		const clippedLeft = truncateToWidth(left, maxLeftW, "…");
		const gap = Math.max(1, width - visibleWidth(clippedLeft) - rightW);
		line1 = truncateToWidth(`${clippedLeft}${" ".repeat(gap)}${right}`, width, "…");
	}

	const summary = width >= 24 && view.attention.kind !== "working" ? buildSecondLineSummary(view) : "";
	if (!summary) return [line1];
	const line2 = theme.fg("dim", truncateText(summary, Math.max(1, width - 2)));
	return [line1, `  ${line2}`];
}

export class BriefOverlayComponent implements Component, Focusable {
	focused = false;
	private scrollOffset = 0;
	private lastMaxScroll = 0;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly getData: () => BriefViewData;
	private readonly onRefresh: () => void;
	private readonly onClose: () => void;

	constructor(
		tui: TUI,
		theme: Theme,
		getData: () => BriefViewData,
		onRefresh: () => void,
		onClose: () => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.getData = getData;
		this.onRefresh = onRefresh;
		this.onClose = onClose;
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "return") ||
			data === "q" ||
			data === "Q"
		) {
			this.onClose();
			return;
		}
		if (data === "r" || data === "R") {
			this.onRefresh();
			this.tui.requestRender();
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
			this.scrollOffset = Math.min(this.lastMaxScroll, this.scrollOffset + 8);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 8);
			this.tui.requestRender();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.theme;
		const panelW = Math.max(46, width);
		const innerW = panelW - 4;
		const d = this.getData();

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

		const topic = d.brief?.topic || fallbackTopic(d.facts, d.cwd);
		const goal = d.brief?.goal || d.facts.firstUserPrompt || "No session goal recorded yet.";
		const now =
			d.brief?.now ||
			(d.runtime.running
				? `Running: ${d.attention.detail ?? "Working"}`
				: d.facts.lastAssistantStopReason === "error"
					? d.facts.lastAssistantError || "Last turn ended with an error."
					: "Ready for next instruction.");
		const completed = mergeCompletedMilestones(d.brief, d.facts);
		const color = attentionColor(d.attention.kind);

		const body: string[] = [];
		const statusBadge = `${theme.fg(color, d.attention.icon)} ${theme.fg(color, d.attention.label)}${d.attention.detail ? theme.fg("muted", ` (${d.attention.detail})`) : ""}`;
		body.push(`${theme.bold(topic)}  ${statusBadge}`);
		body.push(
			theme.fg(
				"muted",
				`Turns: ${d.facts.userTurns} user / ${d.facts.assistantTurns} assistant${d.runtime.refreshing ? " · refreshing…" : ""}`,
			),
		);

		body.push("");
		body.push(theme.bold(theme.fg("toolTitle", "Goal")));
		for (const line of wrapLines(goal, innerW - 2)) {
			body.push(`  ${line}`);
		}

		body.push("");
		body.push(theme.bold(theme.fg("toolTitle", d.brief?.waitingOn ? "Waiting On You" : "Current State")));
		for (const line of wrapLines(d.brief?.waitingOn || now, innerW - 2)) {
			body.push(`  ${line}`);
		}

		body.push("");
		body.push(theme.bold(theme.fg("toolTitle", `Completed Milestones (${completed.length})`)));
		if (completed.length === 0) {
			body.push(theme.fg("muted", "  None recorded yet."));
		} else {
			for (const item of completed) {
				const wrapped = wrapLines(item, innerW - 4);
				for (let i = 0; i < wrapped.length; i++) {
					body.push(i === 0 ? `  ${theme.fg("success", "✓")} ${wrapped[i]}` : `    ${wrapped[i]}`);
				}
			}
		}

		if (d.facts.workPlan) {
			body.push("");
			body.push(
				theme.bold(
					theme.fg("toolTitle", `Work Plan (${d.facts.workPlan.done}/${d.facts.workPlan.total})`),
				),
			);
			body.push(`  ${d.facts.workPlan.title}`);
			if (d.facts.workPlan.activeStep) {
				body.push(theme.fg("accent", `  ▸ Active: ${truncateText(d.facts.workPlan.activeStep, innerW - 12)}`));
			}
		}

		if (d.facts.touchedFiles.length > 0) {
			body.push("");
			body.push(theme.bold(theme.fg("toolTitle", `Touched Files (${d.facts.touchedFiles.length})`)));
			for (const file of d.facts.touchedFiles) {
				body.push(theme.fg("muted", `  • ${file}`));
			}
		}

		const maxBodyRows = 22;
		this.lastMaxScroll = Math.max(0, body.length - maxBodyRows);
		this.scrollOffset = Math.min(this.scrollOffset, this.lastMaxScroll);
		const visible = body.slice(this.scrollOffset, this.scrollOffset + maxBodyRows);

		const lines = [rule("╭", "╮", theme.bold(theme.fg("toolTitle", "Session Brief")))];
		for (const row of visible) lines.push(padRow(row));
		const scrollHint = this.lastMaxScroll > 0 ? " · ↑↓ scroll" : "";
		lines.push(rule("╰", "╯", theme.fg("muted", `Esc/Enter/q close · r refresh${scrollHint}`)));
		return lines;
	}
}
