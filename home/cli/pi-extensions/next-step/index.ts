/**
 * OMP-style dimmed "suggested next step" composer predictions inside Pi.
 *
 * Wraps whatever editor is active (including `pi-vim`'s `VimEditor`) without
 * altering its keybindings or cursor mode. After each completed turn, runs an
 * ephemeral side turn on the active session's model and full cache-warm
 * context (same system prompt, active tools, and compaction-aware transcript)
 * asking for up to 4 distinct next messages in the user's voice.
 *
 * UX (matching OMP's composer predictions):
 * - Shows the first prediction matching the current single-line draft prefix
 *   as dimmed ghost text after the cursor.
 * - `Tab` or `Right Arrow` inserts the remaining suffix (never submits).
 * - Pressing `Tab` again immediately after inserting cycles through the other
 *   predicted alternatives.
 * - Typing a non-matching draft hides the ghost text without destroying the
 *   turn's predictions; backspacing back to empty or a matching prefix reveals
 *   them again until the next turn starts.
 */

import type { Api, AssistantMessage, Context, Message, Model, ThinkingLevel, Tool } from "@earendil-works/pi-ai";
import {
	CustomEditor,
	buildSessionContext,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type EditorComponent,
	type TUI,
} from "@earendil-works/pi-tui";

const PREDICTION_ENTRY_KEY = "next-step:v1";
const WRAPPED_FACTORY = Symbol("next-step:wrapped-editor-factory");
const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";

/** Reply the prediction prompt asks for when the model has no confident guess. */
export const COMPOSER_PREDICTION_SKIP_REPLY = "NO_PREDICTION";
/** Most alternatives one request asks for and the composer offers. */
export const MAX_PREDICTION_CHOICES = 4;
/** Longer replies are rambling, not a message the user would type; drop them. */
const MAX_PREDICTION_LENGTH = 500;
/** Output cap matching OMP — leaves room for a short reasoning pass + choices. */
export const COMPOSER_PREDICTION_MAX_TOKENS = 4096;
/** Skip automatic predictions above this context depth to avoid zero-cache spikes. */
export const DEFAULT_MAX_PREDICTION_CONTEXT_TOKENS = 100_000;
const DEFAULT_PREDICTION_TIMEOUT_MS = 20_000;
const MIN_PREDICTION_TIMEOUT_MS = 2_000;

export function resolveMaxContextTokens(envValue?: string): number {
	if (envValue === undefined || envValue.trim() === "") return DEFAULT_MAX_PREDICTION_CONTEXT_TOKENS;
	const parsed = Number.parseInt(envValue.trim(), 10);
	return Number.isFinite(parsed) ? parsed : DEFAULT_MAX_PREDICTION_CONTEXT_TOKENS;
}

export function latestContextTokens(branch: readonly { type: string; message?: { role?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number } } }[]): number {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry?.type !== "message" || entry.message?.role !== "assistant" || !entry.message.usage) continue;
		const u = entry.message.usage;
		const total = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0);
		if (total > 0) return total;
	}
	return 0;
}

/** One pair of double quotes or backticks around a whole reply line. */
const WRAPPING_QUOTES = /^(?:"([^"]*)"|“([^“”]*)”|`([^`]*)`)$/;
/** Accidental list markers some models emit despite prompt instructions. */
const LIST_MARKER = /^\s*(?:[-*•]|\d{1,2}[.)])\s+/;
/** Bare XML/HTML wrapper tags echoed from the prompt (e.g. `<composer-prediction>`). */
const BARE_XML_TAG = /^<\/?[a-z][a-z0-9_-]*\s*\/?>$/i;
/** Markdown code fence lines (e.g. ``` or ```text). */
const CODE_FENCE = /^```[a-z0-9_-]*$/i;
/** Non-alphanumeric characters collapsed during case/punctuation deduplication. */
const NON_WORD = /[^\p{L}\p{N}]+/gu;

/** Ordered substrings used when the user explicitly opts into `/suggest model fast`. */
const FAST_MODEL_PATTERNS = [
	"flash-lite",
	"haiku",
	"flash",
	"gemma",
	"mini",
	"nano",
	"small",
];

type EditorFactory = NonNullable<Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]>;

function cleanLine(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\r\n\t\p{Cc}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function parseTimeoutMs(raw: string | undefined): number {
	if (!raw) return DEFAULT_PREDICTION_TIMEOUT_MS;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < MIN_PREDICTION_TIMEOUT_MS) return DEFAULT_PREDICTION_TIMEOUT_MS;
	return Math.floor(n);
}

/**
 * Render OMP's static composer-prediction instruction block.
 */
export function renderComposerPredictionPrompt(maxChoices = MAX_PREDICTION_CHOICES): string {
	const multi = maxChoices > 1;
	const header = multi
		? `Predict the user's next message in this conversation. Reply with up to ${maxChoices} different messages they might send next, one per line, most likely first, each exactly as the user would type it.`
		: "Predict the user's next message in this conversation. Reply with that message only, exactly as the user would type it.";
	const formatRules = multi
		? [
				"- Make each line a different next step or intent, never a rewording of another line. Include only plausible ones; fewer lines is fine.",
				"- One message per line. No XML tags, numbering, bullets, quotes, preamble, or markdown.",
				"- Keep each short; usually under 20 words.",
			]
		: [
				"- One line. No XML tags, quotes, preamble, or markdown.",
				"- Keep it short; usually under 20 words.",
			];

	return [
		"<composer-prediction>",
		header,
		"- Write as the user: their voice, language, tone, and typical length, judged only from messages they typed themselves. Mirror how they phrase requests.",
		"- Follow up on the latest assistant reply: approve, redirect, ask for the next step, or report a result.",
		...formatRules,
		'- The user is the person at the keyboard. Messages attributed to another agent, session, or tool are relayed, not theirs: `<irc>` blocks, and pasted notes headed with a sender (e.g. "Note from the build session: …", "From LEAD: …"). Never predict a relay or write in its sender\'s voice.',
		`- No confident guess: reply exactly ${COMPOSER_PREDICTION_SKIP_REPLY}`,
		"</composer-prediction>",
	].join("\n");
}

/**
 * Normalize one prediction line (OMP-style), or `undefined` when skipped/unusable.
 * Never truncates valid predictions with `…` — the renderer truncates visually
 * to terminal width while Tab inserts the full clean text.
 */
export function parseComposerPrediction(reply: string): string | undefined {
	let text = cleanLine(reply);
	const quoted = WRAPPING_QUOTES.exec(text);
	if (quoted) text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? "").trim();
	if (
		!text ||
		text.length < 2 ||
		BARE_XML_TAG.test(text) ||
		CODE_FENCE.test(text) ||
		text.includes(COMPOSER_PREDICTION_SKIP_REPLY) ||
		text.length > MAX_PREDICTION_LENGTH
	) {
		return undefined;
	}
	return text;
}

/**
 * Normalize a multi-line alternatives reply (one message per line, most likely
 * first) into at most `max` distinct predictions, or `undefined` when declined.
 */
export function parseComposerPredictions(reply: string, max = MAX_PREDICTION_CHOICES): string[] | undefined {
	const unwrapped = reply.replace(/<\/?composer-prediction>/gi, "");
	const lines = unwrapped
		.split(/\r?\n/)
		.map((raw) => raw.replace(LIST_MARKER, ""))
		.filter((line) => {
			const trimmed = line.trim();
			return trimmed.length > 0 && !BARE_XML_TAG.test(trimmed) && !CODE_FENCE.test(trimmed);
		});
	const choices: string[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < lines.length; i++) {
		if (choices.length >= max) break;
		const line = lines[i]!;
		// A skip in place of the most likely message declines the whole prediction.
		if (choices.length === 0 && line.includes(COMPOSER_PREDICTION_SKIP_REPLY)) return undefined;
		const text = parseComposerPrediction(line);
		if (!text) continue;
		// Drop leading preamble like "Here are some options:" despite the prompt.
		if (i === 0 && i < lines.length - 1 && text.endsWith(":")) continue;
		const key = text.toLowerCase().replace(NON_WORD, " ").trim() || text;
		if (seen.has(key)) continue;
		seen.add(key);
		choices.push(text);
	}
	return choices.length > 0 ? choices : undefined;
}

/**
 * Pick the model for background composer predictions.
 *
 * Defaults to the active session model (matching OMP) so predictions use the
 * same intelligence and read the warm prompt cache from the just-finished turn.
 * Explicit overrides: `off`/`none` disables; `fast` picks a small/fast model;
 * `<provider>/<id>` or `<id>` pins a specific model.
 */
export function selectPredictionModel(
	available: readonly Model<Api>[],
	activeModel: Model<Api> | undefined,
	override?: string,
	branch?: readonly unknown[],
): Model<Api> | undefined {
	const spec = (override ?? "").trim();
	const lower = spec.toLowerCase();
	if (lower === "off" || lower === "none") return undefined;

	let resolvedActive = activeModel;
	if (resolvedActive?.api === "pi-virtual" && branch) {
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as {
				type?: string;
				message?: { role?: string; api?: string; provider?: string; model?: string; stopReason?: string };
			};
			if (entry?.type !== "message" || !entry.message) continue;
			const msg = entry.message;
			if (
				msg.role === "assistant" &&
				msg.api !== "pi-virtual" &&
				msg.stopReason !== "error" &&
				msg.stopReason !== "aborted" &&
				msg.provider &&
				msg.model
			) {
				const physical = available.find((m) => m.provider === msg.provider && m.id === msg.model);
				if (physical) {
					resolvedActive = physical;
					break;
				}
			}
		}
	}

	if (!spec || lower === "auto" || lower === "session") {
		return resolvedActive ?? available[0];
	}

	if (lower === "fast") {
		const sameProvider = resolvedActive
			? available.filter((m) => m.provider === resolvedActive.provider)
			: [];
		const pools = sameProvider.length > 0 ? [sameProvider, available] : [available];
		for (const pool of pools) {
			for (const pattern of FAST_MODEL_PATTERNS) {
				const match = pool.find((m) => m.id.toLowerCase().includes(pattern));
				if (match) return match;
			}
		}
		return resolvedActive ?? available[0];
	}

	const slash = spec.indexOf("/");
	if (slash > 0) {
		const provider = spec.slice(0, slash);
		const id = spec.slice(slash + 1);
		const exact = available.find((m) => m.provider === provider && m.id === id);
		if (exact) return exact;
	}
	const fuzzy = available.find(
		(m) => m.id.toLowerCase() === lower || `${m.provider}/${m.id}`.toLowerCase() === lower,
	);
	return fuzzy ?? resolvedActive ?? available[0];
}

/**
 * Choose the reasoning effort for the prediction side turn:
 * - Non-reasoning models or session thinking `"off"`: omit (`undefined`).
 * - Reasoning active on session: `"minimal"` (lowest non-off effort, clamped
 *   per model by Pi's adapters, keeping thinking enabled so prior thinking
 *   blocks remain valid on strict providers like Anthropic).
 */
export function resolvePredictionReasoning(
	model: Model<Api>,
	sessionThinkingLevel: string | undefined,
): ThinkingLevel | undefined {
	if (!model.reasoning || sessionThinkingLevel === "off") return undefined;
	return "minimal";
}

/**
 * Build the active tool declarations matching what the main agent loop sends,
 * so the provider prompt prefix matches for prompt-cache hits.
 */
function buildActiveTools(pi: ExtensionAPI): Tool[] | undefined {
	const activeNames = new Set(pi.getActiveTools());
	if (activeNames.size === 0) return undefined;
	const tools: Tool[] = [];
	for (const info of pi.getAllTools()) {
		if (!activeNames.has(info.name)) continue;
		tools.push({
			name: info.name,
			description: info.description,
			parameters: info.parameters,
		});
	}
	return tools.length > 0 ? tools : undefined;
}

/**
 * Check whether the session transcript ends on a completed assistant turn
 * suitable for predicting the user's next message.
 */
export function isPredictableTranscript(messages: readonly Message[]): boolean {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		if (msg.role === "system") continue;
		if (msg.role !== "assistant") return false;
		return msg.stopReason === "stop" || msg.stopReason === "length";
	}
	return false;
}

/**
 * Build an ephemeral side-turn `Context` over the full compaction-aware
 * session transcript, system prompt, and active tools (matching OMP's
 * cache-warm `runEphemeralTurn`).
 */
export function buildSessionPredictionContext(
	systemPrompt: string,
	llmMessages: readonly Message[],
	tools: readonly Tool[] | undefined,
	maxChoices = MAX_PREDICTION_CHOICES,
): Context | undefined {
	if (!isPredictableTranscript(llmMessages)) return undefined;
	const hasSystemMessage = llmMessages.some((m) => m.role === "system");
	return {
		systemPrompt: hasSystemMessage ? undefined : systemPrompt || undefined,
		tools: hasSystemMessage ? undefined : tools && tools.length > 0 ? [...tools] : undefined,
		messages: [
			...llmMessages,
			{
				role: "user",
				content: renderComposerPredictionPrompt(maxChoices),
				timestamp: Date.now(),
			},
		],
	};
}

/**
 * Overlay a dimmed ghost suggestion onto an empty editor content line while
 * preserving CURSOR_MARKER / software reverse-video cursor and exact `width`.
 */
export function injectGhostLine(
	line: string,
	width: number,
	suggestion: string,
	hintOverride?: string,
): string {
	return injectGhostSuffix(line, width, suggestion, 0, hintOverride);
}

/**
 * Overlay a dimmed ghost suffix after the cursor on a single-line editor row
 * (empty or partially typed prefix), preserving CURSOR_MARKER, reverse cursor,
 * and exact terminal `width`.
 */
export function injectGhostSuffix(
	line: string,
	width: number,
	suffix: string,
	prefixLen = 0,
	hintOverride?: string,
): string {
	if (width < 6 || (!suffix && !hintOverride)) return line;

	const markerIdx = line.indexOf(CURSOR_MARKER);
	const hasMarker = markerIdx >= 0;
	const before = hasMarker ? line.slice(0, markerIdx) : prefixLen === 0 ? "" : line;
	const after = hasMarker ? line.slice(markerIdx + CURSOR_MARKER.length) : line;
	const beforeW = visibleWidth(before);
	const remW = width - beforeW;
	if (remW < 3) return line;

	const hasFakeCursor = after.includes(FAKE_CURSOR_START) && after.includes(FAKE_CURSOR_END);
	const hasReverseCursor = after.includes("\x1b[7m");
	const defaultHint =
		prefixLen === 0 ? (remW >= 30 ? "  Tab ⇥" : "") : remW >= 20 ? "  ⇥" : "";
	const hint = hintOverride !== undefined ? (remW >= hintOverride.length + (suffix ? 6 : 2) ? hintOverride : "") : defaultHint;
	const hintW = visibleWidth(hint);
	const marker = hasMarker ? CURSOR_MARKER : "";

	if (!suffix) {
		// No suffix (e.g., cycling hint after accepting a full choice); append dim hint at right edge.
		const cursorBlock = hasFakeCursor
			? `${FAKE_CURSOR_START} ${FAKE_CURSOR_END}`
			: hasReverseCursor
				? "\x1b[7m \x1b[0m"
				: "";
		const cursorW = cursorBlock ? 1 : 0;
		const pad = Math.max(0, remW - cursorW - hintW);
		return `${before}${marker}${cursorBlock}${" ".repeat(pad)}${hint ? `\x1b[2m${hint}\x1b[22m` : ""}`;
	}

	const reserve = prefixLen === 0 && hintW > 0 ? 1 : 0;
	const maxGhostW = Math.max(1, remW - hintW - reserve);
	const ghost = truncateToWidth(suffix, maxGhostW, "…");
	const ghostW = visibleWidth(ghost);

	if (hasFakeCursor) {
		const first = ghost.slice(0, 1) || " ";
		const rest = ghost.slice(1);
		const pad = Math.max(0, remW - ghostW - hintW);
		return `${before}${marker}${FAKE_CURSOR_START}${first}${FAKE_CURSOR_END}${rest ? `\x1b[2m${rest}\x1b[22m` : ""}${" ".repeat(pad)}${hint ? `\x1b[2m${hint}\x1b[22m` : ""}`;
	}

	if (hasReverseCursor) {
		const first = ghost.slice(0, 1) || " ";
		const rest = ghost.slice(1);
		const pad = Math.max(0, remW - ghostW - hintW);
		return `${before}${marker}\x1b[7m${first}\x1b[0m${rest ? `\x1b[2m${rest}\x1b[22m` : ""}${" ".repeat(pad)}${hint ? `\x1b[2m${hint}\x1b[22m` : ""}`;
	}

	const pad = Math.max(0, remW - ghostW - hintW);
	return `${before}${marker}\x1b[2m${ghost}\x1b[22m${" ".repeat(pad)}${hint ? `\x1b[2m${hint}\x1b[22m` : ""}`;
}

function normalizeChoices(raw: string | readonly string[] | undefined): readonly string[] {
	if (!raw) return [];
	if (typeof raw === "string") return raw ? [raw] : [];
	return raw.filter((c) => c.length > 0);
}

function isCursorAtEnd(target: EditorComponent, text: string): boolean {
	if (text.includes("\n")) return false;
	const withCursor = target as EditorComponent & { getCursor?: () => { line: number; col: number } };
	if (typeof withCursor.getCursor !== "function") return true;
	const cursor = withCursor.getCursor();
	return cursor.line === 0 && cursor.col === text.length;
}

export function wrapEditorWithGhostText(
	inner: EditorComponent,
	tui: TUI,
	getSuggestion: () => string | readonly string[] | undefined,
	clearSuggestion?: () => void,
): EditorComponent {
	let insertedIndex: number | undefined;

	const findShown = (
		target: EditorComponent,
	): { index: number; choice: string; suffix: string; total: number } | undefined => {
		const choices = normalizeChoices(getSuggestion());
		if (choices.length === 0) return undefined;
		const typed = target.getText();
		if (!isCursorAtEnd(target, typed)) return undefined;
		// After inserting an exact choice, don't immediately re-offer a longer one as suffix.
		if (insertedIndex !== undefined && typed === choices[insertedIndex]) return undefined;
		const index = choices.findIndex((choice) => typed.length < choice.length && choice.startsWith(typed));
		if (index < 0) return undefined;
		const choice = choices[index]!;
		return { index, choice, suffix: choice.slice(typed.length), total: choices.length };
	};

	const findCycleIndex = (target: EditorComponent): { index: number; total: number; choices: readonly string[] } | undefined => {
		const choices = normalizeChoices(getSuggestion());
		if (choices.length < 2) return undefined;
		const typed = target.getText();
		if (!isCursorAtEnd(target, typed)) return undefined;
		const index = choices.indexOf(typed);
		if (index < 0) return undefined;
		return { index, total: choices.length, choices };
	};

	return new Proxy(inner, {
		get(target, prop) {
			if (prop === "handleInput") {
				return (data: string) => {
					const isTab = matchesKey(data, "tab");
					const isRight = matchesKey(data, "right");

					if (isTab || isRight) {
						const shown = findShown(target);
						if (shown) {
							target.setText(shown.choice);
							if (shown.total <= 1) {
								insertedIndex = undefined;
								clearSuggestion?.();
							} else {
								insertedIndex = shown.index;
							}
							tui.requestRender();
							return;
						}
						// Tab again over an inserted alternative cycles through all choices.
						if (isTab) {
							const cycle = findCycleIndex(target);
							if (cycle) {
								const nextIdx = (cycle.index + 1) % cycle.total;
								insertedIndex = nextIdx;
								target.setText(cycle.choices[nextIdx]!);
								tui.requestRender();
								return;
							}
						}
					}

					target.handleInput(data);
					const afterText = target.getText();
					const choices = normalizeChoices(getSuggestion());
					if (insertedIndex !== undefined && afterText !== choices[insertedIndex]) {
						insertedIndex = undefined;
					}
				};
			}
			if (prop === "render") {
				return (width: number) => {
					const lines = target.render(width);
					if (lines.length < 3) return lines;

					const shown = findShown(target);
					if (shown) {
						const typed = target.getText();
						const hint =
							typed.length === 0
								? shown.total > 1
									? `  Tab ⇥ (1/${shown.total})`
									: "  Tab ⇥"
								: undefined;
						const next = lines.slice();
						next[1] = injectGhostSuffix(lines[1]!, width, shown.suffix, typed.length, hint);
						return next;
					}

					const cycle = findCycleIndex(target);
					if (cycle && insertedIndex !== undefined) {
						const next = lines.slice();
						next[1] = injectGhostSuffix(
							lines[1]!,
							width,
							"",
							target.getText().length,
							`  Tab ${cycle.index + 1}/${cycle.total} ↻`,
						);
						return next;
					}

					return lines;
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

function extractAssistantReplyText(message: AssistantMessage): string {
	return message.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

function latestConversationalEntryId(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { id?: string; type?: string };
		if (entry.type === "message" || entry.type === "compaction" || entry.type === "branch_summary") {
			return entry.id;
		}
	}
	return undefined;
}

function extractSavedPrediction(ctx: ExtensionContext): readonly string[] | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as {
			type?: string;
			customType?: string;
			data?: { choices?: unknown };
		};
		if (entry.type === "custom" && entry.customType === PREDICTION_ENTRY_KEY) {
			const saved = entry.data?.choices;
			if (Array.isArray(saved)) {
				const clean = saved.filter((s): s is string => typeof s === "string" && s.trim().length > 0);
				if (clean.length > 0) return clean;
			}
			return undefined;
		}
		// Stop looking past the latest real conversation message or compaction boundary.
		if (entry.type === "message" || entry.type === "compaction" || entry.type === "branch_summary") {
			return undefined;
		}
	}
	return undefined;
}

export default function (pi: ExtensionAPI) {
	let choices: string[] = [];
	let activeTui: TUI | undefined;
	let activeEditor: EditorComponent | undefined;
	let inFlight: AbortController | undefined;
	let wrapTimer: ReturnType<typeof setTimeout> | undefined;
	let modelOverride: string | undefined = process.env.PI_NEXT_STEP_MODEL;
	const timeoutMs = parseTimeoutMs(process.env.PI_NEXT_STEP_TIMEOUT_MS);
	let lastStatus = "idle";
	let lastRunSystemPrompt: string | undefined;

	const cancelInFlight = () => {
		inFlight?.abort();
		inFlight = undefined;
	};

	const clearWrapTimer = () => {
		if (wrapTimer) {
			clearTimeout(wrapTimer);
			wrapTimer = undefined;
		}
	};

	const setChoices = (next: readonly string[] | undefined, persist = false) => {
		const normalized = (next ?? [])
			.map((s) => parseComposerPrediction(s))
			.filter((s): s is string => Boolean(s))
			.slice(0, MAX_PREDICTION_CHOICES);
		if (persist && normalized.length > 0) {
			try {
				pi.appendEntry(PREDICTION_ENTRY_KEY, { choices: normalized });
			} catch {
				// Ignore persistence errors on read-only / ephemeral sessions.
			}
		}
		if (
			normalized.length === choices.length &&
			normalized.every((val, i) => val === choices[i])
		) {
			return;
		}
		choices = normalized;
		activeTui?.requestRender();
	};

	const clearAll = () => {
		cancelInFlight();
		setChoices(undefined);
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
			const editor = wrapEditorWithGhostText(inner, tui, () => choices);
			activeEditor = editor;
			return editor;
		};
		(wrapped as unknown as Record<symbol, unknown>)[WRAPPED_FACTORY] = true;
		ctx.ui.setEditorComponent(wrapped);
	};

	const scheduleWrap = (ctx: ExtensionContext, restoreAfterWrap = false) => {
		clearWrapTimer();
		// Macrotask runs after all awaited `session_start` handlers (including pi-vim) finish.
		wrapTimer = setTimeout(() => {
			wrapTimer = undefined;
			ensureWrapped(ctx);
			if (!restoreAfterWrap || ctx.mode !== "tui") return;
			if (activeEditor && activeEditor.getText().length > 0) return;
			const saved = extractSavedPrediction(ctx);
			if (saved) {
				lastStatus = `restored ${saved.length} choice(s) from branch`;
				setChoices(saved);
			}
		}, 0);
	};

	const runPrediction = async (ctx: ExtensionContext, opts?: { force?: boolean }) => {
		cancelInFlight();
		if (ctx.mode !== "tui") return;
		ensureWrapped(ctx);
		if (!ctx.isIdle() || ctx.hasPendingMessages()) {
			lastStatus = "skipped (agent busy or pending messages)";
			return;
		}
		if (activeEditor && activeEditor.getText().length > 0) {
			lastStatus = "skipped (non-empty draft)";
			return;
		}

		const available = ctx.modelRegistry?.getAvailable?.() ?? [];
		const branch = ctx.sessionManager.getBranch();
		const maxContextTokens = resolveMaxContextTokens(process.env.PI_NEXT_STEP_MAX_CONTEXT_TOKENS);
		if (!opts?.force && maxContextTokens > 0) {
			const tokens = latestContextTokens(branch as Parameters<typeof latestContextTokens>[0]);
			if (tokens > maxContextTokens) {
				lastStatus = `skipped (context ${tokens} > ${maxContextTokens} tokens)`;
				return;
			}
		}
		const model = selectPredictionModel(available, ctx.model, modelOverride, branch);
		if (!model || !ctx.modelRegistry?.streamSimple) {
			lastStatus = modelOverride?.toLowerCase() === "off" || modelOverride?.toLowerCase() === "none"
				? "disabled"
				: "skipped (no model)";
			return;
		}

		const sessionContext = buildSessionContext(
			ctx.sessionManager.getEntries(),
			ctx.sessionManager.getLeafId(),
		);
		const llmMessages = convertToLlm(sessionContext.messages);
		const tools = buildActiveTools(pi);
		const predContext = buildSessionPredictionContext(
			lastRunSystemPrompt || ctx.getSystemPrompt(),
			llmMessages,
			tools,
			MAX_PREDICTION_CHOICES,
		);
		if (!predContext) {
			lastStatus = "skipped (last turn not a completed assistant reply)";
			return;
		}

		const unwrappedSessionModel = selectPredictionModel(available, ctx.model, "session", branch);
		const sameModel = Boolean(
			unwrappedSessionModel &&
				model.provider === unwrappedSessionModel.provider &&
				model.id === unwrappedSessionModel.id,
		);
		const reasoning = resolvePredictionReasoning(model, ctx.thinkingLevel);
		const anchorConvId = latestConversationalEntryId(ctx);
		const anchorSessionId = ctx.sessionManager.getSessionId();
		const controller = new AbortController();
		inFlight = controller;
		const startedAt = Date.now();
		lastStatus = `running (${model.provider}/${model.id}${reasoning ? `, reasoning=${reasoning}` : ""})…`;

		try {
			const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
			const stream = ctx.modelRegistry.streamSimple(model, predContext, {
				signal,
				maxTokens: COMPOSER_PREDICTION_MAX_TOKENS,
				toolChoice: "none",
				disableContinuation: true,
				...(reasoning ? { reasoning } : {}),
				...(sameModel
					? { sessionId: anchorSessionId }
					: { cacheRetention: "none" as const }),
			});
			const reply = await stream.result();
			const elapsed = Date.now() - startedAt;
			if (inFlight !== controller || controller.signal.aborted) {
				lastStatus = `aborted after ${elapsed}ms`;
				return;
			}
			if (
				ctx.sessionManager.getSessionId() !== anchorSessionId ||
				latestConversationalEntryId(ctx) !== anchorConvId
			) {
				lastStatus = `stale branch after ${elapsed}ms`;
				return;
			}
			if (!ctx.isIdle() || ctx.hasPendingMessages()) {
				lastStatus = `dropped (agent resumed, ${elapsed}ms)`;
				return;
			}

			const cacheNote = reply.usage?.cacheRead ? `, cacheRead=${reply.usage.cacheRead}` : "";
			if (reply.usage) {
				try {
					pi.appendUsage?.({
						kind: "next-step",
						provider: reply.provider ?? model.provider,
						model: reply.model ?? model.id,
						usage: reply.usage,
					});
				} catch {
					// Ignore usage logging errors in read-only/ephemeral sessions.
				}
			}
			if (reply.stopReason === "stop") {
				const rawText = extractAssistantReplyText(reply);
				const parsed = parseComposerPredictions(rawText, MAX_PREDICTION_CHOICES);
				if (parsed && parsed.length > 0) {
					lastStatus = `offered ${parsed.length} choice(s) via ${model.provider}/${model.id} (${elapsed}ms${cacheNote})`;
					setChoices(parsed, true);
					return;
				}
				if (rawText.includes(COMPOSER_PREDICTION_SKIP_REPLY)) {
					lastStatus = `declined (${COMPOSER_PREDICTION_SKIP_REPLY}, ${elapsed}ms${cacheNote})`;
					return;
				}
				lastStatus = `empty/unparsed reply (${elapsed}ms${cacheNote})`;
			} else {
				lastStatus = `stopReason=${reply.stopReason}${reply.errorMessage ? `: ${reply.errorMessage}` : ""} (${elapsed}ms${cacheNote})`;
			}
		} catch (err) {
			const elapsed = Date.now() - startedAt;
			lastStatus = `error (${elapsed}ms): ${err instanceof Error ? err.message : String(err)}`;
		} finally {
			if (inFlight === controller) inFlight = undefined;
		}
	};

	pi.events.on("next-step:set", (data: unknown) => {
		cancelInFlight();
		if (typeof data === "string") setChoices([data]);
		else if (Array.isArray(data)) setChoices(data.filter((x): x is string => typeof x === "string"));
		else setChoices(undefined);
	});

	pi.on("session_start", (_, ctx) => {
		lastRunSystemPrompt = undefined;
		clearAll();
		scheduleWrap(ctx, true);
	});

	pi.on("session_tree", (_, ctx) => {
		lastRunSystemPrompt = undefined;
		clearAll();
		scheduleWrap(ctx, true);
	});

	pi.on("session_shutdown", () => {
		lastRunSystemPrompt = undefined;
		clearWrapTimer();
		clearAll();
	});

	pi.on("agent_start", () => {
		lastRunSystemPrompt = undefined;
		clearAll();
	});

	pi.on("agent_end", (_, ctx) => {
		if (ctx.mode !== "tui") return;
		lastRunSystemPrompt = ctx.getSystemPrompt();
	});

	pi.on("agent_settled", (event, ctx) => {
		if (ctx.mode !== "tui" || event.aborted) return;
		void runPrediction(ctx);
	});

	pi.registerCommand("suggest", {
		description: "Manage next-step predictions (/suggest <status|refresh|clear|model <session|fast|provider/id|off>|text>)",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (!trimmed || trimmed.toLowerCase() === "clear") {
				clearAll();
				ctx.ui.notify("Cleared next-step suggestion.", "info");
				return;
			}
			if (trimmed.toLowerCase() === "status") {
				const available = ctx.modelRegistry?.getAvailable?.() ?? [];
				const resolved = selectPredictionModel(available, ctx.model, modelOverride, ctx.sessionManager.getBranch());
				const wrapped = Boolean((ctx.ui.getEditorComponent?.() as unknown as Record<symbol, unknown> | undefined)?.[WRAPPED_FACTORY]);
				ctx.ui.notify(
					`next-step: ${lastStatus} | model=${resolved ? `${resolved.provider}/${resolved.id}` : "off"} | wrapped=${wrapped} | choices=${choices.length}${choices.length ? ` [${choices.join(" | ")}]` : ""}`,
					"info",
				);
				return;
			}
			if (trimmed.toLowerCase() === "refresh" || trimmed.toLowerCase() === "run") {
				ctx.ui.notify("Refreshing next-step predictions…", "info");
				void runPrediction(ctx, { force: true });
				return;
			}
			if (/^model(?:\s+|$)/i.test(trimmed)) {
				const spec = trimmed.replace(/^model\s*/i, "").trim();
				if (!spec) {
					const available = ctx.modelRegistry?.getAvailable?.() ?? [];
					const resolved = selectPredictionModel(available, ctx.model, modelOverride, ctx.sessionManager.getBranch());
					ctx.ui.notify(
						`Next-step model: ${modelOverride ?? "session"} (resolved: ${resolved ? `${resolved.provider}/${resolved.id}` : "disabled"})`,
						"info",
					);
					return;
				}
				modelOverride = spec.toLowerCase() === "auto" || spec.toLowerCase() === "session" ? undefined : spec;
				if (spec.toLowerCase() === "off" || spec.toLowerCase() === "none") clearAll();
				ctx.ui.notify(`Next-step prediction model set to ${spec}.`, "info");
				return;
			}
			cancelInFlight();
			ensureWrapped(ctx);
			setChoices([trimmed]);
		},
	});
}
