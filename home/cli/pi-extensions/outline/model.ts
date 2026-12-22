import type { Context, Message, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { basename, relative, resolve } from "node:path";

export const OUTLINE_ENTRY_KEY = "outline:v1";
const COST_ENTRY_TYPE = "usage-footer:cost:v1";
export const OUTLINE_MAX_TOKENS = 1024;
export const MAX_TOPIC_LEN = 52;
export const MAX_BULLET_LEN = 88;
export const MAX_BULLETS = 4;

export interface TurnToolSummary {
	name: string;
	detail?: string;
}

export interface TurnToolError {
	toolCallId: string;
	tool: string;
	target?: string;
	argsText?: string;
	snippet: string;
	output: string;
	timestamp?: number;
}

export interface OutlineToolErrorEntry extends TurnToolError {
	turnIndex: number;
	userEntryId: string;
	topic: string;
}

export interface OutlineTurn {
	index: number;
	userEntryId: string;
	timestamp?: number;
	endedAt?: number;
	durationMs?: number;
	gapMs?: number;
	userPrompt: string;
	assistantText: string;
	tools: TurnToolSummary[];
	toolErrors: TurnToolError[];
	touchedFiles: string[];
	images: string[];
	tokens: number;
	cacheHitPct?: number;
	costUsd: number;
	hasError: boolean;
	errorText?: string;
}

export function formatTokens(tokens: number | undefined): string {
	if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return "";
	if (tokens < 1000) return `${Math.round(tokens)}`;
	if (tokens < 1_000_000) {
		const k = tokens / 1000;
		return k >= 100 ? `${Math.round(k)}k` : `${k.toFixed(1).replace(/\.0$/, "")}k`;
	}
	return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}

export function formatCost(usd: number | undefined): string {
	if (usd === undefined || !Number.isFinite(usd) || usd <= 0) return "";
	if (usd < 0.005) return "<$0.01";
	if (usd < 1) return `$${usd.toFixed(2)}`;
	return `$${usd.toFixed(2)}`;
}

export function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return "<1s";
	const totalSec = Math.round(ms / 1000);
	if (totalSec < 60) return `${totalSec}s`;
	const totalMin = Math.floor(totalSec / 60);
	const remSec = totalSec % 60;
	if (totalMin < 60) return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
	const hours = Math.floor(totalMin / 60);
	const remMin = totalMin % 60;
	return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

export interface SessionTimingSummary {
	activeMs: number;
	spanMs: number;
	totalTokens: number;
	totalCostUsd: number;
	label: string;
}

function extractUsageNumbers(raw: unknown): {
	tokens: number;
	prompt: number;
	cacheRead: number;
	cost: number;
} {
	if (!raw || typeof raw !== "object") {
		return { tokens: 0, prompt: 0, cacheRead: 0, cost: 0 };
	}
	const u = raw as Record<string, unknown>;
	const inp = typeof u.input === "number" && Number.isFinite(u.input) ? u.input : 0;
	const out = typeof u.output === "number" && Number.isFinite(u.output) ? u.output : 0;
	const cr = typeof u.cacheRead === "number" && Number.isFinite(u.cacheRead) ? u.cacheRead : 0;
	const cw = typeof u.cacheWrite === "number" && Number.isFinite(u.cacheWrite) ? u.cacheWrite : 0;
	const summed = inp + out + cr + cw;
	const tokens = typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > summed
		? u.totalTokens
		: summed;
	let cost = 0;
	if (u.cost && typeof u.cost === "object") {
		const c = (u.cost as Record<string, unknown>).total;
		if (typeof c === "number" && Number.isFinite(c) && c > 0) cost = c;
	}
	return { tokens, prompt: inp + cr + cw, cacheRead: cr, cost };
}

export function sumSessionUsage(entries: readonly unknown[]): {
	totalTokens: number;
	totalCostUsd: number;
} {
	let totalTokens = 0;
	let totalCostUsd = 0;
	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		if (entry.type === "custom" && entry.customType === COST_ENTRY_TYPE && entry.data && typeof entry.data === "object") {
			const data = entry.data as Record<string, unknown>;
			const recorded = typeof data.cost === "number" && Number.isFinite(data.cost) && data.cost > 0 ? data.cost : undefined;
			if (recorded !== undefined) {
				const replaced = typeof data.replacedCost === "number" && Number.isFinite(data.replacedCost) && data.replacedCost > 0 ? data.replacedCost : 0;
				totalCostUsd += recorded - replaced;
			}
			continue;
		}
		let usageObj: unknown;
		if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
			usageObj = entry.usage;
		} else if (entry.type === "message" && entry.message && typeof entry.message === "object") {
			const msg = entry.message as Record<string, unknown>;
			if (msg.role === "assistant" || msg.role === "toolResult") {
				usageObj = msg.usage;
			}
		}
		if (!usageObj) continue;
		const { tokens, cost } = extractUsageNumbers(usageObj);
		totalTokens += tokens;
		totalCostUsd += cost;
	}
	return { totalTokens, totalCostUsd: Math.max(0, totalCostUsd) };
}

export function summarizeSessionTiming(
	items: readonly ResolvedOutlineTurn[],
	allEntries?: readonly unknown[],
): SessionTimingSummary {
	let activeMs = 0;
	let totalTokens = 0;
	let totalCostUsd = 0;
	let firstStart: number | undefined;
	let lastEnd: number | undefined;
	for (const { turn } of items) {
		if (turn.durationMs && turn.durationMs > 0) activeMs += turn.durationMs;
		totalTokens += turn.tokens;
		totalCostUsd += turn.costUsd;
		if (turn.timestamp !== undefined) {
			if (firstStart === undefined || turn.timestamp < firstStart) firstStart = turn.timestamp;
			const end = turn.endedAt ?? turn.timestamp;
			if (lastEnd === undefined || end > lastEnd) lastEnd = end;
		}
	}
	if (allEntries && allEntries.length > 0) {
		const sessionTotals = sumSessionUsage(allEntries);
		totalTokens = sessionTotals.totalTokens;
		totalCostUsd = sessionTotals.totalCostUsd;
	}
	const spanMs = firstStart !== undefined && lastEnd !== undefined && lastEnd >= firstStart
		? lastEnd - firstStart
		: activeMs;
	const activeStr = activeMs > 0 ? formatDuration(activeMs) : "";
	const spanStr = spanMs > 0 ? formatDuration(spanMs) : "";
	const parts: string[] = [];
	if (activeStr && spanStr && spanMs > activeMs * 1.25 && spanMs - activeMs >= 60_000) {
		parts.push(`${activeStr} active · ${spanStr} span`);
	} else if (activeStr || spanStr) {
		parts.push(activeStr || spanStr);
	}
	const tokStr = formatTokens(totalTokens);
	const costStr = formatCost(totalCostUsd);
	if (tokStr) parts.push(`${tokStr} tok`);
	if (costStr) parts.push(costStr);
	return { activeMs, spanMs, totalTokens, totalCostUsd, label: parts.join(" · ") };
}

export interface TurnSummary {
	userEntryId: string;
	topic: string;
	bullets: string[];
	source: "llm" | "deterministic";
	updatedAt: number;
}

export interface PersistedOutlineState {
	v: 1;
	summaries: Record<string, TurnSummary>;
	updatedAt: number;
}

export interface ResolvedOutlineTurn {
	turn: OutlineTurn;
	summary: TurnSummary;
}

const FAST_MODEL_PATTERNS = [
	"flash-lite",
	"haiku",
	"flash",
	"helium",
	"gemma",
	"mini",
	"nano",
	"small",
];

const FILE_MUTATING_TOOLS = new Set(["edit", "write", "ast_edit"]);
const IMAGE_PATH_RE = /(?:^|[\s"'`(])((?:\/|\.{1,2}\/|[a-zA-Z0-9_.-]+\/)[a-zA-Z0-9_./-]+\.(?:png|jpe?g|webp|gif|svg|avif))(?=[\s"'`),:;!?]|$)/gi;
const MAX_TURN_IMAGES = 4;

function extractImagePaths(
	text: string,
	cwd: string,
	target: string[],
	checkExists: (path: string) => boolean = existsSync,
): void {
	if (!text || target.length >= MAX_TURN_IMAGES) return;
	IMAGE_PATH_RE.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = IMAGE_PATH_RE.exec(text)) !== null) {
		const raw = match[1]?.trim();
		if (!raw) continue;
		const resolved = raw.startsWith("/") ? raw : resolve(cwd, raw);
		if (!checkExists(resolved)) continue;
		if (!target.includes(resolved)) {
			target.push(resolved);
			if (target.length >= MAX_TURN_IMAGES) return;
		}
	}
}

export function cleanText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\r\n\t\p{Cc}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function truncateText(text: string, maxLen: number): string {
	const cleaned = cleanText(text);
	if (cleaned.length <= maxLen) return cleaned;
	if (maxLen <= 1) return cleaned.slice(0, maxLen);
	return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text);
		}
	}
	return parts.join("\n").trim();
}

function formatTouchedPath(rawPath: string, cwd: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return "";
	const abs = resolve(cwd, trimmed);
	const rel = relative(cwd, abs);
	if (rel && !rel.startsWith("..") && !rel.includes("node_modules")) {
		return rel;
	}
	return basename(abs) || trimmed;
}

function summarizeToolArgs(name: string, rawArgs: unknown, cwd: string): string | undefined {
	if (!rawArgs || typeof rawArgs !== "object") return undefined;
	const args = rawArgs as Record<string, unknown>;
	if (name === "bash" && typeof args.command === "string") {
		return truncateText(args.command.split(/\r?\n/, 1)[0] ?? "", 40);
	}
	if (
		(name === "read" || name === "edit" || name === "write" || name === "ast_edit") &&
		typeof args.path === "string"
	) {
		return formatTouchedPath(args.path, cwd);
	}
	if (name === "code_search" && typeof args.pattern === "string") {
		return truncateText(`/${args.pattern}/`, 32);
	}
	if (name === "web_search" && typeof args.query === "string") {
		return truncateText(args.query, 32);
	}
	if (name === "web_fetch" && typeof args.url === "string") {
		return truncateText(args.url, 36);
	}
	return undefined;
}

const MAX_TOOL_ERROR_OUTPUT = 4000;

function formatToolArgsText(rawArgs: unknown): string | undefined {
	if (rawArgs === undefined || rawArgs === null) return undefined;
	if (typeof rawArgs === "string") return stripTerminalSequences(rawArgs).slice(0, 1000);
	try {
		return stripTerminalSequences(JSON.stringify(rawArgs, null, 2)).slice(0, 1000);
	} catch {
		return stripTerminalSequences(String(rawArgs)).slice(0, 1000);
	}
}

function extractToolErrorSnippet(text: string): string {
	const firstLine = text
		.split(/\r?\n/)
		.map(cleanText)
		.find((line) => line.length > 0);
	return truncateText(firstLine ?? "Tool failed", 96);
}

export function extractTurns(
	branch: readonly unknown[],
	cwd: string,
	checkExists: (path: string) => boolean = existsSync,
): OutlineTurn[] {
	const turns: OutlineTurn[] = [];
	const callsById = new Map<string, { tool: string; target?: string; argsText?: string }>();
	let current: OutlineTurn | undefined;

	for (const raw of branch) {
		if (!raw || typeof raw !== "object") continue;
		const entry = raw as Record<string, unknown>;
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
			continue;
		}
		const msg = entry.message as Record<string, unknown>;
		const role = typeof msg.role === "string" ? msg.role : "";
		const entryId = typeof entry.id === "string" && entry.id.trim()
			? entry.id.trim()
			: `turn-${turns.length + 1}`;
		const timestamp = typeof msg.timestamp === "number" ? msg.timestamp : undefined;

		if (role === "user") {
			const prompt = extractMessageText(msg.content);
			if (!prompt) continue;
			const prev = turns[turns.length - 1];
			let gapMs: number | undefined;
			if (prev && timestamp !== undefined) {
				const prevEnd = prev.endedAt ?? prev.timestamp;
				if (prevEnd !== undefined && timestamp > prevEnd) {
					gapMs = timestamp - prevEnd;
				}
			}
			current = {
				index: turns.length + 1,
				userEntryId: entryId,
				timestamp,
				endedAt: timestamp,
				gapMs,
				userPrompt: prompt,
				assistantText: "",
				tools: [],
				toolErrors: [],
				touchedFiles: [],
				images: [],
				tokens: 0,
				costUsd: 0,
				hasError: false,
			};
			extractImagePaths(prompt, cwd, current.images, checkExists);
			turns.push(current);
			continue;
		}

		if (!current) continue;

		if (timestamp !== undefined && (current.endedAt === undefined || timestamp > current.endedAt)) {
			current.endedAt = timestamp;
			if (current.timestamp !== undefined && current.endedAt >= current.timestamp) {
				current.durationMs = current.endedAt - current.timestamp;
			}
		}

		if (role === "toolResult") {
			const toolText = extractMessageText(msg.content);
			if (toolText) extractImagePaths(toolText, cwd, current.images, checkExists);
			if (msg.isError === true) {
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : `err-${current.toolErrors.length + 1}`;
				const callMeta = callsById.get(callId);
				const toolName =
					(typeof msg.toolName === "string" && msg.toolName.trim()) ||
					callMeta?.tool ||
					"tool";
				const output = stripTerminalSequences(toolText || "").slice(0, MAX_TOOL_ERROR_OUTPUT);
				const snippet = extractToolErrorSnippet(output || `${toolName} failed`);
				current.toolErrors.push({
					toolCallId: callId,
					tool: toolName,
					target: callMeta?.target,
					argsText: callMeta?.argsText,
					snippet,
					output: output || snippet,
					timestamp,
				});
				current.hasError = true;
				if (!current.errorText) current.errorText = snippet;
			}
		}

		if (role === "toolResult" && msg.usage) {
			const { tokens, prompt, cacheRead, cost } = extractUsageNumbers(msg.usage);
			if (tokens > 0) current.tokens += tokens;
			if (cost > 0) current.costUsd += cost;
			const prevPrompt = (current as OutlineTurn & { _prompt?: number })._prompt ?? 0;
			const prevCacheRead = (current as OutlineTurn & { _cacheRead?: number })._cacheRead ?? 0;
			const nextPrompt = prevPrompt + prompt;
			const nextCacheRead = prevCacheRead + cacheRead;
			(current as OutlineTurn & { _prompt?: number; _cacheRead?: number })._prompt = nextPrompt;
			(current as OutlineTurn & { _prompt?: number; _cacheRead?: number })._cacheRead = nextCacheRead;
			if (nextPrompt > 0 && nextCacheRead > 0) {
				current.cacheHitPct = Math.round((100 * nextCacheRead) / nextPrompt);
			}
			continue;
		}

		if (role === "assistant") {
			const text = extractMessageText(msg.content);
			if (text) {
				current.assistantText = current.assistantText
					? `${current.assistantText}\n\n${text}`
					: text;
				extractImagePaths(text, cwd, current.images, checkExists);
			}
			if (Array.isArray(msg.content)) {
				for (const item of msg.content) {
					if (!item || typeof item !== "object") continue;
					const rec = item as Record<string, unknown>;
					if (rec.type !== "toolCall" || typeof rec.name !== "string") continue;
					const detail = summarizeToolArgs(rec.name, rec.arguments, cwd);
					current.tools.push({ name: rec.name, detail });
					if (typeof rec.id === "string" && rec.id.trim()) {
						callsById.set(rec.id, {
							tool: rec.name,
							target: detail,
							argsText: formatToolArgsText(rec.arguments),
						});
					}
					if (FILE_MUTATING_TOOLS.has(rec.name) && rec.arguments && typeof rec.arguments === "object") {
						const args = rec.arguments as Record<string, unknown>;
						if (typeof args.path === "string") {
							const formatted = formatTouchedPath(args.path, cwd);
							if (formatted && !current.touchedFiles.includes(formatted)) {
								current.touchedFiles.push(formatted);
							}
						}
					}
				}
			}
			if (msg.usage && typeof msg.usage === "object") {
				const u = msg.usage as Record<string, unknown>;
				const inp = typeof u.input === "number" ? u.input : 0;
				const out = typeof u.output === "number" ? u.output : 0;
				const cr = typeof u.cacheRead === "number" ? u.cacheRead : 0;
				const cw = typeof u.cacheWrite === "number" ? u.cacheWrite : 0;
				const summed = inp + out + cr + cw;
				const total = typeof u.totalTokens === "number" && u.totalTokens > summed ? u.totalTokens : summed;
				if (total > 0) current.tokens += total;
				const prevPrompt = (current as OutlineTurn & { _prompt?: number })._prompt ?? 0;
				const prevCacheRead = (current as OutlineTurn & { _cacheRead?: number })._cacheRead ?? 0;
				const nextPrompt = prevPrompt + inp + cr + cw;
				const nextCacheRead = prevCacheRead + cr;
				(current as OutlineTurn & { _prompt?: number; _cacheRead?: number })._prompt = nextPrompt;
				(current as OutlineTurn & { _prompt?: number; _cacheRead?: number })._cacheRead = nextCacheRead;
				if (nextPrompt > 0 && nextCacheRead > 0) {
					current.cacheHitPct = Math.round((100 * nextCacheRead) / nextPrompt);
				}
				if (u.cost && typeof u.cost === "object") {
					const c = (u.cost as Record<string, unknown>).total;
					if (typeof c === "number" && Number.isFinite(c) && c > 0) {
						current.costUsd += c;
					}
				}
			}
			if (msg.stopReason === "error") {
				current.hasError = true;
				if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
					current.errorText = cleanText(msg.errorMessage);
				}
			}
		}
	}

	return turns;
}

export function summarizeTurnDeterministic(turn: OutlineTurn): TurnSummary {
	const topic = truncateText(
		turn.userPrompt.replace(/^(please\s+|can you\s+|could you\s+)/i, ""),
		MAX_TOPIC_LEN,
	) || `Turn ${turn.index}`;

	const bullets: string[] = [];
	const pushBullet = (raw: string) => {
		const cleaned = cleanText(
			raw
				.replace(/^#{1,6}\s+/, "")
				.replace(/^[-*•]\s+/, "")
				.replace(/^\d+[.)]\s+/, "")
				.replace(/\*\*([^*]+)\*\*/g, "$1")
				.replace(/`([^`]+)`/g, "$1"),
		);
		if (!cleaned || cleaned.length < 4) return;
		const truncated = truncateText(cleaned, MAX_BULLET_LEN);
		if (!bullets.some((b) => b.toLowerCase() === truncated.toLowerCase())) {
			bullets.push(truncated);
		}
	};

	if (turn.assistantText) {
		const lines = turn.assistantText.split(/\r?\n/);
		for (const line of lines) {
			if (bullets.length >= MAX_BULLETS) break;
			const trimmed = line.trim();
			if (/^#{1,3}\s+/.test(trimmed) || /^[-*•]\s+/.test(trimmed)) {
				pushBullet(trimmed);
			}
		}
		if (bullets.length === 0) {
			const sentences = turn.assistantText
				.replace(/\r?\n+/g, " ")
				.split(/(?<=[.!?])\s+/);
			for (const s of sentences) {
				if (bullets.length >= MAX_BULLETS) break;
				pushBullet(s);
			}
		}
	}

	if (bullets.length < MAX_BULLETS && turn.touchedFiles.length > 0) {
		pushBullet(`Edited: ${turn.touchedFiles.slice(0, 3).join(", ")}`);
	} else if (bullets.length === 0 && turn.tools.length > 0) {
		const names = [...new Set(turn.tools.map((t) => t.name))].slice(0, 4);
		pushBullet(`Tools: ${names.join(", ")} (${turn.tools.length} calls)`);
	}

	if (turn.hasError && turn.errorText && bullets.length < MAX_BULLETS) {
		pushBullet(`Error: ${turn.errorText}`);
	}

	return {
		userEntryId: turn.userEntryId,
		topic,
		bullets: bullets.slice(0, MAX_BULLETS),
		source: "deterministic",
		updatedAt: turn.timestamp ?? Date.now(),
	};
}

export function resolveOutlineTurns(
	turns: readonly OutlineTurn[],
	savedSummaries: Record<string, TurnSummary>,
): ResolvedOutlineTurn[] {
	return turns.map((turn) => ({
		turn,
		summary: savedSummaries[turn.userEntryId] ?? summarizeTurnDeterministic(turn),
	}));
}

export function flattenToolErrors(items: readonly ResolvedOutlineTurn[]): OutlineToolErrorEntry[] {
	const out: OutlineToolErrorEntry[] = [];
	for (const item of items) {
		for (const err of item.turn.toolErrors ?? []) {
			out.push({
				...err,
				turnIndex: item.turn.index,
				userEntryId: item.turn.userEntryId,
				topic: item.summary.topic,
			});
		}
	}
	return out;
}

export function countToolErrors(items: readonly ResolvedOutlineTurn[]): number {
	let total = 0;
	for (const item of items) {
		total += item.turn.toolErrors?.length ?? 0;
	}
	return total;
}

export function filterOutlineTurns(
	items: readonly ResolvedOutlineTurn[],
	query: string,
): ResolvedOutlineTurn[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...items];
	return items.filter(({ turn, summary }) => {
		if (summary.topic.toLowerCase().includes(q)) return true;
		if (summary.bullets.some((b) => b.toLowerCase().includes(q))) return true;
		if (turn.userPrompt.toLowerCase().includes(q)) return true;
		if (turn.assistantText.toLowerCase().includes(q)) return true;
		if (turn.tools.some((t) => t.name.toLowerCase().includes(q) || (t.detail ?? "").toLowerCase().includes(q))) {
			return true;
		}
		if (
			(turn.toolErrors ?? []).some(
				(e) =>
					e.tool.toLowerCase().includes(q) ||
					(e.target ?? "").toLowerCase().includes(q) ||
					e.snippet.toLowerCase().includes(q) ||
					e.output.toLowerCase().includes(q),
			)
		) {
			return true;
		}
		return false;
	});
}

export function selectOutlineModel(
	available: readonly Model<any>[],
	sessionModel: Model<any> | undefined,
	override: string | undefined,
): Model<any> | undefined {
	const raw = override?.trim();
	const lower = raw?.toLowerCase() ?? "";
	if (lower === "off" || lower === "none") return undefined;
	if (lower === "session") return sessionModel;

	if (raw && lower !== "auto" && lower !== "fast") {
		const exact = available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower);
		if (exact) return exact;
		const byId = available.find((m) => m.id.toLowerCase() === lower);
		if (byId) return byId;
	}

	for (const pattern of FAST_MODEL_PATTERNS) {
		const match = available.find((m) => m.id.toLowerCase().includes(pattern));
		if (match) return match;
	}
	return sessionModel ?? available[0];
}

export function resolveOutlineReasoning(
	model: Model<any>,
): ThinkingLevel | undefined {
	if (!model.reasoning) return undefined;
	return "minimal";
}

export function buildOutlinePrompt(turns: readonly OutlineTurn[]): Context {
	const lines: string[] = [
		"Summarize each conversation turn into a compact Markdown-outline TOC entry.",
		"Return ONLY a JSON array (no prose, no markdown fences if possible) with one object per turn:",
		'[{"id":"<exact turn id>","topic":"<= 48 char title","bullets":["2 to 4 concise bullets, <= 80 chars each"]}]',
		"",
	];

	for (const turn of turns) {
		lines.push(`### Turn ${turn.index} (id=${turn.userEntryId})`);
		lines.push(`User: ${truncateText(turn.userPrompt, 500)}`);
		if (turn.assistantText) {
			lines.push(`Assistant: ${truncateText(turn.assistantText, 900)}`);
		}
		if (turn.tools.length > 0) {
			const toolList = [...new Set(turn.tools.map((t) => (t.detail ? `${t.name}(${t.detail})` : t.name)))]
				.slice(0, 6)
				.join(", ");
			lines.push(`Tools: ${toolList}`);
		}
		if (turn.touchedFiles.length > 0) {
			lines.push(`Files: ${turn.touchedFiles.slice(0, 5).join(", ")}`);
		}
		if (turn.hasError && turn.errorText) {
			lines.push(`Error: ${truncateText(turn.errorText, 200)}`);
		}
		lines.push("");
	}

	const userMsg: Message = {
		role: "user",
		content: [{ type: "text", text: lines.join("\n") }],
		timestamp: Date.now(),
	};

	return {
		systemPrompt: "You compress conversation turns into ultra-scannable outline topics and bullet points.",
		messages: [userMsg],
	};
}

export function parseOutlineResponse(text: string): TurnSummary[] {
	const trimmed = text.trim();
	const unfenced = trimmed
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	const start = unfenced.indexOf("[");
	const end = unfenced.lastIndexOf("]");
	if (start < 0 || end <= start) return [];

	try {
		const parsed = JSON.parse(unfenced.slice(start, end + 1));
		if (!Array.isArray(parsed)) return [];
		const out: TurnSummary[] = [];
		const now = Date.now();
		for (const item of parsed) {
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const id = typeof rec.id === "string" ? rec.id.trim() : "";
			const topic = typeof rec.topic === "string" ? truncateText(rec.topic, MAX_TOPIC_LEN) : "";
			if (!id || !topic) continue;
			const rawBullets = Array.isArray(rec.bullets) ? rec.bullets : [];
			const bullets = rawBullets
				.filter((b): b is string => typeof b === "string" && b.trim().length > 0)
				.map((b) => truncateText(b, MAX_BULLET_LEN))
				.slice(0, MAX_BULLETS);
			out.push({
				userEntryId: id,
				topic,
				bullets,
				source: "llm",
				updatedAt: now,
			});
		}
		return out;
	} catch {
		return [];
	}
}
