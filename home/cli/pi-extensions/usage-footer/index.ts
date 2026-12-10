/**
 * Kitty Graphics Protocol telemetry status bar for Pi.
 *
 * Combines a crisp native-text workspace/model/git header line with a full-width,
 * HiDPI anti-aliased Kitty Graphics Protocol telemetry deck (context arc gauge +
 * composition bar, cache hit area sparkline + dollar savings, live tok/s equalizer
 * + TTFT, and session cost + tool activity matrix).
 */

import type {
	ContextUsage,
	ExtensionAPI,
	ExtensionContext,
	ReadonlyFooterDataProvider,
	Theme,
	ThemeColor,
} from "@earendil-works/pi-coding-agent";
import {
	allocateImageId,
	getCapabilities,
	getCellDimensions,
	hyperlink,
	renderImage,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	type TUI,
	type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { basename, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
	renderHudCanvas,
	renderTextTelemetry,
	type CardId,
	type HudCardHit,
	type HudSnapshot,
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

export type FooterMode = "rich" | "compact" | "text" | "native";

const CHARS_PER_TOKEN = 4;
const STREAM_THROTTLE_MS = 250;
const TOOL_TICK_MS = 500;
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
	if (git.ahead > 0) parts.push(theme.fg("mdLinkUrl", `↑${git.ahead}`));
	if (git.behind > 0) parts.push(theme.fg("warning", `↓${git.behind}`));
	if (parts.length === 0) return theme.fg("dim", "✓");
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
	focus?: CardId,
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
		lines.push(
			`Cache: ${hit}${overall} · read ${formatTokens(metrics.cacheRead)} · write ${formatTokens(metrics.cacheWrite)}${saved}`,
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
		const costSummary = metrics.cost > 0 ? formatCost(metrics.cost) : `${formatTokens(metrics.totalTokens)} total tok`;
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
	lines.push(clean([shortCwd, branch, gitText, session.getSessionName()].filter(Boolean).join(GAP)));
	lines.push(
		clean(
			model
				? `${model.provider}/${model.id}${model.reasoning ? ` · thinking ${thinkingLevel}` : ""}`
				: "No model",
		),
	);
	pushContext();
	pushCache();
	pushThroughput();
	pushSession();
	return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
	let mode: FooterMode = "rich";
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
	const requestRender = () => activeTui?.requestRender();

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

	function effectiveMode(): FooterMode {
		if (mode === "native" || mode === "text") return mode;
		return canUseKittyImages() ? mode : "text";
	}

	function cycleMode(ctx: ExtensionContext) {
		const order: FooterMode[] = canUseKittyImages() ? ["rich", "compact", "text"] : ["text", "native"];
		const idx = order.indexOf(mode);
		mode = order[(idx + 1) % order.length]!;
		install(ctx);
	}

	function renderHeaderLine(
		width: number,
		theme: Theme,
		ctx: ExtensionContext,
		data: ReadonlyFooterDataProvider,
		activeMode: FooterMode,
	): { line: string; modeButton?: { startCol: number; endCol: number } } {
		const cwd = ctx.sessionManager.getCwd();
		const folderRaw = clean(cwd === homedir() ? "~" : basename(cwd) || cwd) || "?";
		const branch = clean(data.getGitBranch() ?? "");
		const sessionName = clean(ctx.sessionManager.getSessionName() ?? "");
		const wire = theme.fg("borderMuted", GAP);

		// Mode chip on far right (clickable in fullscreen)
		let modeChip = "";
		let modeChipWidth = 0;
		if (width >= 64) {
			const chipLabel = activeMode === "rich" ? "HUD" : activeMode === "compact" ? "2R" : "TXT";
			modeChip = theme.fg("dim", `[${chipLabel}]`);
			modeChipWidth = visibleWidth(modeChip);
		}

		// Right side segments: live phase, model, thinking level, extra extension statuses
		const rightParts: string[] = [];
		const activeTool = live.activeTools[0];
		if (activeTool && width >= 92) {
			rightParts.push(theme.style(`⚙ ${clean(activeTool.name)}`, { fg: "accent", bold: true }));
		} else if (live.streaming && width >= 92) {
			rightParts.push(
				theme.style(live.phase === "thinking" ? "◉ thinking" : "◉ streaming", { fg: "accent", bold: true }),
			);
		}

		// Surface non-throughput extension statuses (e.g. RACE) cleanly
		const extraStatuses: string[] = [];
		for (const [key, rawText] of data.getExtensionStatuses()) {
			if (key === "throughput") continue;
			const cleaned = clean(rawText);
			if (cleaned) extraStatuses.push(cleaned);
		}
		if (extraStatuses.length > 0 && width >= 72) {
			const badge = fit(extraStatuses[0]!, Math.min(30, Math.floor(width * 0.25)));
			rightParts.push(theme.fg("accent", badge));
		}

		const model = ctx.model;
		const modelLabel = clean(
			model
				? data.getAvailableProviderCount() > 1 && width >= 115
					? `${model.provider}/${model.id}`
					: model.id
				: "No model",
		);
		const modelBudget = Math.max(8, Math.min(40, Math.floor(width * 0.36)));
		rightParts.push(theme.style(fit(modelLabel, modelBudget), { fg: "text", bold: true }));

		if (model?.reasoning) {
			const level = pi.getThinkingLevel();
			rightParts.push(theme.style(`◈ ${level}`, { fg: thinkingColor(level), bold: level === "high" || level === "xhigh" }));
		}

		if (modeChip) rightParts.push(modeChip);

		// Assemble right side while respecting terminal width
		let rightText = "";
		for (const part of rightParts) {
			const candidate = rightText ? rightText + wire + part : part;
			if (visibleWidth(candidate) <= Math.max(12, width - 12) || !rightText) {
				rightText = candidate;
			}
		}
		if (visibleWidth(rightText) > width) {
			rightText = fit(rightText, width);
		}
		const rightWidth = visibleWidth(rightText);

		// Left side: clickable folder + git branch + git delta + session name
		const leftBudget = Math.max(0, width - rightWidth - 2);
		let leftText = "";
		if (leftBudget >= 4) {
			const folderMax = Math.min(24, leftBudget);
			const folderFitted = fit(folderRaw, folderMax);
			const styledFolder = theme.style(folderFitted, { fg: "accent", bold: true });
			leftText = getCapabilities().hyperlinks
				? hyperlink(styledFolder, pathToFileURL(cwd).href)
				: styledFolder;

			if (branch) {
				const remaining = leftBudget - visibleWidth(leftText) - GAP.length;
				if (remaining >= 5) {
					const branchFitted = fit(branch, Math.min(28, remaining));
					leftText += wire + theme.fg("mdLink", `⎇ ${branchFitted}`);
				}
			}

			const gitDelta = formatGitDelta(gitProbe.get(), theme);
			if (gitDelta && visibleWidth(leftText) + 1 + visibleWidth(gitDelta) <= leftBudget) {
				leftText += " " + gitDelta;
			}

			if (sessionName) {
				const remaining = leftBudget - visibleWidth(leftText) - GAP.length;
				if (remaining >= 6) {
					leftText += wire + theme.fg("muted", fit(sessionName, Math.min(24, remaining)));
				}
			}
		}

		const pad = Math.max(0, width - visibleWidth(leftText) - rightWidth);
		const line = leftText + " ".repeat(pad) + rightText;
		const modeButton =
			modeChipWidth > 0 && rightWidth <= width
				? { startCol: width - modeChipWidth, endCol: width }
				: undefined;
		return { line, modeButton };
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
						sequence: string | undefined;
						rows: number;
						hits: HudCardHit[];
				  }
				| undefined;
			let lastModeButton: { startCol: number; endCol: number } | undefined;
			let lastCardHits: HudCardHit[] = [];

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
						metrics: measureSession(session, model),
						context: currentCtx.getContextUsage(),
					};
				}
				return metricsCache;
			};

			return {
				dispose() {
					unsubBranch();
					if (activeTui === tui) activeTui = undefined;
					stopToolTimer();
				},
				invalidate() {
					hudCache = undefined;
				},
				render(width: number): string[] {
					if (width < 1) return [];
					const currentCtx = latestCtx ?? ctx;
					gitProbe.setCwd(currentCtx.sessionManager.getCwd());
					const { metrics, context } = getCachedMetrics(currentCtx);
					const activeMode = effectiveMode();
					const nowMs = Date.now();

					const header = renderHeaderLine(width, theme, currentCtx, data, activeMode);
					lastModeButton = header.modeButton;

					const contextWindow = context?.contextWindow ?? currentCtx.model?.contextWindow ?? null;
					const snap: HudSnapshot = {
						contextPercent: context?.percent ?? null,
						contextTokens: context?.tokens ?? null,
						contextWindow,
						manualCompact: manualCompaction(),
						metrics,
						pendingCostUsd: pendingGatewayCost,
						live,
						gitStatus: gitProbe.get(),
						usingSubscription: currentCtx.model?.provider === "kimi-coding",
						raceActive: data.getExtensionStatuses().has("race"),
						nowMs,
					};

					if (activeMode === "text" || width < 32) {
						lastCardHits = [];
						return [header.line, renderTextTelemetry(width, theme, snap)];
					}

					const hudRows: 2 | 3 = activeMode === "compact" ? 2 : 3;
					const cell = getCellDimensions();
					const pctKey = snap.contextPercent === null ? "n" : Math.round(snap.contextPercent * 2);
					const rateKey = live.streaming
						? `s:${Math.round(live.liveTokPerSec ?? 0)}:${live.phase}`
						: `i:${Math.round((live.lastTokPerSec ?? 0) * 10)}`;
					const toolKey = live.activeTools.length
						? live.activeTools.map((t) => `${t.name}:${Math.floor((nowMs - t.startedAt) / 1000)}`).join(",")
						: `${metrics.toolCalls}/${metrics.toolErrors}`;
					const elapsedBucket = metrics.startedAtMs ? Math.floor((nowMs - metrics.startedAtMs) / 30_000) : 0;
					const cacheKey = [
						width,
						hudRows,
						cell.widthPx,
						cell.heightPx,
						theme.appearance,
						pctKey,
						snap.contextTokens ?? "n",
						contextWindow ?? "n",
						snap.manualCompact ? 1 : 0,
						metrics.compactions,
						metrics.input,
						metrics.output,
						metrics.cacheRead,
						metrics.cacheWrite,
						(metrics.cost + pendingGatewayCost).toFixed(4),
						metrics.recentCacheHits.map((v) => Math.round(v)).join(","),
						rateKey,
						live.recentRates.map((v) => Math.round(v)).join(","),
						live.lastTtftMs ?? "n",
						toolKey,
						snap.raceActive ? 1 : 0,
						elapsedBucket,
					].join("|");

					if (!hudCache || hudCache.key !== cacheKey || hudCache.colors !== theme.colors) {
						const rendered = renderHudCanvas(width, hudRows, cell, theme, snap);
						const image = renderImage(
							rendered.pngBase64,
							{ widthPx: rendered.widthPx, heightPx: rendered.heightPx },
							{
								maxWidthCells: width,
								maxHeightCells: hudRows,
								imageId: hudImageId,
								moveCursor: false,
							},
						);
						hudCache = {
							key: cacheKey,
							colors: theme.colors,
							sequence: image?.sequence,
							rows: image?.rows ?? hudRows,
							hits: rendered.hits,
						};
					}

					if (!hudCache.sequence) {
						lastCardHits = [];
						return [header.line, renderTextTelemetry(width, theme, snap)];
					}

					lastCardHits = hudCache.hits;
					const lines = [header.line, hudCache.sequence];
					for (let r = 1; r < hudCache.rows; r++) lines.push("");
					return lines;
				},
				handleMouse(event: TuiMouseEvent) {
					if (event.type !== "click" || event.button !== "left") return;
					const currentCtx = latestCtx ?? ctx;
					if (event.y === 0 && lastModeButton && event.x >= lastModeButton.startCol && event.x < lastModeButton.endCol) {
						cycleMode(currentCtx);
						return { handled: true };
					}
					if (event.y >= 1 && lastCardHits.length > 0) {
						const hit = lastCardHits.find((card) => event.x >= card.startCol && event.x < card.endCol);
						if (hit) {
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
									hit.id,
								),
								"info",
							);
							return { handled: true };
						}
					}
					return;
				},
			};
		});
	}

	// Session & lifecycle hooks
	pi.on("session_start", (_, ctx) => {
		latestCtx = ctx;
		resetLiveStream();
		pendingGatewayCost = 0;
		live.lastTokPerSec = undefined;
		live.lastOutputTokens = undefined;
		live.lastTtftMs = undefined;
		live.recentRates = [];
		live.activeTools = [];
		install(ctx);
		gitProbe.trigger(true);
	});

	pi.on("session_tree", (_, ctx) => {
		latestCtx = ctx;
		requestRender();
	});

	pi.on("session_shutdown", () => {
		stopToolTimer();
		gitProbe.dispose();
		activeTui = undefined;
	});

	pi.on("model_select", (_, ctx) => {
		latestCtx = ctx;
		requestRender();
	});

	pi.on("thinking_level_select", (_, ctx) => {
		latestCtx = ctx;
		requestRender();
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
		lastLiveUpdate = streamStart;
		live.streaming = true;
		live.phase = "streaming";
		requestRender();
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
		const reportedTotal = event.message.usage?.cost?.total ?? 0;
		if (capturedCost > 0 && reportedTotal === 0) {
			pi.appendEntry(COST_ENTRY_TYPE, {
				cost: capturedCost,
				provider: ctx.model?.provider,
				model: ctx.model?.id,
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
		requestRender();
	});

	pi.on("tool_execution_start", (event, ctx) => {
		latestCtx = ctx;
		live.activeTools.push({ id: event.toolCallId, name: event.toolName, startedAt: Date.now() });
		live.phase = "tool";
		syncToolTimer();
		requestRender();
	});

	pi.on("tool_execution_end", (event, ctx) => {
		latestCtx = ctx;
		const idx = live.activeTools.findIndex((t) => t.id === event.toolCallId);
		if (idx >= 0) live.activeTools.splice(idx, 1);
		if (live.activeTools.length === 0) live.phase = live.streaming ? "streaming" : "idle";
		syncToolTimer();
		gitProbe.trigger(false);
		requestRender();
	});

	pi.on("turn_end", (_, ctx) => {
		latestCtx = ctx;
		gitProbe.trigger(false);
		requestRender();
	});

	const handleCommand = async (args: string, ctx: ExtensionContext) => {
		latestCtx = ctx;
		const next = args.trim().toLowerCase();
		if (next === "rich" || next === "auto") {
			mode = "rich";
			install(ctx);
			return;
		}
		if (next === "compact" || next === "2r") {
			mode = "compact";
			install(ctx);
			return;
		}
		if (next === "text" || next === "txt") {
			mode = "text";
			install(ctx);
			return;
		}
		if (next === "native") {
			mode = "native";
			install(ctx);
			return;
		}
		if (next && next !== "details") {
			ctx.ui.notify("Use /status-bar [rich|compact|text|native|details]", "info");
			return;
		}

		const metrics = measureSession(ctx.sessionManager, ctx.model);
		ctx.ui.notify(
			formatDetails(
				ctx,
				footerData,
				metrics,
				live,
				gitProbe.get(),
				manualCompaction(),
				pi.getThinkingLevel(),
			),
			"info",
		);
	};

	pi.registerCommand("status-bar", {
		description: "Kitty Graphics telemetry status bar: rich, compact, text, native, or details",
		handler: handleCommand,
	});
	pi.registerCommand("usage-footer", {
		description: "Alias for /status-bar [rich|compact|text|native|details]",
		handler: handleCommand,
	});
}
