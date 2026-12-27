/**
 * Pi workspace status bar: unified 2-row transparent Kitty Open Ribbon HUD
 * with Unicode/ANSI fallback and theme-reactive rendering.
 */

import type {
	ContextUsage,
	ExtensionAPI,
	ExtensionContext,
	ReadonlyFooterDataProvider,
	Theme,
	ThemeAppearance,
	ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	allocateImageId,
	deleteKittyImage,
	getCapabilities,
	getCellDimensions,
	hyperlink,
	renderImage,
	setCapabilityOverrides,
	setCellDimensions,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type CellDimensions,
	type ImageProtocol,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { basename, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { detectWorktreeTopologySync, type WorktreeTopology } from "../lib/worktree.ts";
import {
	formatHudSessionRight,
	renderHudCanvas,
	renderTextTelemetry,
	type HudSnapshot,
	type MetricHit,
	type MetricId,
	type WorkspaceInfo,
} from "./hud.ts";
import {
	AsyncGitStatusProbe,
	COST_ENTRY_TYPE,
	extractHeaderCost,
	extractStreamCost,
	formatCost,
	formatDuration,
	formatTokens,
	MAX_RATE_SAMPLES,
	measureSession,
	type GitStatusSummary,
	type LiveStreamState,
	type SessionMetrics,
} from "./telemetry.ts";
import {
	buildPiTernHudSnapshot,
	removePiTernHudSnapshotIfOwned,
	resolveTernHudPath,
	writePiTernHudSnapshotAtomic,
} from "./tern-hud.ts";

export type FooterMode = "hud" | "text" | "native";

/**
 * Compute the safe column budget for the Kitty HUD image.
 *
 * When `exact` is true (sub-pixel cell dimensions derived from `CSI 14 t`),
 * reserve a small ~2% safety margin because `CSI 14 t` can include pane
 * padding or leftover sub-cell pixels on fractional-DPI / zoomed terminals,
 * slightly widening `report.widthPx / termCols` relative to the true Kitty
 * cell grid. Otherwise, integer `CSI 16 t` rounding (up to ±0.5 px per axis)
 * can make a height-fitted `r=2` image 4–9% wider than `width` columns;
 * reserving that quantization margin prevents right-edge cropping without
 * distorting the aspect ratio.
 */
export function safeHudColumns(width: number, cell: CellDimensions, exact: boolean): number {
	if (width < 20) return width;
	if (exact) {
		const exactCols = Math.floor(width * 0.98);
		return Math.max(12, width >= 40 ? Math.min(width - 2, exactCols) : exactCols);
	}
	const w = Math.max(4, cell.widthPx);
	const h = Math.max(8, cell.heightPx);
	const worstRatio = ((w - 0.5) / (h + 0.5)) / (w / h);
	const factor = Math.max(0.90, Math.min(0.96, worstRatio));
	return Math.max(12, Math.floor(width * factor));
}

const WINDOW_PIXEL_SIZE_RE = /\x1b\[4;(\d+);(\d+)t/;

/** Parse a `CSI 14 t` window pixel dimension reply (`ESC [ 4 ; heightPx ; widthPx t`). */
export function parseWindowPixelSizeReport(data: string): { widthPx: number; heightPx: number } | undefined {
	const match = data.match(WINDOW_PIXEL_SIZE_RE);
	if (!match) return undefined;
	const heightPx = Number.parseInt(match[1]!, 10);
	const widthPx = Number.parseInt(match[2]!, 10);
	if (widthPx <= 0 || heightPx <= 0) return undefined;
	return { widthPx, heightPx };
}

const CHARS_PER_TOKEN = 4;
const STREAM_THROTTLE_MS = 1000;
const TOOL_TICK_MS = 30_000;
const CELL_QUERY_THROTTLE_MS = 150;
const GAP = " · ";

function clean(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim();
}

function fit(text: string, width: number): string {
	return width > 0 ? truncateToWidth(text, width, "…") : "";
}

function thinkingColor(level: string): ThemeColor {
	switch (level) {
		case "minimal":
			return "thinkingMinimal";
		case "low":
			return "thinkingLow";
		case "medium":
			return "thinkingMedium";
		case "high":
			return "thinkingHigh";
		case "xhigh":
			return "thinkingXhigh";
		case "max":
			return "thinkingMax";
		default:
			return "thinkingOff";
	}
}

function formatGitDelta(git: GitStatusSummary | undefined, theme: Theme): string {
	if (!git) return "";
	const parts: string[] = [];
	if (git.staged > 0) parts.push(theme.fg("success", `+${git.staged}`));
	if (git.modified > 0) parts.push(theme.fg("warning", `~${git.modified}`));
	if (git.untracked > 0) parts.push(theme.fg("muted", `?${git.untracked}`));
	if (git.ahead > 0) parts.push(theme.fg("mdLink", `↑${git.ahead}`));
	if (git.behind > 0) parts.push(theme.fg("warning", `↓${git.behind}`));
	return parts.join(" ");
}

function formatDetails(
	ctx: ExtensionContext,
	footerData: ReadonlyFooterDataProvider | undefined,
	metrics: SessionMetrics,
	live: LiveStreamState,
	git: GitStatusSummary | undefined,
	manualCompact: boolean,
	thinkingLevel: string,
	pendingCostUsd: number,
	focus?: MetricId,
): string {
	const session = ctx.sessionManager;
	const cwd = session.getCwd();
	const home = homedir();
	const shortCwd = cwd === home || cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd;
	const branch = footerData?.getGitBranch();
	const context = ctx.getContextUsage();
	const model = ctx.model;

	const lines: string[] = [];
	const pushContext = () => {
		const pct = context?.percent == null ? "unknown" : `${context.percent.toFixed(1)}%`;
		const cap = context?.contextWindow ?? model?.contextWindow;
		const tok = context?.tokens != null && cap ? ` (${formatTokens(context.tokens)} / ${formatTokens(cap)})` : "";
		const lp = metrics.latestPrompt;
		const comp =
			lp.cacheRead + lp.input + lp.cacheWrite + lp.output > 0
				? ` · latest: cache ${formatTokens(lp.cacheRead)}, in ${formatTokens(lp.input + lp.cacheWrite)}, out ${formatTokens(lp.output)}`
				: "";
		lines.push(
			`Context: ${pct}${tok} · ${manualCompact ? "manual compaction" : "auto compact"}${metrics.compactions ? ` · ${metrics.compactions} compactions` : ""}${comp}`,
		);
	};
	const pushCache = () => {
		const hit = metrics.latestCacheHit != null ? `${metrics.latestCacheHit.toFixed(1)}% latest` : "no turns yet";
		const overall = metrics.overallCacheHit != null ? ` (${metrics.overallCacheHit.toFixed(1)}% overall)` : "";
		const saved = metrics.cacheSavingsUsd >= 0.005 ? ` · saved ~${formatCost(metrics.cacheSavingsUsd)}` : "";
		const misses =
			metrics.cacheMisses > 0
				? ` · ${metrics.cacheMisses} ${metrics.cacheMisses === 1 ? "miss" : "misses"} (${formatTokens(metrics.cacheMissTokens)} re-billed)`
				: "";
		lines.push(
			`Cache: ${hit}${overall} · read ${formatTokens(metrics.cacheRead)} · write ${formatTokens(metrics.cacheWrite)}${saved}${misses}`,
		);
	};
	const pushThroughput = () => {
		const rate = live.streaming
			? live.liveTokPerSec != null
				? `~${live.liveTokPerSec.toFixed(0)} tok/s (streaming)`
				: "streaming"
			: live.lastTokPerSec != null
				? `${live.lastTokPerSec.toFixed(1)} tok/s (${live.lastOutputTokens ?? 0} out)`
				: "idle";
		const ttft = live.lastTtftMs != null ? ` · TTFT ${formatDuration(live.lastTtftMs)}` : "";
		const avg =
			live.recentRates.length >= 2
				? ` · avg ${(live.recentRates.reduce((a, b) => a + b, 0) / live.recentRates.length).toFixed(1)} tok/s (${live.recentRates.length} turns)`
				: "";
		lines.push(`Throughput: ${rate}${ttft}${avg}`);
	};
	const pushSession = () => {
		const elapsed = metrics.startedAtMs ? ` · elapsed ${formatDuration(Date.now() - metrics.startedAtMs)}` : "";
		const active = live.activeTools.length
			? ` · running: ${live.activeTools.map((t) => t.name).join(", ")}`
			: "";
		const cost = metrics.cost + pendingCostUsd;
		const costSummary = cost > 0 ? formatCost(cost) : `${formatTokens(metrics.totalTokens)} total tok`;
		lines.push(
			`Session: ${costSummary} · ↑${formatTokens(metrics.input)} uncached in · ↓${formatTokens(metrics.output)} out · ${metrics.turns} turns · ${metrics.toolCalls} tools${metrics.toolErrors ? ` (${metrics.toolErrors} errors)` : ""}${elapsed}${active}`,
		);
		if (focus === "session" && metrics.recentTools.length > 0) {
			const tail = metrics.recentTools
				.slice(-8)
				.map((t) => `${t.status === "error" ? "✗" : "✓"} ${t.name}`)
				.join("  ");
			lines.push(`Recent tools: ${tail}`);
		}
	};

	if (focus === "context") {
		pushContext();
		return lines.join("\n");
	}
	if (focus === "cache") {
		pushCache();
		return lines.join("\n");
	}
	if (focus === "throughput") {
		pushThroughput();
		return lines.join("\n");
	}
	if (focus === "session") {
		pushSession();
		return lines.join("\n");
	}

	const gitText = git
		? git.clean
			? "clean"
			: [
					git.staged ? `+${git.staged} staged` : "",
					git.modified ? `~${git.modified} modified` : "",
					git.untracked ? `?${git.untracked} untracked` : "",
					git.ahead ? `↑${git.ahead}` : "",
					git.behind ? `↓${git.behind}` : "",
				]
					.filter(Boolean)
					.join(" ")
		: "";
	const wt = detectWorktreeTopologySync(cwd);
	const wtTag = wt?.isLinkedWorktree ? `wt:${wt.slug}` : "";
	lines.push(clean([shortCwd, wtTag, branch, gitText, session.getSessionName()].filter(Boolean).join(GAP)));
	lines.push(
		clean(
			model
				? `${model.api === "pi-virtual" ? model.id : `${model.provider}/${model.id}`}${model.reasoning ? ` · thinking ${thinkingLevel}` : ""}`
				: "No model",
		),
	);
	pushContext();
	pushCache();
	pushThroughput();
	pushSession();
	return lines.join("\n");
}

function snapshotCacheKey(
	width: number,
	cell: { widthPx: number; heightPx: number },
	snap: HudSnapshot,
): string {
	const rightStatus = formatHudSessionRight(snap);
	return JSON.stringify([
		width,
		cell,
		snap.workspace,
		snap.contextPercent === null ? null : Math.round(snap.contextPercent * 10),
		snap.contextTokens,
		snap.contextWindow,
		snap.manualCompact,
		snap.usingSubscription,
		snap.pendingCostUsd,
		snap.metrics.cost,
		snap.metrics.totalTokens,
		snap.metrics.input,
		snap.metrics.output,
		snap.metrics.cacheRead,
		snap.metrics.cacheWrite,
		snap.metrics.cacheSavingsUsd,
		snap.metrics.latestCacheHit,
		snap.metrics.overallCacheHit,
		snap.metrics.recentCacheHits,
		snap.metrics.latestPrompt,
		snap.metrics.turns,
		snap.metrics.compactions,
		snap.metrics.toolCalls,
		snap.metrics.toolErrors,
		snap.live.streaming,
		snap.live.phase,
		snap.live.liveTokPerSec === undefined ? null : Math.max(1, Math.round(snap.live.liveTokPerSec / 5) * 5),
		snap.live.lastTokPerSec === undefined ? null : Math.round(snap.live.lastTokPerSec * 10),
		snap.live.lastTtftMs,
		snap.live.recentRates,
		rightStatus.text,
		rightStatus.active,
	]);
}

export default function (pi: ExtensionAPI) {
	let mode: FooterMode = "hud";
	let forcedKittyCapabilities = false;
	let renderedHudImageId: number | undefined;
	let savedImageProtocol: { tui: TUI; value: ImageProtocol } | undefined;
	let latestCtx: ExtensionContext | undefined;
	let footerData: ReadonlyFooterDataProvider | undefined;
	let activeTui: TUI | undefined;
	let toolTimer: ReturnType<typeof setInterval> | undefined;

	// Live stream & tool telemetry state
	let streamStart = 0;
	let firstTokenAt = 0;
	let streamedChars = 0;
	let lastLiveUpdate = 0;
	let pendingGatewayCost = 0;
	let completedActiveMs = 0;
	let activeSinceMs: number | null = null;
	let lastTernHudWriteMs = 0;
	const ternPaneId = process.env.TERN_PANE?.trim() || "";
	const ternHudPath = ternPaneId ? resolveTernHudPath(ternPaneId) : "";
	const live: LiveStreamState = {
		streaming: false,
		phase: "idle",
		liveTokPerSec: undefined,
		lastTokPerSec: undefined,
		lastOutputTokens: undefined,
		lastTtftMs: undefined,
		recentRates: [],
		activeTools: [],
	};

	const manualCompaction = () => pi.getSettings().compaction?.enabled === false;

	function publishTernHud(ctx: ExtensionContext | undefined, force: boolean): void {
		if (!ternHudPath || !ctx) return;
		const nowMs = Date.now();
		if (!force && nowMs - lastTernHudWriteMs < STREAM_THROTTLE_MS) return;
		lastTernHudWriteMs = nowMs;

		const metrics = measureSession(ctx.sessionManager, ctx.model, (p, id) => ctx.modelRegistry?.find(p, id)?.cost);
		const usage = ctx.getContextUsage();
		const snapshot = buildPiTernHudSnapshot({
			pid: process.pid,
			paneId: ternPaneId,
			nowMs,
			cwd: ctx.sessionManager.getCwd(),
			model: ctx.model?.id || ctx.model?.name || "",
			provider: ctx.model?.provider || "",
			thinkingLevel: pi.getThinkingLevel() || "",
			sessionName: ctx.sessionManager.getSessionName()?.trim() || "",
			contextPercent: usage?.percent ?? null,
			contextTokens: usage?.tokens ?? null,
			contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow ?? null,
			metrics,
			pendingCostUsd: pendingGatewayCost,
			live,
			activeMs: completedActiveMs,
			activeSinceMs,
		});
		try {
			writePiTernHudSnapshotAtomic(ternHudPath, snapshot);
		} catch {
			// Never disrupt Pi rendering if state dir is unavailable.
		}
	}

	const requestRender = (forceTernHud = false) => {
		activeTui?.requestRender();
		publishTernHud(latestCtx, forceTernHud);
	};

	const gitProbe = new AsyncGitStatusProbe(() => requestRender());
	function stopToolTimer() {
		if (toolTimer) {
			clearInterval(toolTimer);
			toolTimer = undefined;
		}
	}

	function syncToolTimer() {
		if (live.activeTools.length > 0 && activeTui) {
			if (!toolTimer) {
				toolTimer = setInterval(() => requestRender(), TOOL_TICK_MS);
				toolTimer.unref();
			}
		} else {
			stopToolTimer();
		}
	}

	function resetLiveStream() {
		streamStart = 0;
		firstTokenAt = 0;
		streamedChars = 0;
		lastLiveUpdate = 0;
		live.streaming = false;
		live.liveTokPerSec = undefined;
		live.phase = live.activeTools.length > 0 ? "tool" : "idle";
	}

	function canUseKittyImages(): boolean {
		const settings = pi.getSettings();
		if (settings.terminal?.showImages === false || settings.images?.blockImages) return false;
		return getCapabilities().images === "kitty";
	}

	function enableForcedKitty(): void {
		if (getCapabilities().images === "kitty") return;
		forcedKittyCapabilities = true;
		setCapabilityOverrides({ images: "kitty" });
	}

	function deleteRenderedHudImage(tui: TUI | undefined = activeTui): void {
		if (renderedHudImageId === undefined) return;
		const id = renderedHudImageId;
		renderedHudImageId = undefined;
		const writer = tui?.terminal?.write;
		if (typeof writer === "function") {
			try {
				writer.call(tui!.terminal, deleteKittyImage(id));
			} catch {
				// Ignore write errors if the terminal is already gone.
			}
		}
	}

	function clearForcedKitty(): void {
		if (!forcedKittyCapabilities) return;
		deleteRenderedHudImage();
		if (savedImageProtocol && "imageProtocol" in savedImageProtocol.tui) {
			(savedImageProtocol.tui as TUI & { imageProtocol?: ImageProtocol }).imageProtocol = savedImageProtocol.value;
		}
		savedImageProtocol = undefined;
		forcedKittyCapabilities = false;
		setCapabilityOverrides({});
	}

	let cachedWtCwd = "";
	let cachedWt: WorktreeTopology | null = null;
	function getWorktreeForCwd(cwd: string): WorktreeTopology | null {
		if (cwd !== cachedWtCwd) {
			cachedWtCwd = cwd;
			cachedWt = detectWorktreeTopologySync(cwd);
		}
		return cachedWt;
	}

	function buildWorkspaceInfo(
		width: number,
		ctx: ExtensionContext,
		data: ReadonlyFooterDataProvider,
	): WorkspaceInfo {
		const cwd = ctx.sessionManager.getCwd();
		const folder = clean(cwd === homedir() ? "~" : basename(cwd) || cwd) || "?";
		const wt = getWorktreeForCwd(cwd);
		const worktreeSlug = wt?.isLinkedWorktree ? clean(wt.slug) || undefined : undefined;
		const branch = clean(data.getGitBranch() ?? "") || undefined;
		const sessionName = clean(ctx.sessionManager.getSessionName() ?? "") || undefined;
		const model = ctx.model;
		const modelLabel = clean(
			model
				? model.api === "pi-virtual"
					? model.id
					: data.getAvailableProviderCount() > 1 && width >= 115
						? `${model.provider}/${model.id}`
						: model.id
				: "No model",
		);
		const level = pi.getThinkingLevel();
		const thinkingLevel = model?.reasoning && level !== "off" ? level : undefined;
		const activeTool = live.activeTools[0];
		const extensionStatus = [...data.getExtensionStatuses()].find(([key, value]) => key !== "throughput" && clean(value));
		const statusText = activeTool ? clean(activeTool.name) : clean(extensionStatus?.[1] ?? "");
		return {
			folder,
			worktreeSlug,
			branch,
			git: gitProbe.get(),
			sessionName,
			modelLabel,
			thinkingLevel,
			thinkingTone: thinkingLevel ? thinkingColor(thinkingLevel) : undefined,
			status: statusText ? { text: statusText, active: Boolean(activeTool) } : undefined,
		};
	}

	function renderTextHeaderLine(
		width: number,
		theme: Theme,
		ctx: ExtensionContext,
		ws: WorkspaceInfo,
	): string {
		const cwd = ctx.sessionManager.getCwd();
		const gap = theme.fg("borderMuted", GAP);
		const modelBudget = width < 10 ? 0 : Math.min(48, Math.floor(width * 0.44));
		let right = theme.fg("muted", fit(ws.modelLabel, modelBudget));
		if (ws.thinkingLevel && ws.thinkingTone && width >= 42) {
			right += gap + theme.fg(ws.thinkingTone, ws.thinkingLevel);
		}
		if (ws.status && width >= 80) {
			right = theme.fg(ws.status.active ? "accent" : "muted", fit(ws.status.text, Math.min(30, Math.floor(width / 5)))) + gap + right;
		}

		const rightWidth = visibleWidth(right);
		const leftBudget = rightWidth ? Math.max(0, width - rightWidth - 2) : width;
		const folderPrefix = ws.worktreeSlug ? theme.fg("accent", "wt:") : "";
		const folderCap = Math.max(1, Math.min(leftBudget, 32) - (ws.worktreeSlug ? 3 : 0));
		const folderText = folderPrefix + theme.fg("text", fit(ws.folder, folderCap));
		let left = getCapabilities().hyperlinks ? hyperlink(folderText, pathToFileURL(cwd).href) : folderText;
		const addLeft = (text: string, separator: string) => {
			if (text && visibleWidth(left + separator + text) <= leftBudget) left += separator + text;
		};
		if (ws.branch) {
			const branchBudget = Math.min(32, leftBudget - visibleWidth(left) - GAP.length);
			if (branchBudget >= 4) {
				addLeft(theme.fg("muted", fit(ws.branch, branchBudget)), gap);
				addLeft(formatGitDelta(ws.git, theme), " ");
			}
		}
		if (ws.sessionName && width >= 80) addLeft(theme.fg("dim", fit(ws.sessionName, 24)), gap);
		const line = rightWidth
			? left + " ".repeat(Math.max(0, width - rightWidth - visibleWidth(left))) + right
			: left;
		return truncateToWidth(line, width, "…");
	}

	function install(ctx: ExtensionContext) {
		if (ctx.mode !== "tui") return;
		latestCtx = ctx;
		gitProbe.setCwd(ctx.sessionManager.getCwd());
		if (mode === "native") {
			activeTui = undefined;
			stopToolTimer();
			ctx.ui.setFooter(undefined);
			return;
		}

		ctx.ui.setFooter((tui, theme, data) => {
			activeTui = tui;
			footerData = data;
			syncToolTimer();
			const unsubBranch = data.onBranchChange(() => {
				gitProbe.trigger(true);
				tui.requestRender();
			});

			const hudImageId = allocateImageId();
			if (forcedKittyCapabilities && "imageProtocol" in tui) {
				const altTui = tui as TUI & { imageProtocol?: ImageProtocol };
				if (!savedImageProtocol || savedImageProtocol.tui !== tui) {
					savedImageProtocol = { tui, value: altTui.imageProtocol ?? null };
				}
				altTui.imageProtocol = "kitty";
			}
			let metricsCache:
				| {
						sessionId: string;
						leaf: string | null;
						entryCount: number;
						model: ExtensionContext["model"];
						metrics: SessionMetrics;
						context?: ContextUsage;
				  }
				| undefined;
			let hudCache:
				| {
						key: string;
						colors: Theme["colors"];
						appearance: ThemeAppearance;
						sequence: string | undefined;
						rows: number;
						hits: MetricHit[];
				  }
				| undefined;
			let lastHits: MetricHit[] = [];
			let lastImageRows = 0;
			let lastViewportWidth = 0;
			let lastViewportRows = 0;
			let lastCellQueryAt = 0;
			let exactCell: CellDimensions | undefined;

			// Query exact sub-pixel cell aspect via CSI 14 t (window pixel area / grid size)
			// alongside CSI 16 t so fractional-DPI terminals (e.g. 1.5x Wayland) never crop
			// the right edge of the Kitty HUD due to integer cell-size rounding.
			const hasTermInput = typeof ctx.ui.onTerminalInput === "function";
			const unsubTermInput = hasTermInput
				? ctx.ui.onTerminalInput((input: string) => {
						const report = parseWindowPixelSizeReport(input);
						if (!report) return undefined;
						const termCols = tui.terminal?.columns ?? lastViewportWidth;
						const termRows = tui.terminal?.rows ?? lastViewportRows;
						if (termCols > 0 && termRows > 0) {
							const cur = getCellDimensions();
							const exactW = report.widthPx / termCols;
							const exactH = report.heightPx / termRows;
							if (
								exactW >= 4 &&
								exactW <= 64 &&
								exactH >= 8 &&
								exactH <= 128 &&
								exactW >= cur.widthPx * 0.6 &&
								exactW <= cur.widthPx * 1.6 &&
								exactH >= cur.heightPx * 0.6 &&
								exactH <= cur.heightPx * 1.6
							) {
								exactCell = { widthPx: exactW, heightPx: exactH };
								setCellDimensions(exactCell);
								hudCache = undefined;
								tui.requestRender();
							}
						}
						const remaining = input.replace(WINDOW_PIXEL_SIZE_RE, "");
						return remaining.length === 0 ? { consume: true } : { data: remaining };
					})
				: undefined;

			const queryWindowPixelSize = () => {
				if (mode !== "hud" || !canUseKittyImages() || !hasTermInput) return;
				const writer = tui.terminal?.write;
				if (typeof writer === "function") writer.call(tui.terminal, "\x1b[14t");
			};

			// Re-query terminal cell pixel dimensions (CSI 16 t + CSI 14 t) on resize / font-size
			// zoom because pi-tui only sends the query once on startup.
			const refreshCellSize = () => {
				if (mode !== "hud" || !canUseKittyImages()) return;
				const writer = tui.terminal?.write;
				if (typeof writer !== "function") return;
				const now = Date.now();
				if (now - lastCellQueryAt < CELL_QUERY_THROTTLE_MS) return;
				lastCellQueryAt = now;
				writer.call(tui.terminal, hasTermInput ? "\x1b[16t\x1b[14t" : "\x1b[16t");
			};
			process.stdout.on("resize", refreshCellSize);
			if (forcedKittyCapabilities) {
				refreshCellSize();
			} else {
				queryWindowPixelSize();
			}

			const getCachedMetrics = (currentCtx: ExtensionContext) => {
				const session = currentCtx.sessionManager;
				const leaf = session.getLeafId();
				const sessionId = session.getSessionId();
				const entryCount = session.getEntries().length;
				const model = currentCtx.model;
				if (
					!metricsCache ||
					metricsCache.leaf !== leaf ||
					metricsCache.sessionId !== sessionId ||
					metricsCache.entryCount !== entryCount ||
					metricsCache.model !== model
				) {
					metricsCache = {
						leaf,
						sessionId,
						entryCount,
						model,
						metrics: measureSession(session, model, (p, id) => currentCtx.modelRegistry?.find(p, id)?.cost),
						context: currentCtx.getContextUsage(),
					};
				}
				return metricsCache;
			};

			return {
				dispose() {
					unsubBranch();
					unsubTermInput?.();
					process.stdout.off("resize", refreshCellSize);
					if (renderedHudImageId === hudImageId) deleteRenderedHudImage(tui);
					if (activeTui === tui) {
						activeTui = undefined;
						stopToolTimer();
					}
				},
				invalidate() {
					hudCache = undefined;
				},
				render(width: number): string[] {
					lastHits = [];
					lastImageRows = 0;
					if (width < 1) return [];
					const currentCtx = latestCtx ?? ctx;
					gitProbe.setCwd(currentCtx.sessionManager.getCwd());
					const { metrics, context } = getCachedMetrics(currentCtx);
					const workspace = buildWorkspaceInfo(width, currentCtx, data);
					const usingSubscription = Boolean(
						currentCtx.model && currentCtx.modelRegistry?.isUsingOAuth?.(currentCtx.model),
					);
					const snapshot: HudSnapshot = {
						workspace,
						contextPercent: context?.percent ?? null,
						contextTokens: context?.tokens ?? null,
						contextWindow: context?.contextWindow ?? currentCtx.model?.contextWindow ?? null,
						manualCompact: manualCompaction(),
						metrics,
						pendingCostUsd: pendingGatewayCost,
						live,
						usingSubscription,
						nowMs: Date.now(),
					};
					const textFallback = () => [
						renderTextHeaderLine(width, theme, currentCtx, workspace),
						renderTextTelemetry(width, theme, snapshot),
					];
					if (mode !== "hud" || !canUseKittyImages() || width < 20) {
						if (renderedHudImageId === hudImageId) deleteRenderedHudImage(tui);
						return textFallback();
					}

					const termRows = tui.terminal?.rows ?? 0;
					if (lastViewportWidth !== 0 && (width !== lastViewportWidth || termRows !== lastViewportRows)) {
						refreshCellSize();
					}
					lastViewportWidth = width;
					lastViewportRows = termRows;

					const cell = getCellDimensions();
					const hasExactCell =
						exactCell !== undefined &&
						Math.abs(cell.widthPx - exactCell.widthPx) < 1e-4 &&
						Math.abs(cell.heightPx - exactCell.heightPx) < 1e-4;
					const hudCols = safeHudColumns(width, cell, hasExactCell);
					const cacheKey = snapshotCacheKey(hudCols, cell, snapshot);
					if (
						!hudCache ||
						hudCache.key !== cacheKey ||
						hudCache.colors !== theme.colors ||
						hudCache.appearance !== theme.appearance
					) {
						const rendered = renderHudCanvas(hudCols, cell, theme, snapshot);
						const image =
							rendered &&
							renderImage(rendered.pngBase64, rendered, {
								maxWidthCells: rendered.columns,
								maxHeightCells: rendered.rows,
								imageId: hudImageId,
								moveCursor: false,
							});
						hudCache = {
							key: cacheKey,
							colors: theme.colors,
							appearance: theme.appearance,
							sequence: image?.sequence,
							rows: image?.rows ?? 0,
							hits: rendered?.hits ?? [],
						};
					}

					if (!hudCache.sequence || hudCache.rows < 1) {
						if (renderedHudImageId === hudImageId) deleteRenderedHudImage(tui);
						return textFallback();
					}
					renderedHudImageId = hudImageId;
					lastHits = hudCache.hits;
					lastImageRows = hudCache.rows;
					return [hudCache.sequence, ...Array<string>(lastImageRows - 1).fill("")];
				},
				handleMouse(event: TuiMouseEvent) {
					if (event.type !== "click" || event.button !== "left") return;
					if (event.y < 0 || event.y >= lastImageRows) return;
					const hit = lastHits.find(({ startCol, endCol }) => event.x >= startCol && event.x < endCol);
					if (!hit) return;
					const currentCtx = latestCtx ?? ctx;
					const { metrics } = getCachedMetrics(currentCtx);
					currentCtx.ui.notify(
						formatDetails(
							currentCtx,
							data,
							metrics,
							live,
							gitProbe.get(),
							manualCompaction(),
							pi.getThinkingLevel(),
							pendingGatewayCost,
							hit.id === "workspace" ? undefined : hit.id,
						),
						"info",
					);
					return { handled: true };
				},
			};
		});
	}

	// Session & lifecycle hooks
	pi.on("session_start", (_, ctx) => {
		latestCtx = ctx;
		resetLiveStream();
		pendingGatewayCost = 0;
		completedActiveMs = 0;
		activeSinceMs = null;
		live.lastTokPerSec = undefined;
		live.lastOutputTokens = undefined;
		live.lastTtftMs = undefined;
		live.recentRates = [];
		live.activeTools = [];
		install(ctx);
		gitProbe.trigger(true);
		publishTernHud(ctx, true);
	});

	pi.on("session_tree", (_, ctx) => {
		latestCtx = ctx;
		requestRender(true);
	});

	pi.on("session_shutdown", () => {
		deleteRenderedHudImage();
		clearForcedKitty();
		stopToolTimer();
		gitProbe.dispose();
		activeTui = undefined;
		if (ternHudPath) {
			removePiTernHudSnapshotIfOwned(ternHudPath, process.pid);
		}
	});

	pi.on("model_select", (_, ctx) => {
		latestCtx = ctx;
		requestRender(true);
	});

	pi.on("thinking_level_select", (_, ctx) => {
		latestCtx = ctx;
		requestRender(true);
	});
	pi.on("after_provider_response", (event, ctx) => {
		latestCtx = ctx;
		// Fires before message_start: initialize per-request cost cleanly from headers (if present).
		pendingGatewayCost = extractHeaderCost(event.headers) ?? 0;
		if (pendingGatewayCost > 0) requestRender();
	});

	pi.on("provider_stream_event", (event, ctx) => {
		latestCtx = ctx;
		const streamCost = extractStreamCost(event.data);
		if (streamCost !== undefined) {
			pendingGatewayCost = streamCost;
			requestRender();
		}
	});

	pi.on("message_start", (event, ctx) => {
		latestCtx = ctx;
		if (event.message.role !== "assistant") return;
		resetLiveStream();
		streamStart = Date.now();
		if (activeSinceMs === null) activeSinceMs = streamStart;
		lastLiveUpdate = streamStart;
		live.streaming = true;
		live.phase = "streaming";
		requestRender(true);
	});
	pi.on("message_update", (event, ctx) => {
		latestCtx = ctx;
		if (!streamStart) return;
		const evt = event.assistantMessageEvent;
		if (evt.type === "thinking_start") live.phase = "thinking";
		else if (evt.type === "thinking_end" || evt.type === "text_start") live.phase = "streaming";
		if (evt.type !== "text_delta" && evt.type !== "thinking_delta" && evt.type !== "toolcall_delta") return;
		const now = Date.now();
		if (!firstTokenAt) {
			firstTokenAt = now;
			live.lastTtftMs = Math.max(1, firstTokenAt - streamStart);
		}
		streamedChars += evt.delta.length;
		if (now - lastLiveUpdate < STREAM_THROTTLE_MS) return;
		lastLiveUpdate = now;
		const elapsedSec = (now - (firstTokenAt || streamStart)) / 1000;
		if (elapsedSec > 0.05) {
			live.liveTokPerSec = streamedChars / CHARS_PER_TOKEN / elapsedSec;
			requestRender();
		}
	});

	pi.on("message_end", (event, ctx) => {
		latestCtx = ctx;
		if (event.message.role !== "assistant") return;
		const start = firstTokenAt || streamStart;
		const output = event.message.usage?.output ?? 0;
		const capturedCost = pendingGatewayCost;
		pendingGatewayCost = 0;
		const reportedCost = event.message.usage?.cost;
		const reportedTotal = reportedCost?.total ?? 0;
		if (capturedCost > 0 && !reportedCost?.totalFromProvider) {
			pi.appendEntry(COST_ENTRY_TYPE, {
				cost: capturedCost,
				...(reportedTotal > 0 ? { replacedCost: reportedTotal } : {}),
				provider: event.message.provider || ctx.model?.provider,
				model: event.message.model || ctx.model?.id,
			});
		}
		resetLiveStream();
		if (start > 0 && output > 0) {
			const elapsedSec = (Date.now() - start) / 1000;
			if (elapsedSec > 0.05) {
				const rate = output / elapsedSec;
				live.lastTokPerSec = rate;
				live.lastOutputTokens = output;
				live.recentRates.push(rate);
				if (live.recentRates.length > MAX_RATE_SAMPLES) live.recentRates.shift();
			}
		}
		requestRender(true);
	});

	pi.on("tool_execution_start", (event, ctx) => {
		latestCtx = ctx;
		const now = Date.now();
		if (activeSinceMs === null) activeSinceMs = now;
		live.activeTools.push({ id: event.toolCallId, name: event.toolName, startedAt: now });
		live.phase = "tool";
		syncToolTimer();
		requestRender(true);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		latestCtx = ctx;
		const idx = live.activeTools.findIndex((t) => t.id === event.toolCallId);
		if (idx >= 0) live.activeTools.splice(idx, 1);
		if (live.activeTools.length === 0) live.phase = live.streaming ? "streaming" : "idle";
		syncToolTimer();
		gitProbe.trigger(false);
		requestRender(true);
	});

	pi.on("turn_end", (_, ctx) => {
		latestCtx = ctx;
		if (activeSinceMs !== null) {
			completedActiveMs += Math.max(0, Date.now() - activeSinceMs);
			activeSinceMs = null;
		}
		gitProbe.trigger(false);
		requestRender(true);
	});
	const handleCommand = async (args: string, ctx: ExtensionContext) => {
		latestCtx = ctx;
		const next = args.trim().toLowerCase();
		if (next === "auto") {
			clearForcedKitty();
			mode = "hud";
			install(ctx);
			return;
		}
		if (next === "hud" || next === "ribbon" || next === "open" || next === "rich" || next === "compact" || next === "v2" || next === "2r") {
			enableForcedKitty();
			mode = "hud";
			install(ctx);
			return;
		}
		if (next === "text" || next === "txt") {
			clearForcedKitty();
			mode = "text";
			install(ctx);
			return;
		}
		if (next === "native") {
			clearForcedKitty();
			mode = "native";
			install(ctx);
			return;
		}
		if (next && next !== "details") {
			ctx.ui.notify("Use /status-bar [hud|auto|text|native|details]", "info");
			return;
		}

		const metrics = measureSession(ctx.sessionManager, ctx.model, (p, id) => ctx.modelRegistry?.find(p, id)?.cost);
		ctx.ui.notify(
			formatDetails(
				ctx,
				footerData,
				metrics,
				live,
				gitProbe.get(),
				manualCompaction(),
				pi.getThinkingLevel(),
				pendingGatewayCost,
			),
			"info",
		);
	};

	pi.registerCommand("status-bar", {
		description: "Show usage details or switch footer mode (hud, text, native)",
		handler: handleCommand,
	});
	pi.registerCommand("usage-footer", {
		description: "Alias for /status-bar [hud|text|native|details]",
		handler: handleCommand,
	});
}
