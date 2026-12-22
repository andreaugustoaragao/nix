/**
 * Compact, borderless agy-style tool stream and terse final answers.
 *
 * Groups consecutive collapsed tool calls (including across consecutive
 * tool-only assistant turns) into single-line semantic bullets with `×N`
 * deduplication and middle-elision on long runs. `Ctrl+O` expands native tool
 * details; in fullscreen Pi clicking a bullet opens its detail frame.
 *
 * Managed by `my.agentHarness.piMinimalUi.enable`.
 */

import type { ExtensionAPI, ExtensionContext, Theme, ThemeColor, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { formatReadLineRange } from "@earendil-works/pi-coding-agent";
import {
	Text,
	getCapabilities,
	isKeyRelease,
	matchesKey,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { calloutBox, FrameViewport, sectionRule, toolFrame, trimBlankRows } from "./lib/tool-frame.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { homedir } from "node:os";
import { basename, dirname, relative, resolve, sep } from "node:path";

/** Tools that own dedicated interactive UIs and should never be folded. */
const EXCLUDED_TOOLS = new Set([
	"work_plan",
	"subagent",
	"elevate",
	"gpg_unlock",
	"race",
	"ask_user",
	"orchestrator_handoff",
]);

const EXPLORE_TOOLS = new Set([
	"read",
	"code_search",
	"code_summary",
	"grep",
	"find",
	"ls",
	"ast_grep",
	"lsp",
	"tool_search",
]);
const EDIT_TOOLS = new Set(["edit", "write", "ast_edit"]);
const COMMAND_TOOLS = new Set(["bash", "codemode"]);

const MAX_VISIBLE_GROUPS = 5;
const HEAD_GROUPS = 2;
const TAIL_GROUPS = 2;
const MAX_ITEMS_PER_BULLET = 4;
const ACTIVITY_WIDGET_KEY = "minimal-ui:activity";

const EMPTY: Component = { render: () => [], invalidate() {} };

export type ActionCategory = "explore" | "search" | "fetch" | "command" | "edit" | "tool";

export function isHandledTool(tool: string): boolean {
	return !EXCLUDED_TOOLS.has(tool);
}

export function classifyTool(tool: string): ActionCategory {
	if (EXPLORE_TOOLS.has(tool)) return "explore";
	if (tool === "web_search") return "search";
	if (tool === "web_fetch") return "fetch";
	if (COMMAND_TOOLS.has(tool)) return "command";
	if (EDIT_TOOLS.has(tool)) return "edit";
	return "tool";
}

function clean(text: string): string {
	return stripTerminalSequences(text).replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim();
}

function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function displayDirectory(path: string, cwd: string): string {
	path = path === "~" ? homedir() : path.startsWith("~/") ? homedir() + path.slice(1) : resolve(cwd, path);
	const local = relative(cwd, path);
	if (!local) return ".";
	if (local !== ".." && !local.startsWith(`..${sep}`)) return `${local}${sep}`;
	const home = homedir();
	return path === home ? "~" : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

function shortUrl(raw: string): string {
	const trimmed = clean(raw);
	if (!trimmed) return "";
	try {
		const url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
		const host = url.hostname.replace(/^www\./, "");
		const path = url.pathname && url.pathname !== "/" ? url.pathname : "";
		return clip(`${host}${path}`, 36);
	} catch {
		return clip(trimmed, 36);
	}
}

export function summarizeTarget(tool: string, rawArgs: unknown, cwd: string): string {
	const args = (rawArgs ?? {}) as Record<string, unknown>;
	const path = typeof args.path === "string" ? args.path : "";

	if (tool === "bash") {
		const firstLine = clean(String(args.command ?? "").split(/\r?\n/, 1)[0] ?? "");
		return clip(firstLine, 42);
	}
	if (tool === "codemode") {
		const code = String(args.code ?? "");
		const first = code
			.split(/\r?\n/)
			.map((l) => l.trim())
			.find((l) => l && !l.startsWith("//"));
		return first ? clip(clean(first), 40) : "script";
	}
	if (tool === "read" || tool === "edit" || tool === "write" || tool === "code_summary") {
		const range = tool === "read" ? formatReadLineRange(args.offset, args.limit) : "";
		return path ? `${basename(path)}${range}` : tool;
	}
	if (tool === "code_search" || tool === "grep" || tool === "find" || tool === "ast_grep") {
		const pattern = clean(String(args.pattern ?? ""));
		if (pattern) return clip(pattern, 34);
		const paths = Array.isArray(args.paths) ? args.paths.map(String) : path ? [path] : [];
		return paths.length ? clip(paths.map((p) => basename(p) || p).join(", "), 34) : tool;
	}
	if (tool === "ls") {
		return displayDirectory(path || ".", cwd);
	}
	if (tool === "web_search") {
		return clip(clean(String(args.query ?? "")), 40);
	}
	if (tool === "web_fetch") {
		return shortUrl(String(args.url ?? ""));
	}
	if (tool === "tool_search") {
		return clip(clean(String(args.query ?? "")), 34);
	}

	const firstArg = typeof args.action === "string"
		? args.action
		: typeof args.op === "string"
			? args.op
			: typeof args.query === "string"
				? args.query
				: path
					? basename(path)
					: "";
	return firstArg ? `${tool}:${clip(clean(firstArg), 26)}` : tool;
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	if (ms < 1000) return "<1s";
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const seconds = Math.floor(ms / 1000);
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

export function extractErrorSnippet(content: readonly { type: string; text?: string }[] | undefined): string {
	if (!content) return "";
	for (const item of content) {
		if (item.type !== "text" || !item.text) continue;
		const firstLine = item.text
			.split(/\r?\n/)
			.map(clean)
			.find((line) => line.length > 0);
		if (firstLine) return clip(firstLine, 48);
	}
	return "";
}

export type ActionItem = {
	id?: string;
	tool: string;
	category: ActionCategory;
	target: string;
	status: "queued" | "running" | "done" | "error";
	errorSnippet?: string;
	outcome?: string;
	durationMs?: number;
};

export type ActionGroup = {
	kind: "running" | "error" | "done";
	category: ActionCategory;
	items: ActionItem[];
};

const ROUTINE_CATEGORIES = new Set<ActionCategory>(["explore", "search", "fetch"]);

function extractEditDiffOutcome(details: unknown): string | undefined {
	if (!details || typeof details !== "object" || !("diff" in details)) return undefined;
	const diff = (details as { diff?: unknown }).diff;
	if (typeof diff !== "string" || !diff) return undefined;
	let added = 0;
	let removed = 0;
	for (const line of diff.split(/\r?\n/)) {
		if (/^\+\+\+\s/.test(line) || /^---\s/.test(line)) continue;
		if (/^\+\d*\|/.test(line) || line.startsWith("+")) added++;
		else if (/^-\d*\|/.test(line) || line.startsWith("-")) removed++;
	}
	if (added === 0 && removed === 0) return undefined;
	if (added > 0 && removed > 0) return `+${added} -${removed}`;
	return added > 0 ? `+${added}` : `-${removed}`;
}

function extractSuccessOutcome(tool: string, result: unknown, args?: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const details = (result as { details?: unknown }).details;
	if (tool === "edit") return extractEditDiffOutcome(details);
	if (tool === "write" && args && typeof args === "object" && typeof (args as { content?: unknown }).content === "string") {
		const lines = (args as { content: string }).content.split(/\r?\n/).length;
		return `${lines}L`;
	}
	if (tool === "code_search" && details && typeof details === "object" && typeof (details as { matchCount?: unknown }).matchCount === "number") {
		const count = (details as { matchCount: number }).matchCount;
		return `${count} ${count === 1 ? "hit" : "hits"}`;
	}
	return undefined;
}

function formatItemLabel(item: ActionItem): string {
	const base = item.target || item.tool;
	if (item.outcome) return `${base} (${item.outcome})`;
	if (item.category === "command" && item.durationMs !== undefined && item.durationMs >= 1000) {
		return `${base} (${formatDuration(item.durationMs)})`;
	}
	return base;
}

/**
 * Group a contiguous run of collapsed actions into semantic bullets:
 * - In-flight (`queued`/`running`) calls stay separate as live `Running` lines.
 * - Consecutive failed calls of the same category merge into a red `Failed` bullet.
 * - Consecutive completed calls of the same category merge into a single bullet.
 * - When `settled` is true and routine read-only steps (`explore`/`search`/`fetch`)
 *   are interleaved with `edit`/`command`/`error`, fold all routine steps into a
 *   single leading summary group so settled turns stay compact.
 */
export function buildActionGroups(
	items: readonly ActionItem[],
	options?: { settled?: boolean },
): ActionGroup[] {
	const groups: ActionGroup[] = [];
	const pushItem = (item: ActionItem) => {
		const kind: ActionGroup["kind"] =
			item.status === "running" || item.status === "queued"
				? "running"
				: item.status === "error"
					? "error"
					: "done";

		const prev = groups[groups.length - 1];
		if (prev && prev.kind === kind && kind !== "running" && prev.category === item.category) {
			prev.items.push(item);
		} else {
			groups.push({ kind, category: item.category, items: [item] });
		}
	};

	if (options?.settled) {
		const routineDone: ActionItem[] = [];
		const rest: ActionItem[] = [];
		for (const item of items) {
			if (item.status === "done" && ROUTINE_CATEGORIES.has(item.category)) {
				routineDone.push(item);
			} else {
				rest.push(item);
			}
		}
		if (routineDone.length > 0 && rest.length > 0) {
			const cats = new Set(routineDone.map((i) => i.category));
			if (cats.size === 1) {
				groups.push({ kind: "done", category: routineDone[0]!.category, items: routineDone });
			} else {
				groups.push({ kind: "done", category: "explore", items: routineDone });
			}
			for (const item of rest) pushItem(item);
			return groups;
		}
	}

	for (const item of items) pushItem(item);
	return groups;
}

function dedupeLabels(labels: readonly string[]): string[] {
	const counts = new Map<string, number>();
	const order: string[] = [];
	for (const raw of labels) {
		const label = raw.trim();
		if (!label) continue;
		const prev = counts.get(label) ?? 0;
		if (prev === 0) order.push(label);
		counts.set(label, prev + 1);
	}
	return order.map((label) => {
		const count = counts.get(label)!;
		return count > 1 ? `${label} ×${count}` : label;
	});
}

function formatDetailList(labels: readonly string[], separator: string): string {
	const deduped = dedupeLabels(labels);
	if (!deduped.length) return "";
	if (deduped.length <= MAX_ITEMS_PER_BULLET) return deduped.join(separator);
	const shown = deduped.slice(0, MAX_ITEMS_PER_BULLET).join(separator);
	return `${shown}${separator}+${deduped.length - MAX_ITEMS_PER_BULLET} more`;
}

function plural(n: number, singular: string, pluralWord: string): string {
	return `${n} ${n === 1 ? singular : pluralWord}`;
}

export function formatGroupPlain(group: ActionGroup): {
	dotTone: ThemeColor;
	verb: string;
	verbTone: ThemeColor;
	boldVerb: boolean;
	countTone: ThemeColor;
	countText: string;
	detailText: string;
	hintText: string;
} {
	const n = group.items.length;

	if (group.kind === "running") {
		const item = group.items[0]!;
		const target = item.target || item.tool;
		const label = item.status === "queued" ? "Queued" : "Running";
		return {
			dotTone: "warning",
			verb: label,
			verbTone: "warning",
			boldVerb: true,
			countTone: "toolOutput",
			countText: "",
			detailText: target ? `(${target})` : "",
			hintText: "",
		};
	}

	if (group.kind === "error") {
		const snippets = group.items.map((i) => i.errorSnippet || i.target || i.tool);
		const detail = formatDetailList(snippets, " · ");
		const noun =
			group.category === "search"
				? plural(n, "web search", "web searches")
				: group.category === "fetch"
					? plural(n, "fetch", "fetches")
					: group.category === "command"
						? plural(n, "command", "commands")
						: group.category === "edit"
							? plural(n, "edit", "edits")
							: group.category === "explore"
								? plural(n, "read", "reads")
								: plural(n, "tool", "tools");
		return {
			dotTone: "error",
			verb: "Failed",
			verbTone: "error",
			boldVerb: true,
			countTone: "error",
			countText: noun,
			detailText: detail ? `(${detail})` : "",
			hintText: "",
		};
	}

	const targets = group.items.map(formatItemLabel);
	switch (group.category) {
		case "explore": {
			const hasSearch = group.items.some((i) => i.category === "search");
			const hasFetch = group.items.some((i) => i.category === "fetch");
			if (hasSearch || hasFetch) {
				const parts: string[] = [];
				const exploreCount = group.items.filter((i) => i.category === "explore").length;
				const searchCount = group.items.filter((i) => i.category === "search").length;
				const fetchCount = group.items.filter((i) => i.category === "fetch").length;
				if (exploreCount) parts.push(plural(exploreCount, "file", "files"));
				if (searchCount) parts.push(plural(searchCount, "search", "searches"));
				if (fetchCount) parts.push(plural(fetchCount, "fetch", "fetches"));
				return {
					dotTone: "accent",
					verb: "Explored",
					verbTone: "toolTitle",
					boldVerb: false,
					countTone: "toolOutput",
					countText: parts.join(", "),
					detailText: "",
					hintText: "",
				};
			}
			const allFiles = group.items.every((i) => i.tool === "read" || i.tool === "code_summary");
			const noun = allFiles ? plural(n, "file", "files") : plural(n, "source", "sources");
			const detail = formatDetailList(targets, ", ");
			return {
				dotTone: "accent",
				verb: "Explored",
				verbTone: "toolTitle",
				boldVerb: false,
				countTone: "toolOutput",
				countText: noun,
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "search": {
			const detail = formatDetailList(targets, " · ");
			return {
				dotTone: "accent",
				verb: "Searched",
				verbTone: "toolTitle",
				boldVerb: false,
				countTone: "toolOutput",
				countText: plural(n, "query", "queries"),
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "fetch": {
			const detail = formatDetailList(targets, ", ");
			return {
				dotTone: "accent",
				verb: "Fetched",
				verbTone: "toolTitle",
				boldVerb: false,
				countTone: "toolOutput",
				countText: plural(n, "URL", "URLs"),
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "command": {
			const detail = formatDetailList(targets, " · ");
			return {
				dotTone: "accent",
				verb: "Ran",
				verbTone: "text",
				boldVerb: true,
				countTone: "toolOutput",
				countText: plural(n, "command", "commands"),
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "edit": {
			const detail = formatDetailList(targets, ", ");
			return {
				dotTone: "success",
				verb: "Edited",
				verbTone: "success",
				boldVerb: true,
				countTone: "toolOutput",
				countText: plural(n, "file", "files"),
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "tool": {
			const detail = formatDetailList(targets, " · ");
			return {
				dotTone: "dim",
				verb: "Called",
				verbTone: "muted",
				boldVerb: false,
				countTone: "dim",
				countText: plural(n, "tool", "tools"),
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
	}
}

export function formatElisionSummary(hiddenGroups: readonly ActionGroup[]): {
	total: number;
	failed: number;
	breakdown: string;
} {
	let total = 0;
	let failed = 0;
	const counts: Record<ActionCategory, number> = {
		explore: 0,
		search: 0,
		fetch: 0,
		command: 0,
		edit: 0,
		tool: 0,
	};
	for (const group of hiddenGroups) {
		for (const item of group.items) {
			total++;
			counts[item.category]++;
			if (item.status === "error") failed++;
		}
	}
	const parts: string[] = [];
	if (counts.explore) parts.push(plural(counts.explore, "read", "reads"));
	if (counts.search) parts.push(plural(counts.search, "search", "searches"));
	if (counts.fetch) parts.push(plural(counts.fetch, "fetch", "fetches"));
	if (counts.edit) parts.push(plural(counts.edit, "edit", "edits"));
	if (counts.command) parts.push(plural(counts.command, "command", "commands"));
	if (counts.tool) parts.push(plural(counts.tool, "tool", "tools"));
	return { total, failed, breakdown: parts.join(", ") };
}

export type RenderedLine = {
	text: string;
	group?: ActionGroup;
};

export function renderActionLines(
	groups: readonly ActionGroup[],
	width: number,
	padding: number,
	theme: Theme,
	options?: { settled?: boolean },
): RenderedLine[] {
	const indent = " ".repeat(Math.max(0, padding));
	const avail = Math.max(12, width - indent.length);

	const renderGroup = (group: ActionGroup): RenderedLine => {
		const spec = formatGroupPlain(group);
		const verbPart = spec.boldVerb ? theme.bold(theme.fg(spec.verbTone, spec.verb)) : theme.fg(spec.verbTone, spec.verb);
		const parts = [
			theme.fg(spec.dotTone, "▸"),
			verbPart,
		];
		if (spec.countText) parts.push(theme.fg(spec.countTone, spec.countText));
		if (spec.detailText) parts.push(theme.fg("muted", spec.detailText));
		if (spec.hintText) parts.push(theme.fg("dim", spec.hintText));
		return {
			text: indent + truncateToWidth(parts.join(" "), avail, "…"),
			group,
		};
	};

	const maxVisible = options?.settled ? 4 : MAX_VISIBLE_GROUPS;
	if (groups.length <= maxVisible) {
		return groups.map(renderGroup);
	}

	if (options?.settled) {
		// Keep errors and edits exempt from middle-elision.
		const headCount = 1;
		const tailCount = 2;
		const head = groups.slice(0, headCount);
		const middle = groups.slice(headCount, groups.length - tailCount);
		const tail = groups.slice(groups.length - tailCount);
		const pinned = middle.filter((g) => g.kind === "error" || g.category === "edit");
		const hidden = middle.filter((g) => g.kind !== "error" && g.category !== "edit");
		if (hidden.length === 0) {
			return groups.map(renderGroup);
		}
		const summary = formatElisionSummary(hidden);
		const failSuffix = summary.failed > 0 ? `: ${theme.fg("error", `${summary.failed} failed`)}` : "";
		const middleText = theme.fg(
			"muted",
			`… ${plural(summary.total, "more action", "more actions")} (${summary.breakdown}`,
		) + failSuffix + theme.fg("muted", ") …");
		return [
			...head.map(renderGroup),
			{ text: indent + truncateToWidth(middleText, avail, "…") },
			...pinned.map(renderGroup),
			...tail.map(renderGroup),
		];
	}

	const head = groups.slice(0, HEAD_GROUPS);
	const hidden = groups.slice(HEAD_GROUPS, groups.length - TAIL_GROUPS);
	const tail = groups.slice(groups.length - TAIL_GROUPS);
	const summary = formatElisionSummary(hidden);

	const failSuffix = summary.failed > 0 ? `: ${theme.fg("error", `${summary.failed} failed`)}` : "";
	const middleText = theme.fg(
		"muted",
		`… ${plural(summary.total, "more action", "more actions")} (${summary.breakdown}`,
	) + failSuffix + theme.fg("muted", ") …");

	return [
		...head.map(renderGroup),
		{ text: indent + truncateToWidth(middleText, avail, "…") },
		...tail.map(renderGroup),
	];
}

type Row = {
	item: ActionItem;
	globalExpanded: boolean;
	opened: boolean;
	unfolded: boolean;
	image: boolean;
	hasResult: boolean;
	invalidate: () => void;
	buildDetailFrame?: (indentOffset: number) => Component;
};

export type ToolCallRecord = {
	id: string;
	tool: string;
	category: ActionCategory;
	target: string;
	status: ActionItem["status"];
	durationMs?: number;
	outcome?: string;
	errorSnippet?: string;
	argsText: string;
	resultText: string;
	timestamp: number;
};

const MAX_TOOL_HISTORY = 200;
const MAX_INSPECTOR_TEXT = 12_000;

function formatArgsText(rawArgs: unknown): string {
	if (rawArgs === undefined || rawArgs === null) return "";
	if (typeof rawArgs === "string") return stripTerminalSequences(rawArgs).slice(0, MAX_INSPECTOR_TEXT);
	try {
		return stripTerminalSequences(JSON.stringify(rawArgs, null, 2)).slice(0, MAX_INSPECTOR_TEXT);
	} catch {
		return stripTerminalSequences(String(rawArgs)).slice(0, MAX_INSPECTOR_TEXT);
	}
}

function formatResultText(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const content = (result as { content?: readonly { type?: string; text?: string; mimeType?: string }[] }).content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
			parts.push(stripTerminalSequences(block.text));
		} else if (block?.type === "image") {
			parts.push(`[image: ${block.mimeType ?? "image"}]`);
		}
	}
	return parts.join("\n").slice(0, MAX_INSPECTOR_TEXT);
}

export class ToolInspectorComponent implements Component, Focusable {
	focused = false;
	private query = "";
	private errorsOnly = false;
	private selectedIndex = 0;
	private detailMode = false;
	private scrollOffset = 0;
	private lastMaxScroll = 0;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly getRecords: () => readonly ToolCallRecord[];
	private readonly onClose: () => void;

	constructor(
		tui: TUI,
		theme: Theme,
		getRecords: () => readonly ToolCallRecord[],
		onClose: () => void,
		options?: string | { initialQuery?: string; errorsOnly?: boolean; initialDetailId?: string },
	) {
		this.tui = tui;
		this.theme = theme;
		this.getRecords = getRecords;
		this.onClose = onClose;
		if (typeof options === "string") {
			this.query = options.trim();
		} else if (options) {
			this.query = (options.initialQuery ?? "").trim();
			this.errorsOnly = !!options.errorsOnly;
			if (options.initialDetailId) {
				const list = this.filteredRecords();
				const idx = list.findIndex((r) => r.id === options.initialDetailId);
				if (idx >= 0) {
					this.selectedIndex = idx;
					this.detailMode = true;
				}
			}
		}
	}

	private filteredRecords(): ToolCallRecord[] {
		const all = this.getRecords();
		const q = this.query.trim().toLowerCase();
		return [...all]
			.reverse()
			.filter((r) => {
				if (this.errorsOnly && r.status !== "error") return false;
				if (!q) return true;
				return (
					r.tool.toLowerCase().includes(q) ||
					r.target.toLowerCase().includes(q) ||
					(r.outcome?.toLowerCase().includes(q) ?? false) ||
					(r.errorSnippet?.toLowerCase().includes(q) ?? false) ||
					r.resultText.toLowerCase().includes(q)
				);
			});
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		const filtered = this.filteredRecords();

		if (this.detailMode) {
			if (matchesKey(data, "escape") || matchesKey(data, "tab") || data === "b" || data === "B") {
				this.detailMode = false;
				this.scrollOffset = 0;
				this.tui.requestRender();
				return;
			}
			if (data === "q" || data === "Q") {
				this.onClose();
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
			if (matchesKey(data, "pageDown") || data === "d" || data === " ") {
				this.scrollOffset = Math.min(this.lastMaxScroll, this.scrollOffset + 8);
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "pageUp") || data === "u") {
				this.scrollOffset = Math.max(0, this.scrollOffset - 8);
				this.tui.requestRender();
				return;
			}
			return;
		}

		if (matchesKey(data, "ctrl+e")) {
			this.errorsOnly = !this.errorsOnly;
			this.selectedIndex = 0;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "escape")) {
			if (this.query.length > 0) {
				this.query = "";
				this.selectedIndex = 0;
				this.tui.requestRender();
			} else if (this.errorsOnly) {
				this.errorsOnly = false;
				this.selectedIndex = 0;
				this.tui.requestRender();
			} else {
				this.onClose();
			}
			return;
		}
		if (data === "q" || data === "Q") {
			this.onClose();
			return;
		}
		if (matchesKey(data, "return") || matchesKey(data, "tab")) {
			if (filtered.length > 0) {
				this.detailMode = true;
				this.scrollOffset = 0;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			if (filtered.length > 0) {
				this.selectedIndex = Math.min(filtered.length - 1, this.selectedIndex + 1);
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			if (filtered.length > 0) {
				this.selectedIndex = Math.max(0, this.selectedIndex - 1);
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "backspace")) {
			if (this.query.length > 0) {
				this.query = this.query.slice(0, -1);
				this.selectedIndex = 0;
				this.tui.requestRender();
			}
			return;
		}
		if (data.length === 1 && data >= " " && data <= "~") {
			this.query += data;
			this.selectedIndex = 0;
			this.tui.requestRender();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.theme;
		const panelW = Math.max(48, width);
		const innerW = panelW - 4;
		const border = (s: string) => theme.fg("accent", s);
		const padRow = (content: string) => {
			const trimmed = truncateToWidth(content, innerW, "…");
			const pad = Math.max(0, innerW - visibleWidth(trimmed));
			return `${border("│")} ${trimmed}${" ".repeat(pad)} ${border("│")}`;
		};
		const rule = (left: string, right: string, title?: string) => {
			const span = innerW + 2;
			if (!title) return border(`${left}${"─".repeat(span)}${right}`);
			const cleanTitle = truncateToWidth(title, Math.max(1, span - 4), "…");
			const tail = Math.max(0, span - visibleWidth(cleanTitle) - 3);
			return `${border(`${left}─ `)}${cleanTitle}${border(` ${"─".repeat(tail)}${right}`)}`;
		};

		const filtered = this.filteredRecords();
		if (this.selectedIndex >= filtered.length) {
			this.selectedIndex = Math.max(0, filtered.length - 1);
		}
		const selected = filtered[this.selectedIndex];

		if (this.detailMode && selected) {
			const body: string[] = [];
			const statusTone: ThemeColor =
				selected.status === "error" ? "error" : selected.status === "running" ? "warning" : "success";
			const dur = formatDuration(selected.durationMs);
			body.push(
				`${theme.bold(theme.fg("toolTitle", selected.tool))} ${theme.fg(statusTone, `· ${selected.status}`)}${dur ? theme.fg("dim", ` · ${dur}`) : ""}`,
			);
			if (selected.target) body.push(theme.fg("muted", selected.target));
			body.push("");
			body.push(theme.bold(theme.fg("toolTitle", "Arguments")));
			const argsLines = (selected.argsText || "(none)").split("\n");
			for (const l of argsLines.slice(0, 60)) body.push(`  ${theme.fg("toolOutput", l)}`);
			if (argsLines.length > 60) body.push(theme.fg("dim", `  … (${argsLines.length - 60} more lines)`));

			body.push("");
			body.push(theme.bold(theme.fg(selected.status === "error" ? "error" : "toolTitle", "Output")));
			const outLines = (selected.resultText || selected.errorSnippet || "(empty)").split("\n");
			for (const l of outLines.slice(0, 120)) body.push(`  ${theme.fg(selected.status === "error" ? "error" : "toolOutput", l)}`);
			if (outLines.length > 120) body.push(theme.fg("dim", `  … (${outLines.length - 120} more lines)`));

			const maxBodyRows = 18;
			this.lastMaxScroll = Math.max(0, body.length - maxBodyRows);
			this.scrollOffset = Math.min(this.scrollOffset, this.lastMaxScroll);
			const visible = body.slice(this.scrollOffset, this.scrollOffset + maxBodyRows);
			const footer = `Esc/Tab back · ↑/↓ j/k PgUp/PgDn scroll · q close`;
			return [
				rule("╭", "╮", theme.bold(theme.fg("accent", "Tool Inspector · Detail"))),
				...visible.map(padRow),
				rule("╰", "╯", theme.fg("dim", footer)),
			];
		}

		const body: string[] = [];
		const filterDisplay = this.query ? theme.fg("text", this.query) : theme.fg("dim", "type to filter…");
		const scopeBadge = this.errorsOnly ? ` ${theme.fg("error", "[errors only]")}` : "";
		body.push(`${theme.fg("muted", "Filter:")} ${filterDisplay}${scopeBadge}  ${theme.fg("dim", `(${filtered.length} calls)`)}`);
		body.push("");

		const maxListRows = 14;
		if (filtered.length === 0) {
			body.push(theme.fg("muted", this.errorsOnly ? "No failed tool calls recorded in this session." : "No matching tool calls recorded in this session."));
		} else {
			const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxListRows / 2), filtered.length - maxListRows));
			const slice = filtered.slice(start, start + maxListRows);
			for (let i = 0; i < slice.length; i++) {
				const rec = slice[i]!;
				const isSel = start + i === this.selectedIndex;
				const marker = isSel ? theme.fg("accent", "▸ ") : "  ";
				const dot =
					rec.status === "error"
						? theme.fg("error", "✗")
						: rec.status === "running"
							? theme.fg("warning", "◐")
							: theme.fg("dim", "·");
				const dur = formatDuration(rec.durationMs);
				const meta = rec.errorSnippet || rec.outcome || "";
				const line = `${marker}${dot} ${isSel ? theme.bold(rec.tool) : rec.tool} ${theme.fg("muted", rec.target)}${meta ? theme.fg("dim", ` · ${meta}`) : ""}${dur ? theme.fg("dim", ` (${dur})`) : ""}`;
				body.push(line);
			}
		}

		const footer = `↑/↓ j/k select · Enter/Tab inspect · Ctrl+E errors · Esc clear/close · q close`;
		const title = this.errorsOnly
			? theme.bold(theme.fg("error", "Tool Inspector · Errors"))
			: theme.bold(theme.fg("accent", "Tool Inspector"));
		return [
			rule("╭", "╮", title),
			...body.map(padRow),
			rule("╰", "╯", theme.fg("dim", footer)),
		];
	}
}

// Pi supplies one native component per tool. The first collapsed component in
// a contiguous run draws the bullet stream; subsequent collapsed components in
// the run render zero lines. Expanded and inline-image rows stay in place.
type Slot = { previous?: Slot; next?: Slot; row?: Row };

function canGroup(row: Row | undefined): row is Row {
	return !!row && !row.globalExpanded && !row.image;
}

function findGroupHead(slot: Slot | undefined): Slot | undefined {
	let head = slot;
	while (head?.previous && canGroup(head.previous.row)) {
		head = head.previous;
	}
	return head;
}

type NativeContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type RenderState = {
	row?: Row;
	nativeState?: Record<string, unknown>;
	call?: Component;
	result?: Component;
	buildResult?: () => Component;
	detailView?: FrameViewport;
};

export default function (pi: ExtensionAPI) {
	const slots = new Map<string, Slot>();
	let lastSlot: Slot | undefined;
	let interactive = false;

	// Live pinned `aboveEditor` activity dock while the agent is streaming so
	// tall thinking blocks never scroll tool progress off-screen. Inline
	// collapsed bullets for the active run stay suppressed until `agent_end`
	// so tasks appear only at the bottom during a run (never duplicated in the
	// thinking stream) and settle once into the transcript when the run ends.
	const liveItems = new Map<string, ActionItem>();
	const liveOrder: string[] = [];
	const liveStartTimes = new Map<string, number>();
	const liveArgs = new Map<string, unknown>();
	const toolHistory: ToolCallRecord[] = [];
	const toolHistoryById = new Map<string, ToolCallRecord>();
	const activeRunIds = new Set<string>();
	let streamingRun = false;
	let widgetMounted = false;
	let widgetTui: TUI | undefined;

	function recordToolStart(id: string, tool: string, args: unknown, cwd: string) {
		const rec: ToolCallRecord = {
			id,
			tool,
			category: classifyTool(tool),
			target: summarizeTarget(tool, args, cwd),
			status: "running",
			argsText: formatArgsText(args),
			resultText: "",
			timestamp: Date.now(),
		};
		const existing = toolHistoryById.get(id);
		if (existing) {
			Object.assign(existing, rec);
			return;
		}
		toolHistoryById.set(id, rec);
		toolHistory.push(rec);
		if (toolHistory.length > MAX_TOOL_HISTORY) {
			const removed = toolHistory.shift();
			if (removed) toolHistoryById.delete(removed.id);
		}
	}

	function recordToolEnd(id: string, isError: boolean, durationMs: number | undefined, result: unknown, outcome?: string, errorSnippet?: string) {
		const rec = toolHistoryById.get(id);
		if (!rec) return;
		rec.status = isError ? "error" : "done";
		rec.durationMs = durationMs;
		rec.outcome = outcome;
		rec.errorSnippet = errorSnippet;
		rec.resultText = formatResultText(result);
	}

	async function openToolInspector(
		ctx: ExtensionContext,
		options?: string | { initialQuery?: string; errorsOnly?: boolean; initialDetailId?: string },
	) {
		if (!interactive || !ctx.hasUI) return;
		await ctx.ui.custom<void>(
			(tui, theme, _kb, done) =>
				new ToolInspectorComponent(tui, theme, () => toolHistory, () => done(undefined), options),
			{
				overlay: true,
				overlayOptions: {
					anchor: "center",
					width: "86%",
					minWidth: 54,
					maxHeight: "82%",
				},
			},
		);
	}

	pi.registerShortcut("alt+t", {
		description: "Open Tool Call Inspector",
		handler: async (ctx) => {
			await openToolInspector(ctx);
		},
	});

	pi.registerCommand("tools", {
		description: "Open Tool Call Inspector (/tools [filter|errors])",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			if (trimmed.toLowerCase() === "errors") {
				await openToolInspector(ctx, { errorsOnly: true });
				return;
			}
			await openToolInspector(ctx, trimmed);
		},
	});

	pi.registerCommand("errors", {
		description: "Open Tool Call Inspector filtered to failed tool calls",
		handler: async (args, ctx) => {
			await openToolInspector(ctx, { errorsOnly: true, initialQuery: args.trim() });
		},
	});

	function resetSlots() {
		slots.clear();
		lastSlot = undefined;
	}

	function invalidateActiveRunHeads() {
		if (activeRunIds.size === 0) return;
		const heads = new Set<Slot>();
		for (const id of activeRunIds) {
			const head = findGroupHead(slots.get(id));
			if (head) heads.add(head);
		}
		activeRunIds.clear();
		for (const head of heads) {
			head.row?.invalidate();
		}
	}

	function clearLiveActivity(ctx?: ExtensionContext) {
		streamingRun = false;
		liveItems.clear();
		liveOrder.length = 0;
		liveStartTimes.clear();
		liveArgs.clear();
		const tui = widgetTui;
		if (widgetMounted && ctx?.hasUI) {
			ctx.ui.setWidget(ACTIVITY_WIDGET_KEY, undefined);
		}
		widgetMounted = false;
		widgetTui = undefined;
		invalidateActiveRunHeads();
		tui?.requestRender();
	}

	function syncLiveActivity(ctx: ExtensionContext) {
		if (!interactive || !ctx.hasUI || liveOrder.length === 0) return;
		if (!widgetMounted) {
			widgetMounted = true;
			ctx.ui.setWidget(
				ACTIVITY_WIDGET_KEY,
				(tui, theme) => {
					widgetTui = tui;
					let renderedLines: RenderedLine[] = [];
					return {
						invalidate() {},
						render(width: number): string[] {
							if (liveOrder.length === 0) {
								renderedLines = [];
								return [];
							}
							const completed: ActionItem[] = [];
							for (const id of liveOrder) {
								const item = liveItems.get(id);
								if (item && (item.status === "done" || item.status === "error")) {
									completed.push(item);
								}
							}
							if (completed.length === 0) {
								renderedLines = [];
								return [];
							}
							const groups = buildActionGroups(completed, { settled: true });
							const allLines = renderActionLines(groups, width, 1, theme, { settled: true });
							renderedLines = allLines.slice(-2);
							return renderedLines.map((l) => l.text);
						},
						handleMouse(event: TuiMouseEvent) {
							if (event.type !== "click" || event.button !== "left") return;
							const target = renderedLines[event.y];
							if (!target) return;
							const group = target.group;
							if (!group) {
								void openToolInspector(ctx, { errorsOnly: true });
								return { handled: true };
							}
							if (group.items.length === 1 && group.items[0]?.id) {
								void openToolInspector(ctx, { initialDetailId: group.items[0].id });
								return { handled: true };
							}
							if (group.kind === "error") {
								void openToolInspector(ctx, { errorsOnly: true });
								return { handled: true };
							}
							void openToolInspector(ctx);
							return { handled: true };
						},
					};
				},
				{ placement: "aboveEditor" },
			);
			return;
		}
		widgetTui?.requestRender();
	}

	function trackAssistant(message: AssistantMessage) {
		let cursor = lastSlot;
		let brokeByText = false;
		for (const entry of message.content) {
			if (entry.type === "text" && entry.text.trim().length > 0) {
				cursor = undefined;
				brokeByText = true;
				continue;
			}
			if (entry.type !== "toolCall") continue;
			if (!entry.id || !isHandledTool(entry.name)) {
				cursor = undefined;
				continue;
			}
			let slot = slots.get(entry.id);
			if (!slot) {
				slot = { previous: cursor };
				if (cursor) cursor.next = slot;
				slots.set(entry.id, slot);
			}
			cursor = slot;
		}
		lastSlot = brokeByText && cursor === undefined ? undefined : cursor;
	}

	function rebuildFromBranch(entries: readonly unknown[]) {
		resetSlots();
		for (const raw of entries) {
			const entry = raw as { type?: string; display?: boolean; message?: { role?: string } };
			if (entry.type === "custom_message") {
				if (entry.display !== false) lastSlot = undefined;
				continue;
			}
			if (entry.type !== "message" || !entry.message) continue;
			if (entry.message.role === "assistant") {
				trackAssistant(entry.message as AssistantMessage);
			} else if (entry.message.role === "user") {
				lastSlot = undefined;
			}
		}
	}

	pi.on("session_start", (_event, ctx) => {
		interactive = ctx.mode === "tui";
		clearLiveActivity(ctx);
		if (!interactive) {
			resetSlots();
			return;
		}
		rebuildFromBranch(ctx.sessionManager.getBranch());
	});

	pi.on("session_tree", (_event, ctx) => {
		clearLiveActivity(ctx);
		if (!interactive) return;
		rebuildFromBranch(ctx.sessionManager.getBranch());
	});

	pi.on("session_shutdown", (_event, ctx) => {
		clearLiveActivity(ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		clearLiveActivity(ctx);
		streamingRun = true;
	});

	pi.on("agent_end", (_event, ctx) => {
		clearLiveActivity(ctx);
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (!interactive || !isHandledTool(event.toolName)) return;
		if (streamingRun) activeRunIds.add(event.toolCallId);
		const item: ActionItem = {
			id: event.toolCallId,
			tool: event.toolName,
			category: classifyTool(event.toolName),
			target: summarizeTarget(event.toolName, event.args, ctx.cwd),
			status: "running",
		};
		if (!liveItems.has(event.toolCallId)) liveOrder.push(event.toolCallId);
		liveItems.set(event.toolCallId, item);
		liveStartTimes.set(event.toolCallId, Date.now());
		liveArgs.set(event.toolCallId, event.args);
		recordToolStart(event.toolCallId, event.toolName, event.args, ctx.cwd);
		syncLiveActivity(ctx);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!interactive) return;
		const item = liveItems.get(event.toolCallId);
		if (!item) return;
		const startedAt = liveStartTimes.get(event.toolCallId);
		if (startedAt !== undefined) item.durationMs = Date.now() - startedAt;
		item.status = event.isError ? "error" : "done";
		if (event.isError && event.result && typeof event.result === "object" && "content" in event.result) {
			const content = (event.result as { content?: readonly { type: string; text?: string }[] }).content;
			item.errorSnippet = extractErrorSnippet(content);
		} else if (!event.isError) {
			item.outcome = extractSuccessOutcome(event.toolName, event.result, liveArgs.get(event.toolCallId));
		}
		recordToolEnd(event.toolCallId, event.isError, item.durationMs, event.result, item.outcome, item.errorSnippet);
		syncLiveActivity(ctx);
	});

	pi.on("message_update", ({ message, assistantMessageEvent }) => {
		if (!interactive || message.role !== "assistant") return;
		if (
			assistantMessageEvent.type === "toolcall_start" ||
			assistantMessageEvent.type === "toolcall_end" ||
			assistantMessageEvent.type === "text_end"
		) {
			trackAssistant(message);
		}
	});

	pi.on("message_end", ({ message }) => {
		if (!interactive) return;
		if (message.role === "user" || (message.role === "custom" && (message as { display?: boolean }).display !== false)) {
			lastSlot = undefined;
		} else if (message.role === "assistant") {
			trackAssistant(message);
		}
	});

	pi.registerToolRenderer((tool, next) => {
		const builtin = next();
		if (!interactive || !isHandledTool(tool)) return builtin;
		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const state = context.state as RenderState;
				// HTML exports render a fresh call as already started, then render
				// its result separately. Keep native renderers for that surface.
				if (!state.row && context.executionStarted && context.argsComplete && builtin?.renderCall) {
					return builtin.renderCall(args, theme, context);
				}

				const status: ActionItem["status"] = context.isPartial
					? context.executionStarted
						? "running"
						: "queued"
					: context.isError
						? "error"
						: "done";

				const row = (state.row ??= {
					item: {
						tool,
						category: classifyTool(tool),
						target: "",
						status,
					},
					globalExpanded: false,
					opened: false,
					unfolded: false,
					image: false,
					hasResult: false,
					invalidate: context.invalidate,
				});
				row.invalidate = context.invalidate;
				if (context.expanded) {
					row.opened = false;
					row.unfolded = false;
				}
				row.globalExpanded = context.expanded;
				row.item.target = summarizeTarget(tool, args, context.cwd);
				row.item.status = status;
				if (context.durationMs !== undefined) row.item.durationMs = context.durationMs;
				row.hasResult = !context.isPartial;

				const refreshGroupHead = () => {
					const head = findGroupHead(slots.get(context.toolCallId));
					if (head?.row && head.row !== row) head.row.invalidate();
					row.invalidate();
				};

				row.buildDetailFrame = (indentOffset: number) => {
					const native: NativeContext = {
						...context,
						outputPad: 0,
						expanded: true,
						state: (state.nativeState ??= {}),
						lastComponent: state.call,
					};
					state.call =
						builtin?.renderCall?.(args, theme, native) ??
						new Text(row.item.target || tool, 0, 0);
					const view = (state.detailView ??= new FrameViewport());
					const duration = formatDuration(context.durationMs);
					const footerMeta = [duration, row.opened ? "click top bar to collapse" : ""].filter(Boolean).join(" · ");
					return toolFrame({
						events: pi.events,
						theme,
						viewport: view,
						redraw: refreshGroupHead,
						padding: context.outputPad + indentOffset,
						rows: 12,
						title: theme.fg("toolTitle", tool) + theme.fg(context.isError ? "error" : "muted", ` · ${status}`),
						footer: footerMeta || undefined,
						tone: context.isError ? "error" : "borderMuted",
						body: (w) => {
							const call = trimBlankRows(state.call!.render(w));
							const resultComp = (state.result ??= state.buildResult?.());
							const result = trimBlankRows(resultComp?.render(w) ?? []);
							if (context.isError && result.length) {
								const errBlock = calloutBox(theme, { title: "Error", tone: "error", lines: result, width: w });
								return call.length ? [...call, sectionRule("Output", w, theme, "error"), ...errBlock] : errBlock;
							}
							return call.length && result.length
								? [...call, sectionRule("Output", w, theme), ...result]
								: call.length
									? call
									: result;
						},
						onTitleClick: row.opened
							? () => {
									row.opened = false;
									refreshGroupHead();
								}
							: undefined,
					});
				};

				const slot = slots.get(context.toolCallId);
				if (streamingRun) activeRunIds.add(context.toolCallId);
				if (slot) {
					slot.row = row;
					const head = findGroupHead(slot);
					if (head && head !== slot) head.row?.invalidate();
				}

				if (row.globalExpanded) {
					return row.buildDetailFrame(0);
				}

				state.detailView?.hide();
				type InteractiveLine = {
					text: string;
					onClick?: () => void;
					frame?: { component: Component; startY: number };
				};
				let interactiveLines: InteractiveLine[] = [];

				return {
					invalidate() {},
					render(width: number): string[] {
						if (!row.image && activeRunIds.has(context.toolCallId)) {
							interactiveLines = [];
							return [];
						}
						const current = slots.get(context.toolCallId);
						if (!row.image && canGroup(current?.previous?.row)) {
							interactiveLines = [];
							return [];
						}
						const groupRows: Row[] = [row];
						if (!row.image) {
							for (let cursor = current?.next; cursor && canGroup(cursor.row); cursor = cursor.next) {
								groupRows.push(cursor.row);
							}
						}
						const settled = !activeRunIds.has(context.toolCallId);
						const groups = buildActionGroups(groupRows.map((r) => r.item), { settled });
						const rowByItem = new Map<ActionItem, Row>();
						for (const gr of groupRows) rowByItem.set(gr.item, gr);

						const indent = " ".repeat(Math.max(0, context.outputPad));
						const avail = Math.max(12, width - context.outputPad);
						const out: InteractiveLine[] = [];

						const appendFrame = (targetRow: Row, indentOffset: number) => {
							const frameComp = targetRow.buildDetailFrame?.(indentOffset);
							if (!frameComp) return;
							const startY = out.length;
							for (const fl of frameComp.render(width)) {
								out.push({ text: fl, frame: { component: frameComp, startY } });
							}
						};

						const pushCollapsedGroup = (g: ActionGroup) => {
							const onlyRow = g.items.length === 1 ? rowByItem.get(g.items[0]!) : undefined;
							if (onlyRow?.opened) {
								const spec = formatGroupPlain(g);
								const verbPart = spec.boldVerb ? theme.bold(theme.fg(spec.verbTone, spec.verb)) : theme.fg(spec.verbTone, spec.verb);
								const parts = [theme.fg(spec.dotTone, "▾"), verbPart];
								if (spec.countText) parts.push(theme.fg(spec.countTone, spec.countText));
								if (spec.detailText) parts.push(theme.fg("muted", spec.detailText));
								out.push({
									text: indent + truncateToWidth(parts.join(" "), avail, "…"),
									onClick: () => {
										onlyRow.opened = false;
										refreshGroupHead();
									},
								});
								appendFrame(onlyRow, 2);
								return;
							}
							const line = renderActionLines([g], width, context.outputPad, theme, { settled })[0];
							if (!line) return;
							out.push({
								text: line.text,
								onClick: () => {
									if (onlyRow) {
										if (onlyRow.hasResult) {
											onlyRow.opened = true;
											refreshGroupHead();
										}
										return;
									}
									const headRow = rowByItem.get(g.items[0]!);
									if (headRow) {
										headRow.unfolded = true;
										refreshGroupHead();
									}
								},
							});
						};

						const pushUnfoldedGroup = (g: ActionGroup, headRow: Row) => {
							const formatted = formatGroupPlain(g);
							const header = `${theme.fg(formatted.dotTone, "▾")} ${formatted.boldVerb ? theme.bold(theme.fg(formatted.verbTone, formatted.verb)) : theme.fg(formatted.verbTone, formatted.verb)}${formatted.countText ? ` ${theme.fg(formatted.countTone, formatted.countText)}` : ""}`;
							out.push({
								text: indent + truncateToWidth(header, avail, "…"),
								onClick: () => {
									headRow.unfolded = false;
									for (const item of g.items) {
										const cr = rowByItem.get(item);
										if (cr) cr.opened = false;
									}
									refreshGroupHead();
								},
							});
							for (const item of g.items) {
								const childRow = rowByItem.get(item);
								const isOpen = !!childRow?.opened;
								const dur = formatDuration(item.durationMs);
								const meta = item.errorSnippet || item.outcome || "";
								const glyph = theme.fg("accent", isOpen ? "  ▾ " : "  ▸ ");
								const label = `${glyph}${theme.fg("toolTitle", item.tool)}${item.target ? ` ${theme.fg("muted", item.target)}` : ""}${meta ? theme.fg("dim", ` · ${meta}`) : ""}${dur ? theme.fg("dim", ` (${dur})`) : ""}`;
								out.push({
									text: indent + truncateToWidth(label, avail, "…"),
									onClick: childRow?.hasResult
										? () => {
												childRow.opened = !childRow.opened;
												refreshGroupHead();
											}
										: undefined,
								});
								if (isOpen && childRow) {
									appendFrame(childRow, 4);
								}
							}
						};

						const renderGroup = (g: ActionGroup) => {
							const headRow = g.items.length > 1 ? rowByItem.get(g.items[0]!) : undefined;
							if (headRow?.unfolded) {
								pushUnfoldedGroup(g, headRow);
							} else {
								pushCollapsedGroup(g);
							}
						};

						if (groups.length <= MAX_VISIBLE_GROUPS) {
							for (const g of groups) renderGroup(g);
						} else {
							const head = groups.slice(0, HEAD_GROUPS);
							const middle = groups.slice(HEAD_GROUPS, groups.length - TAIL_GROUPS);
							const tail = groups.slice(groups.length - TAIL_GROUPS);
							for (const g of head) renderGroup(g);
							const middleLines = renderActionLines(middle, width, context.outputPad, theme, { settled });
							if (middleLines.length > 0) {
								const total = middle.reduce((sum, g) => sum + g.items.length, 0);
								const failed = middle.filter((g) => g.kind === "error").reduce((sum, g) => sum + g.items.length, 0);
								const failSuffix = failed > 0 ? `: ${theme.fg("error", `${failed} failed`)}` : "";
								const middleText = theme.fg("muted", `… ${plural(total, "more action", "more actions")}`) + failSuffix + theme.fg("muted", " …");
								out.push({ text: indent + truncateToWidth(middleText, avail, "…") });
							}
							for (const g of tail) renderGroup(g);
						}

						interactiveLines = out;
						return out.map((l) => l.text);
					},
					handleMouse(event: TuiMouseEvent) {
						const target = interactiveLines[event.y];
						if (!target) return;
						if (target.frame) {
							return target.frame.component.handleMouse?.({ ...event, y: event.y - target.frame.startY });
						}
						if (event.type !== "click" || event.button !== "left") return;
						if (!target.onClick) return;
						target.onClick();
						return { handled: true };
					},
				};
			},
			renderResult(result, options, theme, context) {
				const state = context.state as RenderState;
				const row = state.row;
				if (!row && builtin?.renderResult) return builtin.renderResult(result, options, theme, context);
				if (row) {
					row.image =
						context.showImages &&
						!!getCapabilities().images &&
						result.content.some((item) => item.type === "image");
					if (context.isError) {
						row.item.errorSnippet = extractErrorSnippet(
							result.content as readonly { type: string; text?: string }[],
						);
						const head = findGroupHead(slots.get(context.toolCallId));
						if (head && head.row !== row) head.row?.invalidate();
					} else {
						const outcome = extractSuccessOutcome(tool, result, context.args);
						if (outcome && row.item.outcome !== outcome) {
							row.item.outcome = outcome;
							const head = findGroupHead(slots.get(context.toolCallId));
							if (head && head.row !== row) head.row?.invalidate();
						}
					}
				}
				const native = {
					...context,
					outputPad: 0,
					expanded: true,
					state: (state.nativeState ??= {}),
					lastComponent: state.result,
				};
				state.result = undefined;
				state.buildResult = () =>
					builtin?.renderResult?.(result, { ...options, expanded: true }, theme, native) ??
					new Text(
						result.content
							.flatMap((item) => (item.type === "text" ? [theme.fg("toolOutput", item.text)] : []))
							.join("\n"),
						0,
						0,
					);
				if (!row?.globalExpanded && !options.expanded) return EMPTY;
				state.result = state.buildResult();
				return EMPTY; // The call frame renders both native components together.
			},
		};
	});

	pi.on("before_agent_start", (event) => {
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (!guidelines.some((g) => g.includes("fewest words"))) {
			guidelines.push(
				"Be concise: answer directly with the fewest words that fully address the request; no preamble, recap, or restating the question.",
				"Prefer one short paragraph or a compact list over long prose; show code rather than describing it.",
			);
		}
	});
}
