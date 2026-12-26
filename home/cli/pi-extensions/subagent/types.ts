/**
 * Shared types, constants, and formatting helpers for Pi Subagents.
 */

import * as os from "node:os";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { formatReadLineRange } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

export const DOCK_WIDGET_KEY = "subagent:dock:v1";
export const BG_RESULT_MESSAGE_TYPE = "subagent:bg:v1";
export const COST_ENTRY_TYPE = "usage-footer:cost:v1";
export const DEPTH_ENV_VAR = "PI_SUBAGENT_DEPTH";
export const PROFILE_ENV_VAR = "PI_SUBAGENT_PROFILE";

export const EXCLUDED_CHILD_TOOLS = [
	"subagent",
	"work_plan",
	"elevate",
	"gpg_unlock",
	"tyler_vault_status",
	"tyler_vault_action",
	"ask_user",
	"session_search",
] as const;
export const VALID_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const MAX_PARALLEL_TASKS = 8;
export const MAX_CONCURRENCY = 4;
export const DEFAULT_TIMEOUT_SEC = 600;
export const WORKTREE_TIMEOUT_SEC = 1200;
export const SLOW_REASONING_TIMEOUT_SEC = 1800;
export const MIN_TIMEOUT_SEC = 5;
export const MAX_TIMEOUT_SEC = 3600;

export const PER_TASK_OUTPUT_CAP = 50 * 1024;
export const PERSISTED_OUTPUT_CAP = 16 * 1024;
export const MAX_STDERR_BYTES = 64 * 1024;
export const MAX_PREVIEW_CHARS = 128 * 1024;
export const MAX_TIMELINE_ITEMS = 200;
export const MAX_PERSISTED_TIMELINE = 60;
export const KILL_ESCALATION_MS = 5000;

export type RunStatus = "queued" | "running" | "done" | "failed" | "aborted" | "timeout";
export type RunPhase =
	| "queued"
	| "starting"
	| "thinking"
	| "writing"
	| "tool"
	| "retrying"
	| "done"
	| "failed"
	| "aborted"
	| "timeout";

export type RunMode = "single" | "parallel" | "chain";
export type AgentScope = "both" | "user" | "project";
export type ProfileSource = "user" | "project" | "adhoc";

export interface AgentProfile {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	mcp?: boolean;
	timeoutSec?: number;
	systemPrompt: string;
	source: "user" | "project";
	filePath: string;
	shadowsUser?: boolean;
}

export interface ToolTrace {
	id: string;
	name: string;
	summary: string;
	status: "running" | "done" | "error";
	startedAt: number;
	endedAt?: number;
	durationMs?: number;
	outputPreview?: string;
}

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export interface SubagentWorktreeSummary {
	path: string;
	branch: string;
	kept: boolean;
	commitCount: number;
	dirtyCount: number;
	diffStat?: string;
	commitSummary?: string;
	warning?: string;
}

export interface SubagentRunSummary {
	id: number;
	agent: string;
	label?: string;
	source: ProfileSource;
	task: string;
	cwd: string;
	worktree?: SubagentWorktreeSummary;
	model?: string;
	thinking?: ThinkingLevel;
	mcp: boolean;
	background?: boolean;
	step?: number;
	status: RunStatus;
	startedAt: number;
	endedAt?: number;
	exitCode: number | null;
	stopReason?: string;
	errorMessage?: string;
	usage: UsageStats;
	toolCount: number;
	timeline: ToolTrace[];
	finalText: string;
	stderr: string;
	truncated?: boolean;
}

export interface LiveSubagentRun extends SubagentRunSummary {
	phase: RunPhase;
	currentAction: string;
	activeTools: Map<string, ToolTrace>;
	liveText: string;
	liveThinking: string;
	retryNote?: string;
	cancel?: () => void;
	demo?: boolean;
}

export interface SubagentDetails {
	mode: RunMode;
	runs: SubagentRunSummary[];
	background?: boolean;
	action?: "status" | "wait" | "cancel";
}

export function emptyUsage(): UsageStats {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 0,
		turns: 0,
	};
}

export function isTerminalStatus(status: RunStatus): status is "done" | "failed" | "aborted" | "timeout" {
	return status === "done" || status === "failed" || status === "aborted" || status === "timeout";
}

export function isValidThinkingLevel(value: string): value is ThinkingLevel {
	return (VALID_THINKING_LEVELS as readonly string[]).includes(value);
}

export function getCurrentDepth(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[DEPTH_ENV_VAR];
	if (!raw) return 0;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function cleanSingleLine(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

export function shortenHomePath(rawPath: string): string {
	if (!rawPath) return "";
	const home = os.homedir();
	if (rawPath === home) return "~";
	if (rawPath.startsWith(home + path.sep)) return `~${rawPath.slice(home.length)}`;
	return rawPath;
}

export function formatDuration(ms: number): string {
	const safeMs = Math.max(0, ms);
	if (safeMs < 1000) return `${Math.round(safeMs)}ms`;
	const totalSeconds = safeMs / 1000;
	if (totalSeconds < 10) return `${totalSeconds.toFixed(1)}s`;
	const whole = Math.floor(totalSeconds);
	if (whole < 60) return `${whole}s`;
	const mins = Math.floor(whole / 60);
	const secs = whole % 60;
	if (mins < 60) return `${mins}m ${String(secs).padStart(2, "0")}s`;
	const hrs = Math.floor(mins / 60);
	const remMins = mins % 60;
	return `${hrs}h ${String(remMins).padStart(2, "0")}m`;
}

export function formatTokens(count: number): string {
	if (count < 1000) return String(Math.round(count));
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export function formatUsage(usage: UsageStats, model?: string): string {
	const parts: string[] = [];
	if (usage.turns > 0) parts.push(`${usage.turns} turn${usage.turns === 1 ? "" : "s"}`);
	if (usage.input > 0) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output > 0) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead > 0) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite > 0) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost > 0) parts.push(`$${usage.cost < 0.01 ? usage.cost.toFixed(4) : usage.cost.toFixed(3)}`);
	if (usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(model);
	return parts.join(" ");
}

function previewString(value: unknown, maxLen = 54): string {
	if (typeof value !== "string") return "";
	const cleaned = cleanSingleLine(value);
	return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function formatToolSummary(toolName: string, args: Record<string, unknown> | undefined): string {
	const a = args ?? {};
	switch (toolName) {
		case "bash": {
			const cmd = previewString(a.command, 56) || "…";
			return `$ ${cmd}`;
		}
		case "read": {
			const raw = String(a.file_path ?? a.path ?? "…");
			const range = formatReadLineRange(a.offset, a.limit);
			return `read ${shortenHomePath(raw)}${range ?? ""}`;
		}
		case "edit": {
			const raw = String(a.file_path ?? a.path ?? "…");
			return `edit ${shortenHomePath(raw)}`;
		}
		case "write": {
			const raw = String(a.file_path ?? a.path ?? "…");
			const content = typeof a.content === "string" ? a.content : "";
			const lines = content ? content.split("\n").length : 0;
			return `write ${shortenHomePath(raw)}${lines > 0 ? ` (${lines}L)` : ""}`;
		}
		case "code_search":
		case "grep": {
			const pat = previewString(a.pattern, 34);
			const paths = Array.isArray(a.paths)
				? a.paths.slice(0, 2).map((p) => shortenHomePath(String(p))).join(",")
				: typeof a.path === "string"
					? shortenHomePath(a.path)
					: ".";
			return `${toolName} /${pat}/ in ${paths}`;
		}
		case "code_summary": {
			const raw = String(a.path ?? "…");
			return `summary ${shortenHomePath(raw)}`;
		}
		case "ast_grep":
		case "ast_edit": {
			const pat = previewString(a.pat ?? (Array.isArray(a.patterns) ? a.patterns[0] : ""), 34);
			return `${toolName} ${pat || "…"}`;
		}
		case "lsp": {
			const action = String(a.action ?? "query");
			const file = typeof a.file === "string" ? ` ${shortenHomePath(a.file)}` : "";
			const sym = typeof a.symbol === "string" ? ` ${a.symbol}` : "";
			return `lsp ${action}${file}${sym}`;
		}
		case "find":
		case "ls": {
			const p = shortenHomePath(String(a.path ?? "."));
			const pat = typeof a.pattern === "string" ? ` ${a.pattern}` : "";
			return `${toolName} ${p}${pat}`;
		}
		case "web_search": {
			return `web_search "${previewString(a.query, 44)}"`;
		}
		case "web_fetch": {
			return `web_fetch ${previewString(a.url, 48)}`;
		}
		case "context7": {
			return `context7 ${String(a.tool ?? "")} ${previewString(a.libraryId ?? a.libraryName ?? a.query, 36)}`.trim();
		}
		case "nixos": {
			const inner = (a.arguments && typeof a.arguments === "object" ? a.arguments : {}) as Record<string, unknown>;
			return `nixos ${String(inner.action ?? a.tool ?? "")} ${previewString(inner.query ?? inner.package, 36)}`.trim();
		}
		case "codemode": {
			const code = typeof a.code === "string" ? a.code : "";
			const firstLine = previewString(code.split("\n").find((l) => l.trim().length > 0) ?? "", 44);
			return `codemode ${firstLine || "script"}`;
		}
		default: {
			const keys = Object.keys(a);
			if (keys.length === 0) return toolName;
			const snippet = previewString(JSON.stringify(a), 42);
			return `${toolName} ${snippet}`;
		}
	}
}

export function truncateUtf8Bytes(
	text: string,
	maxBytes: number,
	notice = "\n\n[... output truncated ...]",
): { text: string; truncated: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return { text, truncated: false };
	const noticeBytes = Buffer.byteLength(notice, "utf8");
	const budget = Math.max(0, maxBytes - noticeBytes);
	let end = budget;
	// Avoid splitting a multi-byte UTF-8 sequence (continuation bytes match 10xxxxxx).
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return { text: buf.subarray(0, end).toString("utf8") + notice, truncated: true };
}

export function toRunSummary(run: LiveSubagentRun | SubagentRunSummary, textCap = PERSISTED_OUTPUT_CAP): SubagentRunSummary {
	const cappedText = truncateUtf8Bytes(run.finalText, textCap);
	const cappedStderr = truncateUtf8Bytes(run.stderr, 8 * 1024);
	const timeline = run.timeline.slice(-MAX_PERSISTED_TIMELINE).map((item) => ({
		id: item.id,
		name: item.name,
		summary: item.summary,
		status: item.status,
		startedAt: item.startedAt,
		endedAt: item.endedAt,
		durationMs: item.durationMs,
		outputPreview: item.outputPreview ? item.outputPreview.slice(0, 240) : undefined,
	}));
	return {
		id: run.id,
		agent: run.agent,
		label: run.label,
		source: run.source,
		task: run.task,
		cwd: run.cwd,
		worktree: run.worktree ? { ...run.worktree } : undefined,
		model: run.model,
		thinking: run.thinking,
		mcp: run.mcp,
		background: run.background,
		step: run.step,
		status: run.status,
		startedAt: run.startedAt,
		endedAt: run.endedAt,
		exitCode: run.exitCode,
		stopReason: run.stopReason,
		errorMessage: run.errorMessage,
		usage: { ...run.usage },
		toolCount: run.toolCount,
		timeline,
		finalText: cappedText.text,
		stderr: cappedStderr.text,
		truncated: run.truncated || cappedText.truncated || undefined,
	};
}

export function summaryToLiveRun(summary: SubagentRunSummary): LiveSubagentRun {
	return {
		...summary,
		usage: { ...summary.usage },
		timeline: summary.timeline.map((item) => ({ ...item })),
		phase: isTerminalStatus(summary.status) ? summary.status : "done",
		currentAction: summary.errorMessage
			? cleanSingleLine(summary.errorMessage)
			: summary.status === "done"
				? "Completed"
				: summary.status,
		activeTools: new Map(),
		liveText: summary.finalText,
		liveThinking: "",
	};
}
