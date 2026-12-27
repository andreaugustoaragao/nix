import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	countToolErrors,
	filterOutlineTurns,
	flattenToolErrors,
	formatCost,
	formatDuration,
	formatTokens,
	summarizeSessionTiming,
	type OutlineToolErrorEntry,
	type ResolvedOutlineTurn,
} from "../../outline-ext/model.ts";

export interface OutlineViewData {
	items: ResolvedOutlineTurn[];
	allEntries?: readonly unknown[];
	refreshing: boolean;
	status?: string;
}

export interface OutlineOverlayCallbacks {
	onRefresh: () => void;
	onJump: (userEntryId: string) => void;
	onClose: () => void;
}

function wrapLines(text: string, maxWidth: number): string[] {
	const cleaned = text.trim();
	if (!cleaned) return [];
	if (maxWidth <= 8) return [truncateToWidth(cleaned, Math.max(1, maxWidth), "…")];
	const out: string[] = [];
	for (const paragraph of cleaned.split(/\r?\n/)) {
		const p = paragraph.trim();
		if (!p) {
			out.push("");
			continue;
		}
		const words = p.split(/\s+/);
		let current = "";
		for (const word of words) {
			if (!current) {
				current = visibleWidth(word) > maxWidth ? truncateToWidth(word, maxWidth, "…") : word;
				continue;
			}
			const candidate = `${current} ${word}`;
			if (visibleWidth(candidate) <= maxWidth) {
				current = candidate;
			} else {
				out.push(current);
				current = visibleWidth(word) > maxWidth ? truncateToWidth(word, maxWidth, "…") : word;
			}
		}
		if (current) out.push(current);
	}
	return out;
}

function formatTime(ts: number | undefined): string {
	if (!ts) return "";
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "";
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

export class OutlineOverlayComponent implements Component, Focusable {
	focused = false;
	private selectedIndex = 0;
	private scrollOffset = 0;
	private lastItemCount = 0;
	private detailMode = false;
	private compact = false;
	private errorsView = false;
	private filterMode = false;
	private filterQuery = "";
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly getData: () => OutlineViewData;
	private readonly cb: OutlineOverlayCallbacks;

	constructor(
		tui: TUI,
		theme: Theme,
		getData: () => OutlineViewData,
		cb: OutlineOverlayCallbacks,
		options?: { initialView?: "turns" | "errors" },
	) {
		this.tui = tui;
		this.theme = theme;
		this.getData = getData;
		this.cb = cb;
		this.errorsView = options?.initialView === "errors";
		const items = getData().items;
		this.lastItemCount = items.length;
		this.selectedIndex = Math.max(0, items.length - 1);
	}

	private getFiltered(): ResolvedOutlineTurn[] {
		return filterOutlineTurns(this.getData().items, this.filterQuery);
	}

	private getFilteredErrors(): OutlineToolErrorEntry[] {
		const all = flattenToolErrors(this.getData().items);
		const q = this.filterQuery.trim().toLowerCase();
		if (!q) return all;
		return all.filter(
			(e) =>
				e.tool.toLowerCase().includes(q) ||
				(e.target ?? "").toLowerCase().includes(q) ||
				e.snippet.toLowerCase().includes(q) ||
				e.output.toLowerCase().includes(q) ||
				e.topic.toLowerCase().includes(q),
		);
	}

	private clampSelection(list: ResolvedOutlineTurn[]): void {
		if (list.length === 0) {
			this.selectedIndex = 0;
			this.scrollOffset = 0;
			this.lastItemCount = 0;
			return;
		}
		if (!this.filterQuery && list.length > this.lastItemCount && this.selectedIndex >= Math.max(0, this.lastItemCount - 1)) {
			this.selectedIndex = list.length - 1;
		}
		this.lastItemCount = list.length;
		this.selectedIndex = Math.max(0, Math.min(list.length - 1, this.selectedIndex));
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;

		if (this.filterMode) {
			if (matchesKey(data, "escape")) {
				this.filterMode = false;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "return")) {
				this.filterMode = false;
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, "backspace")) {
				this.filterQuery = this.filterQuery.slice(0, -1);
				this.selectedIndex = 0;
				this.tui.requestRender();
				return;
			}
			if (data.length === 1 && data >= " " && data <= "~") {
				this.filterQuery += data;
				this.selectedIndex = 0;
				this.tui.requestRender();
			}
			return;
		}

		const filtered = this.getFiltered();
		this.clampSelection(filtered);

		if (matchesKey(data, "escape")) {
			if (this.detailMode) {
				this.detailMode = false;
			} else if (this.filterQuery) {
				this.filterQuery = "";
				this.selectedIndex = Math.max(0, this.getData().items.length - 1);
			} else {
				this.cb.onClose();
				return;
			}
			this.tui.requestRender();
			return;
		}

		if (data === "q" || data === "Q") {
			this.cb.onClose();
			return;
		}
		if (data === "/") {
			this.filterMode = true;
			this.tui.requestRender();
			return;
		}
		if (data === "c" || data === "C") {
			this.compact = !this.compact;
			this.tui.requestRender();
			return;
		}
		if (data === "r" || data === "R") {
			this.cb.onRefresh();
			this.tui.requestRender();
			return;
		}
		if (data === "e" || data === "E") {
			this.errorsView = !this.errorsView;
			this.detailMode = false;
			this.scrollOffset = 0;
			this.selectedIndex = 0;
			this.tui.requestRender();
			return;
		}
		if (data === "g" || data === "G") {
			if (this.errorsView) {
				const errEntry = this.getFilteredErrors()[this.selectedIndex];
				if (errEntry) this.cb.onJump(errEntry.userEntryId);
				return;
			}
			const selected = filtered[this.selectedIndex];
			if (selected) this.cb.onJump(selected.turn.userEntryId);
			return;
		}
		if (matchesKey(data, "return")) {
			this.detailMode = !this.detailMode;
			this.tui.requestRender();
			return;
		}
		const maxLen = this.errorsView ? this.getFilteredErrors().length : filtered.length;
		if (matchesKey(data, "down") || data === "j") {
			this.selectedIndex = Math.min(Math.max(0, maxLen - 1), this.selectedIndex + 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown") || data === " ") {
			this.selectedIndex = Math.min(Math.max(0, maxLen - 1), this.selectedIndex + 6);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 6);
			this.tui.requestRender();
		}
	}

	invalidate(): void {}

	private renderTocLines(filtered: ResolvedOutlineTurn[], width: number, maxRows: number): string[] {
		const theme = this.theme;
		if (filtered.length === 0) {
			return [theme.fg("muted", this.filterQuery ? "  No matching turns." : "  No turns yet.")];
		}

		let maxDurMs = 1000;
		for (const item of filtered) {
			if (item.turn.durationMs && item.turn.durationMs > maxDurMs) {
				maxDurMs = item.turn.durationMs;
			}
		}

		const blocks: string[][] = filtered.map((item, idx) => {
			const isSelected = idx === this.selectedIndex;
			const marker = isSelected ? theme.fg("accent", "▸ ") : "  ";
			const num = `${item.turn.index}. `;
			const time = formatTime(item.turn.timestamp);
			const dur = item.turn.durationMs !== undefined ? formatDuration(item.turn.durationMs) : "";
			let bar = "";
			if (item.turn.durationMs && item.turn.durationMs > 0 && width >= 54) {
				const filled = Math.max(1, Math.min(5, Math.round((item.turn.durationMs / maxDurMs) * 5)));
				bar = ` ${theme.fg(item.turn.hasError ? "error" : "accent", "█".repeat(filled))}${theme.fg("dim", "░".repeat(5 - filled))}`;
			}
			const durStr = dur ? ` ${theme.fg("accent", dur)}` : "";
			const suffix = `${bar}${durStr}${time ? ` ${theme.fg("dim", time)}` : ""}`;
			const toolErrCount = item.turn.toolErrors?.length ?? 0;
			const err = toolErrCount > 0
				? ` ${theme.fg("error", `✗${toolErrCount}`)}`
				: item.turn.hasError
					? ` ${theme.fg("error", "!")}`
					: "";
			const titleText = `${num}${item.summary.topic}`;
			const titleMax = Math.max(8, width - 2 - visibleWidth(suffix) - visibleWidth(err));
			const styledTitle = isSelected
				? theme.bold(theme.fg("accent", truncateToWidth(titleText, titleMax, "…")))
				: theme.bold(truncateToWidth(titleText, titleMax, "…"));
			const lines = [`${marker}${styledTitle}${err}${suffix}`];

			if (!this.compact && item.summary.bullets.length > 0) {
				const bulletMax = Math.max(8, width - 6);
				for (const bullet of item.summary.bullets) {
					const text = truncateToWidth(bullet, bulletMax, "…");
					lines.push(`     ${theme.fg("muted", "•")} ${theme.fg("dim", text)}`);
				}
			}
			return lines;
		});

		const totalRows = Math.max(6, maxRows);
		if (this.selectedIndex < this.scrollOffset) {
			this.scrollOffset = this.selectedIndex;
		}
		const linesBefore = (start: number, end: number) =>
			blocks.slice(start, end + 1).reduce((sum, b) => sum + b.length + 1, 0);
		while (this.scrollOffset < this.selectedIndex && linesBefore(this.scrollOffset, this.selectedIndex) > totalRows) {
			this.scrollOffset++;
		}

		const out: string[] = [];
		for (let i = this.scrollOffset; i < blocks.length; i++) {
			const block = blocks[i]!;
			if (out.length > 0 && out.length + block.length > totalRows) break;
			out.push(...block);
			if (out.length + 1 < totalRows && i < blocks.length - 1) out.push("");
		}
		return out;
	}

	private renderDetailLines(item: ResolvedOutlineTurn | undefined, width: number, maxRows: number): string[] {
		const theme = this.theme;
		if (!item) return [theme.fg("muted", "  Select a turn to inspect.")];
		const out: string[] = [];
		const { turn, summary } = item;

		out.push(theme.bold(theme.fg("accent", `Turn ${turn.index}: ${summary.topic}`)));
		const meta: string[] = [summary.source === "llm" ? "summarized" : "auto"];
		if (turn.durationMs !== undefined) meta.push(formatDuration(turn.durationMs));
		const tok = formatTokens(turn.tokens);
		if (tok) meta.push(`${tok} tok`);
		if (turn.cacheHitPct !== undefined) meta.push(`${turn.cacheHitPct}% cache`);
		const cost = formatCost(turn.costUsd);
		if (cost) meta.push(cost);
		if (turn.tools.length > 0) meta.push(`${turn.tools.length} tool calls`);
		if (turn.touchedFiles.length > 0) meta.push(`${turn.touchedFiles.length} files`);
		out.push(theme.fg("dim", meta.join(" · ")));
		out.push("");

		out.push(theme.bold(theme.fg("toolTitle", "Prompt")));
		for (const line of wrapLines(turn.userPrompt, Math.max(10, width - 2))) {
			out.push(`  ${line}`);
		}

		if (turn.touchedFiles.length > 0) {
			out.push("");
			out.push(theme.bold(theme.fg("toolTitle", "Touched Files")));
			out.push(theme.fg("muted", `  ${turn.touchedFiles.join(", ")}`));
		}

		if (turn.assistantText) {
			out.push("");
			out.push(theme.bold(theme.fg("toolTitle", "Response")));
			for (const line of wrapLines(turn.assistantText, Math.max(10, width - 2))) {
				out.push(`  ${line}`);
			}
		}

		if (turn.toolErrors && turn.toolErrors.length > 0) {
			out.push("");
			out.push(theme.bold(theme.fg("error", `Tool Errors (${turn.toolErrors.length})`)));
			for (const err of turn.toolErrors) {
				const target = err.target ? ` ${err.target}` : "";
				out.push(theme.fg("error", `  ✗ ${err.tool}${target}`));
				for (const line of wrapLines(err.snippet, Math.max(10, width - 4))) {
					out.push(theme.fg("dim", `    ${line}`));
				}
			}
		} else if (turn.hasError && turn.errorText) {
			out.push("");
			out.push(theme.bold(theme.fg("error", "Error")));
			for (const line of wrapLines(turn.errorText, Math.max(10, width - 2))) {
				out.push(theme.fg("error", `  ${line}`));
			}
		}

		return out.slice(0, Math.max(4, maxRows));
	}

	private renderErrorListLines(errors: OutlineToolErrorEntry[], width: number, maxRows: number): string[] {
		const theme = this.theme;
		if (errors.length === 0) {
			return [theme.fg("muted", this.filterQuery ? "  No matching tool errors." : "  No tool errors in this session.")];
		}
		const out: string[] = [];
		const start = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxRows / 3), Math.max(0, errors.length - Math.floor(maxRows / 2))));
		for (let i = start; i < errors.length && out.length < maxRows; i++) {
			const e = errors[i]!;
			const isSelected = i === this.selectedIndex;
			const marker = isSelected ? theme.fg("error", "▸ ") : "  ";
			const title = `T${e.turnIndex} · ${e.tool}${e.target ? ` ${e.target}` : ""}`;
			const head = isSelected
				? theme.bold(theme.fg("error", truncateToWidth(title, Math.max(8, width - 2), "…")))
				: theme.fg("error", truncateToWidth(title, Math.max(8, width - 2), "…"));
			out.push(`${marker}${head}`);
			if (out.length < maxRows) {
				out.push(`     ${theme.fg("dim", truncateToWidth(e.snippet, Math.max(8, width - 6), "…"))}`);
			}
		}
		return out;
	}

	private renderErrorDetailLines(err: OutlineToolErrorEntry | undefined, width: number, maxRows: number): string[] {
		const theme = this.theme;
		if (!err) return [theme.fg("muted", "  Select a tool error to inspect.")];
		const out: string[] = [];
		out.push(theme.bold(theme.fg("error", `✗ ${err.tool}${err.target ? ` · ${err.target}` : ""}`)));
		out.push(theme.fg("dim", `Turn ${err.turnIndex}: ${err.topic}`));
		if (err.argsText) {
			out.push("");
			out.push(theme.bold(theme.fg("toolTitle", "Arguments")));
			for (const line of wrapLines(err.argsText, Math.max(10, width - 2))) {
				out.push(`  ${line}`);
			}
		}
		out.push("");
		out.push(theme.bold(theme.fg("error", "Error Output")));
		for (const line of wrapLines(err.output || err.snippet, Math.max(10, width - 2))) {
			out.push(theme.fg("error", `  ${line}`));
		}
		return out.slice(0, Math.max(4, maxRows));
	}

	render(width: number): string[] {
		const theme = this.theme;
		const panelW = Math.max(48, width);
		const innerW = panelW - 4;
		const d = this.getData();
		const filtered = this.getFiltered();
		this.clampSelection(filtered);
		const selected = filtered[this.selectedIndex];
		const maxBodyRows = 22;

		const border = (s: string) => theme.fg("accent", s);
		const padRow = (content: string) => {
			const trimmed = truncateToWidth(content, innerW, "…");
			const pad = Math.max(0, innerW - visibleWidth(trimmed));
			return `${border("│")} ${trimmed}${" ".repeat(pad)} ${border("│")}`;
		};
		const rule = (left: string, right: string, title?: string) => {
			const span = innerW + 2;
			if (!title) return border(`${left}${"─".repeat(span)}${right}`);
			const clean = truncateToWidth(title, Math.max(1, span - 4), "…");
			const tail = Math.max(0, span - visibleWidth(clean) - 3);
			return `${border(`${left}─ `)}${clean}${border(` ${"─".repeat(tail)}${right}`)}`;
		};

		const totalErrs = countToolErrors(d.items);
		const countLabel = this.filterQuery
			? `${filtered.length}/${d.items.length} turns`
			: `${d.items.length} turn${d.items.length === 1 ? "" : "s"}`;
		const errBadge = totalErrs > 0 ? ` · ${theme.fg("error", `${totalErrs} err`)}` : "";
		const timingLabel = summarizeSessionTiming(d.items, d.allEntries).label;
		const viewTag = this.errorsView ? " · Errors" : "";
		const headerTitle = `Outline${viewTag} (${countLabel}${errBadge}${timingLabel ? ` · ${timingLabel}` : ""})${d.refreshing ? " · syncing…" : ""}`;

		const out: string[] = [rule("╭", "╮", headerTitle)];

		if (this.filterMode || this.filterQuery) {
			const cursor = this.filterMode ? theme.fg("accent", "█") : "";
			out.push(padRow(`${theme.fg("accent", "/")} ${this.filterQuery}${cursor}`));
			out.push(rule("├", "┤"));
		}

		if (this.errorsView) {
			const errs = this.getFilteredErrors();
			if (this.selectedIndex >= errs.length) this.selectedIndex = Math.max(0, errs.length - 1);
			const selErr = errs[this.selectedIndex];
			const isSplitErr = panelW >= 110 && !this.detailMode;
			if (isSplitErr) {
				const leftW = Math.floor((innerW - 3) * 0.44);
				const rightW = innerW - 3 - leftW;
				const leftLines = this.renderErrorListLines(errs, leftW, maxBodyRows);
				const rightLines = this.renderErrorDetailLines(selErr, rightW, maxBodyRows);
				const rows = Math.max(leftLines.length, rightLines.length, 6);
				for (let i = 0; i < rows; i++) {
					const l = truncateToWidth(leftLines[i] ?? "", leftW, "…");
					const r = truncateToWidth(rightLines[i] ?? "", rightW, "…");
					const lPad = Math.max(0, leftW - visibleWidth(l));
					const rPad = Math.max(0, rightW - visibleWidth(r));
					out.push(`${border("│")} ${l}${" ".repeat(lPad)} ${theme.fg("dim", "│")} ${r}${" ".repeat(rPad)} ${border("│")}`);
				}
			} else if (this.detailMode) {
				for (const line of this.renderErrorDetailLines(selErr, innerW, maxBodyRows)) out.push(padRow(line));
			} else {
				for (const line of this.renderErrorListLines(errs, innerW, maxBodyRows)) out.push(padRow(line));
			}
			const status = d.status ? ` · ${d.status}` : "";
			const footer = `e turns · ↑/↓ select · Enter detail · g jump · / filter · q close${status}`;
			out.push(rule("╰", "╯", theme.fg("dim", footer)));
			return out;
		}

		const isSplit = panelW >= 110 && !this.detailMode;
		if (isSplit) {
			const leftW = Math.floor((innerW - 3) * 0.48);
			const rightW = innerW - 3 - leftW;
			const leftLines = this.renderTocLines(filtered, leftW, maxBodyRows);
			const rightLines = this.renderDetailLines(selected, rightW, maxBodyRows);
			const rows = Math.max(leftLines.length, rightLines.length, 6);
			for (let i = 0; i < rows; i++) {
				const l = truncateToWidth(leftLines[i] ?? "", leftW, "…");
				const r = truncateToWidth(rightLines[i] ?? "", rightW, "…");
				const lPad = Math.max(0, leftW - visibleWidth(l));
				const rPad = Math.max(0, rightW - visibleWidth(r));
				out.push(`${border("│")} ${l}${" ".repeat(lPad)} ${theme.fg("dim", "│")} ${r}${" ".repeat(rPad)} ${border("│")}`);
			}
		} else if (this.detailMode) {
			const detail = this.renderDetailLines(selected, innerW, maxBodyRows);
			for (const line of detail) out.push(padRow(line));
		} else {
			const toc = this.renderTocLines(filtered, innerW, maxBodyRows);
			for (const line of toc) out.push(padRow(line));
		}

		const footer = this.filterMode
			? "type to filter · Enter apply · Esc cancel"
			: this.detailMode
				? "Esc back · g jump · r refresh · q close"
				: "↑/↓ select · Enter open · / filter · c compact · g jump · r refresh · Esc close";
		out.push(rule("├", "╯", theme.fg("dim", footer)));
		return out;
	}
}
