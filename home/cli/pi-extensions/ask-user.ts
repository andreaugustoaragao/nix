/**
 * Pi extension: interactive `ask_user` structured questionnaire tool.
 *
 * Renders a theme-native floating TUI modal supporting single-select,
 * multi-select, multi-question tabs, `recommended` badges, number shortcuts,
 * and an inline "Other (custom)..." text entry.
 */

import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	decodePrintableKey,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

const OptionSchema = Type.Object({
	label: Type.String({ minLength: 1, maxLength: 120, description: "Short choice label." }),
	description: Type.Optional(Type.String({ maxLength: 240, description: "Optional rationale or trade-off." })),
	recommended: Type.Optional(Type.Boolean({ description: "Highlight as the recommended default." })),
});

const QuestionSchema = Type.Object({
	id: Type.String({ minLength: 1, maxLength: 48, description: "Stable key returned in answers." }),
	question: Type.String({ minLength: 1, maxLength: 300, description: "Concise question shown to the user." }),
	options: Type.Array(OptionSchema, { minLength: 2, maxLength: 8 }),
	multi: Type.Optional(Type.Boolean({ description: "Allow selecting multiple options (default false)." })),
	allowCustom: Type.Optional(Type.Boolean({ description: "Include an inline custom answer row (default true)." })),
});

const AskUserParams = Type.Object({
	questions: Type.Array(QuestionSchema, {
		minLength: 1,
		maxLength: 6,
		description: "1 to 6 structured questions to present to the user.",
	}),
});

export type AskQuestion = Static<typeof QuestionSchema>;
export type AskUserAnswer = {
	id: string;
	question: string;
	selected: string[];
	customText?: string;
};

export type AskUserOutcome =
	| { cancelled: true }
	| { cancelled: false; answers: AskUserAnswer[] };

export function formatAnswers(outcome: AskUserOutcome): string {
	if (outcome.cancelled) return "User cancelled the questionnaire without answering.";
	return outcome.answers
		.map((a) => {
			const values = [...a.selected];
			if (a.customText) values.push(`Other: ${a.customText}`);
			const rendered = values.length > 0 ? values.join(", ") : "(no selection)";
			return `- ${a.id} (${a.question}): ${rendered}`;
		})
		.join("\n");
}

interface QuestionState {
	cursor: number;
	selectedIndices: Set<number>;
	customText: string;
	editingCustom: boolean;
	scrollOffset: number;
}

export class AskUserOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly questions: readonly AskQuestion[];
	private readonly done: (outcome: AskUserOutcome) => void;
	private readonly states: QuestionState[];
	private activeTab = 0;
	private settled = false;

	constructor(
		tui: TUI,
		theme: Theme,
		questions: readonly AskQuestion[],
		done: (outcome: AskUserOutcome) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.questions = questions;
		this.done = done;
		this.states = questions.map((q) => {
			const recIdx = q.options.findIndex((o) => o.recommended);
			return {
				cursor: recIdx >= 0 ? recIdx : 0,
				selectedIndices: new Set<number>(),
				customText: "",
				editingCustom: false,
				scrollOffset: 0,
			};
		});
	}

	private hasCustomRow(q: AskQuestion): boolean {
		return q.allowCustom !== false;
	}

	private rowCount(q: AskQuestion): number {
		return q.options.length + (this.hasCustomRow(q) ? 1 : 0);
	}

	private finish(outcome: AskUserOutcome): void {
		if (this.settled) return;
		this.settled = true;
		this.done(outcome);
	}

	private submitAll(): void {
		const answers: AskUserAnswer[] = this.questions.map((q, idx) => {
			const st = this.states[idx]!;
			const selected: string[] = [];
			for (const i of [...st.selectedIndices].sort((a, b) => a - b)) {
				const opt = q.options[i];
				if (opt) selected.push(opt.label);
			}
			const custom = st.customText.trim() || undefined;
			// Single-select fallback: if user pressed Enter without toggling, pick cursor row if it's an option.
			if (!q.multi && selected.length === 0 && !custom && st.cursor < q.options.length) {
				selected.push(q.options[st.cursor]!.label);
			}
			return {
				id: q.id,
				question: q.question,
				selected,
				...(custom ? { customText: custom } : {}),
			};
		});
		this.finish({ cancelled: false, answers });
	}

	private advanceOrSubmit(): void {
		if (this.activeTab < this.questions.length - 1) {
			this.activeTab++;
			this.tui.requestRender();
			return;
		}
		this.submitAll();
	}

	handleInput(data: string): void {
		if (this.settled || isKeyRelease(data)) return;

		const q = this.questions[this.activeTab]!;
		const st = this.states[this.activeTab]!;
		const customIdx = this.hasCustomRow(q) ? q.options.length : -1;

		if (matchesKey(data, "ctrl+c")) {
			this.finish({ cancelled: true });
			return;
		}

		if (st.editingCustom) {
			if (matchesKey(data, "escape")) {
				st.editingCustom = false;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
				st.editingCustom = false;
				if (st.customText.trim()) {
					if (!q.multi) st.selectedIndices.clear();
					this.advanceOrSubmit();
					return;
				}
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
				st.customText = st.customText.slice(0, -1);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "ctrl+u")) {
				st.customText = "";
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "ctrl+w")) {
				st.customText = st.customText.replace(/\S+\s*$/, "");
				this.tui.requestRender();
				return;
			}
			const decoded = decodePrintableKey(data) ?? (!data.startsWith("\x1b") ? data : undefined);
			if (decoded) {
				const clean = [...decoded.replace(/[\r\n\x00]/g, "")]
					.filter((ch) => (ch.codePointAt(0) ?? 0) >= 0x20)
					.join("");
				if (clean && st.customText.length < 240) {
					st.customText = (st.customText + clean).slice(0, 240);
					this.tui.requestRender();
				}
			}
			return;
		}

		if (matchesKey(data, "escape")) {
			this.finish({ cancelled: true });
			return;
		}

		if (this.questions.length > 1) {
			if (matchesKey(data, "tab") || matchesKey(data, "right")) {
				this.activeTab = (this.activeTab + 1) % this.questions.length;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) {
				this.activeTab = (this.activeTab - 1 + this.questions.length) % this.questions.length;
				this.tui.requestRender();
				return;
			}
		}

		const totalRows = this.rowCount(q);
		if (matchesKey(data, "up") || data === "k") {
			st.cursor = (st.cursor - 1 + totalRows) % totalRows;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			st.cursor = (st.cursor + 1) % totalRows;
			this.tui.requestRender();
			return;
		}

		if (/^[1-9]$/.test(data)) {
			const idx = Number(data) - 1;
			if (idx < totalRows) {
				st.cursor = idx;
				if (idx === customIdx) {
					st.editingCustom = true;
				} else if (q.multi) {
					if (st.selectedIndices.has(idx)) st.selectedIndices.delete(idx);
					else st.selectedIndices.add(idx);
				} else {
					st.selectedIndices.clear();
					st.selectedIndices.add(idx);
					st.customText = "";
					this.advanceOrSubmit();
					return;
				}
				this.tui.requestRender();
			}
			return;
		}

		if (data === " ") {
			if (st.cursor === customIdx) {
				st.editingCustom = true;
			} else if (q.multi) {
				if (st.selectedIndices.has(st.cursor)) st.selectedIndices.delete(st.cursor);
				else st.selectedIndices.add(st.cursor);
			} else {
				st.selectedIndices.clear();
				st.selectedIndices.add(st.cursor);
				st.customText = "";
			}
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			if (st.cursor === customIdx) {
				st.editingCustom = true;
				this.tui.requestRender();
				return;
			}
			if (!q.multi) {
				st.selectedIndices.clear();
				st.selectedIndices.add(st.cursor);
				st.customText = "";
			}
			this.advanceOrSubmit();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.theme;
		const panelW = Math.max(36, width);
		const innerW = panelW - 4;
		const q = this.questions[this.activeTab]!;
		const st = this.states[this.activeTab]!;
		const customIdx = this.hasCustomRow(q) ? q.options.length : -1;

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

		const pushWrappedRow = (target: string[], prefix: string, content: string, indent: string) => {
			const contentW = Math.max(12, innerW - visibleWidth(prefix));
			const wrapped = wrapTextWithAnsi(content, contentW);
			if (wrapped.length === 0) {
				target.push(padRow(prefix));
				return;
			}
			target.push(padRow(`${prefix}${wrapped[0]}`));
			for (let i = 1; i < wrapped.length; i++) {
				target.push(padRow(`${indent}${wrapped[i]}`));
			}
		};

		const headerTitle =
			theme.bold(theme.fg("toolTitle", "Question")) +
			(this.questions.length > 1 ? theme.fg("muted", ` ${this.activeTab + 1}/${this.questions.length}`) : "") +
			(q.multi ? theme.fg("muted", " · multi-select") : "");

		const headerLines: string[] = [rule("╭", "╮", headerTitle)];

		if (this.questions.length > 1) {
			const chips = this.questions.map((item, idx) => {
				const answered =
					this.states[idx]!.selectedIndices.size > 0 || this.states[idx]!.customText.trim().length > 0;
				const mark = answered ? "✓" : "○";
				const label = `${mark} ${item.id}`;
				return idx === this.activeTab ? theme.bold(theme.fg("accent", `[${label}]`)) : theme.fg("muted", ` ${label} `);
			});
			let current = "";
			for (const chip of chips) {
				const candidate = current ? `${current} ${chip}` : chip;
				if (current && visibleWidth(candidate) > innerW) {
					headerLines.push(padRow(current));
					current = chip;
				} else {
					current = candidate;
				}
			}
			if (current) headerLines.push(padRow(current));
			headerLines.push(padRow(""));
		}

		for (const qLine of wrapTextWithAnsi(theme.bold(q.question), innerW)) {
			headerLines.push(padRow(qLine));
		}
		headerLines.push(padRow(""));

		const optionLines: string[] = [];
		const rowRanges: Array<{ start: number; end: number }> = [];
		const hasDescriptions = q.options.some((o) => Boolean(o.description));

		q.options.forEach((opt, idx) => {
			const start = optionLines.length;
			const focused = st.cursor === idx;
			const picked = st.selectedIndices.has(idx);
			const pointer = focused ? theme.fg("accent", "❯") : " ";
			const box = q.multi
				? picked
					? theme.fg("accent", "[x]")
					: theme.fg("muted", "[ ]")
				: picked
					? theme.fg("accent", "●")
					: theme.fg("muted", "○");
			const num = theme.fg("dim", `${idx + 1}.`);
			const prefix = `${pointer} ${box} ${num} `;
			const indent = " ".repeat(visibleWidth(prefix));
			const label = focused ? theme.bold(opt.label) : opt.label;
			const badge = opt.recommended ? theme.fg("warning", " (recommended)") : "";

			pushWrappedRow(optionLines, prefix, `${label}${badge}`, indent);
			if (opt.description) {
				const descW = Math.max(12, innerW - indent.length);
				for (const dLine of wrapTextWithAnsi(theme.fg("muted", opt.description), descW)) {
					optionLines.push(padRow(`${indent}${dLine}`));
				}
			}
			rowRanges.push({ start, end: optionLines.length });

			if (hasDescriptions && (idx < q.options.length - 1 || customIdx >= 0)) {
				optionLines.push(padRow(""));
			}
		});

		if (customIdx >= 0) {
			const start = optionLines.length;
			const focused = st.cursor === customIdx;
			const pointer = focused ? theme.fg("accent", "❯") : " ";
			const num = theme.fg("dim", `${customIdx + 1}.`);
			const customBox = q.multi
				? st.editingCustom
					? theme.fg("accent", "[✎]")
					: st.customText.trim()
						? theme.fg("accent", "[x]")
						: theme.fg("muted", "[ ]")
				: st.editingCustom
					? theme.fg("accent", "✎")
					: st.customText.trim()
						? theme.fg("accent", "●")
						: theme.fg("muted", "○");
			const prefix = `${pointer} ${customBox} ${num} `;
			const indent = " ".repeat(visibleWidth(prefix));
			if (st.editingCustom) {
				const cursorMark = this.focused ? CURSOR_MARKER : "";
				pushWrappedRow(optionLines, prefix, `${st.customText}${cursorMark}\x1b[7m \x1b[0m`, indent);
			} else if (st.customText.trim()) {
				pushWrappedRow(optionLines, prefix, `Other: ${st.customText.trim()}`, indent);
			} else {
				pushWrappedRow(optionLines, prefix, theme.fg("muted", "Other (type custom answer)…"), indent);
			}
			rowRanges.push({ start, end: optionLines.length });
		}

		const termRows = this.tui.terminal?.rows;
		const maxTotalLines =
			typeof termRows === "number" && termRows > 0
				? Math.max(10, Math.floor(termRows * 0.8))
				: Number.POSITIVE_INFINITY;
		const rawBudget = maxTotalLines - headerLines.length - 2;

		let visibleOptions = optionLines;
		let canScrollUp = false;
		let canScrollDown = false;
		if (optionLines.length > rawBudget) {
			const viewportH = Math.max(3, rawBudget);
			const maxOffset = Math.max(0, optionLines.length - viewportH);
			const focusedRange = rowRanges[st.cursor];
			if (focusedRange) {
				if (focusedRange.start < st.scrollOffset) {
					st.scrollOffset = focusedRange.start;
				} else if (focusedRange.end > st.scrollOffset + viewportH) {
					const blockHeight = focusedRange.end - focusedRange.start;
					st.scrollOffset = blockHeight >= viewportH ? focusedRange.start : focusedRange.end - viewportH;
				}
			}
			st.scrollOffset = Math.max(0, Math.min(maxOffset, st.scrollOffset));
			visibleOptions = optionLines.slice(st.scrollOffset, st.scrollOffset + viewportH);
			canScrollUp = st.scrollOffset > 0;
			canScrollDown = st.scrollOffset + viewportH < optionLines.length;
		} else {
			st.scrollOffset = 0;
		}

		const scrollHints: string[] = [];
		if (canScrollUp) scrollHints.push("▲ more above");
		if (canScrollDown) scrollHints.push("▼ more below");
		const spacerLine = scrollHints.length > 0 ? padRow(theme.fg("muted", scrollHints.join(" · "))) : padRow("");

		const footer = st.editingCustom
			? "Enter confirm · Esc back"
			: [
					"↑↓/1-9 pick",
					q.multi ? "Space toggle" : undefined,
					this.questions.length > 1 ? "Tab switch" : undefined,
					"Enter submit",
					"Esc cancel",
				]
					.filter(Boolean)
					.join(" · ");
		return [...headerLines, ...visibleOptions, spacerLine, rule("╰", "╯", theme.fg("muted", footer))];
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		promptSnippet: "Present 1–6 structured single/multi-select questions in a TUI modal when user decisions are needed",
		promptGuidelines: [
			"Use ask_user when you need 1–4 concrete user decisions with discrete options instead of writing numbered prose questions.",
		],
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		},
		description:
			"Present 1–6 structured questions with selectable options (and optional custom text) in a floating TUI modal. Returns the user's chosen options.",
		parameters: AskUserParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!ctx.hasUI || ctx.mode !== "tui") {
				return {
					content: [
						{
							type: "text",
							text: "Interactive ask_user UI is unavailable in non-TUI mode. Ask the user directly in plain text.",
						},
					],
					details: { unavailable: true },
				};
			}

			const outcome = await ctx.ui.custom<AskUserOutcome>(
				(tui, theme, _kb, done) => new AskUserOverlay(tui, theme, params.questions, done),
				{
					overlay: true,
					overlayOptions: {
						width: "78%",
						minWidth: 50,
						maxHeight: "80%",
						anchor: "center",
					},
				},
			);

			return {
				content: [{ type: "text", text: formatAnswers(outcome) }],
				details: outcome,
			};
		},
	});
}
