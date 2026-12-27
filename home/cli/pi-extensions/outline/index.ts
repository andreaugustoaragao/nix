/**
 * Pi extension: Markdown-viewer-style conversation outline navigator.
 *
 * - Opens a floating TOC overlay via `/outline` or `Alt+O`.
 * - Groups each user prompt with its assistant response and tool activity,
 *   showing a concise topic + 2–4 compressed bullet points per turn.
 * - Uses instant deterministic summaries by default and incrementally upgrades
 *   unsummarized turns with a fast LLM on `agent_end` or `r` (`/outline refresh`).
 * - Supports live filtering (`/`), compact toggle (`c`), detail reader (`Enter`
 *   or wide split-pane layout), and tree navigation jump (`g`).
 */

import { execFile } from "node:child_process";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	OutlineLiveServer,
	buildHerdrOutlinePayload,
	closeTernTspSplit,
	detectOutlineHost,
	openHostCard,
	openTernTspSplit,
	removeTernOutlineData,
	renderOutlineHtml,
	writeHerdrOutlineData,
	writeOutlineHtml,
	writeTernOutlineData,
} from "../../outline-ext/host.ts";
import {
	OUTLINE_ENTRY_KEY,
	OUTLINE_MAX_TOKENS,
	buildOutlinePrompt,
	extractTurns,
	isLocalOutlineModel,
	parseOutlineResponse,
	resolveOutlineReasoning,
	resolveOutlineTurns,
	selectOutlineModels,
	type PersistedOutlineState,
	type TurnSummary,
} from "../../outline-ext/model.ts";
import { OutlineOverlayComponent } from "./ui.ts";

export * from "../../outline-ext/model.ts";
export * from "../../outline-ext/host.ts";
export * from "./ui.ts";

const DEFAULT_OUTLINE_TIMEOUT_MS = 15_000;
const MAX_BATCH_TURNS = 8;

function extractReplyText(reply: AssistantMessage): string {
	const parts: string[] = [];
	for (const item of reply.content) {
		if (item.type === "text" && item.text.trim()) {
			parts.push(item.text);
		}
	}
	return parts.join("\n").trim();
}

function readSavedSummaries(ctx: ExtensionContext): Record<string, TurnSummary> {
	const out: Record<string, TurnSummary> = {};
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== OUTLINE_ENTRY_KEY) continue;
		const data = entry.data as PersistedOutlineState | undefined;
		if (!data || data.v !== 1 || !data.summaries || typeof data.summaries !== "object") continue;
		for (const [id, summary] of Object.entries(data.summaries)) {
			if (summary && typeof summary === "object" && typeof summary.topic === "string") {
				out[id] = summary;
			}
		}
	}
	return out;
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_OUTLINE_DISABLE === "1") return;
	if (process.env.PI_SUBAGENT_CHILD === "1") return;

	let savedSummaries: Record<string, TurnSummary> = {};
	let modelOverride: string | undefined = process.env.PI_OUTLINE_MODEL;
	let inFlight: AbortController | undefined;
	let refreshing = false;
	let lastStatus = "idle";
	let overlayRequestRender: (() => void) | undefined;
	let lastHerdrKey = "";
	let lastTernKey = "";
	let htmlCardActive = false;
	let ternTspBlockId: string | undefined;
	const liveServer = new OutlineLiveServer();

	const syncHostOutputs = (ctx: ExtensionContext) => {
		const allEntries = ctx.sessionManager.getEntries();
		const turns = extractTurns(ctx.sessionManager.getBranch(), ctx.cwd);
		const resolved = resolveOutlineTurns(turns, savedSummaries);
		const host = detectOutlineHost();
		if (host === "herdr" && process.env.PI_OUTLINE_HERDR !== "0") {
			const termId = process.env.HC_TERMINAL_ID?.trim();
			if (termId) {
				let dataFile: string | undefined;
				let mirroredImgs: Map<string, string> | undefined;
				try {
					const written = writeHerdrOutlineData(ctx.sessionManager.getSessionId(), resolved, Date.now(), allEntries);
					dataFile = written.dataFile;
					mirroredImgs = written.mirroredImgs;
				} catch {
					// Best-effort detail snapshot.
				}
				const payload = buildHerdrOutlinePayload(resolved, Date.now(), allEntries, dataFile, mirroredImgs);
				const json = JSON.stringify(payload);
				const key = `${termId}|${json}`;
				if (key !== lastHerdrKey) {
					lastHerdrKey = key;
					execFile("hc", ["label", termId, `pi.outline=${json}`], { timeout: 2000 }, () => {
						// Best-effort label sync; ignore missing socket or transient errors.
					});
				}
			}
		}
		if (host === "tern" && process.env.PI_OUTLINE_TERN !== "0") {
			const paneId = process.env.TERN_PANE?.trim();
			if (paneId) {
				const sessionId = ctx.sessionManager.getSessionId();
				const key = `${paneId}|${sessionId}|${JSON.stringify(resolved.map((r) => [r.turn.userEntryId, r.turn.tools.length, r.turn.toolErrors.length, r.turn.hasError, r.turn.durationMs, r.turn.tokens, r.turn.costUsd, r.summary.source, r.summary.topic, r.summary.bullets]))}`;
				if (key !== lastTernKey) {
					lastTernKey = key;
					try {
						writeTernOutlineData(paneId, sessionId, ctx.cwd, resolved, Date.now(), allEntries);
					} catch {
						// Best-effort snapshot publish; never break the session loop.
					}
				}
			}
		}
		if (liveServer.isRunning()) {
			liveServer.push(resolved, {
				sessionId: ctx.sessionManager.getSessionId(),
				cwd: ctx.cwd,
				updatedAt: Date.now(),
				allEntries,
			});
		}
		if (htmlCardActive) {
			try {
				const html = renderOutlineHtml(resolved, {
					sessionId: ctx.sessionManager.getSessionId(),
					cwd: ctx.cwd,
					updatedAt: Date.now(),
					allEntries,
				});
				writeOutlineHtml(ctx.sessionManager.getSessionId(), html);
			} catch {
				// Ignore write failures.
			}
		}
	};

	const openCard = async (ctx: ExtensionContext, notifyPath = true) => {
		const allEntries = ctx.sessionManager.getEntries();
		const turns = extractTurns(ctx.sessionManager.getBranch(), ctx.cwd);
		const resolved = resolveOutlineTurns(turns, savedSummaries);
		const meta = {
			sessionId: ctx.sessionManager.getSessionId(),
			cwd: ctx.cwd,
			updatedAt: Date.now(),
			allEntries,
		};
		const html = renderOutlineHtml(resolved, meta);
		const filePath = writeOutlineHtml(meta.sessionId, html);
		htmlCardActive = true;
		let target = filePath;
		try {
			target = await liveServer.start(resolved, meta);
		} catch {
			// Fall back to static file if loopback bind fails.
		}
		const host = detectOutlineHost();
		const res = await openHostCard(host, target, process.env, filePath);
		if (res.opened) {
			if (res.blockId) ternTspBlockId = res.blockId;
			ctx.ui.notify(`Outline card opened via ${res.method}`, "info");
			return true;
		}
		if (notifyPath) {
			ctx.ui.notify(`Outline live card: ${target} (file: ${filePath})`, "info");
		}
		return false;
	};

	const cancelInFlight = () => {
		if (inFlight) {
			inFlight.abort();
			inFlight = undefined;
		}
		refreshing = false;
	};

	const syncFromBranch = (ctx: ExtensionContext) => {
		savedSummaries = readSavedSummaries(ctx);
	};

	const persistSummaries = (updates: Record<string, TurnSummary>) => {
		Object.assign(savedSummaries, updates);
		const payload: PersistedOutlineState = {
			v: 1,
			summaries: structuredClone(savedSummaries),
			updatedAt: Date.now(),
		};
		try {
			pi.appendEntry(OUTLINE_ENTRY_KEY, payload);
		} catch {
			// Ignore persistence errors in read-only or ephemeral sessions.
		}
	};

	const LOCAL_UNREACHABLE_COOLDOWN_MS = 60_000;
	let localCooldownUntil = 0;

	const summarizeUnsummarized = async (ctx: ExtensionContext, force = false) => {
		const turns = extractTurns(ctx.sessionManager.getBranch(), ctx.cwd);
		const targets = force
			? turns.slice(-MAX_BATCH_TURNS)
			: turns.filter((t) => savedSummaries[t.userEntryId]?.source !== "llm").slice(-MAX_BATCH_TURNS);

		if (targets.length === 0) {
			lastStatus = "up to date";
			return;
		}

		const available = ctx.modelRegistry?.getAvailable?.() ?? [];
		const rawCandidates = selectOutlineModels(available, ctx.model, modelOverride);
		if (rawCandidates.length === 0 || !ctx.modelRegistry?.streamSimple) {
			lastStatus =
				modelOverride?.toLowerCase() === "off" || modelOverride?.toLowerCase() === "none"
					? "disabled"
					: "skipped (no model)";
			return;
		}

		const explicitOverride = Boolean(
			modelOverride &&
				modelOverride.trim() &&
				!["auto", "fast"].includes(modelOverride.trim().toLowerCase()),
		);
		const candidates =
			!explicitOverride && Date.now() < localCooldownUntil
				? rawCandidates.filter((m) => !isLocalOutlineModel(m))
				: rawCandidates;
		const ordered = candidates.length > 0 ? candidates : rawCandidates;

		cancelInFlight();
		const controller = new AbortController();
		inFlight = controller;
		refreshing = true;
		overlayRequestRender?.();

		const anchorSessionId = ctx.sessionManager.getSessionId();
		const startedAt = Date.now();
		const prompt = buildOutlinePrompt(targets);
		let lastErr = "no candidate succeeded";
		try {
			for (const model of ordered) {
				if (inFlight !== controller || controller.signal.aborted) return;
				if (ctx.sessionManager.getSessionId() !== anchorSessionId) return;
				const perModelTimeout = isLocalOutlineModel(model) ? 6_000 : DEFAULT_OUTLINE_TIMEOUT_MS;
				try {
					const signal = AbortSignal.any([
						controller.signal,
						AbortSignal.timeout(perModelTimeout),
					]);
					const reasoning = resolveOutlineReasoning(model);
					const stream = ctx.modelRegistry.streamSimple(model, prompt as never, {
						signal,
						maxTokens: OUTLINE_MAX_TOKENS,
						toolChoice: "none",
						disableContinuation: true,
						cacheRetention: "none",
						...(reasoning ? { reasoning } : {}),
					});
					const reply = await stream.result();
					const elapsed = Date.now() - startedAt;

					if (inFlight !== controller || controller.signal.aborted) return;
					if (ctx.sessionManager.getSessionId() !== anchorSessionId) return;

					if (reply.usage) {
						try {
							pi.appendUsage?.({
								kind: "outline",
								provider: model.provider,
								model: model.id,
								usage: reply.usage,
							});
						} catch {
							// Ignore if unsupported.
						}
					}

					const parsed = parseOutlineResponse(extractReplyText(reply));
					if (parsed.length === 0) {
						lastErr = `unparseable (${model.provider}/${model.id}, ${elapsed}ms)`;
						continue;
					}
					const updates: Record<string, TurnSummary> = {};
					for (const item of parsed) {
						updates[item.userEntryId] = item;
					}
					persistSummaries(updates);
					syncHostOutputs(ctx);
					lastStatus = `updated ${parsed.length} turn(s) via ${model.provider}/${model.id} (${elapsed}ms)`;
					return;
				} catch (err) {
					if (inFlight !== controller || controller.signal.aborted) return;
					const msg = err instanceof Error ? err.message : String(err);
					lastErr = `${model.provider}/${model.id}: ${msg}`;
					if (isLocalOutlineModel(model)) {
						localCooldownUntil = Date.now() + LOCAL_UNREACHABLE_COOLDOWN_MS;
					}
				}
			}
			if (inFlight === controller && !controller.signal.aborted) {
				lastStatus = `error: ${lastErr}`;
			}
		} finally {
			if (inFlight === controller) {
				inFlight = undefined;
				refreshing = false;
				overlayRequestRender?.();
			}
		}
	};

	const openOverlay = async (ctx: ExtensionContext | ExtensionCommandContext, initialView: "turns" | "errors" = "turns") => {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		syncFromBranch(ctx);

		let jumpTarget: string | undefined;
		await ctx.ui.custom<void>(
			(tui, theme, _kb, done) => {
				overlayRequestRender = () => tui.requestRender();
				return new OutlineOverlayComponent(
					tui,
					theme,
					() => ({
						items: resolveOutlineTurns(
							extractTurns(ctx.sessionManager.getBranch(), ctx.cwd),
							savedSummaries,
						),
						allEntries: ctx.sessionManager.getEntries(),
						refreshing,
						status: lastStatus,
					}),
					{
						onRefresh: () => {
							void summarizeUnsummarized(ctx, true);
						},
						onJump: (userEntryId) => {
							jumpTarget = userEntryId;
							done();
						},
						onClose: () => {
							done();
						},
					},
					{ initialView },
				);
			},
			{
				overlay: true,
				overlayOptions: {
					width: "88%",
					maxHeight: "88%",
					anchor: "center",
				},
			},
		);
		overlayRequestRender = undefined;

		if (jumpTarget) {
			if (!("navigateTree" in ctx) || typeof ctx.navigateTree !== "function") {
				ctx.ui.notify("Use /outline to jump in the session tree.", "warning");
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Cannot jump while the agent is busy.", "warning");
				return;
			}
			try {
				await ctx.navigateTree(jumpTarget, { summarize: false });
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Jump failed: ${msg}`, "error");
			}
		}
	};

	pi.on("session_start", (_e, ctx) => {
		cancelInFlight();
		syncFromBranch(ctx);
		syncHostOutputs(ctx);
		const paneId = process.env.TERN_PANE?.trim();
		if (
			ctx.mode === "tui" &&
			detectOutlineHost() === "tern" &&
			paneId &&
			process.env.PI_OUTLINE_TERN !== "0" &&
			process.env.PI_OUTLINE_AUTO_OPEN !== "0" &&
			!process.env.PI_SUBAGENT_DEPTH
		) {
			void openTernTspSplit(paneId, process.env).then((res) => {
				if (res.opened && res.blockId) {
					ternTspBlockId = res.blockId;
				}
			});
		}
	});
	pi.on("session_tree", (_e, ctx) => {
		cancelInFlight();
		syncFromBranch(ctx);
		syncHostOutputs(ctx);
	});
	pi.on("session_shutdown", () => {
		cancelInFlight();
		liveServer.close();
		if (ternTspBlockId) {
			const blockToClose = ternTspBlockId;
			ternTspBlockId = undefined;
			void closeTernTspSplit(blockToClose);
		}
		const paneId = process.env.TERN_PANE?.trim();
		if (detectOutlineHost() === "tern" && paneId) {
			removeTernOutlineData(paneId);
			lastTernKey = "";
		}
	});
	pi.on("tool_execution_end", (event, ctx) => {
		if (ctx.mode !== "tui" || !event.isError) return;
		syncHostOutputs(ctx);
	});
	pi.on("agent_end", async (_e, ctx) => {
		if (ctx.mode !== "tui") return;
		syncHostOutputs(ctx);
		await summarizeUnsummarized(ctx, false);
	});

	const openAdaptive = async (ctx: ExtensionContext | ExtensionCommandContext) => {
		syncHostOutputs(ctx);
		const host = detectOutlineHost();
		if (host === "tern" || host === "rex") {
			const opened = await openCard(ctx, false);
			if (opened) return;
		}
		await openOverlay(ctx);
	};

	pi.registerShortcut("alt+o", {
		description: "Open conversation Outline navigator (host-aware)",
		handler: async (ctx) => {
			await openAdaptive(ctx);
		},
	});

	pi.registerCommand("outline", {
		description: "Conversation outline: [tui|card|html|refresh|model <spec>|status]",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const lower = trimmed.toLowerCase();
			if (!trimmed) {
				await openAdaptive(ctx);
				return;
			}
			if (lower === "tui") {
				await openOverlay(ctx);
				return;
			}
			if (lower === "errors") {
				await openOverlay(ctx, "errors");
				return;
			}
			if (lower === "card" || lower === "html") {
				await openCard(ctx, true);
				return;
			}
			if (lower === "refresh") {
				await summarizeUnsummarized(ctx, true);
				ctx.ui.notify(`Outline: ${lastStatus}`, "info");
				return;
			}
			if (lower.startsWith("model ")) {
				const spec = trimmed.slice(6).trim();
				modelOverride = spec || undefined;
				ctx.ui.notify(`Outline model: ${modelOverride ?? "auto"}`, "info");
				return;
			}
			if (lower === "status") {
				const turns = extractTurns(ctx.sessionManager.getBranch(), ctx.cwd);
				const llmCount = turns.filter((t) => savedSummaries[t.userEntryId]?.source === "llm").length;
				ctx.ui.notify(
					`Outline: ${turns.length} turns (${llmCount} LLM-summarized) · host=${detectOutlineHost()} · ${lastStatus} · model=${modelOverride ?? "auto"}`,
					"info",
				);
				return;
			}
			ctx.ui.notify("Usage: /outline [tui|card|html|refresh|model <spec>|status]", "warning");
		},
	});
}
