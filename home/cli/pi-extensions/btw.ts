/**
 * Pi extension: `/btw <question>` side-channel ephemeral Q&A overlay.
 *
 * Answers a quick one-off question using the current session's recent context
 * in a scrollable floating overlay without appending anything to the main
 * transcript or invalidating the session's prompt cache.
 */

import type { Context } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";

const MAX_CONTEXT_TURNS = 12;
const MAX_TURN_CHARS = 1_400;
const MAX_TOTAL_CHARS = 12_000;
const BTW_TIMEOUT_MS = 60_000;

export interface BtwTurn {
	role: "user" | "assistant";
	text: string;
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(b): b is { type: string; text?: string } =>
				Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"),
		)
		.map((b) => b.text ?? "")
		.join("\n")
		.trim();
}

export function extractRecentTurns(entries: readonly unknown[]): BtwTurn[] {
	const turns: BtwTurn[] = [];
	for (const raw of entries) {
		const entry = raw as { type?: string; message?: { role?: string; content?: unknown } };
		if (entry.type !== "message" || !entry.message) continue;
		const role = entry.message.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = extractText(entry.message.content);
		if (text) turns.push({ role, text });
	}
	return turns;
}

export function buildBtwContext(turns: readonly BtwTurn[], question: string): Context {
	const recent = turns.slice(-MAX_CONTEXT_TURNS);
	const blocks: string[] = [];
	let total = 0;

	for (let i = recent.length - 1; i >= 0; i--) {
		const t = recent[i]!;
		const label = t.role === "user" ? "User" : "Assistant";
		const body = t.text.length > MAX_TURN_CHARS ? `${t.text.slice(0, MAX_TURN_CHARS - 1).trimEnd()}…` : t.text;
		const block = `${label}: ${body}`;
		if (blocks.length > 0 && total + block.length > MAX_TOTAL_CHARS) break;
		blocks.unshift(block);
		total += block.length;
	}

	const userPrompt = blocks.length > 0
		? `<session-context>\n${blocks.join("\n\n")}\n</session-context>\n\nSide question (ephemeral — do not assume tools are available):\n${question}`
		: question;

	return {
		systemPrompt:
			"You are answering a quick side-channel `/btw` question from the user while they work in a coding session. " +
			"Be concise, direct, and grounded in the provided session context. You have no tools in this side channel.",
		messages: [{ role: "user", content: userPrompt, timestamp: Date.now() }],
	};
}

export class BtwOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly question: string;
	private readonly modelLabel: string;
	private readonly abort: AbortController;
	private readonly done: () => void;
	private answerText = "";
	private status: "streaming" | "done" | "error" = "streaming";
	private errorText = "";
	private scrollOffset = 0;
	private lastMaxScroll = 0;
	private settled = false;

	constructor(
		tui: TUI,
		theme: Theme,
		question: string,
		modelLabel: string,
		abort: AbortController,
		done: () => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.question = question;
		this.modelLabel = modelLabel;
		this.abort = abort;
		this.done = done;
	}

	appendDelta(delta: string): void {
		this.answerText += delta;
		this.tui.requestRender();
	}

	setFinal(text: string): void {
		if (text) this.answerText = text;
		this.status = "done";
		this.tui.requestRender();
	}

	setError(message: string): void {
		this.errorText = message;
		this.status = "error";
		this.tui.requestRender();
	}

	private close(): void {
		if (this.settled) return;
		this.settled = true;
		this.abort.abort();
		this.done();
	}

	handleInput(data: string): void {
		if (this.settled || isKeyRelease(data)) return;

		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "ctrl+c") ||
			data === "q" ||
			(this.status !== "streaming" && (matchesKey(data, "enter") || data === "\r" || data === "\n"))
		) {
			this.close();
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
			return;
		}
		if (data === "g") {
			this.scrollOffset = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "G") {
			this.scrollOffset = this.lastMaxScroll;
			this.tui.requestRender();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.theme;
		const panelW = Math.max(40, width);
		const innerW = panelW - 4;
		const maxBodyLines = 18;

		const border = (s: string) => theme.fg(this.status === "error" ? "error" : "accent", s);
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

		const statusLabel =
			this.status === "streaming"
				? theme.fg("warning", "thinking…")
				: this.status === "error"
					? theme.fg("error", "error")
					: theme.fg("muted", "ephemeral");
		const header = `${theme.bold(theme.fg("toolTitle", "/btw"))} ${theme.fg("muted", `· ${this.modelLabel} · `)}${statusLabel}`;

		const lines: string[] = [rule("╭", "╮", header)];
		for (const qLine of wrapTextWithAnsi(theme.bold(`Q: ${this.question}`), innerW)) {
			lines.push(padRow(qLine));
		}
		lines.push(padRow(theme.fg("borderMuted", "─".repeat(innerW))));

		const bodySource =
			this.status === "error"
				? theme.fg("error", this.errorText || "Request failed.")
				: this.answerText
					? this.answerText
					: theme.fg("muted", "Waiting for response…");
		const wrappedBody = wrapTextWithAnsi(bodySource, innerW);
		this.lastMaxScroll = Math.max(0, wrappedBody.length - maxBodyLines);
		this.scrollOffset = Math.min(this.scrollOffset, this.lastMaxScroll);
		const visible = wrappedBody.slice(this.scrollOffset, this.scrollOffset + maxBodyLines);
		for (const row of visible) lines.push(padRow(row));

		const scrollHint =
			this.lastMaxScroll > 0
				? ` · ${this.scrollOffset + 1}-${Math.min(wrappedBody.length, this.scrollOffset + maxBodyLines)}/${wrappedBody.length} (↑↓/PgUp/PgDn)`
				: "";
		const footer = this.status === "streaming" ? `Esc abort${scrollHint}` : `Esc/Enter/q close${scrollHint}`;
		lines.push(rule("╰", "╯", theme.fg("muted", footer)));
		return lines;
	}
}

export default function (pi: ExtensionAPI) {
	let activeAbort: AbortController | undefined;

	pi.on("session_shutdown", () => {
		activeAbort?.abort();
		activeAbort = undefined;
	});

	pi.registerCommand("btw", {
		description: "Ask a side-channel question against session context without polluting history (/btw <question>)",
		handler: async (args: string, ctx: ExtensionContext) => {
			const question = args.trim();
			if (!question) {
				ctx.ui.notify("Usage: /btw <question>", "info");
				return;
			}
			let model = ctx.model ?? ctx.modelRegistry.getAvailable()[0];
			if (model?.api === "pi-virtual") {
				const branch = ctx.sessionManager.getBranch();
				for (let i = branch.length - 1; i >= 0; i--) {
					const entry = branch[i];
					if (entry?.type !== "message") continue;
					const msg = entry.message as { role?: string; api?: string; provider?: string; model?: string; stopReason?: string };
					if (
						msg.role === "assistant" &&
						msg.api !== "pi-virtual" &&
						msg.stopReason !== "error" &&
						msg.stopReason !== "aborted" &&
						msg.provider &&
						msg.model
					) {
						const physical = ctx.modelRegistry.find(msg.provider, msg.model);
						if (physical) {
							model = physical;
							break;
						}
					}
				}
			}
			if (!model) {
				ctx.ui.notify("/btw: no active or available model configured.", "error");
				return;
			}

			const turns = extractRecentTurns(ctx.sessionManager.getBranch());
			const context = buildBtwContext(turns, question);
			const controller = new AbortController();
			activeAbort = controller;

			if (!ctx.hasUI || ctx.mode !== "tui") {
				try {
					const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(BTW_TIMEOUT_MS)]);
					const reply = await ctx.modelRegistry.streamSimple(model, context, {
						signal,
						cacheRetention: "none",
					}).result();
					if (reply.usage) {
						try {
							pi.appendUsage?.({
								kind: "btw",
								provider: reply.provider ?? model.provider,
								model: reply.model ?? model.id,
								usage: reply.usage,
							});
						} catch {
							// Ignore usage logging errors in read-only/ephemeral sessions.
						}
					}
					const text = reply.content
						.filter((b): b is { type: "text"; text: string } => b.type === "text")
						.map((b) => b.text)
						.join("\n");
					ctx.ui.notify(text || "(empty response)", "info");
				} finally {
					if (activeAbort === controller) activeAbort = undefined;
				}
				return;
			}

			const modelLabel = `${model.provider}/${model.id}`;
			await ctx.ui.custom<void>(
				(tui, theme, _kb, done) => {
					const overlay = new BtwOverlay(tui, theme, question, modelLabel, controller, done);
					void (async () => {
						try {
							const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(BTW_TIMEOUT_MS)]);
							const stream = ctx.modelRegistry.streamSimple(model, context, {
								signal,
								cacheRetention: "none",
							});
							for await (const event of stream) {
								if (controller.signal.aborted) break;
								if (event.type === "text_delta" && event.delta) {
									overlay.appendDelta(event.delta);
								}
							}
							if (controller.signal.aborted) return;
							const finalMsg = await stream.result();
							if (finalMsg.usage) {
								try {
									pi.appendUsage?.({
										kind: "btw",
										provider: finalMsg.provider ?? model.provider,
										model: finalMsg.model ?? model.id,
										usage: finalMsg.usage,
									});
								} catch {
									// Ignore usage logging errors in read-only/ephemeral sessions.
								}
							}
							if (finalMsg.stopReason === "error") {
								overlay.setError(finalMsg.errorMessage || "Model returned an error.");
								return;
							}
							const finalText = finalMsg.content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join("\n");
							overlay.setFinal(finalText);
						} catch (err) {
							if (!controller.signal.aborted) {
								overlay.setError(err instanceof Error ? err.message : String(err));
							}
						} finally {
							if (activeAbort === controller) activeAbort = undefined;
						}
					})();
					return overlay;
				},
				{
					overlay: true,
					overlayOptions: {
						width: "82%",
						maxHeight: "82%",
						anchor: "center",
					},
				},
			);
		},
	});
}
