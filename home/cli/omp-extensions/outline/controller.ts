/**
 * Pure keyboard/navigation/filter state controller for the OMP Outline overlay.
 *
 * Kept free of `@oh-my-pi/pi-tui` runtime imports so every interaction can be
 * unit-tested directly under Node `--experimental-strip-types --test`.
 */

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
	type UsageStatisticsLike,
} from "../../outline-ext/model.ts";

export interface SimpleKeyEvent {
	id: string;
	kind?: "press" | "repeat" | "release";
	text?: string;
}

export interface SimpleInputEditEvent {
	from: number;
	to: number;
	text: string;
}

export interface OutlineViewData {
	items: ResolvedOutlineTurn[];
	allEntries?: readonly unknown[];
	usageStats?: UsageStatisticsLike;
	refreshing: boolean;
	status?: string;
}

export interface OutlineOverlayCallbacks {
	onRefresh: () => void;
	onJump: (userEntryId: string) => void;
	onClose: () => void;
}

export interface OutlineOverlaySnapshot {
	selectedIndex: number;
	scrollOffset: number;
	detailMode: boolean;
	compact: boolean;
	errorsView: boolean;
	filterMode: boolean;
	filterQuery: string;
	totalTurns: number;
	totalErrors: number;
	filteredTurns: ResolvedOutlineTurn[];
	filteredErrors: OutlineToolErrorEntry[];
	selectedTurn: ResolvedOutlineTurn | undefined;
	selectedError: OutlineToolErrorEntry | undefined;
	maxDurMs: number;
	timingLabel: string;
	refreshing: boolean;
	status: string;
}

export interface OutlineOverlayController {
	getSnapshot: (maxVisibleItems?: number) => OutlineOverlaySnapshot;
	handleKey: (key: SimpleKeyEvent) => boolean;
	handleFilterEdit: (ev: SimpleInputEditEvent) => void;
	clearFilter: () => void;
	selectIndex: (index: number) => void;
	toggleCompact: () => void;
	toggleErrorsView: () => void;
	toggleDetailMode: () => void;
	triggerRefresh: () => void;
	triggerJump: () => void;
	close: () => void;
	notifyDataChanged: () => void;
}

export function formatOutlineTime(ts: number | undefined): string {
	if (!ts) return "";
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "";
	const hh = String(d.getHours()).padStart(2, "0");
	const mm = String(d.getMinutes()).padStart(2, "0");
	return `${hh}:${mm}`;
}

export function formatTurnMetaLine(item: ResolvedOutlineTurn): string {
	const { turn, summary } = item;
	const meta: string[] = [summary.source === "llm" ? "summarized" : "auto"];
	if (turn.durationMs !== undefined) meta.push(formatDuration(turn.durationMs));
	const tok = formatTokens(turn.tokens);
	if (tok) meta.push(`${tok} tok`);
	if (turn.cacheHitPct !== undefined) meta.push(`${turn.cacheHitPct}% cache`);
	const cost = formatCost(turn.costUsd);
	if (cost) meta.push(cost);
	if (turn.tools.length > 0) meta.push(`${turn.tools.length} tool calls`);
	if (turn.touchedFiles.length > 0) meta.push(`${turn.touchedFiles.length} files`);
	return meta.join(" · ");
}

export function createOutlineOverlayController(
	getData: () => OutlineViewData,
	cb: OutlineOverlayCallbacks,
	onChange: () => void,
	options?: { initialView?: "turns" | "errors" },
): OutlineOverlayController {
	const initialItems = getData().items;
	let selectedIndex = options?.initialView === "errors" ? 0 : Math.max(0, initialItems.length - 1);
	let scrollOffset = 0;
	let lastItemCount = initialItems.length;
	let detailMode = false;
	let compact = false;
	let errorsView = options?.initialView === "errors";
	let filterMode = false;
	let filterQuery = "";

	const getFilteredErrors = (items: readonly ResolvedOutlineTurn[]): OutlineToolErrorEntry[] => {
		const all = flattenToolErrors(items);
		const q = filterQuery.trim().toLowerCase();
		if (!q) return all;
		return all.filter(
			(e) =>
				e.tool.toLowerCase().includes(q) ||
				(e.target ?? "").toLowerCase().includes(q) ||
				e.snippet.toLowerCase().includes(q) ||
				e.output.toLowerCase().includes(q) ||
				e.topic.toLowerCase().includes(q),
		);
	};

	const clampTurnSelection = (filtered: readonly ResolvedOutlineTurn[]): void => {
		if (filtered.length === 0) {
			selectedIndex = 0;
			scrollOffset = 0;
			lastItemCount = 0;
			return;
		}
		if (
			!filterQuery &&
			filtered.length > lastItemCount &&
			selectedIndex >= Math.max(0, lastItemCount - 1)
		) {
			selectedIndex = filtered.length - 1;
		}
		lastItemCount = filtered.length;
		selectedIndex = Math.max(0, Math.min(filtered.length - 1, selectedIndex));
	};

	const getSnapshot = (maxVisibleItems = 12): OutlineOverlaySnapshot => {
		const d = getData();
		const filteredTurns = filterOutlineTurns(d.items, filterQuery);
		const filteredErrors = getFilteredErrors(d.items);

		if (errorsView) {
			if (filteredErrors.length === 0) {
				selectedIndex = 0;
				scrollOffset = 0;
			} else {
				selectedIndex = Math.max(0, Math.min(filteredErrors.length - 1, selectedIndex));
			}
		} else {
			clampTurnSelection(filteredTurns);
		}

		const listLen = errorsView ? filteredErrors.length : filteredTurns.length;
		const visibleWindow = Math.max(1, maxVisibleItems);
		if (selectedIndex < scrollOffset) {
			scrollOffset = selectedIndex;
		} else if (selectedIndex >= scrollOffset + visibleWindow) {
			scrollOffset = selectedIndex - visibleWindow + 1;
		}
		if (listLen <= visibleWindow) {
			scrollOffset = 0;
		} else {
			scrollOffset = Math.max(0, Math.min(listLen - visibleWindow, scrollOffset));
		}

		let maxDurMs = 1000;
		for (const item of filteredTurns) {
			if (item.turn.durationMs && item.turn.durationMs > maxDurMs) {
				maxDurMs = item.turn.durationMs;
			}
		}

		return {
			selectedIndex,
			scrollOffset,
			detailMode,
			compact,
			errorsView,
			filterMode,
			filterQuery,
			totalTurns: d.items.length,
			totalErrors: countToolErrors(d.items),
			filteredTurns,
			filteredErrors,
			selectedTurn: filteredTurns[selectedIndex],
			selectedError: filteredErrors[selectedIndex],
			maxDurMs,
			timingLabel: summarizeSessionTiming(d.items, d.allEntries, d.usageStats).label,
			refreshing: d.refreshing,
			status: d.status ?? "",
		};
	};

	const triggerJump = (): void => {
		const snap = getSnapshot();
		if (errorsView) {
			if (snap.selectedError) cb.onJump(snap.selectedError.userEntryId);
			return;
		}
		if (snap.selectedTurn) cb.onJump(snap.selectedTurn.turn.userEntryId);
	};

	const handleFilterEdit = (ev: SimpleInputEditEvent): void => {
		const cur = filterQuery;
		const from = Math.max(0, Math.min(cur.length, ev.from));
		const to = Math.max(from, Math.min(cur.length, ev.to));
		const next = `${cur.slice(0, from)}${ev.text.replace(/[\r\n\x00]/g, "")}${cur.slice(to)}`;
		if (next !== filterQuery) {
			filterQuery = next;
			selectedIndex = 0;
			scrollOffset = 0;
			onChange();
		}
	};

	const clearFilter = (): void => {
		filterQuery = "";
		selectedIndex = errorsView ? 0 : Math.max(0, getData().items.length - 1);
		scrollOffset = 0;
		onChange();
	};

	const handleKey = (key: SimpleKeyEvent): boolean => {
		if (key.kind === "release") return true;
		const id = key.id;

		if (filterMode) {
			if (id === "escape" || id === "enter" || id === "return") {
				filterMode = false;
				onChange();
				return true;
			}
			if (id === "ctrl+c") {
				cb.onClose();
				return true;
			}
			if (id === "backspace") {
				filterQuery = filterQuery.slice(0, -1);
				selectedIndex = 0;
				scrollOffset = 0;
				onChange();
				return true;
			}
			if (id === "ctrl+u") {
				filterQuery = "";
				selectedIndex = 0;
				scrollOffset = 0;
				onChange();
				return true;
			}
			const ch = key.text ?? (id.length === 1 ? id : "");
			if (ch.length === 1 && ch >= " " && ch <= "~") {
				filterQuery += ch;
				selectedIndex = 0;
				scrollOffset = 0;
				onChange();
				return true;
			}
			return true;
		}

		const snap = getSnapshot();
		const maxLen = errorsView ? snap.filteredErrors.length : snap.filteredTurns.length;

		if (id === "ctrl+c" || id === "q" || id === "shift+q") {
			cb.onClose();
			return true;
		}
		if (id === "escape") {
			if (detailMode) {
				detailMode = false;
			} else if (filterQuery) {
				filterQuery = "";
				selectedIndex = errorsView ? 0 : Math.max(0, getData().items.length - 1);
				scrollOffset = 0;
			} else {
				cb.onClose();
				return true;
			}
			onChange();
			return true;
		}
		if (id === "/" || key.text === "/") {
			filterMode = true;
			onChange();
			return true;
		}
		if (id === "c" || id === "shift+c") {
			compact = !compact;
			onChange();
			return true;
		}
		if (id === "r" || id === "shift+r") {
			cb.onRefresh();
			onChange();
			return true;
		}
		if (id === "e" || id === "shift+e") {
			errorsView = !errorsView;
			detailMode = false;
			scrollOffset = 0;
			selectedIndex = 0;
			onChange();
			return true;
		}
		if (id === "g" || id === "shift+g") {
			triggerJump();
			return true;
		}
		if (id === "enter" || id === "return") {
			detailMode = !detailMode;
			onChange();
			return true;
		}
		if (id === "down" || id === "j") {
			selectedIndex = Math.min(Math.max(0, maxLen - 1), selectedIndex + 1);
			onChange();
			return true;
		}
		if (id === "up" || id === "k") {
			selectedIndex = Math.max(0, selectedIndex - 1);
			onChange();
			return true;
		}
		if (id === "pageDown" || id === "pagedown" || id === "space" || key.text === " ") {
			selectedIndex = Math.min(Math.max(0, maxLen - 1), selectedIndex + 6);
			onChange();
			return true;
		}
		if (id === "pageUp" || id === "pageup") {
			selectedIndex = Math.max(0, selectedIndex - 6);
			onChange();
			return true;
		}
		if (id === "home") {
			selectedIndex = 0;
			scrollOffset = 0;
			onChange();
			return true;
		}
		if (id === "end") {
			selectedIndex = Math.max(0, maxLen - 1);
			onChange();
			return true;
		}
		return false;
	};

	return {
		getSnapshot,
		handleKey,
		handleFilterEdit,
		clearFilter,
		selectIndex: (index: number) => {
			selectedIndex = Math.max(0, index);
			onChange();
		},
		toggleCompact: () => {
			compact = !compact;
			onChange();
		},
		toggleErrorsView: () => {
			errorsView = !errorsView;
			detailMode = false;
			scrollOffset = 0;
			selectedIndex = 0;
			onChange();
		},
		toggleDetailMode: () => {
			detailMode = !detailMode;
			onChange();
		},
		triggerRefresh: () => {
			cb.onRefresh();
			onChange();
		},
		triggerJump,
		close: () => cb.onClose(),
		notifyDataChanged: () => onChange(),
	};
}
