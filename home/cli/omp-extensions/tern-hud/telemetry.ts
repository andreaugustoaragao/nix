/**
 * Pure session telemetry aggregation and atomic per-pane JSON snapshot writer
 * for the Tern `#widgetbar` Agent HUD plugin.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const HUD_SNAPSHOT_VERSION = 1;
export const MAX_RATE_SAMPLES = 18;
export const MAX_CACHE_SAMPLES = 18;

export type StreamPhase = "idle" | "thinking" | "streaming" | "tool";

export interface UsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
		total?: number;
	};
}

export interface SessionEntryLike {
	type?: string;
	timestamp?: string | number;
	message?: {
		role?: string;
		timestamp?: number;
		provider?: string;
		model?: string;
		usage?: UsageLike;
		isError?: boolean;
		content?: Array<{ type?: string; id?: string; name?: string }>;
	};
}

export interface ModelCostRates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface UsageStatisticsLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number;
	subagentCost?: number;
}

export interface AggregatedMetrics {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costUsd: number;
	subagentCostUsd: number;
	cacheSavingsUsd: number;
	latestCacheHit: number | null;
	overallCacheHit: number | null;
	recentCacheHits: number[];
	turns: number;
	compactions: number;
	toolCalls: number;
	toolErrors: number;
	startedAtMs: number | null;
}

export interface LiveThroughput {
	streaming: boolean;
	phase: StreamPhase;
	liveTokPerSec: number | null;
	lastTokPerSec: number | null;
	lastTtftMs: number | null;
	recentRates: number[];
}

export interface TernHudSnapshot {
	v: 1;
	pid: number;
	paneId: string;
	updatedAtMs: number;
	cwd: string;
	model: string;
	provider: string;
	thinkingLevel: string;
	sessionName: string;
	context: {
		percent: number | null;
		tokens: number | null;
		window: number | null;
		compactions: number;
	};
	cache: {
		latestHit: number | null;
		overallHit: number | null;
		read: number;
		write: number;
		uncached: number;
		savingsUsd: number;
		recentHits: number[];
	};
	throughput: {
		streaming: boolean;
		phase: StreamPhase;
		liveTokPerSec: number | null;
		lastTokPerSec: number | null;
		avgTokPerSec: number | null;
		peakTokPerSec: number | null;
		lastTtftMs: number | null;
		recentRates: number[];
	};
	session: {
		costUsd: number;
		subagentCostUsd: number;
		input: number;
		output: number;
		totalTokens: number;
		turns: number;
		toolCalls: number;
		toolErrors: number;
		activeMs: number;
		activeSinceMs: number | null;
		startedAtMs: number | null;
	};
}

function nonNeg(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseTimestampMs(ts: unknown): number | null {
	if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return ts;
	if (typeof ts === "string" && ts.trim()) {
		const parsed = Date.parse(ts);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return null;
}

export function sanitizePaneId(paneId: string): string {
	const cleaned = paneId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
	return cleaned.length > 0 ? cleaned : "pane";
}

export function resolveHudPanePath(paneId: string, env: NodeJS.ProcessEnv = process.env): string {
	const stateHome = env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state");
	return join(stateHome, "tern-hud", "panes", `${sanitizePaneId(paneId)}.json`);
}

export function aggregateSessionEntries(
	entries: readonly SessionEntryLike[],
	modelCost?: ModelCostRates,
	usageStats?: UsageStatisticsLike,
): AggregatedMetrics {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let totalTokens = 0;
	let costUsd = 0;
	let cacheSavingsUsd = 0;
	let latestCacheHit: number | null = null;
	const recentCacheHits: number[] = [];
	let turns = 0;
	let compactions = 0;
	let toolCalls = 0;
	let toolErrors = 0;
	let startedAtMs: number | null = null;

	for (const entry of entries) {
		const entryTs = parseTimestampMs(entry.timestamp);
		if (entryTs !== null && (startedAtMs === null || entryTs < startedAtMs)) {
			startedAtMs = entryTs;
		}

		if (entry.type === "compaction") {
			compactions += 1;
			continue;
		}

		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;
		const msgTs = parseTimestampMs(msg.timestamp);
		if (msgTs !== null && (startedAtMs === null || msgTs < startedAtMs)) {
			startedAtMs = msgTs;
		}

		if (msg.role === "toolResult") {
			if (msg.isError) toolErrors += 1;
			continue;
		}

		if (msg.role !== "assistant") continue;

		if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block?.type === "toolCall") toolCalls += 1;
			}
		}

		const usage = msg.usage;
		if (!usage) continue;

		const uIn = nonNeg(usage.input);
		const uOut = nonNeg(usage.output);
		const uRead = nonNeg(usage.cacheRead);
		const uWrite = nonNeg(usage.cacheWrite);
		const uTotal = nonNeg(usage.totalTokens) || uIn + uOut + uRead + uWrite;

		if (uIn + uOut + uRead + uWrite === 0) continue;

		turns += 1;
		input += uIn;
		output += uOut;
		cacheRead += uRead;
		cacheWrite += uWrite;
		totalTokens += uTotal;

		const turnCost = nonNeg(usage.cost?.total);
		if (turnCost > 0) {
			costUsd += turnCost;
		} else if (modelCost) {
			costUsd +=
				(uIn * modelCost.input +
					uOut * modelCost.output +
					uRead * modelCost.cacheRead +
					uWrite * modelCost.cacheWrite) /
				1_000_000;
		}

		if (uRead > 0 && modelCost && modelCost.input > modelCost.cacheRead) {
			cacheSavingsUsd += (uRead * (modelCost.input - modelCost.cacheRead)) / 1_000_000;
		}

		const promptDenominator = uIn + uRead + uWrite;
		if (promptDenominator > 0) {
			const hit = Math.max(0, Math.min(100, (uRead / promptDenominator) * 100));
			latestCacheHit = Math.round(hit * 10) / 10;
			recentCacheHits.push(latestCacheHit);
			if (recentCacheHits.length > MAX_CACHE_SAMPLES) {
				recentCacheHits.shift();
			}
		}
	}

	const finalInput =
		usageStats && typeof usageStats.input === "number" && Number.isFinite(usageStats.input)
			? nonNeg(usageStats.input)
			: input;
	const finalOutput =
		usageStats && typeof usageStats.output === "number" && Number.isFinite(usageStats.output)
			? nonNeg(usageStats.output)
			: output;
	const finalCacheRead =
		usageStats && typeof usageStats.cacheRead === "number" && Number.isFinite(usageStats.cacheRead)
			? nonNeg(usageStats.cacheRead)
			: cacheRead;
	const finalCacheWrite =
		usageStats && typeof usageStats.cacheWrite === "number" && Number.isFinite(usageStats.cacheWrite)
			? nonNeg(usageStats.cacheWrite)
			: cacheWrite;
	const finalCostUsd =
		usageStats && typeof usageStats.cost === "number" && Number.isFinite(usageStats.cost)
			? nonNeg(usageStats.cost)
			: costUsd;
	const subagentCostUsd =
		usageStats && typeof usageStats.subagentCost === "number" && Number.isFinite(usageStats.subagentCost)
			? nonNeg(usageStats.subagentCost)
			: 0;
	const finalTotalTokens = usageStats ? finalInput + finalOutput + finalCacheRead + finalCacheWrite : totalTokens;

	const overallDenominator = finalInput + finalCacheRead + finalCacheWrite;
	const overallCacheHit =
		overallDenominator > 0
			? Math.round(Math.max(0, Math.min(100, (finalCacheRead / overallDenominator) * 100)) * 10) / 10
			: null;

	return {
		input: finalInput,
		output: finalOutput,
		cacheRead: finalCacheRead,
		cacheWrite: finalCacheWrite,
		totalTokens: finalTotalTokens,
		costUsd: finalCostUsd,
		subagentCostUsd,
		cacheSavingsUsd,
		latestCacheHit,
		overallCacheHit,
		recentCacheHits,
		turns,
		compactions,
		toolCalls,
		toolErrors,
		startedAtMs,
	};
}

export function buildHudSnapshot(params: {
	pid: number;
	paneId: string;
	nowMs: number;
	cwd: string;
	model: string;
	provider: string;
	thinkingLevel: string;
	sessionName: string;
	contextPercent: number | null;
	contextTokens: number | null;
	contextWindow: number | null;
	metrics: AggregatedMetrics;
	live: LiveThroughput;
	activeMs?: number;
	activeSinceMs?: number | null;
}): TernHudSnapshot {
	const rates = params.live.recentRates.slice(-MAX_RATE_SAMPLES).map((r) => Math.round(r * 10) / 10);
	const avgTokPerSec =
		rates.length > 0 ? Math.round((rates.reduce((acc, v) => acc + v, 0) / rates.length) * 10) / 10 : null;
	const peakTokPerSec = rates.length > 0 ? Math.round(Math.max(...rates) * 10) / 10 : null;

	return {
		v: HUD_SNAPSHOT_VERSION,
		pid: params.pid,
		paneId: params.paneId,
		updatedAtMs: params.nowMs,
		cwd: params.cwd,
		model: params.model,
		provider: params.provider,
		thinkingLevel: params.thinkingLevel,
		sessionName: params.sessionName,
		context: {
			percent: params.contextPercent === null ? null : Math.round(params.contextPercent * 10) / 10,
			tokens: params.contextTokens,
			window: params.contextWindow,
			compactions: params.metrics.compactions,
		},
		cache: {
			latestHit: params.metrics.latestCacheHit,
			overallHit: params.metrics.overallCacheHit,
			read: params.metrics.cacheRead,
			write: params.metrics.cacheWrite,
			uncached: params.metrics.input,
			savingsUsd: Math.round(params.metrics.cacheSavingsUsd * 10000) / 10000,
			recentHits: params.metrics.recentCacheHits,
		},
		throughput: {
			streaming: params.live.streaming,
			phase: params.live.phase,
			liveTokPerSec: params.live.liveTokPerSec === null ? null : Math.round(params.live.liveTokPerSec * 10) / 10,
			lastTokPerSec: params.live.lastTokPerSec === null ? null : Math.round(params.live.lastTokPerSec * 10) / 10,
			avgTokPerSec,
			peakTokPerSec,
			lastTtftMs: params.live.lastTtftMs === null ? null : Math.round(params.live.lastTtftMs),
			recentRates: rates,
		},
		session: {
			costUsd: Math.round(params.metrics.costUsd * 10000) / 10000,
			subagentCostUsd: Math.round(params.metrics.subagentCostUsd * 10000) / 10000,
			input: params.metrics.input,
			output: params.metrics.output,
			totalTokens: params.metrics.totalTokens,
			turns: params.metrics.turns,
			toolCalls: params.metrics.toolCalls,
			toolErrors: params.metrics.toolErrors,
			activeMs: Math.max(0, Math.round(params.activeMs ?? 0)),
			activeSinceMs: params.activeSinceMs ?? null,
			startedAtMs: params.metrics.startedAtMs,
		},
	};
}

export function writeHudSnapshotAtomic(filePath: string, snapshot: TernHudSnapshot): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmpPath = `${filePath}.tmp.${snapshot.pid}.${snapshot.updatedAtMs}`;
	writeFileSync(tmpPath, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
	renameSync(tmpPath, filePath);
}

export function removeHudSnapshotIfOwned(filePath: string, pid: number): boolean {
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as { pid?: unknown };
		if (parsed.pid !== pid) return false;
		unlinkSync(filePath);
		return true;
	} catch {
		return false;
	}
}

export interface DockHudSpan {
	t: string;
	s?: string;
}

function fmtTokensShort(n: number): string {
	const abs = Math.abs(n);
	if (abs < 1000) return `${Math.round(n)}`;
	if (abs < 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (abs < 1_000_000) return `${Math.round(n / 1000)}k`;
	if (abs < 10_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

function fmtCostShort(usd: number): string {
	if (usd <= 0) return "$0.00";
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	if (usd < 1) return `$${usd.toFixed(3)}`;
	return `$${usd.toFixed(2)}`;
}

function fmtDurationShort(ms: number): string {
	if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
	if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = Math.floor((ms % 60_000) / 1000);
	if (mins < 60) return secs > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${mins}m`;
	return `${Math.floor(mins / 60)}h ${String(mins % 60).padStart(2, "0")}m`;
}

/** Format a compact single-line HUD strip for iPhone/mobile clients without #widgetbar. */
export function formatDockHudSpans(snap: TernHudSnapshot, nowMs: number = snap.updatedAtMs): DockHudSpan[] {
	const spans: DockHudSpan[] = [];
	const pushSep = () => {
		if (spans.length > 0) spans.push({ t: "  ·  ", s: "dim" });
	};

	const pct = snap.context.percent;
	const ctxTone = pct !== null && pct >= 90 ? "error" : pct !== null && pct >= 70 ? "warning" : "text";
	const ctxLabel = pct !== null ? `${Math.round(pct)}%` : "—";
	const ctxTokens = snap.context.tokens !== null && snap.context.tokens > 0 ? ` ${fmtTokensShort(snap.context.tokens)}` : "";
	spans.push({ t: `ctx ${ctxLabel}${ctxTokens}`, s: ctxTone });

	const hit = snap.cache.latestHit ?? snap.cache.overallHit;
	if (hit !== null) {
		pushSep();
		const cacheTone = hit >= 80 ? "success" : hit < 50 ? "warning" : "muted";
		spans.push({ t: `cache ${Math.round(hit)}%`, s: cacheTone });
	}

	const rate = snap.throughput.liveTokPerSec ?? snap.throughput.lastTokPerSec;
	if (rate !== null) {
		pushSep();
		spans.push({ t: `${rate.toFixed(1)} tok/s`, s: snap.throughput.streaming ? "accent" : "muted" });
	}

	const liveAdd = snap.session.activeSinceMs !== null ? Math.max(0, nowMs - snap.session.activeSinceMs) : 0;
	const activeMs = snap.session.activeMs + liveAdd;
	const spend = fmtCostShort(snap.session.costUsd);
	const dur = activeMs >= 1000 ? ` · ${fmtDurationShort(activeMs)}` : "";
	pushSep();
	spans.push({ t: `${spend}${dur}`, s: snap.session.toolErrors > 0 ? "warning" : "muted" });

	return spans;
}
