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
	stripTerminalSequences,
	truncateToWidth,
	type Component,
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
					dotTone: "dim",
					verb: "Explored",
					verbTone: "muted",
					boldVerb: false,
					countTone: "dim",
					countText: parts.join(", "),
					detailText: "",
					hintText: "",
				};
			}
			const allFiles = group.items.every((i) => i.tool === "read" || i.tool === "code_summary");
			const noun = allFiles ? plural(n, "file", "files") : plural(n, "source", "sources");
			const detail = formatDetailList(targets, ", ");
			return {
				dotTone: "dim",
				verb: "Explored",
				verbTone: "muted",
				boldVerb: false,
				countTone: "dim",
				countText: noun,
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "search": {
			const detail = formatDetailList(targets, " · ");
			return {
				dotTone: "dim",
				verb: "Searched",
				verbTone: "muted",
				boldVerb: false,
				countTone: "dim",
				countText: plural(n, "query", "queries"),
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "fetch": {
			const detail = formatDetailList(targets, ", ");
			return {
				dotTone: "dim",
				verb: "Fetched",
				verbTone: "muted",
				boldVerb: false,
				countTone: "dim",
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
			theme.fg(spec.dotTone, "•"),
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
	expanded: boolean;
	opened: boolean;
	image: boolean;
	hasResult: boolean;
	invalidate: () => void;
};

// Pi supplies one native component per tool. The first collapsed component in
// a contiguous run draws the bullet stream; subsequent collapsed components in
// the run render zero lines. Expanded and inline-image rows stay in place.
type Slot = { previous?: Slot; next?: Slot; row?: Row };

function canGroup(row: Row | undefined): row is Row {
	return !!row && !row.expanded && !row.image;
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
	const activeRunIds = new Set<string>();
	let streamingRun = false;
	let widgetMounted = false;
	let widgetTui: TUI | undefined;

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
					return {
						invalidate() {},
						render(width: number): string[] {
							if (liveOrder.length === 0) return [];
							const completed: ActionItem[] = [];
							for (const id of liveOrder) {
								const item = liveItems.get(id);
								if (item && (item.status === "done" || item.status === "error")) {
									completed.push(item);
								}
							}
							if (completed.length === 0) return [];
							const groups = buildActionGroups(completed, { settled: true });
							const lines = renderActionLines(groups, width, 1, theme, { settled: true }).map((l) => l.text);
							return lines.slice(-2);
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
			tool: event.toolName,
			category: classifyTool(event.toolName),
			target: summarizeTarget(event.toolName, event.args, ctx.cwd),
			status: "running",
		};
		if (!liveItems.has(event.toolCallId)) liveOrder.push(event.toolCallId);
		liveItems.set(event.toolCallId, item);
		liveStartTimes.set(event.toolCallId, Date.now());
		liveArgs.set(event.toolCallId, event.args);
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
					expanded: false,
					opened: false,
					image: false,
					hasResult: false,
					invalidate: context.invalidate,
				});
				row.invalidate = context.invalidate;
				if (context.expanded) row.opened = false;
				row.expanded = context.expanded || row.opened;
				row.item.target = summarizeTarget(tool, args, context.cwd);
				row.item.status = status;
				if (context.durationMs !== undefined) row.item.durationMs = context.durationMs;
				row.hasResult = !context.isPartial;

				const slot = slots.get(context.toolCallId);
				if (streamingRun) activeRunIds.add(context.toolCallId);
				if (slot) {
					slot.row = row;
					const head = findGroupHead(slot);
					if (head && head !== slot) head.row?.invalidate();
				}

				if (row.expanded) {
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
						redraw: row.invalidate,
						padding: context.outputPad,
						rows: 12,
						title: theme.fg("toolTitle", tool) + theme.fg(context.isError ? "error" : "muted", ` · ${status}`),
						footer: footerMeta || undefined,
						tone: context.isError ? "error" : "borderMuted",
						body: (width) => {
							const call = trimBlankRows(state.call!.render(width));
							const result = trimBlankRows(state.result?.render(width) ?? []);
							if (context.isError && result.length) {
								const errBlock = calloutBox(theme, { title: "Error", tone: "error", lines: result, width });
								return call.length ? [...call, sectionRule("Output", width, theme, "error"), ...errBlock] : errBlock;
							}
							return call.length && result.length
								? [...call, sectionRule("Output", width, theme), ...result]
								: call.length
									? call
									: result;
						},
						onTitleClick: row.opened
							? () => {
									row.opened = false;
									row.invalidate();
								}
							: undefined,
					});
				}

				state.detailView?.hide();
				let rendered: RenderedLine[] = [];
				let groupRows: Row[] = [];

				return {
					invalidate() {},
					render(width: number): string[] {
						if (!row.image && activeRunIds.has(context.toolCallId)) {
							rendered = [];
							groupRows = [];
							return [];
						}
						const current = slots.get(context.toolCallId);
						if (!row.image && canGroup(current?.previous?.row)) {
							rendered = [];
							groupRows = [];
							return [];
						}
						groupRows = [row];
						if (!row.image) {
							for (let cursor = current?.next; cursor && canGroup(cursor.row); cursor = cursor.next) {
								groupRows.push(cursor.row);
							}
						}
						const settled = !activeRunIds.has(context.toolCallId);
						const groups = buildActionGroups(groupRows.map((r) => r.item), { settled });
						rendered = renderActionLines(groups, width, context.outputPad, theme, { settled });
						return rendered.map((l) => l.text);
					},
					handleMouse(event: TuiMouseEvent) {
						if (event.type !== "click" || event.button !== "left") return;
						const clicked = rendered[event.y];
						if (!clicked?.group) return;
						const targetItem = clicked.group.items[clicked.group.items.length - 1];
						const target = groupRows.find((r) => r.item === targetItem && r.hasResult);
						if (!target) return;
						target.opened = true;
						target.invalidate();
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
				if (!row?.expanded && !options.expanded) return EMPTY;
				const native = {
					...context,
					outputPad: 0,
					expanded: true,
					state: (state.nativeState ??= {}),
					lastComponent: state.result,
				};
				state.result =
					builtin?.renderResult?.(result, { ...options, expanded: true }, theme, native) ??
					new Text(
						result.content
							.flatMap((item) => (item.type === "text" ? [theme.fg("toolOutput", item.text)] : []))
							.join("\n"),
						0,
						0,
					);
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
