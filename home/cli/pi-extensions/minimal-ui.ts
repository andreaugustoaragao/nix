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
};

export type ActionGroup = {
	kind: "running" | "error" | "done";
	category: ActionCategory;
	items: ActionItem[];
};

/**
 * Group a contiguous run of collapsed actions into semantic bullets:
 * - In-flight (`queued`/`running`) calls stay separate as live `Running` lines.
 * - Consecutive failed calls of the same category merge into a red `Failed` bullet.
 * - Consecutive completed calls of the same category merge into a single bullet.
 */
export function buildActionGroups(items: readonly ActionItem[]): ActionGroup[] {
	const groups: ActionGroup[] = [];
	for (const item of items) {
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
	}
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
			countText: "",
			detailText: target ? `(${target})` : "",
			hintText: "(ctrl+o to expand)",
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
			countText: noun,
			detailText: detail ? `(${detail})` : "",
			hintText: "(ctrl+o to expand)",
		};
	}

	const targets = group.items.map((i) => i.target);
	switch (group.category) {
		case "explore": {
			const allFiles = group.items.every((i) => i.tool === "read" || i.tool === "code_summary");
			const noun = allFiles ? plural(n, "file", "files") : plural(n, "source", "sources");
			const detail = formatDetailList(targets, ", ");
			return {
				dotTone: "accent",
				verb: "Explored",
				verbTone: "warning",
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
				verbTone: "warning",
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
				verbTone: "warning",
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
				verbTone: "warning",
				countText: plural(n, "command", "commands"),
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "edit": {
			const detail = formatDetailList(targets, ", ");
			return {
				dotTone: "accent",
				verb: "Edited",
				verbTone: "warning",
				countText: plural(n, "file", "files"),
				detailText: detail ? `(${detail})` : "",
				hintText: "",
			};
		}
		case "tool": {
			const detail = formatDetailList(targets, " · ");
			return {
				dotTone: "accent",
				verb: "Called",
				verbTone: "warning",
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
): RenderedLine[] {
	const indent = " ".repeat(Math.max(0, padding));
	const avail = Math.max(12, width - indent.length);

	const renderGroup = (group: ActionGroup): RenderedLine => {
		const spec = formatGroupPlain(group);
		const parts = [
			theme.fg(spec.dotTone, "•"),
			theme.bold(theme.fg(spec.verbTone, spec.verb)),
		];
		if (spec.countText) parts.push(theme.fg("toolOutput", spec.countText));
		if (spec.detailText) parts.push(theme.fg("muted", spec.detailText));
		if (spec.hintText) parts.push(theme.fg("dim", spec.hintText));
		return {
			text: indent + truncateToWidth(parts.join(" "), avail, "…"),
			group,
		};
	};

	if (groups.length <= MAX_VISIBLE_GROUPS) {
		return groups.map(renderGroup);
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
							const items: ActionItem[] = [];
							for (const id of liveOrder) {
								const item = liveItems.get(id);
								if (item) items.push(item);
							}
							if (items.length === 0) return [];
							const groups = buildActionGroups(items);
							return renderActionLines(groups, width, 1, theme).map((l) => l.text);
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
		syncLiveActivity(ctx);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!interactive) return;
		const item = liveItems.get(event.toolCallId);
		if (!item) return;
		item.status = event.isError ? "error" : "done";
		if (event.isError && event.result && typeof event.result === "object" && "content" in event.result) {
			const content = (event.result as { content?: readonly { type: string; text?: string }[] }).content;
			item.errorSnippet = extractErrorSnippet(content);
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
						const groups = buildActionGroups(groupRows.map((r) => r.item));
						rendered = renderActionLines(groups, width, context.outputPad, theme);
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
