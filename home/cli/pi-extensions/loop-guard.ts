/**
 * Pi extension: deterministic loop & spend circuit breaker.
 *
 * Prevents autoregressive repetition loops (identical calls or period-2/3
 * ping-pong cycles) and runaway per-run turn/cost spend by intercepting
 * top-level `tool_call` and `turn_end` events.
 *
 * Environment knobs (0 disables numeric budgets where noted):
 * - `PI_LOOP_GUARD_DISABLE=1` — disable guard at startup
 * - `PI_LOOP_GUARD_REPEAT_LIMIT` — consecutive identical calls before soft-block (default 4)
 * - `PI_LOOP_GUARD_CYCLE_REPEATS` — consecutive full period-2/3 cycles before soft-block (default 4)
 * - `PI_LOOP_GUARD_HARD_ABORT_BLOCKS` — consecutive blocks before `ctx.abort()` (default 4)
 * - `PI_LOOP_GUARD_MAX_TURNS` — assistant turns per uninterrupted run; 0 disables (default 150)
 * - `PI_LOOP_GUARD_MAX_COST_USD` — USD spend per uninterrupted run; 0 disables (default 15.0)
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const RING_BUFFER_SIZE = 32;
const DEFAULT_REPEAT_LIMIT = 4;
const DEFAULT_CYCLE_REPEATS = 4;
const DEFAULT_HARD_ABORT_BLOCKS = 4;
const DEFAULT_MAX_TURNS = 150;
const DEFAULT_MAX_COST_USD = 15.0;

export interface LoopGuardConfig {
	enabled: boolean;
	repeatLimit: number;
	cycleRepeats: number;
	hardAbortBlocks: number;
	maxTurns: number;
	maxCostUsd: number;
}

export type LoopDetection =
	| { kind: "repeat"; toolName: string; count: number; signature: string }
	| { kind: "cycle"; toolName: string; period: 2 | 3; repeats: number; signature: string };

export interface ToolCheckResult {
	action: "allow" | "soft-block" | "hard-abort";
	reason?: string;
	detection?: LoopDetection;
	blockedStreak: number;
}

export interface BudgetCheckResult {
	exceeded: boolean;
	reasons: string[];
	turns: number;
	turnBudget: number;
	costUsd: number;
	costBudget: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function parseNonNegativeFloat(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function isDisabled(raw: string | undefined): boolean {
	if (!raw) return false;
	const normalized = raw.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "off";
}

export function resolveConfig(env: Record<string, string | undefined> = process.env): LoopGuardConfig {
	return {
		enabled: !isDisabled(env.PI_LOOP_GUARD_DISABLE),
		repeatLimit: parsePositiveInt(env.PI_LOOP_GUARD_REPEAT_LIMIT, DEFAULT_REPEAT_LIMIT),
		cycleRepeats: parsePositiveInt(env.PI_LOOP_GUARD_CYCLE_REPEATS, DEFAULT_CYCLE_REPEATS),
		hardAbortBlocks: parsePositiveInt(env.PI_LOOP_GUARD_HARD_ABORT_BLOCKS, DEFAULT_HARD_ABORT_BLOCKS),
		maxTurns: parseNonNegativeInt(env.PI_LOOP_GUARD_MAX_TURNS, DEFAULT_MAX_TURNS),
		maxCostUsd: parseNonNegativeFloat(env.PI_LOOP_GUARD_MAX_COST_USD, DEFAULT_MAX_COST_USD),
	};
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
	if (value === null || value === undefined) return value === null ? null : "__undefined__";
	const t = typeof value;
	if (t === "string" || t === "boolean") return value;
	if (t === "number") return Number.isNaN(value) ? "__NaN__" : Number.isFinite(value) ? value : String(value);
	if (t === "bigint") return `__bigint__:${value.toString()}`;
	if (t !== "object") return `__${t}__:${String(value)}`;

	const obj = value as object;
	if (seen.has(obj)) return "__circular__";
	seen.add(obj);
	try {
		if (value instanceof Date) return `__date__:${Number.isNaN(value.getTime()) ? "invalid" : value.toISOString()}`;
		if (Array.isArray(value)) {
			return value.map((item) => canonicalizeValue(item, seen));
		}
		const record = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			const prop = record[key];
			if (prop !== undefined) {
				sorted[key] = canonicalizeValue(prop, seen);
			}
		}
		return sorted;
	} finally {
		seen.delete(obj);
	}
}

export function canonicalizeArgs(args: unknown): string {
	return JSON.stringify(canonicalizeValue(args, new WeakSet<object>()));
}

export function computeCallSignature(toolName: string, args: unknown): string {
	const canonical = canonicalizeArgs(args);
	return createHash("sha256").update(toolName).update("\0").update(canonical).digest("hex");
}

function countTrailingRepeats(history: readonly string[]): number {
	if (history.length === 0) return 0;
	const last = history[history.length - 1]!;
	let count = 0;
	for (let i = history.length - 1; i >= 0; i--) {
		if (history[i] !== last) break;
		count++;
	}
	return count;
}

export function detectCycle(history: readonly string[], cycleRepeats: number): (2 | 3) | undefined {
	if (cycleRepeats <= 1) return undefined;
	for (const period of [2, 3] as const) {
		const windowLen = period * cycleRepeats;
		if (history.length < windowLen) continue;
		const start = history.length - windowLen;
		const pattern = history.slice(history.length - period);
		// Skip degenerate all-identical windows; repeat detection handles those.
		if (pattern.every((sig) => sig === pattern[0])) continue;
		let matched = true;
		for (let i = 0; i < windowLen; i++) {
			if (history[start + i] !== pattern[i % period]) {
				matched = false;
				break;
			}
		}
		if (matched) return period;
	}
	return undefined;
}

function formatUsd(amount: number): string {
	return `$${amount.toFixed(2)}`;
}

function extractMessageCostUsd(message: unknown): number {
	if (!message || typeof message !== "object") return 0;
	const usage = (message as { usage?: unknown }).usage;
	if (!usage || typeof usage !== "object") return 0;
	const cost = (usage as { cost?: unknown }).cost;
	if (!cost || typeof cost !== "object") return 0;
	const total = (cost as { total?: unknown }).total;
	return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : 0;
}

export class LoopGuardTracker {
	readonly config: LoopGuardConfig;
	private history: string[] = [];
	private blockedStreak = 0;
	private turns = 0;
	private costUsd = 0;
	private turnBudget: number;
	private costBudget: number;

	constructor(config: LoopGuardConfig) {
		this.config = config;
		this.turnBudget = config.maxTurns;
		this.costBudget = config.maxCostUsd;
	}

	reset(): void {
		this.history = [];
		this.blockedStreak = 0;
		this.turns = 0;
		this.costUsd = 0;
		this.turnBudget = this.config.maxTurns;
		this.costBudget = this.config.maxCostUsd;
	}

	recordToolCall(toolName: string, args: unknown): ToolCheckResult {
		const signature = computeCallSignature(toolName, args);
		this.history.push(signature);
		if (this.history.length > RING_BUFFER_SIZE) {
			this.history.splice(0, this.history.length - RING_BUFFER_SIZE);
		}

		const repeatCount = countTrailingRepeats(this.history);
		let detection: LoopDetection | undefined;
		if (repeatCount >= this.config.repeatLimit) {
			detection = { kind: "repeat", toolName, count: repeatCount, signature };
		} else {
			const period = detectCycle(this.history, this.config.cycleRepeats);
			if (period) {
				detection = { kind: "cycle", toolName, period, repeats: this.config.cycleRepeats, signature };
			}
		}

		if (!detection) {
			this.blockedStreak = 0;
			return { action: "allow", blockedStreak: 0 };
		}

		this.blockedStreak += 1;
		const detail =
			detection.kind === "repeat"
				? `repeated identical ${toolName} call ${detection.count} times in a row`
				: `detected period-${detection.period} tool-call cycle (${detection.repeats} consecutive cycles) ending in ${toolName}`;

		if (this.blockedStreak >= this.config.hardAbortBlocks) {
			return {
				action: "hard-abort",
				detection,
				blockedStreak: this.blockedStreak,
				reason: `Loop guard aborted run: ${detail} (${this.blockedStreak} consecutive blocked calls).`,
			};
		}

		return {
			action: "soft-block",
			detection,
			blockedStreak: this.blockedStreak,
			reason: `Loop guard blocked call (${this.blockedStreak}/${this.config.hardAbortBlocks}): ${detail}. Change approach, inspect different inputs, or summarize what is blocking progress.`,
		};
	}

	recordAssistantTurn(costDeltaUsd: number): BudgetCheckResult {
		this.turns += 1;
		if (Number.isFinite(costDeltaUsd) && costDeltaUsd > 0) {
			this.costUsd += costDeltaUsd;
		}
		const reasons: string[] = [];
		if (this.turnBudget > 0 && this.turns >= this.turnBudget) {
			reasons.push(`turn limit reached (${this.turns}/${this.turnBudget} turns)`);
		}
		if (this.costBudget > 0 && this.costUsd >= this.costBudget) {
			reasons.push(`cost limit reached (${formatUsd(this.costUsd)}/${formatUsd(this.costBudget)})`);
		}
		return {
			exceeded: reasons.length > 0,
			reasons,
			turns: this.turns,
			turnBudget: this.turnBudget,
			costUsd: this.costUsd,
			costBudget: this.costBudget,
		};
	}

	extendBudget(): void {
		if (this.config.maxTurns > 0) {
			this.turnBudget = Math.max(this.turnBudget, this.turns) + this.config.maxTurns;
		}
		if (this.config.maxCostUsd > 0) {
			this.costBudget = Math.max(this.costBudget, this.costUsd) + this.config.maxCostUsd;
		}
	}

	getStatus(): {
		turns: number;
		turnBudget: number;
		costUsd: number;
		costBudget: number;
		blockedStreak: number;
		recentCalls: number;
	} {
		return {
			turns: this.turns,
			turnBudget: this.turnBudget,
			costUsd: this.costUsd,
			costBudget: this.costBudget,
			blockedStreak: this.blockedStreak,
			recentCalls: this.history.length,
		};
	}
}

function formatBudgetSummary(config: LoopGuardConfig, tracker: LoopGuardTracker): string {
	const status = tracker.getStatus();
	const turnPart = status.turnBudget > 0 ? `${status.turns}/${status.turnBudget} turns` : `${status.turns} turns (unlimited)`;
	const costPart =
		status.costBudget > 0
			? `${formatUsd(status.costUsd)}/${formatUsd(status.costBudget)}`
			: `${formatUsd(status.costUsd)} (unlimited)`;
	return `loop-guard: ${config.enabled ? "on" : "off"} | repeat=${config.repeatLimit}, cycle=${config.cycleRepeats}, hardAbort=${config.hardAbortBlocks} | run=${turnPart}, ${costPart}, streak=${status.blockedStreak}`;
}

function formatExtendLabel(config: LoopGuardConfig): string {
	const parts: string[] = [];
	if (config.maxTurns > 0) parts.push(`+${config.maxTurns} turns`);
	if (config.maxCostUsd > 0) parts.push(`+${formatUsd(config.maxCostUsd)}`);
	return parts.length > 0 ? `Continue (${parts.join(" / ")})` : "Continue";
}

function abortWithNotice(ctx: ExtensionContext, message: string, level: "error" | "warning"): void {
	if (ctx.hasUI) {
		ctx.ui.notify(message, level);
	}
	ctx.abort();
}

export default function registerLoopGuard(
	pi: ExtensionAPI,
	env: Record<string, string | undefined> = process.env,
): void {
	const config = resolveConfig(env);
	const tracker = new LoopGuardTracker(config);

	const reset = () => tracker.reset();

	pi.on("before_agent_start", () => reset());
	pi.on("message_start", (event) => {
		if (event.message.role === "user") reset();
	});
	pi.on("agent_settled", () => reset());
	pi.on("session_start", () => reset());
	pi.on("session_tree", () => reset());

	pi.on("tool_call", (event, ctx) => {
		if (!config.enabled) return;
		if (event.parentToolCallId) return;
		const result = tracker.recordToolCall(event.toolName, event.input);
		if (result.action === "allow") return;
		if (result.action === "hard-abort") {
			abortWithNotice(ctx, result.reason ?? "Loop guard aborted run.", "error");
		}
		return { block: true, reason: result.reason };
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!config.enabled) return;
		if (event.message.role !== "assistant") return;

		const budget = tracker.recordAssistantTurn(extractMessageCostUsd(event.message));
		if (!budget.exceeded) return;

		const isContinuing =
			event.outcome === "completed" &&
			(event.toolResults.length > 0 || event.message.stopReason === "toolUse" || event.continue === true);
		if (!isContinuing) return;

		const summary = `Loop guard: ${budget.reasons.join(" and ")}.`;
		if (!ctx.hasUI) {
			abortWithNotice(ctx, `${summary} Aborting headless run.`, "error");
			return;
		}

		const stopOption = "Stop run (recommended)";
		const continueOption = formatExtendLabel(config);
		const choice = await ctx.ui.select(summary, [stopOption, continueOption]);
		if (choice === continueOption) {
			tracker.extendBudget();
			return;
		}
		abortWithNotice(ctx, `${summary} Run stopped.`, "warning");
	});

	pi.registerCommand("loop-guard", {
		description: "/loop-guard [status | on | off | reset]",
		getArgumentCompletions: (prefix) =>
			["status", "on", "off", "reset"]
				.filter((cmd) => cmd.startsWith(prefix))
				.map((cmd) => ({ value: cmd, label: cmd })),
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase() || "status";
			if (sub === "on") {
				config.enabled = true;
			} else if (sub === "off") {
				config.enabled = false;
			} else if (sub === "reset") {
				tracker.reset();
			} else if (sub !== "status") {
				if (ctx.hasUI) ctx.ui.notify("Usage: /loop-guard [status | on | off | reset]", "warning");
				return;
			}
			if (ctx.hasUI) {
				ctx.ui.notify(formatBudgetSummary(config, tracker), "info");
			}
		},
	});
}
