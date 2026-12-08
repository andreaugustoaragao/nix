/**
 * Compact tool tables and terse final answers. Ctrl+O expands the native tool
 * details; in fullscreen Pi a row can also be clicked individually.
 * Managed by `my.agentHarness.piMinimalUi.enable`.
 */

import type { ExtensionAPI, Theme, ThemeColor, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { formatReadLineRange } from "@earendil-works/pi-coding-agent";
import { Text, getCapabilities, stripTerminalSequences, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { FrameViewport, toolFrame, trimBlankRows } from "./lib/tool-frame.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { homedir } from "node:os";
import { basename, dirname, relative, resolve, sep } from "node:path";

const HANDLED_TOOLS = new Set(["read", "bash", "edit", "write", "grep", "find", "ls"]);
const FILE_TOOLS = new Set(["read", "edit", "write"]);
const EMPTY: Component = { render: () => [], invalidate() {} };

function displayDirectory(path: string, cwd: string): string {
	path = path === "~" ? homedir() : path.startsWith("~/") ? homedir() + path.slice(1) : resolve(cwd, path);
	const local = relative(cwd, path);
	if (!local) return ".";
	if (local !== ".." && !local.startsWith(`..${sep}`)) return `${local}${sep}`;
	const home = homedir();
	return path === home ? "~" : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

function describe(tool: string, rawArgs: unknown, cwd: string): [string, string] {
	const args = (rawArgs ?? {}) as Record<string, unknown>;
	const path = typeof args.path === "string" ? args.path : "";
	if (tool === "bash") return [String(args.command ?? "").trim().split(/\r?\n/, 1)[0] ?? "", "."];
	if (FILE_TOOLS.has(tool)) {
		const range = tool === "read" ? formatReadLineRange(args.offset, args.limit) : "";
		return [basename(path) + range, path ? displayDirectory(dirname(path), cwd) : ""];
	}
	const directory = displayDirectory(path || ".", cwd);
	return [tool === "ls" ? "" : String(args.pattern ?? ""), directory];
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined) return "";
	if (ms < 1000) return "<1s";
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const seconds = Math.floor(ms / 1000);
	return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

function clean(text: string): string {
	return stripTerminalSequences(text).replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim();
}

function columns(width: number): number[] {
	const time = width >= 35 ? 7 : 0;
	const result = width >= 19 ? 7 : 0;
	const directory = width >= 53 ? Math.min(32, Math.floor((width - 28) / 3)) : 0;
	const tool = Math.min(6, width);
	const gaps = 2 * [time, result, directory].filter(Boolean).length + 2;
	return [tool, Math.max(0, width - tool - directory - result - time - gaps), directory, result, time];
}

function line(values: string[], colors: ThemeColor[], widths: number[], theme: Theme): string {
	return widths.flatMap((width, i) => {
		if (!width) return [];
		const value = truncateToWidth(values[i] ?? "", width, "…", i !== 4);
		return [theme.fg(colors[i]!, i === 4 ? value.padStart(width) : value)];
	}).join("  ");
}

type Row = {
	cells: string[];
	statusColor: ThemeColor;
	expanded: boolean;
	opened: boolean;
	image: boolean;
	hasResult: boolean;
	invalidate: () => void;
};

// Pi supplies one native component per tool. The first collapsed component
// in a contiguous run draws the table; the rest render no lines. Expanded
// and inline-image rows stay in their original transcript positions.
type Slot = { previous?: Slot; next?: Slot; row?: Row };

function canGroup(row: Row | undefined): row is Row {
	return !!row && !row.expanded && !row.image;
}

type NativeContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
type RenderState = {
	row?: Row;
	nativeState?: Record<string, unknown>;
	call?: Component;
	result?: Component;
	groupView?: FrameViewport;
	detailView?: FrameViewport;
};

export default function (pi: ExtensionAPI) {
	const slots = new Map<string, Slot>();
	let interactive = false;

	function track(message: AssistantMessage) {
		let previous: Slot | undefined;
		for (const entry of message.content) {
			if (entry.type !== "toolCall") continue;
			if (!HANDLED_TOOLS.has(entry.name) || !entry.id) {
				previous = undefined;
				continue;
			}
			let slot = slots.get(entry.id);
			if (!slot) {
				slot = { previous };
				if (previous) previous.next = slot;
				slots.set(entry.id, slot);
			}
			previous = slot;
		}
	}

	pi.on("session_start", (_event, ctx) => {
		interactive = ctx.mode === "tui";
		slots.clear();
		if (!interactive) return;
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "message" && entry.message.role === "assistant") track(entry.message);
		}
	});
	pi.on("message_update", ({ message, assistantMessageEvent }) => {
		if (interactive && message.role === "assistant" &&
			(assistantMessageEvent.type === "toolcall_start" || assistantMessageEvent.type === "toolcall_end")) track(message);
	});

	pi.registerToolRenderer((tool, next) => {
		const builtin = next();
		if (!interactive || !HANDLED_TOOLS.has(tool)) return builtin;
		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const state = context.state as RenderState;
				// HTML exports render a fresh call as already started, then render
				// its result separately. Keep native renderers for that surface.
				if (!state.row && context.executionStarted && context.argsComplete && builtin?.renderCall) {
					return builtin.renderCall(args, theme, context);
				}
				const row = (state.row ??= {
					cells: [], statusColor: "muted", expanded: false, opened: false,
					image: false, hasResult: false, invalidate: context.invalidate,
				});
				row.invalidate = context.invalidate;
				if (context.expanded) row.opened = false;
				row.expanded = context.expanded || row.opened;
				const status = context.isPartial ? (context.executionStarted ? "running" : "queued") : context.isError ? "error" : "done";
				row.cells = [tool, ...describe(tool, args, context.cwd).map(clean), status, formatDuration(context.durationMs)];
				row.statusColor = context.isError ? "error" : "muted";
				row.hasResult = !context.isPartial;
				const slot = slots.get(context.toolCallId);
				if (slot) slot.row = row;
				if (row.expanded) {
					state.groupView?.hide();
					const native: NativeContext = {
						...context, outputPad: 0, expanded: true, state: (state.nativeState ??= {}), lastComponent: state.call,
					};
					state.call = builtin?.renderCall?.(args, theme, native) ?? new Text(describe(tool, args, context.cwd).join(" ").trim(), 0, 0);
					const view = (state.detailView ??= new FrameViewport());
					return toolFrame({
						events: pi.events, theme, viewport: view, redraw: row.invalidate, padding: context.outputPad, rows: 12,
						title: theme.fg("toolTitle", tool) + theme.fg(context.isError ? "error" : "muted", ` · ${status}`),
						tone: context.isError ? "error" : "borderMuted",
						body: (width) => {
							const call = trimBlankRows(state.call!.render(width));
							const result = trimBlankRows(state.result?.render(width) ?? []);
							return call.length && result.length ? call.concat("", result) : call.length ? call : result;
						},
						onTitleClick: row.opened ? () => {
							row.opened = false;
							row.invalidate();
						} : undefined,
					});
				}

				state.detailView?.hide();
				let visible: Row[] = [];
				return toolFrame({
					events: pi.events, theme, viewport: (state.groupView ??= new FrameViewport()), redraw: row.invalidate,
					padding: context.outputPad, rows: 8, hideWhenEmpty: true,
					title: () => theme.fg("toolTitle", "Tools") + theme.fg("muted", ` · ${visible.length} ${visible.length === 1 ? "call" : "calls"}`),
					header: (width) => {
						const widths = columns(width);
						return line(["Tool", widths[1]! >= 15 ? "Command or file" : "Command", "Directory", "Result", "Time"],
							Array(5).fill("muted"), widths, theme);
					},
					body: (width) => {
						const current = slots.get(context.toolCallId);
						if (!row.image && canGroup(current?.previous?.row)) return (visible = []);
						visible = [row];
						if (!row.image) {
							for (let next = current?.next; next && canGroup(next.row); next = next.next) visible.push(next.row);
						}
						const widths = columns(width);
						return visible.map((item) => {
							const [name, summary, directory, status, time] = item.cells;
							const cells = widths[2] ? item.cells : [name!, summary || directory!, "", status!, time!];
							return line(cells, ["toolTitle", "toolOutput", "muted", item.statusColor, "muted"], widths, theme);
						});
					},
					onRowClick: (index) => {
						const target = visible[index];
						if (!target?.hasResult) return false;
						target.opened = true;
						target.invalidate();
						return true;
					},
				});
			},
			renderResult(result, options, theme, context) {
				const state = context.state as RenderState;
				const row = state.row;
				if (!row && builtin?.renderResult) return builtin.renderResult(result, options, theme, context);
				if (row) row.image = context.showImages && !!getCapabilities().images && result.content.some((item) => item.type === "image");
				if (!row?.expanded && !options.expanded) return EMPTY;
				const native = { ...context, outputPad: 0, expanded: true, state: (state.nativeState ??= {}), lastComponent: state.result };
				state.result = builtin?.renderResult?.(result, { ...options, expanded: true }, theme, native) ?? new Text(
					result.content.flatMap((item) => item.type === "text" ? [theme.fg("toolOutput", item.text)] : []).join("\n"), 0, 0,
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
