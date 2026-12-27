/**
 * Pure runtime factory for the OMP Conversation Outline extension.
 *
 * Kept free of `@oh-my-pi/pi-ai` and `.tsx` runtime imports so the complete
 * extension lifecycle (commands, shortcuts, subagent isolation, host snapshot
 * sync, and LLM summarization) is directly unit-testable under Node.
 */

import { execFile } from "node:child_process";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionUiHost,
} from "@oh-my-pi/pi-coding-agent";
import type { OutlineOverlayCallbacks, OutlineViewData } from "./controller.ts";
import {
	OutlineLiveServer,
	buildHerdrOutlinePayload,
	closeTernTspSplit,
	detectOutlineHost,
	openHostCard,
	openTernTspSplit,
	readOutlineEnv,
	removeTernOutlineDataIfOwned,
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
	type OutlineModelLike,
	type OutlinePromptContext,
	type PersistedOutlineState,
	type TurnSummary,
	type UsageStatisticsLike,
} from "../../outline-ext/model.ts";

const DEFAULT_OUTLINE_TIMEOUT_MS = 15_000;
const MAX_BATCH_TURNS = 8;

interface SessionManagerLike {
	getBranch?: () => readonly unknown[];
	getEntries?: () => readonly unknown[];
	getSessionId?: () => string;
	getUsageStatistics?: () => UsageStatisticsLike | undefined;
}

interface ModelRegistryLike {
	getAvailable?: () => readonly OutlineModelLike[];
	getApiKey?: (model: OutlineModelLike) => Promise<string | undefined>;
	getApiKeyAndHeaders?: (
		model: OutlineModelLike,
	) => Promise<{ ok?: boolean; apiKey?: string; headers?: Record<string, string> } | undefined>;
}

interface ModelsFacadeLike {
	list?: () => readonly OutlineModelLike[];
	current?: () => OutlineModelLike | undefined;
	resolve?: (spec: string) => OutlineModelLike | undefined;
}

export interface CompleteReplyLike {
	content?: ReadonlyArray<{ type?: string; text?: string }>;
}

export interface OutlineRuntimeDeps {
	complete?: (
		model: OutlineModelLike,
		context: OutlinePromptContext,
		options: Record<string, unknown>,
	) => Promise<CompleteReplyLike>;
	createOverlayView?: (
		ui: ExtensionUiHost,
		getData: () => OutlineViewData,
		cb: OutlineOverlayCallbacks,
		options?: {
			initialView?: "turns" | "errors";
			onBindRefresh?: (notify: () => void) => () => void;
		},
	) => unknown;
	env?: Record<string, string | undefined>;
	execHc?: (args: string[]) => void;
	openTernTsp?: (paneId: string, env: Record<string, string | undefined>) => Promise<{ opened: boolean; method: string; blockId?: string }>;
	closeTernTsp?: (blockId: string) => Promise<void>;
	pid?: number;
}

function getSessionManager(ctx: unknown): SessionManagerLike | undefined {
	if (!ctx || typeof ctx !== "object" || !("sessionManager" in ctx)) return undefined;
	const sm = ctx.sessionManager;
	return sm && typeof sm === "object" ? (sm as SessionManagerLike) : undefined;
}

function getModelRegistry(ctx: unknown): ModelRegistryLike | undefined {
	if (!ctx || typeof ctx !== "object" || !("modelRegistry" in ctx)) return undefined;
	const reg = ctx.modelRegistry;
	return reg && typeof reg === "object" ? (reg as ModelRegistryLike) : undefined;
}

function getModelsFacade(ctx: unknown): ModelsFacadeLike | undefined {
	if (!ctx || typeof ctx !== "object" || !("models" in ctx)) return undefined;
	const m = ctx.models;
	return m && typeof m === "object" ? (m as ModelsFacadeLike) : undefined;
}

export function isMainAgentContext(ctx: unknown): boolean {
	if (!ctx || typeof ctx !== "object" || !("agent" in ctx)) return true;
	const agent = ctx.agent;
	if (!agent || typeof agent !== "object" || !("kind" in agent)) return true;
	return typeof agent.kind !== "string" || agent.kind === "main";
}

function readBranch(ctx: ExtensionContext): readonly unknown[] {
	const sm = getSessionManager(ctx);
	if (typeof sm?.getBranch === "function") return sm.getBranch();
	if (typeof sm?.getEntries === "function") return sm.getEntries();
	return [];
}

function readAllEntries(ctx: ExtensionContext): readonly unknown[] {
	const sm = getSessionManager(ctx);
	if (typeof sm?.getEntries === "function") return sm.getEntries();
	if (typeof sm?.getBranch === "function") return sm.getBranch();
	return [];
}

function readSessionId(ctx: ExtensionContext): string {
	const sm = getSessionManager(ctx);
	const id = typeof sm?.getSessionId === "function" ? sm.getSessionId() : "";
	return typeof id === "string" && id.trim() ? id.trim() : "session";
}

function readUsageStats(ctx: ExtensionContext): UsageStatisticsLike | undefined {
	const sm = getSessionManager(ctx);
	if (typeof sm?.getUsageStatistics !== "function") return undefined;
	try {
		return sm.getUsageStatistics();
	} catch {
		return undefined;
	}
}

function extractReplyText(reply: CompleteReplyLike | undefined): string {
	if (!reply || !Array.isArray(reply.content)) return "";
	const parts: string[] = [];
	for (const item of reply.content) {
		if (item && item.type === "text" && typeof item.text === "string" && item.text.trim()) {
			parts.push(item.text);
		}
	}
	return parts.join("\n").trim();
}

function readSavedSummaries(ctx: ExtensionContext): Record<string, TurnSummary> {
	const out: Record<string, TurnSummary> = {};
	for (const raw of readBranch(ctx)) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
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

export function createOutlineExtension(deps: OutlineRuntimeDeps = {}) {
	return function outlineExtension(pi: ExtensionAPI) {
		const env = deps.env ?? process.env;
		if (readOutlineEnv("DISABLE", env) === "1") return;
		if (env.PI_SUBAGENT_CHILD === "1") return;

		const pid = deps.pid ?? process.pid;
		const runComplete = deps.complete;
		const execHc =
			deps.execHc ??
			((args: string[]) => {
				execFile("hc", args, { timeout: 2000 }, () => {
					// Best-effort Herdr label sync; ignore missing socket or transient errors.
				});
			});
		const openTernTsp = deps.openTernTsp ?? openTernTspSplit;
		const closeTernTsp = deps.closeTernTsp ?? closeTernTspSplit;

		let savedSummaries: Record<string, TurnSummary> = {};
		let modelOverride: string | undefined = readOutlineEnv("MODEL", env);
		let inFlight: AbortController | undefined;
		let refreshing = false;
		let lastStatus = "idle";
		const overlayRefreshListeners = new Set<() => void>();
		let lastHerdrKey = "";
		let lastTernKey = "";
		let htmlCardActive = false;
		let ternTspBlockId: string | undefined;
		const liveServer = new OutlineLiveServer();

		const notifyOverlays = () => {
			for (const listener of overlayRefreshListeners) {
				try {
					listener();
				} catch {
					// Ignore closed view listeners.
				}
			}
		};

		const syncHostOutputs = (ctx: ExtensionContext) => {
			if (!isMainAgentContext(ctx)) return;
			const allEntries = readAllEntries(ctx);
			const usageStats = readUsageStats(ctx);
			const turns = extractTurns(readBranch(ctx), ctx.cwd);
			const resolved = resolveOutlineTurns(turns, savedSummaries);
			const sessionId = readSessionId(ctx);
			const host = detectOutlineHost(env);

			if (host === "herdr" && readOutlineEnv("HERDR", env) !== "0") {
				const termId = env.HC_TERMINAL_ID?.trim();
				if (termId) {
					let dataFile: string | undefined;
					let mirroredImgs: Map<string, string> | undefined;
					try {
						const written = writeHerdrOutlineData(sessionId, resolved, Date.now(), allEntries, usageStats, env, "omp");
						dataFile = written.dataFile;
						mirroredImgs = written.mirroredImgs;
					} catch {
						// Best-effort detail snapshot.
					}
					const payload = buildHerdrOutlinePayload(
						resolved,
						Date.now(),
						allEntries,
						dataFile,
						mirroredImgs,
						usageStats,
					);
					const json = JSON.stringify(payload);
					const key = `${termId}|${json}`;
					if (key !== lastHerdrKey) {
						lastHerdrKey = key;
						execHc(["label", termId, `pi.outline=${json}`]);
					}
				}
			}

			if (host === "tern" && readOutlineEnv("TERN", env) !== "0") {
				const paneId = env.TERN_PANE?.trim();
				if (paneId) {
					const key = `${paneId}|${sessionId}|${JSON.stringify(
						resolved.map((r) => [
							r.turn.userEntryId,
							r.turn.tools.length,
							r.turn.toolErrors.length,
							r.turn.hasError,
							r.turn.durationMs,
							r.turn.tokens,
							r.turn.costUsd,
							r.summary.source,
							r.summary.topic,
							r.summary.bullets,
						]),
					)}`;
					if (key !== lastTernKey) {
						lastTernKey = key;
						try {
							writeTernOutlineData(
								paneId,
								sessionId,
								ctx.cwd,
								resolved,
								Date.now(),
								allEntries,
								env,
								usageStats,
								"omp",
								pid,
							);
						} catch {
							// Best-effort snapshot publish; never break the session loop.
						}
					}
				}
			}

			if (liveServer.isRunning()) {
				liveServer.push(resolved, {
					sessionId,
					cwd: ctx.cwd,
					updatedAt: Date.now(),
					allEntries,
					usageStats,
					source: "omp",
				});
			}

			if (htmlCardActive) {
				try {
					const html = renderOutlineHtml(resolved, {
						sessionId,
						cwd: ctx.cwd,
						updatedAt: Date.now(),
						allEntries,
						usageStats,
						source: "omp",
					});
					writeOutlineHtml(sessionId, html, env);
				} catch {
					// Ignore write failures.
				}
			}
		};

		const openCard = async (ctx: ExtensionContext, notifyPath = true) => {
			const allEntries = readAllEntries(ctx);
			const usageStats = readUsageStats(ctx);
			const turns = extractTurns(readBranch(ctx), ctx.cwd);
			const resolved = resolveOutlineTurns(turns, savedSummaries);
			const sessionId = readSessionId(ctx);
			const meta = {
				sessionId,
				cwd: ctx.cwd,
				updatedAt: Date.now(),
				allEntries,
				usageStats,
				source: "omp" as const,
			};
			const html = renderOutlineHtml(resolved, meta);
			const filePath = writeOutlineHtml(sessionId, html, env);
			htmlCardActive = true;
			let target = filePath;
			try {
				target = await liveServer.start(resolved, meta);
			} catch {
				// Fall back to static file if loopback bind fails.
			}
			const host = detectOutlineHost(env);
			const res = await openHostCard(host, target, env, filePath);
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
			const turns = extractTurns(readBranch(ctx), ctx.cwd);
			const targets = force
				? turns.slice(-MAX_BATCH_TURNS)
				: turns.filter((t) => savedSummaries[t.userEntryId]?.source !== "llm").slice(-MAX_BATCH_TURNS);

			if (targets.length === 0) {
				lastStatus = "up to date";
				return;
			}

			if (!runComplete) {
				lastStatus = "skipped (no runner)";
				return;
			}

			const modelsFacade = getModelsFacade(ctx);
			const modelRegistry = getModelRegistry(ctx);
			const available = modelsFacade?.list?.() ?? modelRegistry?.getAvailable?.() ?? [];
			const fallbackModel =
				"model" in ctx && ctx.model && typeof ctx.model === "object" ? (ctx.model as OutlineModelLike) : undefined;
			const sessionModel = modelsFacade?.current?.() ?? fallbackModel;
			const rawCandidates = selectOutlineModels(
				available,
				sessionModel,
				modelOverride,
				modelsFacade?.resolve ? (spec) => modelsFacade.resolve?.(spec) : undefined,
			);
			if (rawCandidates.length === 0) {
				const lower = modelOverride?.trim().toLowerCase();
				lastStatus = lower === "off" || lower === "none" ? "disabled" : "skipped (no model)";
				return;
			}

			const explicitOverride = Boolean(
				modelOverride &&
					modelOverride.trim() &&
					!["auto", "fast"].includes(modelOverride.trim().toLowerCase()),
			);
			const nowMs = Date.now();
			const candidates =
				!explicitOverride && nowMs < localCooldownUntil
					? rawCandidates.filter((m) => !isLocalOutlineModel(m))
					: rawCandidates;
			const ordered = candidates.length > 0 ? candidates : rawCandidates;

			cancelInFlight();
			const controller = new AbortController();
			inFlight = controller;
			refreshing = true;
			notifyOverlays();

			const anchorSessionId = readSessionId(ctx);
			const startedAt = Date.now();
			const prompt = buildOutlinePrompt(targets);
			let lastErr = "no candidate succeeded";
			try {
				for (const model of ordered) {
					if (inFlight !== controller || controller.signal.aborted) return;
					if (readSessionId(ctx) !== anchorSessionId) return;

					let apiKey: string | undefined;
					let headers: Record<string, string> | undefined;
					try {
						if (typeof modelRegistry?.getApiKeyAndHeaders === "function") {
							const auth = await modelRegistry.getApiKeyAndHeaders(model);
							if (auth && auth.ok === false) {
								lastErr = `no auth for ${model.provider}/${model.id}`;
								continue;
							}
							apiKey = auth?.apiKey;
							headers = auth?.headers;
						} else if (typeof modelRegistry?.getApiKey === "function") {
							apiKey = await modelRegistry.getApiKey(model);
						}
					} catch (err) {
						lastErr = `auth error (${model.provider}/${model.id}): ${err instanceof Error ? err.message : String(err)}`;
						continue;
					}

					const perModelTimeout = isLocalOutlineModel(model) ? 6_000 : DEFAULT_OUTLINE_TIMEOUT_MS;
					try {
						const signal = AbortSignal.any([
							controller.signal,
							AbortSignal.timeout(perModelTimeout),
						]);
						const reasoning = resolveOutlineReasoning(model);
						const reply = await runComplete(model, prompt, {
							signal,
							maxTokens: OUTLINE_MAX_TOKENS,
							cacheRetention: "none",
							...(apiKey ? { apiKey } : {}),
							...(headers ? { headers } : {}),
							...(reasoning ? { reasoning } : {}),
						});
						const elapsed = Date.now() - startedAt;

						if (inFlight !== controller || controller.signal.aborted) return;
						if (readSessionId(ctx) !== anchorSessionId) return;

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
					notifyOverlays();
				}
			}
		};

		const openOverlay = async (
			ctx: ExtensionContext | ExtensionCommandContext,
			initialView: "turns" | "errors" = "turns",
		) => {
			if (ctx.mode !== "tui" || !ctx.hasUI || !deps.createOverlayView) return;
			syncFromBranch(ctx);
			const buildView = deps.createOverlayView;

			let jumpTarget: string | undefined;
			await ctx.ui.custom<void>(
				(ui, _theme, _kb, done) =>
					buildView(
						ui,
						() => ({
							items: resolveOutlineTurns(extractTurns(readBranch(ctx), ctx.cwd), savedSummaries),
							allEntries: readAllEntries(ctx),
							usageStats: readUsageStats(ctx),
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
						{
							initialView,
							onBindRefresh: (listener) => {
								overlayRefreshListeners.add(listener);
								return () => {
									overlayRefreshListeners.delete(listener);
								};
							},
						},
					),
				{ overlay: true },
			);

			if (jumpTarget) {
				if (!("navigateTree" in ctx) || typeof ctx.navigateTree !== "function") {
					ctx.ui.notify("Use /outline to jump in the session tree.", "warning");
					return;
				}
				if ("isIdle" in ctx && typeof ctx.isIdle === "function" && !ctx.isIdle()) {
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

		const on = (event: string, handler: (ev: Record<string, unknown>, ctx: ExtensionContext) => unknown) => {
			if (typeof pi === "object" && pi !== null && "on" in pi && typeof pi.on === "function") {
				(pi.on as (e: string, h: typeof handler) => void)(event, handler);
			}
		};

		on("session_start", (_e, ctx) => {
			cancelInFlight();
			syncFromBranch(ctx);
			if (!isMainAgentContext(ctx)) return;
			syncHostOutputs(ctx);
			const paneId = env.TERN_PANE?.trim();
			if (
				ctx.mode === "tui" &&
				detectOutlineHost(env) === "tern" &&
				paneId &&
				readOutlineEnv("TERN", env) !== "0" &&
				readOutlineEnv("AUTO_OPEN", env) !== "0" &&
				!env.PI_SUBAGENT_DEPTH
			) {
				void openTernTsp(paneId, env)
					.then((res) => {
						if (res.opened && res.blockId) {
							ternTspBlockId = res.blockId;
						}
					})
					.catch(() => {
						// Never allow an unhandled rejection from best-effort auto-open.
					});
			}
		});

		on("session_switch", (_e, ctx) => {
			cancelInFlight();
			syncFromBranch(ctx);
			syncHostOutputs(ctx);
			notifyOverlays();
		});

		on("session_branch", (_e, ctx) => {
			cancelInFlight();
			syncFromBranch(ctx);
			syncHostOutputs(ctx);
			notifyOverlays();
		});

		on("session_tree", (_e, ctx) => {
			cancelInFlight();
			syncFromBranch(ctx);
			syncHostOutputs(ctx);
			notifyOverlays();
		});

		on("session_shutdown", (_e, ctx) => {
			cancelInFlight();
			if (!isMainAgentContext(ctx)) return;
			liveServer.close();
			if (ternTspBlockId) {
				const blockToClose = ternTspBlockId;
				ternTspBlockId = undefined;
				void closeTernTsp(blockToClose).catch(() => {
					// Ignore close failures during shutdown.
				});
			}
			const paneId = env.TERN_PANE?.trim();
			if (detectOutlineHost(env) === "tern" && paneId) {
				removeTernOutlineDataIfOwned(paneId, pid, env);
				lastTernKey = "";
			}
		});

		on("tool_execution_end", (event, ctx) => {
			if (!isMainAgentContext(ctx) || ctx.mode !== "tui" || !event.isError) return;
			syncHostOutputs(ctx);
			notifyOverlays();
		});

		on("agent_end", async (_e, ctx) => {
			if (!isMainAgentContext(ctx) || ctx.mode !== "tui") return;
			syncHostOutputs(ctx);
			await summarizeUnsummarized(ctx, false);
		});

		const openAdaptive = async (ctx: ExtensionContext | ExtensionCommandContext) => {
			syncHostOutputs(ctx);
			const host = detectOutlineHost(env);
			if (host === "tern" || host === "rex") {
				const opened = await openCard(ctx, false);
				if (opened) return;
			}
			await openOverlay(ctx);
		};

		// Alt+O is bound to OMP's built-in `app.links.hint` action; Alt+Shift+O is conflict-free.
		pi.registerShortcut("alt+shift+o", {
			description: "Open conversation Outline navigator (host-aware)",
			handler: async (ctx) => {
				await openAdaptive(ctx);
			},
		});

		pi.registerCommand("outline", {
			description: "Conversation outline: [tui|errors|card|html|refresh|model <spec>|status]",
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
					const turns = extractTurns(readBranch(ctx), ctx.cwd);
					const llmCount = turns.filter((t) => savedSummaries[t.userEntryId]?.source === "llm").length;
					ctx.ui.notify(
						`Outline: ${turns.length} turns (${llmCount} LLM-summarized) · host=${detectOutlineHost(env)} · ${lastStatus} · model=${modelOverride ?? "auto"}`,
						"info",
					);
					return;
				}
				ctx.ui.notify("Usage: /outline [tui|errors|card|html|refresh|model <spec>|status]", "warning");
			},
		});
	};
}
