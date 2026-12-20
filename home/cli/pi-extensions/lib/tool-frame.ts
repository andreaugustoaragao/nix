import type { ExtensionAPI, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";

type FrameBus = ExtensionAPI["events"];
const ANNOUNCE = "tool-frame:scrollable";
const SELECT = "tool-frame:select";

export class FrameViewport {
	offset = 0;
	length = 0;
	page = 0;
	selected = false;
	redraw?: () => void;

	get maxOffset() { return Math.max(0, this.length - this.page); }
	get scrollable() { return this.page > 0 && this.maxOffset > 0; }

	move(delta: number): boolean {
		const next = Math.max(0, Math.min(this.maxOffset, this.offset + delta));
		if (next === this.offset) return false;
		this.offset = next;
		return true;
	}

	hide() { this.page = 0; }
}

/** Shared keyboard navigation; mouse scroll never takes focus away from the editor. */
export function registerFrameNavigation(pi: ExtensionAPI) {
	let frames: FrameViewport[] = [];
	let selected: FrameViewport | undefined;
	const remember = (frame: FrameViewport) => {
		if (!frames.includes(frame)) {
			frames.push(frame);
			if (frames.length > 32) frames.shift();
		}
	};
	const select = (frame: FrameViewport) => {
		if (selected === frame) return;
		if (selected) selected.selected = false;
		selected = frame;
		frame.selected = true;
	};
	pi.events.on(ANNOUNCE, (frame) => remember(frame as FrameViewport));
	pi.events.on(SELECT, (data) => {
		const frame = data as FrameViewport;
		remember(frame);
		select(frame);
	});
	const clear = () => {
		if (selected) selected.selected = false;
		selected = undefined;
		frames = [];
	};
	pi.on("session_start", clear);
	pi.on("session_tree", clear);
	for (const [key, direction] of [["alt+pageUp", -1], ["alt+pageDown", 1]] as const) {
		pi.registerShortcut(key, {
			description: "Scroll the selected (or latest) tool frame by one page",
			handler() {
				const frame = selected?.scrollable ? selected : frames.findLast((candidate) => candidate.scrollable);
				if (!frame) return;
				select(frame);
				frame.move(direction * Math.max(1, frame.page - 1));
				frame.redraw?.();
			},
		});
	}
	for (const [key, direction] of [["alt+shift+pageUp", -1], ["alt+shift+pageDown", 1]] as const) {
		pi.registerShortcut(key, {
			description: "Select the previous or next scrollable tool frame",
			handler() {
				const available = frames.filter((frame) => frame.scrollable);
				if (!available.length) return;
				const index = selected ? available.indexOf(selected) : -1;
				const next = index < 0 ? available.length - 1 : (index + direction + available.length) % available.length;
				const frame = available[next]!;
				select(frame);
				frame.redraw?.();
			},
		});
	}
}

export function trimBlankRows(lines: readonly string[]): readonly string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && !stripTerminalSequences(lines[start]!).trim()) start++;
	while (end > start && !stripTerminalSequences(lines[end - 1]!).trim()) end--;
	return start || end < lines.length ? lines.slice(start, end) : lines;
}

/** Render an internal labeled horizontal rule (e.g. `─ Output ─────────`). */
export function sectionRule(label: string, width: number, theme: Theme, tone: ThemeColor = "borderMuted"): string {
	if (width < 4) return "";
	const tag = truncateToWidth(label, Math.max(1, width - 4), "…");
	const used = visibleWidth(tag) + 3; // "─ " + tag + " "
	const tail = Math.max(0, width - used);
	return theme.fg(tone, "─ ") + theme.fg("muted", tag) + theme.fg(tone, " " + "─".repeat(tail));
}

export interface CalloutOptions {
	title: string;
	summary?: string;
	tone: ThemeColor;
	lines: readonly string[];
	width: number;
	indent?: number;
}

/** Render an OMP-style left-accent severity callout (`│` bar + compact header). */
export function calloutBox(theme: Theme, options: CalloutOptions): string[] {
	const pad = " ".repeat(Math.max(0, options.indent ?? 0));
	const avail = Math.max(8, options.width - pad.length);
	const icon = options.tone === "error" ? "✗" : options.tone === "warning" ? "!" : "i";
	const headerText =
		theme.fg(options.tone, `${icon} `) +
		theme.style(options.title, { fg: options.tone, bold: true }) +
		(options.summary ? theme.fg("muted", ` · ${options.summary}`) : "");
	const out: string[] = [pad + truncateToWidth(headerText, avail, "…")];
	const bodyW = Math.max(4, avail - 2);
	const bar = theme.fg(options.tone, "│ ");
	for (const raw of options.lines) {
		out.push(pad + bar + truncateToWidth(raw, bodyW, "…"));
	}
	return out;
}

type FrameOptions = {
	events: FrameBus;
	theme: Theme;
	viewport: FrameViewport;
	redraw: () => void;
	padding: number;
	maxWidth?: number;
	rows: number;
	tone?: ThemeColor;
	title: string | (() => string);
	footer?: string | (() => string);
	header?: (width: number) => string;
	body: (width: number) => readonly string[];
	invalidate?: () => void;
	onRowClick?: (index: number) => boolean;
	onTitleClick?: () => void;
	hideWhenEmpty?: boolean;
};

// ToolExecutionComponent hosts opaque renderer components; a nested ScrollView
// here would not be in Pi's layout tree. Slice the rows and handle wheel events
// through Pi's public Component API instead.
export function toolFrame(options: FrameOptions): Component {
	const { events, theme, viewport, redraw, rows, title, footer, header, body } = options;
	let panelWidth = 0;
	let bodyStart = 0;
	let drawn = 0;
	viewport.redraw = redraw;
	return {
		invalidate: () => options.invalidate?.(),
		render(width) {
			const label = () => typeof title === "string" ? title : title();
			const footerLabel = () => (typeof footer === "function" ? footer() : footer ?? "");
			const panel = Math.min(width - 2 * options.padding, options.maxWidth ?? 106);
			if (panel < 10) {
				panelWidth = drawn = 0;
				viewport.hide();
				return options.hideWhenEmpty ? [] : [truncateToWidth(label(), width, "…")];
			}
			const inner = panel - 4;
			const lines = body(inner);
			const wasScrollable = viewport.scrollable;
			viewport.length = lines.length;
			viewport.page = Math.min(rows, lines.length);
			viewport.offset = Math.min(viewport.offset, viewport.maxOffset);
			if (viewport.scrollable && !wasScrollable) events.emit(ANNOUNCE, viewport);
			if (!lines.length && options.hideWhenEmpty) {
				panelWidth = drawn = 0;
				return [];
			}
			panelWidth = panel;
			const indent = " ".repeat(options.padding);
			const border = (s: string) => theme.fg(viewport.selected && viewport.scrollable ? "accent" : options.tone ?? "borderMuted", s);
			const borderRule = (left: string, right: string, embedded: string) => {
				const span = inner + 2;
				const cleanEmbedded = embedded ? truncateToWidth(embedded, Math.max(1, span - 4), "…") : "";
				if (!cleanEmbedded) return indent + border(left + "─".repeat(span) + right);
				const used = visibleWidth(cleanEmbedded) + 3; // "─ " + text + " "
				const tail = Math.max(0, span - used);
				return indent + border(`${left}─ `) + cleanEmbedded + border(` ${"─".repeat(tail)}${right}`);
			};
			const row = (s: string, thumb = false) => indent + border("│ ") + truncateToWidth(s, inner, "…", true) +
				" " + (thumb ? theme.fg("accent", "┃") : border("│"));
			const out = [borderRule("╭", "╮", theme.bold(label()))];
			if (header) out.push(row(header(inner)));
			bodyStart = out.length;
			drawn = viewport.page;
			const thumbSize = viewport.scrollable ? Math.max(1, Math.floor(drawn * drawn / lines.length)) : 0;
			const thumbTop = viewport.maxOffset ? Math.round(viewport.offset / viewport.maxOffset * (drawn - thumbSize)) : 0;
			for (let i = 0; i < drawn; i++) out.push(row(lines[viewport.offset + i]!, i >= thumbTop && i < thumbTop + thumbSize));
			const footerParts: string[] = [];
			const extraFooter = footerLabel();
			if (extraFooter) footerParts.push(extraFooter);
			if (viewport.scrollable) {
				const range = `${viewport.offset + 1}–${viewport.offset + drawn}/${lines.length}`;
				footerParts.push(inner < 36 ? `${range} ↕` : `${range} · Wheel / Alt+PgUp/Down`);
			}
			const bottomMeta = footerParts.length > 0 ? theme.fg("muted", footerParts.join(" · ")) : "";
			out.push(borderRule("╰", "╯", bottomMeta));
			return out;
		},
		handleMouse(event: TuiMouseEvent) {
			if (!panelWidth || event.x < options.padding || event.x >= options.padding + panelWidth) return;
			if (event.type === "wheel" && viewport.scrollable && viewport.move(Math.trunc(event.wheelDelta ?? 0))) {
				events.emit(SELECT, viewport);
				return { handled: true }; // At a frame boundary, let Pi scroll the transcript.
			}
			if (event.type !== "click" || event.button !== "left") return;
			if (event.y === 0 && options.onTitleClick) {
				options.onTitleClick();
				return { handled: true };
			}
			const index = event.y - bodyStart;
			if (index >= 0 && index < drawn && options.onRowClick?.(index + viewport.offset)) return { handled: true };
			if (viewport.scrollable && index >= 0 && index < drawn) {
				events.emit(SELECT, viewport);
				return { handled: true };
			}
		},
	};
}
