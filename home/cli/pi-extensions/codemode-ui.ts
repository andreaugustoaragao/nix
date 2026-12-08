import type { ExtensionAPI, Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { highlightCode } from "@earendil-works/pi-coding-agent";
import { Text, stripTerminalSequences, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { FrameViewport, registerFrameNavigation, toolFrame, trimBlankRows } from "./lib/tool-frame.ts";

const PANEL_WIDTH = 88;
const PREVIEW_ROWS = 8;
const EXPANDED_ROWS = 14;
const FORMAT_LIMIT = 48 * 1024;
const FORMATTER = "__PI_PRETTIER_MODULE__";
type Formatter = (code: string, options: { parser: string; printWidth: number; tabWidth: number }) => Promise<string>;
let formatter: Promise<Formatter> | undefined;

function formatScript(code: string): Promise<string> {
	formatter ??= import(FORMATTER).then((module) => module.format as Formatter);
	return formatter.then((format) => format(code, { parser: "babel", printWidth: 68, tabWidth: 2 }));
}

function displayText(text: string): string {
	return stripTerminalSequences(text).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");
}

type State = {
	// Also consumed by the native result renderer for its elapsed-time display.
	startedAt?: number;
	format?: { source: string; formatted?: string };
	result?: Component;
	codeView?: FrameViewport;
	outputView?: FrameViewport;
	code?: { source: string; width: number; theme: Theme; colored: string; lines: string[] };
};

function scriptLines(state: State, code: string, width: number, theme: Theme): string[] {
	const last = state.code;
	if (last?.source === code && last.theme === theme && last.width === width) return last.lines;
	const raw = displayText(code).trimEnd();
	const colored = last?.source === code && last.theme === theme ? last.colored :
		(raw.length <= FORMAT_LIMIT ? highlightCode(raw, "javascript").join("\n") : theme.fg("toolOutput", raw));
	const lines = raw ? wrapTextWithAnsi(colored, width) : [];
	state.code = { source: code, width, theme, colored, lines };
	return lines;
}

export default function (pi: ExtensionAPI) {
	registerFrameNavigation(pi);
	let interactive = false;
	pi.on("session_start", (_event, ctx) => { interactive = ctx.mode === "tui"; });
	pi.registerToolRenderer((tool, next): ToolRenderers | undefined => {
		const native = next();
		if (tool !== "codemode" || !interactive) return native;
		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const state = context.state as State;
				if (context.executionStarted) state.startedAt ??= Date.now();
				const code = (args as { code?: unknown } | undefined)?.code;
				const source = typeof code === "string" ? code : "";
				if ((context.argsComplete || context.executionStarted || !context.isPartial) && source &&
					source.length <= FORMAT_LIMIT && state.format?.source !== source) {
					const pending = { source, formatted: undefined as string | undefined };
					state.format = pending;
					void formatScript(source).then((formatted) => {
						if (state.format !== pending || formatted === source) return;
						pending.formatted = formatted;
						context.invalidate();
					}).catch(() => { /* Incomplete or invalid JavaScript stays as entered. */ });
				}
				return toolFrame({
					events: pi.events, theme, viewport: (state.codeView ??= new FrameViewport()), redraw: context.invalidate,
					padding: context.outputPad, maxWidth: PANEL_WIDTH, rows: context.expanded ? EXPANDED_ROWS : PREVIEW_ROWS,
					tone: "accent", title: theme.fg("toolTitle", "Codemode") + theme.fg("muted", " · JavaScript"),
					body: (width) => {
						const candidate = state.format;
						return scriptLines(state, candidate?.source === source ? candidate.formatted ?? source : source, width, theme);
					},
					invalidate: () => { state.code = undefined; },
				});
			},
			renderResult(result, options, theme, context) {
				const state = context.state as State;
				// Let the frame, not the native preview, decide how many lines to show.
				const body = native?.renderResult?.(result, { ...options, expanded: true }, theme,
					{ ...context, expanded: true, lastComponent: state.result }) ?? new Text(displayText(
					result.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n"),
				), 0, 0);
				state.result = body;
				const status = options.isPartial ? "running" : context.isError ? "error" : "done";
				const tone = options.isPartial ? "warning" : context.isError ? "error" : "success";
				return toolFrame({
					events: pi.events, theme, viewport: (state.outputView ??= new FrameViewport()), redraw: context.invalidate,
					padding: context.outputPad, maxWidth: PANEL_WIDTH, rows: options.expanded ? EXPANDED_ROWS : 5,
					tone, title: theme.fg("toolTitle", "Codemode output") + theme.fg(tone, ` · ${status}`),
					body: (width) => trimBlankRows(body.render(width)), invalidate: () => body.invalidate(), hideWhenEmpty: true,
				});
			},
		};
	});
}
