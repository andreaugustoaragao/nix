/**
 * Session telemetry aggregation, real-time throughput/TTFT tracking,
 * and non-blocking async git working-tree status probing.
 */

import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";

export const MAX_CACHE_SAMPLES = 24;
export const MAX_RATE_SAMPLES = 18;
export const MAX_TOOL_HISTORY = 24;
export const COST_ENTRY_TYPE = "usage-footer:cost:v1";

function positiveFinite(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
	}
	return undefined;
}

/** Extract provider-reported turn USD cost from raw SSE stream events (e.g. LiteLLM usage.cost). */
export function extractStreamCost(data: unknown): number | undefined {
	if (!data || typeof data !== "object") return undefined;
	const rec = data as Record<string, unknown>;
	const directUsage = rec.usage;
	if (directUsage && typeof directUsage === "object") {
		const cost = positiveFinite((directUsage as Record<string, unknown>).cost);
		if (cost !== undefined) return cost;
	}
	const nestedResponse = rec.response;
	if (nestedResponse && typeof nestedResponse === "object") {
		const respUsage = (nestedResponse as Record<string, unknown>).usage;
		if (respUsage && typeof respUsage === "object") {
			const cost = positiveFinite((respUsage as Record<string, unknown>).cost);
			if (cost !== undefined) return cost;
		}
	}
	const nestedMessage = rec.message;
	if (nestedMessage && typeof nestedMessage === "object") {
		const msgUsage = (nestedMessage as Record<string, unknown>).usage;
		if (msgUsage && typeof msgUsage === "object") {
			const cost = positiveFinite((msgUsage as Record<string, unknown>).cost);
			if (cost !== undefined) return cost;
		}
	}
	return undefined;
}

/** Extract per-response USD cost from LiteLLM HTTP response headers (non-streaming). */
export function extractHeaderCost(headers: Record<string, string> | undefined): number | undefined {
	if (!headers) return undefined;
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === "x-litellm-response-cost") {
			return positiveFinite(value);
		}
	}
	return undefined;
}

export type ToolStatus = "ok" | "error" | "running";

export interface ToolRecord {
	id: string;
	name: string;
	status: ToolStatus;
	durationMs?: number;
}

export interface GitStatusSummary {
	staged: number;
	modified: number;
	untracked: number;
	ahead: number;
	behind: number;
	clean: boolean;
}

export interface SessionMetrics {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheMisses: number;
	cacheMissTokens: number;
	totalTokens: number;
	cost: number;
	cacheSavingsUsd: number;
	latestCacheHit: number | undefined;
	overallCacheHit: number | undefined;
	recentCacheHits: number[];
	latestPrompt: {
		cacheRead: number;
		input: number;
		cacheWrite: number;
		output: number;
	};
	turns: number;
	compactions: number;
	toolCalls: number;
	toolErrors: number;
	recentTools: ToolRecord[];
	startedAtMs: number | undefined;
}

export interface LiveStreamState {
	streaming: boolean;
	phase: "idle" | "thinking" | "streaming" | "tool";
	liveTokPerSec: number | undefined;
	lastTokPerSec: number | undefined;
	lastOutputTokens: number | undefined;
	lastTtftMs: number | undefined;
	recentRates: number[];
	activeTools: { id: string; name: string; startedAt: number }[];
}

export function formatTokens(count: number): string {
	const abs = Math.abs(count);
	if (abs < 1000) return `${Math.round(count)}`;
	if (abs < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (abs < 1_000_000) return `${Math.round(count / 1000)}k`;
	if (abs < 10_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatCost(usd: number): string {
	if (usd <= 0) return "$0.00";
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	if (usd < 1) return `$${usd.toFixed(3)}`;
	return `$${usd.toFixed(2)}`;
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = Math.floor((ms % 60_000) / 1000);
	if (mins < 60) return `${mins}m${secs > 0 ? `${String(secs).padStart(2, "0")}s` : ""}`;
	const hrs = Math.floor(mins / 60);
	return `${hrs}h${String(mins % 60).padStart(2, "0")}m`;
}

/**
 * Scan session entries once per leaf change to compute token totals,
 * context composition, cache hit history, estimated cache savings, and tool outcomes.
 */
export type ModelCostLookup = (provider: string, modelId: string) => Model<Api>["cost"] | undefined;

export function measureSession(
	session: ExtensionContext["sessionManager"],
	model: Model<Api> | undefined,
	resolveModelCost?: ModelCostLookup,
): SessionMetrics {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cacheMisses = 0;
	let cacheMissTokens = 0;
	let prevPrompt = 0;
	let cost = 0;
	let perMessageCacheSavingsUsd = 0;
	let unresolvedCacheRead = 0;
	let latestCacheHit: number | undefined;
	const recentCacheHits: number[] = [];
	const latestPrompt = { cacheRead: 0, input: 0, cacheWrite: 0, output: 0 };
	let turns = 0;
	let compactions = 0;
	let toolCalls = 0;
	let toolErrors = 0;
	const recentTools: ToolRecord[] = [];
	let startedAtMs: number | undefined;

	for (const entry of session.getEntries()) {
		if (startedAtMs === undefined && "timestamp" in entry && typeof entry.timestamp === "string") {
			const parsed = Date.parse(entry.timestamp);
			if (!Number.isNaN(parsed)) startedAtMs = parsed;
		}
		if (entry.type === "compaction") compactions += 1;

		if (entry.type === "custom" && entry.customType === COST_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
			const data = entry.data as Record<string, unknown>;
			const recorded = positiveFinite(data.cost);
			if (recorded !== undefined) {
				const replaced = positiveFinite(data.replacedCost) ?? 0;
				cost += recorded - replaced;
			}
			continue;
		}

		let usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "cost"> | undefined;
		if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
			usage = entry.usage;
		} else if (entry.type === "message") {
			const { message } = entry;
			if (message.role === "assistant") {
				turns += 1;
				usage = message.usage;
				const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
				if (prompt > 0) {
					if (prevPrompt > 0) {
						const missed = Math.max(0, Math.min(prevPrompt, prompt) - usage.cacheRead);
						if (missed >= 20_000) {
							cacheMisses += 1;
							cacheMissTokens += missed;
						}
					}
					prevPrompt = prompt;
					latestCacheHit = (100 * usage.cacheRead) / prompt;
					recentCacheHits.push(latestCacheHit);
					if (recentCacheHits.length > MAX_CACHE_SAMPLES) recentCacheHits.shift();
					latestPrompt.cacheRead = usage.cacheRead;
					latestPrompt.input = usage.input;
					latestPrompt.cacheWrite = usage.cacheWrite;
					latestPrompt.output = usage.output;
				}
				if (usage.cacheRead > 0) {
					const msgProvider = typeof message.provider === "string" ? message.provider : undefined;
					const msgModel = typeof message.model === "string" ? message.model : undefined;
					const resolved =
						msgProvider && msgModel
							? (resolveModelCost?.(msgProvider, msgModel) ??
								(model?.provider === msgProvider && model?.id === msgModel ? model.cost : undefined))
							: undefined;
					const delta = resolved ? resolved.input - resolved.cacheRead : 0;
					if (delta > 0) {
						perMessageCacheSavingsUsd += (usage.cacheRead * delta) / 1_000_000;
					} else {
						unresolvedCacheRead += usage.cacheRead;
					}
				}
			} else if (message.role === "toolResult") {
				usage = message.usage;
				toolCalls += 1;
				if (message.isError) toolErrors += 1;
				recentTools.push({
					id: message.toolCallId,
					name: message.toolName,
					status: message.isError ? "error" : "ok",
				});
				if (recentTools.length > MAX_TOOL_HISTORY) recentTools.shift();
			}
		}

		if (!usage) continue;
		input += usage.input;
		output += usage.output;
		cacheRead += usage.cacheRead;
		cacheWrite += usage.cacheWrite;
		cost += usage.cost.total;
	}

	const totalPrompt = input + cacheRead + cacheWrite;
	const overallCacheHit = totalPrompt > 0 ? (100 * cacheRead) / totalPrompt : undefined;

	// Estimate USD saved by prompt caching versus full uncached input rate.
	let cacheSavingsUsd = perMessageCacheSavingsUsd;
	const fallbackReads = perMessageCacheSavingsUsd > 0 ? unresolvedCacheRead : cacheRead;
	if (fallbackReads > 0 && model?.cost) {
		const deltaPerMillion = model.cost.input - model.cost.cacheRead;
		if (deltaPerMillion > 0) {
			cacheSavingsUsd += (fallbackReads * deltaPerMillion) / 1_000_000;
		}
	}

	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		cacheMisses,
		cacheMissTokens,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: Math.max(0, cost),
		cacheSavingsUsd,
		latestCacheHit,
		overallCacheHit,
		recentCacheHits,
		latestPrompt,
		turns,
		compactions,
		toolCalls,
		toolErrors,
		recentTools,
		startedAtMs,
	};
}

/** Parse `git status --porcelain=v1 -b` output into a compact summary. */
export function parseGitPorcelain(stdout: string): GitStatusSummary {
	let staged = 0;
	let modified = 0;
	let untracked = 0;
	let ahead = 0;
	let behind = 0;

	for (const rawLine of stdout.split(/\r?\n/)) {
		if (!rawLine) continue;
		if (rawLine.startsWith("## ")) {
			const aheadMatch = /\bahead (\d+)/.exec(rawLine);
			const behindMatch = /\bbehind (\d+)/.exec(rawLine);
			if (aheadMatch) ahead = Number.parseInt(aheadMatch[1]!, 10);
			if (behindMatch) behind = Number.parseInt(behindMatch[1]!, 10);
			continue;
		}
		if (rawLine.length < 2) continue;
		const x = rawLine[0]!;
		const y = rawLine[1]!;
		if (x === "?" && y === "?") {
			untracked += 1;
		} else {
			if (x !== " " && x !== "?") staged += 1;
			if (y !== " " && y !== "?") modified += 1;
		}
	}

	return {
		staged,
		modified,
		untracked,
		ahead,
		behind,
		clean: staged === 0 && modified === 0 && untracked === 0,
	};
}

/**
 * Debounced, non-blocking git status watcher so `render()` never spawns processes.
 */
export class AsyncGitStatusProbe {
	private cwd = "";
	private status: GitStatusSummary | undefined;
	private inFlight = false;
	private lastProbeAt = 0;
	private disposed = false;
	private pending = false;
	private readonly minIntervalMs: number;
	private readonly onUpdate: () => void;

	constructor(onUpdate: () => void, minIntervalMs = 2000) {
		this.onUpdate = onUpdate;
		this.minIntervalMs = minIntervalMs;
	}

	get(): GitStatusSummary | undefined {
		return this.status;
	}

	setCwd(cwd: string): void {
		if (cwd === this.cwd) return;
		this.cwd = cwd;
		this.status = undefined;
		this.lastProbeAt = 0;
		this.trigger(true);
	}

	trigger(force = false): void {
		if (this.disposed || !this.cwd) return;
		const now = Date.now();
		if (this.inFlight) {
			this.pending = true;
			return;
		}
		if (!force && now - this.lastProbeAt < this.minIntervalMs) return;
		this.inFlight = true;
		this.lastProbeAt = now;
		const targetCwd = this.cwd;
		execFile(
			"git",
			["--no-optional-locks", "status", "--porcelain=v1", "-b"],
			{ cwd: targetCwd, encoding: "utf8", timeout: 1500 },
			(error, stdout) => {
				this.inFlight = false;
				if (this.disposed || targetCwd !== this.cwd) return;
				const next = error ? undefined : parseGitPorcelain(stdout);
				const changed =
					(this.status === undefined) !== (next === undefined) ||
					(this.status &&
						next &&
						(this.status.staged !== next.staged ||
							this.status.modified !== next.modified ||
							this.status.untracked !== next.untracked ||
							this.status.ahead !== next.ahead ||
							this.status.behind !== next.behind));
				this.status = next;
				if (changed) this.onUpdate();
				if (this.pending) {
					this.pending = false;
					this.trigger(false);
				}
			},
		);
	}

	dispose(): void {
		this.disposed = true;
	}
}
