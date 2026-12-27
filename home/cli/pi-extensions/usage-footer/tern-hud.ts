/**
 * Publishes Pi `usage-footer` telemetry to the shared v1 Tern HUD snapshot
 * (`$XDG_STATE_HOME/tern-hud/panes/<paneId>.json`) so Pi panes running inside
 * Tern drive the same `#widgetbar` widgets on desktop, iPad, and remote Macs.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { LiveStreamState, SessionMetrics } from "./telemetry.ts";

export const PI_TERN_HUD_VERSION = 1;

export interface PiTernHudSnapshot {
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
		phase: "idle" | "thinking" | "streaming" | "tool";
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

export function sanitizeTernPaneId(paneId: string): string {
	const cleaned = paneId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80);
	return cleaned.length > 0 ? cleaned : "pane";
}

export function resolveTernHudPath(paneId: string, env: NodeJS.ProcessEnv = process.env): string {
	const stateHome = env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state");
	return join(stateHome, "tern-hud", "panes", `${sanitizeTernPaneId(paneId)}.json`);
}

export function buildPiTernHudSnapshot(params: {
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
	metrics: SessionMetrics;
	pendingCostUsd: number;
	live: LiveStreamState;
	activeMs: number;
	activeSinceMs: number | null;
}): PiTernHudSnapshot {
	const rates = params.live.recentRates.map((r) => Math.round(r * 10) / 10);
	const avgTokPerSec =
		rates.length > 0 ? Math.round((rates.reduce((a, b) => a + b, 0) / rates.length) * 10) / 10 : null;
	const peakTokPerSec = rates.length > 0 ? Math.round(Math.max(...rates) * 10) / 10 : null;
	const totalCostUsd = params.metrics.cost + Math.max(0, params.pendingCostUsd);

	return {
		v: PI_TERN_HUD_VERSION,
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
			latestHit:
				params.metrics.latestCacheHit === undefined ? null : Math.round(params.metrics.latestCacheHit * 10) / 10,
			overallHit:
				params.metrics.overallCacheHit === undefined ? null : Math.round(params.metrics.overallCacheHit * 10) / 10,
			read: params.metrics.cacheRead,
			write: params.metrics.cacheWrite,
			uncached: params.metrics.input,
			savingsUsd: Math.round(params.metrics.cacheSavingsUsd * 10000) / 10000,
			recentHits: params.metrics.recentCacheHits.map((h) => Math.round(h * 10) / 10),
		},
		throughput: {
			streaming: params.live.streaming,
			phase: params.live.phase,
			liveTokPerSec:
				params.live.liveTokPerSec === undefined ? null : Math.round(params.live.liveTokPerSec * 10) / 10,
			lastTokPerSec:
				params.live.lastTokPerSec === undefined ? null : Math.round(params.live.lastTokPerSec * 10) / 10,
			avgTokPerSec,
			peakTokPerSec,
			lastTtftMs: params.live.lastTtftMs === undefined ? null : Math.round(params.live.lastTtftMs),
			recentRates: rates,
		},
		session: {
			costUsd: Math.round(totalCostUsd * 10000) / 10000,
			subagentCostUsd: 0,
			input: params.metrics.input,
			output: params.metrics.output,
			totalTokens: params.metrics.totalTokens,
			turns: params.metrics.turns,
			toolCalls: params.metrics.toolCalls,
			toolErrors: params.metrics.toolErrors,
			activeMs: Math.max(0, Math.round(params.activeMs)),
			activeSinceMs: params.activeSinceMs,
			startedAtMs: params.metrics.startedAtMs ?? null,
		},
	};
}

export function writePiTernHudSnapshotAtomic(filePath: string, snapshot: PiTernHudSnapshot): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmpPath = `${filePath}.tmp.${snapshot.pid}.${snapshot.updatedAtMs}`;
	writeFileSync(tmpPath, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
	renameSync(tmpPath, filePath);
}

export function removePiTernHudSnapshotIfOwned(filePath: string, pid: number): boolean {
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
