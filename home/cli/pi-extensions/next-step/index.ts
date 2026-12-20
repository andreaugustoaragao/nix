/**
 * OMP-style dimmed "suggested next step" ghost text inside the Pi prompt.
 *
 * Wraps whatever editor is active (including `pi-vim`'s `VimEditor`) without
 * altering its keybindings or cursor mode. When the editor is empty and a
 * suggestion is available, renders it dimmed after the cursor; pressing Tab or
 * Right Arrow accepts it into the editor buffer.
 */

import { CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type EditorComponent,
	type TUI,
} from "@earendil-works/pi-tui";

const WORK_PLAN_KEY = "work-plan:v1";
const WRAPPED_FACTORY = Symbol("next-step:wrapped-editor-factory");
const MAX_SUGGESTION_LEN = 96;

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

function cleanLine(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\r\n\t\p{Cc}]+/gu, " ")
		.replace(/[`*_]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

function capSuggestion(text: string): string | undefined {
	const cleaned = cleanLine(text);
	if (!cleaned || cleaned.length < 2) return undefined;
	if (cleaned.length <= MAX_SUGGESTION_LEN) return cleaned;
	return `${cleaned.slice(0, MAX_SUGGESTION_LEN - 1).trimEnd()}…`;
}

/**
 * Extract a deterministic, zero-cost suggested next user prompt from the last
 * assistant message text and/or an incomplete `work_plan` on the branch.
 */
export function deriveNextStep(
	assistantText: string | undefined,
	workPlanData?: unknown,
): string | undefined {
	const text = (assistantText ?? "").trim();
	if (text) {
		// 1. Explicit slash command hint like "Run `/reload`"
		const slashHint = /\brun\s+`?(\/[a-z][a-z0-9-]*(?:\s+[a-z0-9._/-]+)?)`?/i.exec(text);
		if (slashHint?.[1]) {
			return capSuggestion(slashHint[1]);
		}

		// 2. Retro "Suggested follow-ups (not executed)" concrete proposal
		const followUpIdx = text.search(/Suggested follow-ups\s*\(not executed\)/i);
		if (followUpIdx >= 0) {
			const tail = text.slice(followUpIdx);
			const bullets = tail.match(/^\s*[-*]\s+(.+)$/gm) ?? [];
			const proposals: string[] = [];
			for (const raw of bullets) {
				const body = raw.replace(/^\s*[-*]\s+/, "").trim();
				if (/\bNone\b\.?$/i.test(body)) continue;
				const stripped = body
					.replace(/^\*\*\[[^\]]+\]\s*/i, "")
					.replace(/^\[[^\]]+\]\s*/i, "")
					.replace(/^(?:Determinism|Automation\s*&\s*cost|Guardrail)\s*[—:-]\s*/i, "")
					.replace(/\*\*/g, "")
					.split(/[—:]/)[0]
					?.trim();
				if (stripped && stripped.length >= 4 && !/^none$/i.test(stripped)) {
					proposals.push(stripped);
				}
			}
			if (proposals.length >= 2) return capSuggestion("yes to both");
			if (proposals.length === 1) return capSuggestion(`yes, ${proposals[0]}`);
		}

		// 3. Direct closing offer/question ("Want me to ...?", "Should I ...?", "Want to ...?")
		const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
		const tailBlock = lines.slice(-4).join(" ");
		const offer = /(?:want me to|should i|would you like me to|want to)\s+([^?.!]{3,80})\?/i.exec(tailBlock);
		if (offer?.[1]) {
			const action = cleanLine(offer[1]);
			if (/^(?:do|add|implement|fix|apply)\s+(?:that|it|them|this)$/i.test(action)) {
				return "yes, go ahead";
			}
			return capSuggestion(`yes, ${action}`);
		}
	}

	// 4. Incomplete work_plan on the current branch
	if (workPlanData && typeof workPlanData === "object" && "groups" in workPlanData && Array.isArray(workPlanData.groups)) {
		let stepNum = 0;
		for (const group of workPlanData.groups as Array<{ steps?: Array<{ text?: string; status?: string }> }>) {
			for (const step of group.steps ?? []) {
				stepNum++;
				if (step.status === "active" || step.status === "pending") {
					if (typeof step.text === "string" && step.text.trim()) {
						return capSuggestion(`continue step ${stepNum}: ${step.text}`);
					}
				}
			}
		}
	}

	return undefined;
}

/**
 * Overlay a dimmed ghost suggestion onto an empty editor content line while
 * preserving CURSOR_MARKER / software reverse-video cursor and exact `width`.
 */
export function injectGhostLine(line: string, width: number, suggestion: string): string {
	if (width < 6 || !suggestion) return line;
	const hasMarker = line.includes(CURSOR_MARKER);
	const marker = hasMarker ? CURSOR_MARKER : "";
	const hasReverseCursor = line.includes("\x1b[7m");
	const hint = width >= 30 ? "  Tab ⇥" : "";
	const hintW = hint.length;
	const maxGhostW = Math.max(1, width - hintW - 1);
	const ghost = truncateToWidth(suggestion, maxGhostW, "…");
	const ghostW = visibleWidth(ghost);

	if (hasReverseCursor) {
		const first = ghost.slice(0, 1) || " ";
		const rest = ghost.slice(1);
		const pad = Math.max(0, width - ghostW - hintW);
		return `${marker}\x1b[7m${first}\x1b[0m${rest ? `\x1b[2m${rest}\x1b[22m` : ""}${" ".repeat(pad)}${hint ? `\x1b[2m${hint}\x1b[22m` : ""}`;
	}

	const pad = Math.max(0, width - ghostW - hintW);
	return `${marker}\x1b[2m${ghost}\x1b[22m${" ".repeat(pad)}${hint ? `\x1b[2m${hint}\x1b[22m` : ""}`;
}

export function wrapEditorWithGhostText(
	inner: EditorComponent,
	tui: TUI,
	getSuggestion: () => string | undefined,
	clearSuggestion: () => void,
): EditorComponent {
	return new Proxy(inner, {
		get(target, prop) {
			if (prop === "handleInput") {
				return (data: string) => {
					const suggestion = getSuggestion();
					if (suggestion && target.getText().length === 0) {
						if (matchesKey(data, "tab") || matchesKey(data, "right")) {
							clearSuggestion();
							target.setText(suggestion);
							tui.requestRender();
							return;
						}
					}
					target.handleInput(data);
					if (target.getText().length > 0 && getSuggestion()) {
						clearSuggestion();
					}
				};
			}
			if (prop === "render") {
				return (width: number) => {
					const lines = target.render(width);
					const suggestion = getSuggestion();
					if (!suggestion || target.getText().length > 0 || lines.length < 3) {
						return lines;
					}
					const next = lines.slice();
					next[1] = injectGhostLine(lines[1]!, width, suggestion);
					return next;
				};
			}
			const value = Reflect.get(target, prop, target);
			if (typeof value === "function") {
				return (...args: unknown[]) => (value as (...a: unknown[]) => unknown).apply(target, args);
			}
			return value;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
	});
}

function extractLastAssistantText(ctx: ExtensionContext): { text?: string; workPlan?: unknown } {
	const branch = ctx.sessionManager.getBranch();
	let text: string | undefined;
	let workPlan: unknown;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { type?: string; customType?: string; data?: unknown; message?: { role?: string; content?: unknown } };
		if (workPlan === undefined && entry.type === "custom" && entry.customType === WORK_PLAN_KEY) {
			workPlan = entry.data;
		}
		if (text === undefined && entry.type === "message" && entry.message?.role === "assistant") {
			const content = entry.message.content;
			if (typeof content === "string") {
				text = content;
			} else if (Array.isArray(content)) {
				text = content
					.filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"))
					.map((b) => b.text ?? "")
					.join("\n");
			}
		}
		if (text !== undefined && workPlan !== undefined) break;
	}
	return { text, workPlan };
}

export default function (pi: ExtensionAPI) {
	let suggestion: string | undefined;
	let activeTui: TUI | undefined;

	const setSuggestion = (next: string | undefined) => {
		const normalized = next ? capSuggestion(next) : undefined;
		if (normalized === suggestion) return;
		suggestion = normalized;
		activeTui?.requestRender();
	};

	const ensureWrapped = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		const current = ctx.ui.getEditorComponent?.();
		if (current && (current as unknown as Record<symbol, unknown>)[WRAPPED_FACTORY]) return;
		const baseFactory: EditorFactory =
			current ?? ((tui, theme, keybindings) => new CustomEditor(tui, theme, keybindings));
		const wrapped: EditorFactory = (tui, theme, keybindings) => {
			activeTui = tui;
			const inner = baseFactory(tui, theme, keybindings);
			return wrapEditorWithGhostText(inner, tui, () => suggestion, () => {
				suggestion = undefined;
			});
		};
		(wrapped as unknown as Record<symbol, unknown>)[WRAPPED_FACTORY] = true;
		ctx.ui.setEditorComponent(wrapped);
	};

	pi.events.on("next-step:set", (data: unknown) => {
		setSuggestion(typeof data === "string" ? data : undefined);
	});

	pi.on("session_start", (_, ctx) => {
		suggestion = undefined;
		// Defer one microtask so extensions like pi-vim install their editor first.
		queueMicrotask(() => ensureWrapped(ctx));
	});

	pi.on("session_tree", (_, ctx) => {
		suggestion = undefined;
		ensureWrapped(ctx);
	});

	pi.on("agent_start", () => {
		suggestion = undefined;
	});

	pi.on("agent_end", (_, ctx) => {
		if (ctx.mode !== "tui") return;
		ensureWrapped(ctx);
		const { text, workPlan } = extractLastAssistantText(ctx);
		setSuggestion(deriveNextStep(text, workPlan));
	});

	pi.registerCommand("suggest", {
		description: "Set or clear the dimmed next-step prompt suggestion (/suggest <text|clear>)",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed || trimmed.toLowerCase() === "clear") {
				setSuggestion(undefined);
				ctx.ui.notify("Cleared next-step suggestion.", "info");
				return;
			}
			ensureWrapped(ctx);
			setSuggestion(trimmed);
		},
	});
}
