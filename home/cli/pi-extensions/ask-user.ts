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
			const printable = decodePrintableKey(data);
			if (printable && st.customText.length < 240) {
				st.customText += printable;
				this.tui.requestRender();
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

		const headerTitle =
			theme.bold(theme.fg("toolTitle", "Question")) +
			(this.questions.length > 1 ? theme.fg("muted", ` ${this.activeTab + 1}/${this.questions.length}`) : "") +
			(q.multi ? theme.fg("muted", " · multi-select") : "");

		const lines: string[] = [rule("╭", "╮", headerTitle)];

		if (this.questions.length > 1) {
			const tabs = this.questions
				.map((item, idx) => {
					const answered =
						this.states[idx]!.selectedIndices.size > 0 || this.states[idx]!.customText.trim().length > 0;
					const mark = answered ? "✓" : "○";
					const label = `${mark} ${item.id}`;
					return idx === this.activeTab ? theme.bold(theme.fg("accent", `[${label}]`)) : theme.fg("muted", ` ${label} `);
				})
				.join(" ");
			lines.push(padRow(tabs));
			lines.push(padRow(""));
		}

		for (const qLine of wrapTextWithAnsi(theme.bold(q.question), innerW)) {
			lines.push(padRow(qLine));
		}
		lines.push(padRow(""));

		q.options.forEach((opt, idx) => {
			const focused = st.cursor === idx;
			const picked = st.selectedIndices.has(idx);
			const pointer = focused ? theme.fg("accent", "❯") : " ";
			const box = q.multi ? (picked ? theme.fg("accent", "[x]") : theme.fg("muted", "[ ]")) : picked ? theme.fg("accent", "●") : theme.fg("muted", "○");
			const num = theme.fg("dim", `${idx + 1}.`);
			const label = focused ? theme.bold(opt.label) : opt.label;
			const badge = opt.recommended ? theme.fg("warning", " (recommended)") : "";
			lines.push(padRow(`${pointer} ${box} ${num} ${label}${badge}`));
			if (opt.description) {
				lines.push(padRow(`      ${theme.fg("muted", opt.description)}`));
			}
		});

		if (customIdx >= 0) {
			const focused = st.cursor === customIdx;
			const pointer = focused ? theme.fg("accent", "❯") : " ";
			const num = theme.fg("dim", `${customIdx + 1}.`);
			if (st.editingCustom) {
				const cursorMark = this.focused ? CURSOR_MARKER : "";
				lines.push(padRow(`${pointer} ${theme.fg("accent", "✎")} ${num} ${st.customText}${cursorMark}\x1b[7m \x1b[0m`));
			} else if (st.customText.trim()) {
				lines.push(padRow(`${pointer} ${theme.fg("accent", "●")} ${num} Other: ${st.customText.trim()}`));
			} else {
				lines.push(padRow(`${pointer} ${theme.fg("muted", "○")} ${num} ${theme.fg("muted", "Other (type custom answer)…")}`));
			}
		}

		lines.push(padRow(""));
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
		lines.push(rule("╰", "╯", theme.fg("muted", footer)));
		return lines;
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
