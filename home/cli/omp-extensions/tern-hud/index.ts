/**
 * OMP → Tern Agent HUD telemetry bridge.
 *
 * Publishes per-pane live session metrics (context, prompt cache, throughput,
 * and spend) to `$XDG_STATE_HOME/tern-hud/panes/<paneId>.json` when running
 * inside a Tern pane (`TERN_PANE`), feeding Tern's `#widgetbar` HUD plugin.
 */

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createDockHudController, type DockHudController } from "./dock.tsx";
import {
	MAX_RATE_SAMPLES,
	aggregateSessionEntries,
	buildHudSnapshot,
	removeHudSnapshotIfOwned,
	resolveHudPanePath,
	writeHudSnapshotAtomic,
	type LiveThroughput,
	type ModelCostRates,
	type SessionEntryLike,
	type UsageStatisticsLike,
} from "./telemetry.ts";

const STREAM_WRITE_THROTTLE_MS = 750;
const CHARS_PER_TOKEN = 4;

interface SessionManagerLike {
	getBranch?: () => readonly SessionEntryLike[];
	getEntries?: () => readonly SessionEntryLike[];
	getSessionName?: () => string | undefined;
	getUsageStatistics?: () => UsageStatisticsLike | undefined;
}

interface ModelLike {
	id?: string;
	name?: string;
	provider?: string;
	contextWindow?: number;
	cost?: Partial<ModelCostRates>;
}

interface ContextUsageLike {
	tokens?: number | null;
	contextWindow?: number | null;
	percent?: number | null;
}

function getSessionManager(ctx: unknown): SessionManagerLike | undefined {
	if (typeof ctx !== "object" || ctx === null || !("sessionManager" in ctx)) return undefined;
	const sm = ctx.sessionManager;
	return typeof sm === "object" && sm !== null ? (sm as SessionManagerLike) : undefined;
}

function readEntries(ctx: ExtensionContext): readonly SessionEntryLike[] {
	const sm = getSessionManager(ctx);
	if (!sm) return [];
	if (typeof sm.getBranch === "function") return sm.getBranch();
	if (typeof sm.getEntries === "function") return sm.getEntries();
	return [];
}

function readModel(ctx: ExtensionContext): ModelLike | undefined {
	if (typeof ctx !== "object" || ctx === null || !("model" in ctx)) return undefined;
	const model = ctx.model;
	return typeof model === "object" && model !== null ? (model as ModelLike) : undefined;
}

function readContextUsage(ctx: ExtensionContext): ContextUsageLike | undefined {
	if (typeof ctx !== "object" || ctx === null || !("getContextUsage" in ctx)) return undefined;
	if (typeof ctx.getContextUsage !== "function") return undefined;
	const res: unknown = ctx.getContextUsage();
	return typeof res === "object" && res !== null ? (res as ContextUsageLike) : undefined;
}

function readModelCost(model: ModelLike | undefined): ModelCostRates | undefined {
	const c = model?.cost;
	if (!c) return undefined;
	if (
		typeof c.input === "number" &&
		typeof c.output === "number" &&
		typeof c.cacheRead === "number" &&
		typeof c.cacheWrite === "number"
	) {
		return { input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite };
	}
	return undefined;
}

function estimateAssistantChars(message: unknown): number {
	if (typeof message !== "object" || message === null || !("content" in message)) return 0;
	if (!Array.isArray(message.content)) return 0;
	let chars = 0;
	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		if ("text" in block && typeof block.text === "string") chars += block.text.length;
		else if ("thinking" in block && typeof block.thinking === "string") chars += block.thinking.length;
		else if (
			"type" in block &&
			block.type === "toolCall" &&
			"arguments" in block &&
			typeof block.arguments === "object" &&
			block.arguments !== null
		) {
			try {
				chars += JSON.stringify(block.arguments).length;
			} catch {
				// ignore unserializable arguments
			}
		}
	}
	return chars;
}

function readMessageOutputTokens(message: unknown): number {
	if (typeof message !== "object" || message === null || !("usage" in message)) return 0;
	const usage = message.usage;
	if (typeof usage !== "object" || usage === null || !("output" in usage)) return 0;
	const out = usage.output;
	return typeof out === "number" && Number.isFinite(out) && out > 0 ? out : 0;
}

export default function ternHudExtension(pi: ExtensionAPI): void {
	const paneId = process.env.TERN_PANE?.trim();
	if (!paneId) return;

	const filePath = resolveHudPanePath(paneId);
	const pid = process.pid;
	const dockHud: DockHudController = createDockHudController();
	let dockMounted = false;

	let lastWriteMs = 0;
	let turnStartedAtMs: number | null = null;
	let firstTokenAtMs: number | null = null;
	let activeToolCount = 0;
	let completedActiveMs = 0;
	let activeSinceMs: number | null = null;
	const live: LiveThroughput = {
		streaming: false,
		phase: "idle",
		liveTokPerSec: null,
		lastTokPerSec: null,
		lastTtftMs: null,
		recentRates: [],
	};

	const readThinkingLevel = (): string => {
		if (typeof pi !== "object" || pi === null || !("getThinkingLevel" in pi)) return "";
		if (typeof pi.getThinkingLevel !== "function") return "";
		try {
			const val: unknown = pi.getThinkingLevel();
			return typeof val === "string" ? val : "";
		} catch {
			return "";
		}
	};

	const publish = (ctx: ExtensionContext, force: boolean): void => {
		const nowMs = Date.now();
		if (!force && nowMs - lastWriteMs < STREAM_WRITE_THROTTLE_MS) return;
		lastWriteMs = nowMs;

		const model = readModel(ctx);
		const usage = readContextUsage(ctx);
		const entries = readEntries(ctx);
		const sm = getSessionManager(ctx);
		let usageStats: UsageStatisticsLike | undefined;
		try {
			if (typeof sm?.getUsageStatistics === "function") {
				usageStats = sm.getUsageStatistics();
			}
		} catch {
			// ignore if unavailable
		}
		const metrics = aggregateSessionEntries(entries, readModelCost(model), usageStats);
		const rawSessionName = typeof sm?.getSessionName === "function" ? sm.getSessionName() : undefined;
		const sessionName = typeof rawSessionName === "string" ? rawSessionName.trim() : "";
		const contextWindow =
			typeof usage?.contextWindow === "number" && usage.contextWindow > 0
				? usage.contextWindow
				: typeof model?.contextWindow === "number" && model.contextWindow > 0
					? model.contextWindow
					: null;
		const contextTokens = typeof usage?.tokens === "number" && Number.isFinite(usage.tokens) ? usage.tokens : null;
		const contextPercent =
			typeof usage?.percent === "number" && Number.isFinite(usage.percent)
				? usage.percent
				: contextTokens !== null && contextWindow !== null && contextWindow > 0
					? (contextTokens / contextWindow) * 100
					: null;

		const snapshot = buildHudSnapshot({
			pid,
			paneId,
			nowMs,
			cwd: ctx.cwd || process.cwd(),
			model: model?.id || model?.name || "",
			provider: model?.provider || "",
			thinkingLevel: readThinkingLevel(),
			sessionName,
			contextPercent,
			contextTokens,
			contextWindow,
			metrics,
			live,
			activeMs: completedActiveMs,
			activeSinceMs,
		});

		dockHud.update(snapshot);
		if (!dockMounted && ctx.hasUI && typeof ctx.ui?.setWidget === "function") {
			try {
				ctx.ui.setWidget("tern-hud", () => dockHud.render(), { placement: "belowEditor" });
				dockMounted = true;
			} catch {
				// ignore in non-TUI / RPC modes
			}
		}

		try {
			writeHudSnapshotAtomic(filePath, snapshot);
		} catch {
			// Telemetry bridge must never disrupt an active OMP session.
		}
	};

	const resetLive = (clearHistory: boolean): void => {
		turnStartedAtMs = null;
		firstTokenAtMs = null;
		activeToolCount = 0;
		live.streaming = false;
		live.phase = "idle";
		live.liveTokPerSec = null;
		if (clearHistory) {
			completedActiveMs = 0;
			activeSinceMs = null;
			live.lastTokPerSec = null;
			live.lastTtftMs = null;
			live.recentRates = [];
		}
	};

	const on = (event: string, handler: (ev: Record<string, unknown>, ctx: ExtensionContext) => void): void => {
		if (typeof pi === "object" && pi !== null && "on" in pi && typeof pi.on === "function") {
			pi.on(event, handler);
		}
	};

	on("session_start", (_ev, ctx) => {
		resetLive(true);
		publish(ctx, true);
	});

	on("session_switch", (_ev, ctx) => {
		resetLive(true);
		publish(ctx, true);
	});

	on("session_tree", (_ev, ctx) => {
		publish(ctx, true);
	});

	on("session_compact", (_ev, ctx) => {
		publish(ctx, true);
	});

	on("model_select", (_ev, ctx) => {
		publish(ctx, true);
	});

	on("agent_start", (_ev, ctx) => {
		const nowMs = Date.now();
		if (activeSinceMs === null) {
			activeSinceMs = nowMs;
		}
		live.streaming = true;
		live.phase = "thinking";
		live.liveTokPerSec = null;
		turnStartedAtMs = nowMs;
		firstTokenAtMs = null;
		publish(ctx, true);
	});

	on("turn_start", (_ev, ctx) => {
		const nowMs = Date.now();
		if (activeSinceMs === null) {
			activeSinceMs = nowMs;
		}
		live.streaming = true;
		live.phase = activeToolCount > 0 ? "tool" : "thinking";
		turnStartedAtMs = nowMs;
		firstTokenAtMs = null;
		publish(ctx, true);
	});

	on("message_update", (ev, ctx) => {
		const nowMs = Date.now();
		if (turnStartedAtMs === null) turnStartedAtMs = nowMs;
		const msg = ev.message;
		const chars = estimateAssistantChars(msg);
		const reportedOut = readMessageOutputTokens(msg);
		const estOut = reportedOut > 0 ? reportedOut : Math.floor(chars / CHARS_PER_TOKEN);

		if (estOut > 0) {
			if (firstTokenAtMs === null) {
				firstTokenAtMs = nowMs;
				live.lastTtftMs = Math.max(1, nowMs - turnStartedAtMs);
			}
			// Match OMP end-to-end turn tok/s (from turn start, including TTFT).
			const elapsedSec = Math.max(0.2, (nowMs - turnStartedAtMs) / 1000);
			live.liveTokPerSec = estOut / elapsedSec;
			live.phase = activeToolCount > 0 ? "tool" : "streaming";
		} else {
			live.phase = activeToolCount > 0 ? "tool" : "thinking";
		}
		live.streaming = true;
		publish(ctx, false);
	});

	on("message_end", (ev, ctx) => {
		const nowMs = Date.now();
		const msg = ev.message;
		const outTokens = readMessageOutputTokens(msg) || Math.floor(estimateAssistantChars(msg) / CHARS_PER_TOKEN);
		if (outTokens > 0 && turnStartedAtMs !== null) {
			// Match OMP end-to-end turn tok/s (includes TTFT/thinking latency).
			const elapsedSec = Math.max(0.15, (nowMs - turnStartedAtMs) / 1000);
			const rate = outTokens / elapsedSec;
			if (Number.isFinite(rate) && rate > 0) {
				live.lastTokPerSec = rate;
				live.recentRates.push(rate);
				if (live.recentRates.length > MAX_RATE_SAMPLES) {
					live.recentRates.shift();
				}
			}
		}
		live.liveTokPerSec = null;
		publish(ctx, true);
	});

	on("tool_execution_start", (_ev, ctx) => {
		activeToolCount += 1;
		live.phase = "tool";
		publish(ctx, true);
	});

	on("tool_execution_end", (_ev, ctx) => {
		activeToolCount = Math.max(0, activeToolCount - 1);
		live.phase = live.streaming ? (activeToolCount > 0 ? "tool" : "thinking") : "idle";
		publish(ctx, true);
	});

	on("turn_end", (_ev, ctx) => {
		publish(ctx, true);
	});

	on("agent_end", (_ev, ctx) => {
		if (activeSinceMs !== null) {
			completedActiveMs += Math.max(0, Date.now() - activeSinceMs);
			activeSinceMs = null;
		}
		resetLive(false);
		publish(ctx, true);
	});

	on("session_shutdown", (_ev, ctx) => {
		if (dockMounted && ctx.hasUI && typeof ctx.ui?.setWidget === "function") {
			try {
				ctx.ui.setWidget("tern-hud", undefined);
			} catch {
				// ignore
			}
		}
		dockMounted = false;
		removeHudSnapshotIfOwned(filePath, pid);
	});
}
