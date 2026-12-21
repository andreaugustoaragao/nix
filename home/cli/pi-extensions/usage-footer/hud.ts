/**
 * Unified 2-row transparent Kitty Graphics Protocol Open Ribbon HUD
 * and Unicode/ANSI fallback for the Pi status bar.
 *
 * Every color is derived strictly from Pi's active `Theme` tokens so the
 * footer follows Pi's selected theme and the terminal's palette/appearance.
 */

import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { type CellDimensions, type RgbColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Canvas, lerpRgb, mixRgb, rgbOf, type FontWeight } from "./canvas.ts";
import {
	formatCost,
	formatDuration,
	formatTokens,
	type GitStatusSummary,
	type LiveStreamState,
	type SessionMetrics,
} from "./telemetry.ts";

export type MetricId = "workspace" | "context" | "cache" | "throughput" | "session";

export interface MetricHit {
	id: MetricId;
	startCol: number;
	endCol: number;
}

export interface WorkspaceInfo {
	folder: string;
	worktreeSlug?: string;
	branch?: string;
	git?: GitStatusSummary;
	sessionName?: string;
	modelLabel: string;
	thinkingLevel?: string;
	thinkingTone?: ThemeColor;
	status?: { text: string; active: boolean };
}

export interface HudSnapshot {
	workspace: WorkspaceInfo;
	contextPercent: number | null;
	contextTokens: number | null;
	contextWindow: number | null;
	manualCompact: boolean;
	metrics: SessionMetrics;
	pendingCostUsd: number;
	live: LiveStreamState;
	usingSubscription?: boolean;
	nowMs: number;
}

export interface RenderedHudCanvas {
	pngBase64: string;
	widthPx: number;
	heightPx: number;
	columns: number;
	rows: number;
	hits: MetricHit[];
}

export interface HudTypography {
	cellH: number;
	em: number;
	heroH: number;
	bodyH: number;
	metaH: number;
	heroStroke: number;
	bodyStroke: number;
	metaStroke: number;
	heroWeight: FontWeight;
	bodyWeight: FontWeight;
	metaWeight: FontWeight;
}

/**
 * Average cap-height / cell-height ratio of monospace terminal fonts
 * (FiraCode: 0.574, CaskaydiaMono: 0.597, JetBrainsMono: 0.553).
 * Anchoring HUD text to `em = cellH * TERMINAL_CAP_RATIO` sizes HUD fonts
 * in direct proportion to the active terminal font size.
 */
export const TERMINAL_CAP_RATIO = 0.575;

/** Derive HUD font heights and stroke weights directly from the terminal cell height. */
export function computeHudTypography(cellHeightPx: number, supersample: number): HudTypography {
	const cellH = Math.max(12, cellHeightPx) * supersample;
	const em = cellH * TERMINAL_CAP_RATIO;
	const heroH = em * 0.98;
	const bodyH = em * 0.86;
	const metaH = em * 0.76;
	return {
		cellH,
		em,
		heroH,
		bodyH,
		metaH,
		heroStroke: Math.max(0.95 * supersample, heroH * 0.132),
		bodyStroke: Math.max(0.85 * supersample, bodyH * 0.108),
		metaStroke: Math.max(0.85 * supersample, metaH * 0.112),
		heroWeight: "semibold",
		bodyWeight: "medium",
		metaWeight: "medium",
	};
}

export interface Palette {
	isLight: boolean;
	divider: RgbColor;
	track: RgbColor;
	text: RgbColor;
	label: RgbColor;
	muted: RgbColor;
	dim: RgbColor;
	accent: RgbColor;
	success: RgbColor;
	warning: RgbColor;
	error: RgbColor;
	blue: RgbColor;
	teal: RgbColor;
}

/**
 * Derive every raster color strictly from Pi's live Theme tokens so the
 * footer automatically tracks Pi themes (dark, light, gruvbox, custom)
 * and terminal themes (`system` / light-dark auto-switching).
 */
export function buildPalette(theme: Theme): Palette {
	const c = theme.colors;
	const isLight = theme.appearance === "light";
	return {
		isLight,
		divider: rgbOf(c.borderMuted),
		track: mixRgb(c.borderMuted, c.toolPendingBg, isLight ? 0.34 : 0.44),
		text: rgbOf(c.text),
		label: mixRgb(c.muted, c.text, isLight ? 0.36 : 0.32),
		muted: rgbOf(c.muted),
		dim: rgbOf(c.dim),
		accent: rgbOf(c.accent),
		success: rgbOf(c.success),
		warning: rgbOf(c.warning),
		error: rgbOf(c.error),
		// Semantic series tokens that remain distinct across system, dark, light, and gruvbox themes:
		blue: rgbOf(c.mdLink),
		teal: rgbOf(c.thinkingMedium),
	};
}

export function contextTone(percent: number | null): ThemeColor {
	if (percent === null) return "dim";
	if (percent >= 90) return "error";
	if (percent >= 70) return "warning";
	return "accent";
}

function contextColor(percent: number | null, p: Palette): RgbColor {
	if (percent === null) return p.dim;
	if (percent >= 90) return p.error;
	if (percent >= 70) return p.warning;
	return p.accent;
}

function cacheColor(hit: number | undefined, p: Palette): RgbColor {
	if (hit === undefined) return p.dim;
	if (hit >= 75) return p.success;
	if (hit >= 40) return p.accent;
	return p.warning;
}

interface ZoneRect {
	id: MetricId;
	x: number;
	y: number;
	w: number;
	h: number;
	startCol: number;
	endCol: number;
}

function visibleZones(cols: number): { id: MetricId; weight: number }[] {
	if (cols >= 104) {
		return [
			{ id: "workspace", weight: 1.18 },
			{ id: "context", weight: 1.16 },
			{ id: "cache", weight: 0.96 },
			{ id: "throughput", weight: 0.92 },
			{ id: "session", weight: 0.92 },
		];
	}
	if (cols >= 78) {
		return [
			{ id: "workspace", weight: 1.20 },
			{ id: "context", weight: 1.18 },
			{ id: "cache", weight: 0.96 },
			{ id: "session", weight: 0.94 },
		];
	}
	if (cols >= 52) {
		return [
			{ id: "workspace", weight: 1.22 },
			{ id: "context", weight: 1.18 },
			{ id: "cache", weight: 0.96 },
		];
	}
	if (cols >= 32) {
		return [
			{ id: "workspace", weight: 1.15 },
			{ id: "context", weight: 1.15 },
		];
	}
	return [{ id: "workspace", weight: 1 }];
}

function layoutZones(
	cols: number,
	canvasW: number,
	canvasH: number,
	padX: number,
	padTop: number,
	padBottom: number,
	gap: number,
): ZoneRect[] {
	const specs = visibleZones(cols);
	const availW = canvasW - padX * 2 - gap * (specs.length - 1);
	const totalWeight = specs.reduce((acc, item) => acc + item.weight, 0);
	const h = canvasH - padTop - padBottom;
	const rects: ZoneRect[] = [];
	let curX = padX;
	for (let i = 0; i < specs.length; i++) {
		const spec = specs[i]!;
		const w = i === specs.length - 1 ? canvasW - padX - curX : Math.round((availW * spec.weight) / totalWeight);
		rects.push({
			id: spec.id,
			x: curX,
			y: padTop,
			w,
			h,
			startCol: Math.floor((curX / canvasW) * cols),
			endCol: Math.ceil(((curX + w) / canvasW) * cols),
		});
		curX += w + gap;
	}
	return rects;
}

/** Horizontal stacked composition bar. */
function drawCompositionBar(
	canvas: Canvas,
	x: number,
	y: number,
	w: number,
	h: number,
	fillRatio: number,
	segments: readonly { value: number; color: RgbColor }[],
	fallbackColor: RgbColor,
	p: Palette,
	cellH: number,
): void {
	if (w < 8 || h < 2) return;
	const r = h / 2;
	canvas.fillRoundedRect(x, y, w, h, r, p.track, p.isLight ? 0.65 : 0.72);
	const clamped = Math.max(0, Math.min(1, fillRatio));
	const fillW = Math.round(w * clamped);
	if (fillW < 3) return;
	const active = segments.filter((seg) => seg.value > 0);
	const total = active.reduce((acc, seg) => acc + seg.value, 0);
	if (total > 0) {
		let sx = x;
		const segGap = Math.max(1, Math.round(0.045 * cellH));
		for (let i = 0; i < active.length; i++) {
			const seg = active[i]!;
			const sw =
				i === active.length - 1
					? Math.max(1, x + fillW - sx)
					: Math.max(2, Math.round((fillW * seg.value) / total));
			if (sw > 0 && sx < x + fillW) {
				canvas.fillRoundedRect(sx, y, Math.min(sw, x + fillW - sx), h, r, seg.color, 0.94);
				sx += sw + segGap;
			}
		}
	} else {
		canvas.fillRoundedRect(x, y, fillW, h, r, fallbackColor, 0.92);
	}
}

/** Radial 270° context arc gauge with 70%/90% threshold ticks and centered percentage. */
function drawContextArc(
	canvas: Canvas,
	cx: number,
	cy: number,
	radius: number,
	thickness: number,
	pct: number | null,
	tone: RgbColor,
	p: Palette,
	t: HudTypography,
): void {
	const startRad = 0.75 * Math.PI;
	const totalSweep = 1.5 * Math.PI;

	canvas.drawArc(cx, cy, radius, thickness, startRad, totalSweep, () => p.track, p.isLight ? 0.70 : 0.78);

	for (const [mark, col] of [
		[0.7, p.warning],
		[0.9, p.error],
	] as const) {
		const ang = startRad + totalSweep * mark;
		const r1 = radius + thickness * 0.56;
		const r2 = radius + thickness * 1.04;
		canvas.drawSegment(
			cx + Math.cos(ang) * r1,
			cy + Math.sin(ang) * r1,
			cx + Math.cos(ang) * r2,
			cy + Math.sin(ang) * r2,
			Math.max(1.1, 0.04 * t.cellH),
			col,
			0.78,
		);
	}

	if (pct !== null && pct > 0.2) {
		const ratio = Math.max(0.01, Math.min(1, pct / 100));
		const sweep = totalSweep * ratio;
		canvas.drawArc(
			cx,
			cy,
			radius,
			thickness,
			startRad,
			sweep,
			(posT) => {
				const pos = posT * ratio;
				if (pos < 0.55) return lerpRgb(p.teal, p.accent, pos / 0.55);
				if (pos < 0.82) return lerpRgb(p.accent, p.warning, (pos - 0.55) / 0.27);
				return lerpRgb(p.warning, p.error, (pos - 0.82) / 0.18);
			},
			0.98,
		);
		const endAng = startRad + sweep;
		const ex = cx + Math.cos(endAng) * radius;
		const ey = cy + Math.sin(endAng) * radius;
		canvas.fillGlow(ex, ey, thickness * 0.35, thickness * 1.55, tone, 0.45);
		canvas.fillCircle(ex, ey, thickness * 0.38, p.isLight ? tone : p.text, 0.92);
	}

	const pctStr = pct === null ? "—" : `${Math.round(pct)}%`;
	const innerLimit = Math.max(4, (radius - thickness * 0.55) * 1.72);
	const rawPctH = pctStr.length >= 4 ? t.metaH * 0.84 : t.metaH;
	const rawW = canvas.measureText(pctStr, rawPctH, 0.06, t.heroWeight);
	const pctH = rawW > innerLimit ? rawPctH * (innerLimit / rawW) : rawPctH;
	const pctStroke = Math.max(t.metaStroke, pctH * 0.13);
	canvas.drawTextCentered(pctStr, cx, cy - pctH * 0.48, pctH, pctStroke, p.text, 1, 0.06, t.heroWeight);
}

/** Rounded bar equalizer rendering only real turn samples (no empty placeholder bars). */
function drawThroughputBars(
	canvas: Canvas,
	x: number,
	y: number,
	w: number,
	h: number,
	bars: readonly number[],
	streaming: boolean,
	p: Palette,
	t: HudTypography,
): void {
	if (w < 14 || h < 8) return;
	const u = t.cellH;
	if (bars.length === 0) {
		canvas.drawDashedHLine(x, x + w, y + h - Math.max(2, 0.07 * u), Math.round(0.09 * u), Math.round(0.11 * u), p.divider, 0.35);
		if (h >= t.metaH * 1.15) {
			canvas.drawTextCentered("idle", x + w / 2, y + (h - t.metaH) / 2, t.metaH, t.metaStroke, p.muted, 0.72, 0.14);
		}
		return;
	}

	const maxSlots = 16;
	const shown = bars.slice(-maxSlots);
	const peak = Math.max(20, ...shown);
	const avg = shown.reduce((a, b) => a + b, 0) / shown.length;

	if (shown.length >= 2) {
		const avgY = y + h - (avg / peak) * h;
		canvas.drawDashedHLine(x, x + w, avgY, Math.round(0.09 * u), Math.round(0.09 * u), p.dim, 0.42);
	}

	const gap = Math.max(2, Math.round(0.07 * u));
	const slotCount = Math.max(shown.length, 12);
	const slotW = (w - gap * (slotCount - 1)) / slotCount;
	const barW = Math.max(2.5, Math.min(slotW, 0.68 * u));
	const step = barW + gap;
	const groupW = shown.length * barW + (shown.length - 1) * gap;
	const startX = x + Math.max(0, w - groupW);

	for (let i = 0; i < shown.length; i++) {
		const val = shown[i]!;
		const ratio = Math.max(0.10, Math.min(1, val / peak));
		const bh = Math.max(3, Math.round(ratio * h));
		const bx = startX + i * step;
		const by = y + h - bh;
		const isLatest = i === shown.length - 1;
		const col = isLatest && streaming ? p.accent : lerpRgb(p.teal, p.success, ratio);
		canvas.fillRoundedRect(bx, by, barW, bh, Math.min(barW / 2, 0.07 * u), col, isLatest ? 0.98 : 0.74);
		if (isLatest && streaming) {
			canvas.fillGlow(bx + barW / 2, by + 0.06 * u, 0.03 * u, 0.16 * u, p.accent, 0.45);
		}
	}
}

/** Session Input vs Output proportion bar (blue = uncached in, accent = generated out). */
function drawSessionIoBar(
	canvas: Canvas,
	x: number,
	y: number,
	w: number,
	h: number,
	m: SessionMetrics,
	p: Palette,
	cellH: number,
): void {
	const total = m.input + m.output;
	drawCompositionBar(
		canvas,
		x,
		y,
		w,
		h,
		total > 0 ? 1 : 0,
		[
			{ value: m.input, color: p.blue },
			{ value: m.output, color: p.accent },
		],
		p.blue,
		p,
		cellH,
	);
}

function sessionHeroLabel(snap: HudSnapshot): { text: string; unit?: string; dim?: boolean } {
	const totalCost = snap.metrics.cost + snap.pendingCostUsd;
	if (totalCost > 0) return { text: formatCost(totalCost) };
	if (snap.usingSubscription) return { text: "SUB" };
	if (snap.metrics.totalTokens > 0) return { text: formatTokens(snap.metrics.totalTokens), unit: "tok" };
	return { text: "$0.00", dim: true };
}

/**
 * Coarse, flicker-free status label for Zone 5 (right top of the Kitty PNG).
 *
 * Pi's alt-screen renderer deletes and re-uploads every Kitty image whenever a
 * single pixel of the footer PNG changes, so putting sub-second or 1-second
 * counters in the PNG causes full-screen flicker on every spinner tick.
 * Keep the PNG label stable across seconds (active tool name, plus minute-level
 * elapsed only once a tool or session reaches >= 1m).
 */
export function formatHudSessionRight(snap: HudSnapshot): { text: string; active: boolean } {
	const activeTool = snap.live.activeTools[0];
	if (activeTool) {
		const elapsedMs = Math.max(0, snap.nowMs - activeTool.startedAt);
		const name = activeTool.name.slice(0, 10);
		const extra = snap.live.activeTools.length > 1 ? ` +${snap.live.activeTools.length - 1}` : "";
		if (elapsedMs >= 60_000) {
			return { text: `${name}${extra} ${formatCoarseMinutes(elapsedMs)}`, active: true };
		}
		return { text: `${name}${extra}`, active: true };
	}
	if (snap.metrics.startedAtMs !== undefined) {
		const elapsedMs = Math.max(0, snap.nowMs - snap.metrics.startedAtMs);
		return { text: formatCoarseMinutes(elapsedMs), active: false };
	}
	return { text: "", active: false };
}

function formatCoarseMinutes(ms: number): string {
	const totalMins = Math.floor(ms / 60_000);
	if (totalMins < 1) return "<1m";
	if (totalMins < 60) return `${totalMins}m`;
	const hrs = Math.floor(totalMins / 60);
	const rem = totalMins % 60;
	return rem > 0 ? `${hrs}h${rem}m` : `${hrs}h`;
}

function formatRate(rate: number | undefined, streaming: boolean): string {
	if (rate === undefined) return "—";
	if (streaming) return `~${Math.max(1, Math.round(rate / 5) * 5)}`;
	return rate >= 100 ? `${Math.round(rate)}` : rate.toFixed(1);
}

function drawWorkspaceZone(
	canvas: Canvas,
	left: number,
	right: number,
	top: number,
	row2Base: number,
	ws: WorkspaceInfo,
	theme: Theme,
	p: Palette,
	t: HudTypography,
): void {
	const u = t.cellH;
	const availW = right - left;
	if (availW < 0.7 * u) return;

	const folderH = t.heroH;
	const branchH = t.bodyH;
	const deltaH = t.bodyH;
	const modelH = t.bodyH;
	const thinkH = t.bodyH;
	const row1Base = top + folderH;

	const deltaTokens: { text: string; color: RgbColor }[] = [];
	if (ws.git) {
		if (ws.git.staged > 0) deltaTokens.push({ text: `+${ws.git.staged}`, color: p.success });
		if (ws.git.modified > 0) deltaTokens.push({ text: `~${ws.git.modified}`, color: p.warning });
		if (ws.git.untracked > 0) deltaTokens.push({ text: `?${ws.git.untracked}`, color: p.muted });
		if (ws.git.ahead > 0) deltaTokens.push({ text: `↑${ws.git.ahead}`, color: p.blue });
		if (ws.git.behind > 0) deltaTokens.push({ text: `↓${ws.git.behind}`, color: p.warning });
	}
	const tokenGap = 0.16 * u;
	let deltaTotalW = 0;
	for (let i = 0; i < deltaTokens.length; i++) {
		deltaTotalW += canvas.measureText(deltaTokens[i]!.text, deltaH, 0.11, t.bodyWeight);
		if (i > 0) deltaTotalW += tokenGap;
	}
	const showDelta = deltaTotalW > 0 && deltaTotalW + 1.6 * u <= availW;
	const row1LeftMax = showDelta ? right - deltaTotalW - 0.28 * u : right;

	const folderBudget = ws.branch
		? Math.min(row1LeftMax - left, Math.max(1.5 * u, (row1LeftMax - left) * 0.56))
		: row1LeftMax - left;
	const folderLabel = ws.worktreeSlug ? `wt:${ws.folder}` : ws.folder;
	const folderFit = canvas.truncateText(folderLabel, folderBudget, folderH, 0.11, t.heroWeight);
	const curX = left + canvas.drawText(folderFit, left, top, folderH, t.heroStroke, ws.worktreeSlug ? p.blue : p.text, 1, 0.11, t.heroWeight);

	if (ws.branch) {
		const dotR = Math.max(1.3, 0.045 * u);
		const dotX = curX + 0.18 * u;
		const branchX = dotX + 0.18 * u;
		const branchBudget = row1LeftMax - branchX;
		if (branchBudget >= 0.7 * u) {
			const branchFit = canvas.truncateText(ws.branch, branchBudget, branchH, 0.12, t.bodyWeight);
			if (branchFit) {
				canvas.fillCircle(dotX, row1Base - branchH * 0.45, dotR, p.muted, 0.72);
				canvas.drawText(branchFit, branchX, row1Base - branchH, branchH, t.bodyStroke, p.muted, 0.96, 0.12, t.bodyWeight);
			}
		}
	}

	if (showDelta) {
		let dx = right - deltaTotalW;
		const dy = row1Base - deltaH;
		for (let i = 0; i < deltaTokens.length; i++) {
			const tok = deltaTokens[i]!;
			dx += canvas.drawText(tok.text, dx, dy, deltaH, t.bodyStroke, tok.color, 0.98, 0.11, t.bodyWeight) + tokenGap;
		}
	}

	const row2Y = row2Base - modelH;
	const thinkStr = ws.thinkingLevel && ws.thinkingLevel !== "off" ? ws.thinkingLevel : "";
	const thinkW = thinkStr ? canvas.measureText(thinkStr, thinkH, 0.11, t.bodyWeight) : 0;
	const showThink = thinkW > 0 && thinkW + 1.4 * u <= availW;
	const row2RightLimit = showThink ? right - thinkW - 0.30 * u : right;

	const extra = ws.status?.text
		? { text: ws.status.text, color: ws.status.active ? p.accent : p.muted, liveDot: ws.status.active }
		: ws.sessionName
			? { text: ws.sessionName, color: p.dim, liveDot: false }
			: undefined;

	const modelBudget = row2RightLimit - left;
	const modelFit = canvas.truncateText(ws.modelLabel, modelBudget, modelH, 0.11, t.bodyWeight);
	const modelEndX = left + canvas.drawText(modelFit, left, row2Y, modelH, t.bodyStroke, p.label, 0.96, 0.11, t.bodyWeight);

	if (extra) {
		const sepGap = 0.18 * u;
		const dotR = Math.max(1.3, 0.045 * u);
		const extraStart = extra.liveDot ? modelEndX + 0.38 * u : modelEndX + sepGap * 2;
		const extraBudget = row2RightLimit - extraStart;
		if (extraBudget >= 1.2 * u) {
			const extraFit = canvas.truncateText(extra.text, extraBudget, t.metaH, 0.12, t.metaWeight);
			if (extraFit) {
				const extraY = row2Base - t.metaH;
				if (extra.liveDot) {
					const dcx = modelEndX + 0.20 * u;
					const dcy = extraY + t.metaH * 0.5;
					canvas.fillGlow(dcx, dcy, 0.03 * u, 0.12 * u, extra.color, 0.48);
					canvas.fillCircle(dcx, dcy, Math.max(1.6, 0.055 * u), extra.color, 1);
				} else {
					canvas.fillCircle(modelEndX + sepGap, extraY + t.metaH * 0.5, dotR, p.dim, 0.65);
				}
				canvas.drawText(extraFit, extraStart, extraY, t.metaH, t.metaStroke, extra.color, 0.94, 0.12, t.metaWeight);
			}
		}
	}

	if (showThink) {
		const thinkColor = ws.thinkingTone ? rgbOf(theme.colors[ws.thinkingTone]) : p.accent;
		canvas.drawTextRight(thinkStr, right, row2Base - thinkH, thinkH, t.bodyStroke, thinkColor, 0.98, 0.11, t.bodyWeight);
	}
}

/** Render the unified 2-row transparent Open Ribbon HUD at native/2x HiDPI resolution. */
export function renderHudCanvas(
	cols: number,
	cell: CellDimensions,
	theme: Theme,
	snap: HudSnapshot,
): RenderedHudCanvas | undefined {
	if (cols < 12) return undefined;
	const rows = 2;
	const nativeW = Math.max(64, Math.floor(cols * cell.widthPx));
	const nativeH = Math.max(24, Math.ceil(rows * cell.heightPx));
	// 2x supersample 1x-DPI terminals (cellH < 28, nativeH < 56) up to 240 cols;
	// HiDPI/Retina terminals (nativeH >= 56) already have physical pixel density
	// and exact analytic TrueType coverage, keeping Kitty PNG payloads ~4x smaller.
	const ss = nativeH < 56 && nativeW * 2 <= 4800 ? 2 : 1;
	const widthPx = nativeW * ss;
	const heightPx = nativeH * ss;
	const t = computeHudTypography(nativeH / rows, ss);
	const u = t.cellH;

	const canvas = new Canvas(widthPx, heightPx);
	const p = buildPalette(theme);

	// Whisper-thin top rule separating composer from the transparent chart ribbon.
	const ruleY = Math.max(1, 0.03 * u);
	const ruleW = Math.max(1, 0.03 * u);
	canvas.drawSegment(0.06 * u, ruleY, widthPx - 0.06 * u, ruleY, ruleW, p.divider, 0.24);

	const padX = Math.max(3, Math.round(0.14 * u));
	const padTop = Math.max(3, Math.round(0.11 * u));
	const padBottom = Math.max(3, Math.round(0.09 * u));
	const gap = Math.max(10, Math.round(0.52 * u));
	const rects = layoutZones(cols, widthPx, heightPx, padX, padTop, padBottom, gap);
	const hasSessionZone = rects.some((r) => r.id === "session");

	// Subtle vertical hairline dividers between open zones.
	for (let i = 0; i < rects.length - 1; i++) {
		const a = rects[i]!;
		const b = rects[i + 1]!;
		const dx = (a.x + a.w + b.x) / 2;
		canvas.drawSegment(dx, a.y + 0.08 * u, dx, a.y + a.h - 0.08 * u, ruleW, p.divider, 0.34);
	}

	const row1Y = padTop;
	const row1Base = row1Y + t.heroH;
	const barH = Math.max(4, Math.round(0.20 * u));
	const barY = Math.round(row1Base + 0.24 * u);
	const row2Base = heightPx - padBottom - 0.07 * u;
	const chartTop = row1Base + 0.16 * u;

	for (const rect of rects) {
		const left = rect.x;
		const right = rect.x + rect.w;
		const top = rect.y;
		const bottom = rect.y + rect.h;
		const availH = bottom - top;

		if (rect.id === "workspace") {
			const ws =
				hasSessionZone && snap.workspace.status?.active
					? { ...snap.workspace, status: undefined }
					: snap.workspace;
			drawWorkspaceZone(canvas, left, right, row1Y, row2Base, ws, theme, p, t);
		} else if (rect.id === "context") {
			const pct = snap.contextPercent;
			const tone = contextColor(pct, p);
			let rightLeft = left;

			if (rect.w >= 4.4 * u && availH >= 1.2 * u) {
				const thickness = Math.max(2.6, 0.13 * u);
				const radius = Math.min(availH * 0.41, 0.71 * u);
				const cx = left + radius + thickness * 0.9;
				const cy = top + availH * 0.50;
				drawContextArc(canvas, cx, cy, radius, thickness, pct, tone, p, t);
				rightLeft = cx + radius + thickness + Math.round(0.32 * u);
			}

			const rightW = right - rightLeft;
			if (rightW >= 0.8 * u) {
				const rawRatio =
					snap.contextWindow && snap.contextTokens !== null
						? `${formatTokens(snap.contextTokens)}/${formatTokens(snap.contextWindow)}`
						: snap.contextWindow
							? `?/${formatTokens(snap.contextWindow)}`
							: "ctx —";
				const ratioStr = canvas.truncateText(rawRatio, rightW, t.heroH, 0.11);
				const rw = canvas.drawText(ratioStr, rightLeft, row1Y, t.heroH, t.heroStroke, p.text, 1, 0.11);
				const tagText = snap.manualCompact
					? "manual"
					: snap.metrics.compactions > 0
						? `${snap.metrics.compactions}x cmp`
						: snap.contextWindow && snap.contextTokens !== null
							? `${formatTokens(Math.max(0, snap.contextWindow - snap.contextTokens))} free`
							: "";
				if (tagText) {
					if (rightLeft + rw + 0.22 * u + canvas.measureText(tagText, t.metaH, 0.12) <= right) {
						canvas.drawTextRight(
							tagText,
							right,
							row1Base - t.metaH,
							t.metaH,
							t.metaStroke,
							snap.manualCompact ? p.warning : p.muted,
							0.95,
							0.12,
						);
					}
				}

				const lp = snap.metrics.latestPrompt;
				drawCompositionBar(
					canvas,
					rightLeft,
					barY,
					rightW,
					barH,
					pct !== null ? pct / 100 : 0,
					[
						{ value: lp.cacheRead, color: p.success },
						{ value: lp.input + lp.cacheWrite, color: p.blue },
						{ value: lp.output, color: p.accent },
					],
					tone,
					p,
					u,
				);

				const legY = row2Base - t.metaH;
				const compTotal = lp.cacheRead + lp.input + lp.cacheWrite + lp.output;
				if (compTotal > 0 && legY >= barY + barH + 0.08 * u) {
					const items = [
						{ label: `C ${formatTokens(lp.cacheRead)}`, color: p.success },
						{ label: `I ${formatTokens(lp.input + lp.cacheWrite)}`, color: p.blue },
						{ label: `O ${formatTokens(lp.output)}`, color: p.accent },
					];
					let lx = rightLeft;
					const dotR = Math.max(1.8, 0.065 * u);
					for (const item of items) {
						const needed = 0.26 * u + canvas.measureText(item.label, t.metaH, 0.12);
						if (lx + needed > right + 0.06 * u) break;
						canvas.fillCircle(lx + dotR, legY + t.metaH * 0.5, dotR, item.color, 0.95);
						canvas.drawText(item.label, lx + 0.24 * u, legY, t.metaH, t.metaStroke, p.muted, 0.92, 0.12);
						lx += needed + 0.26 * u;
					}
				}
			}
		} else if (rect.id === "cache") {
			const m = snap.metrics;
			const hit = m.latestCacheHit;
			const tone = cacheColor(hit, p);
			const hitStr = hit === undefined ? "—" : `${hit.toFixed(hit >= 99.5 ? 0 : 1)}%`;
			const labelW = canvas.measureText("cache", t.metaH, 0.12);
			const hitW = canvas.measureText(hitStr, t.heroH, 0.11);
			const showLabel = labelW + 0.18 * u + hitW <= right - left;
			const lw = showLabel
				? canvas.drawText("cache", left, row1Base - t.metaH, t.metaH, t.metaStroke, p.muted, 0.95, 0.12) + 0.18 * u
				: 0;
			const hitFit = canvas.truncateText(hitStr, right - (left + lw), t.heroH, 0.11);
			const hw = canvas.drawText(hitFit, left + lw, row1Y, t.heroH, t.heroStroke, hit === undefined ? p.dim : tone, 1, 0.11);

			const rightText =
				m.cacheMisses > 0
					? `${m.cacheMisses} miss`
					: m.cacheSavingsUsd >= 0.005
						? `-${formatCost(m.cacheSavingsUsd)}`
						: m.cacheRead > 0
							? `R ${formatTokens(m.cacheRead)}`
							: "";
			if (rightText) {
				if (left + lw + hw + 0.22 * u + canvas.measureText(rightText, t.metaH, 0.12) <= right) {
					canvas.drawTextRight(
						rightText,
						right,
						row1Base - t.metaH,
						t.metaH,
						t.metaStroke,
						m.cacheMisses > 0 ? p.warning : m.cacheSavingsUsd >= 0.005 ? p.success : p.muted,
						0.96,
						0.12,
					);
				}
			}

			const chartH = bottom - chartTop;
			const chartW = right - left;
			if (chartH >= 0.35 * u && chartW >= 0.6 * u) {
				const refY = chartTop + chartH - (chartH - 0.10 * u) * 0.8 - 0.05 * u;
				canvas.drawDashedHLine(left, right, refY, Math.round(0.09 * u), Math.round(0.11 * u), p.divider, 0.34);
				if (m.recentCacheHits.length > 0) {
					canvas.drawAreaSparkline(
						left + 0.03 * u,
						chartTop + 0.03 * u,
						chartW - 0.06 * u,
						chartH - 0.06 * u,
						m.recentCacheHits,
						0,
						100,
						tone,
						tone,
						p.isLight ? 0.28 : 0.32,
						0.0,
						Math.max(1.5, 0.055 * u),
						true,
					);
				} else if (chartH >= t.metaH * 1.15) {
					const awaitingFit = canvas.truncateText("awaiting turns", chartW, t.metaH, 0.12);
					canvas.drawTextCentered(awaitingFit, left + chartW / 2, chartTop + (chartH - t.metaH) / 2, t.metaH, t.metaStroke, p.dim, 0.75, 0.12);
				}
			}
		} else if (rect.id === "throughput") {
			const live = snap.live;
			const activeRate = live.streaming ? live.liveTokPerSec : live.lastTokPerSec;
			const bars = live.recentRates.slice();
			if (live.streaming && live.liveTokPerSec !== undefined) bars.push(live.liveTokPerSec);

			const rateStr = formatRate(activeRate, live.streaming);
			const hw = canvas.drawText(
				rateStr,
				left,
				row1Y,
				t.heroH,
				t.heroStroke,
				activeRate === undefined ? p.dim : live.streaming ? p.accent : p.text,
				1,
				0.11,
			);
			const ux = left + hw + 0.15 * u;
			const uw = canvas.measureText("tok/s", t.metaH, 0.12);
			let leftEnd = left + hw;
			if (ux + uw <= right) {
				canvas.drawText("tok/s", ux, row1Base - t.metaH, t.metaH, t.metaStroke, p.muted, 0.95, 0.12);
				leftEnd = ux + uw;
			}

			const rightText = live.streaming
				? live.phase === "thinking"
					? "thinking"
					: "live"
				: live.lastTtftMs !== undefined
					? `TTFT ${formatDuration(live.lastTtftMs)}`
					: bars.length >= 2
						? `avg ${Math.round(bars.reduce((a, b) => a + b, 0) / bars.length)}`
						: "";
			if (rightText) {
				const rw = canvas.measureText(rightText, t.metaH, 0.12);
				const dotSpace = live.streaming ? 0.22 * u : 0;
				if (leftEnd + 0.22 * u + rw + dotSpace <= right) {
					if (live.streaming) {
						const dcx = right - rw - 0.14 * u;
						const dcy = row1Base - t.metaH * 0.5;
						canvas.fillGlow(dcx, dcy, 0.03 * u, 0.12 * u, p.accent, 0.5);
						canvas.fillCircle(dcx, dcy, Math.max(1.6, 0.055 * u), p.accent, 1);
					}
					canvas.drawTextRight(rightText, right, row1Base - t.metaH, t.metaH, t.metaStroke, live.streaming ? p.accent : p.muted, 0.96, 0.12);
				}
			}

			drawThroughputBars(canvas, left, chartTop, right - left, bottom - chartTop, bars, live.streaming, p, t);
		} else {
			const m = snap.metrics;
			const hero = sessionHeroLabel(snap);
			const heroFit = canvas.truncateText(hero.text, right - left, t.heroH, 0.11, t.heroWeight);
			let heroEnd = left + canvas.drawText(heroFit, left, row1Y, t.heroH, t.heroStroke, hero.dim ? p.dim : p.text, 1, 0.11, t.heroWeight);
			if (hero.unit) {
				const uw = canvas.measureText(hero.unit, t.metaH, 0.12, t.metaWeight);
				if (heroEnd + 0.14 * u + uw <= right) {
					canvas.drawText(hero.unit, heroEnd + 0.14 * u, row1Base - t.metaH, t.metaH, t.metaStroke, p.muted, 0.95, 0.12, t.metaWeight);
					heroEnd += 0.14 * u + uw;
				}
			}

			const rightStatus = formatHudSessionRight(snap);
			if (rightStatus.text) {
				const rw = canvas.measureText(rightStatus.text, t.metaH, 0.12, t.metaWeight);
				const dotSpace = rightStatus.active ? 0.22 * u : 0;
				if (heroEnd + 0.22 * u + rw + dotSpace <= right) {
					if (rightStatus.active) {
						const dcx = right - rw - 0.14 * u;
						const dcy = row1Base - t.metaH * 0.5;
						canvas.fillGlow(dcx, dcy, 0.03 * u, 0.12 * u, p.accent, 0.48);
						canvas.fillCircle(dcx, dcy, Math.max(1.6, 0.055 * u), p.accent, 1);
					}
					canvas.drawTextRight(
						rightStatus.text,
						right,
						row1Base - t.metaH,
						t.metaH,
						t.metaStroke,
						rightStatus.active ? p.accent : p.muted,
						0.96,
						0.12,
						t.metaWeight,
					);
				}
			}

			drawSessionIoBar(canvas, left, barY, right - left, barH, m, p, u);

			const footY = row2Base - t.metaH;
			if (footY >= barY + barH + 0.08 * u) {
				const rightFoot = m.toolErrors > 0 ? `${m.toolErrors} err` : `${m.turns}T · ${m.toolCalls}t`;
				const rColor = m.toolErrors > 0 ? p.error : p.label;
				const rightFootW = canvas.measureText(rightFoot, t.metaH, 0.12);
				const ioStr = `↑${formatTokens(m.input)} ↓${formatTokens(m.output)}`;
				const ioFit = canvas.truncateText(ioStr, right - left, t.metaH, 0.12);
				const iow = canvas.drawText(ioFit, left, footY, t.metaH, t.metaStroke, p.muted, 0.95, 0.12);
				if (left + iow + 0.22 * u + rightFootW <= right) {
					canvas.drawTextRight(rightFoot, right, footY, t.metaH, t.metaStroke, rColor, 0.96, 0.12);
				}
			}
		}
	}

	return {
		pngBase64: canvas.toPngBase64(),
		widthPx,
		heightPx,
		columns: cols,
		rows,
		hits: rects.map((r) => ({ id: r.id, startCol: r.startCol, endCol: r.endCol })),
	};
}

/** Clean Unicode/ANSI fallback telemetry line when Kitty graphics are unavailable or disabled. */
export function renderTextTelemetry(width: number, theme: Theme, snap: HudSnapshot): string {
	const sep = theme.fg("borderMuted", "  ·  ");
	const m = snap.metrics;
	const tone = contextTone(snap.contextPercent);
	const barLen = width >= 100 ? 10 : 6;
	const filled = Math.round((barLen * Math.min(100, Math.max(0, snap.contextPercent ?? 0))) / 100);
	const bar = theme.fg(tone, "━".repeat(filled)) + theme.fg("borderMuted", "─".repeat(barLen - filled));
	const ctxPct = snap.contextPercent === null ? "—" : `${Math.round(snap.contextPercent)}%`;
	const ctxWindow = snap.contextWindow ? `/${formatTokens(snap.contextWindow)}` : "";
	const ctxPart =
		theme.fg("muted", "ctx ") +
		bar +
		" " +
		theme.style(ctxPct, { fg: tone, bold: true }) +
		theme.fg("dim", ctxWindow);

	const glyphs = "▁▂▃▄▅▆▇█";
	const spark = m.recentCacheHits
		.slice(-8)
		.map((h) => glyphs[Math.min(7, Math.max(0, Math.round((h * 7) / 100)))])
		.join("");
	const hitPart =
		m.latestCacheHit !== undefined
			? theme.fg("muted", "cache ") +
				theme.style(`${m.latestCacheHit.toFixed(0)}%`, { fg: m.latestCacheHit >= 75 ? "success" : "accent", bold: true }) +
				(spark ? " " + theme.fg("success", spark) : "") +
				(m.cacheSavingsUsd >= 0.005 ? theme.fg("success", ` -${formatCost(m.cacheSavingsUsd)}`) : "") +
				(m.cacheMisses > 0 ? " " + theme.fg("warning", `${m.cacheMisses} miss`) : "")
			: "";

	const rate = snap.live.streaming ? snap.live.liveTokPerSec : snap.live.lastTokPerSec;
	const speedPart =
		rate !== undefined
			? theme.style(`${snap.live.streaming ? "~" : ""}${rate.toFixed(rate >= 100 ? 0 : 1)} tok/s`, {
					fg: snap.live.streaming ? "accent" : "text",
					bold: snap.live.streaming,
				})
			: snap.live.streaming
				? theme.fg("accent", snap.live.phase === "thinking" ? "thinking" : "streaming")
				: "";

	const totalCost = m.cost + snap.pendingCostUsd;
	const costText =
		totalCost > 0
			? formatCost(totalCost)
			: snap.usingSubscription
				? "SUB"
				: m.totalTokens > 0
					? `${formatTokens(m.totalTokens)} tok`
					: "";
	const activeCount = snap.live.activeTools.length;
	const sessionPart =
		costText || m.toolErrors > 0 || activeCount > 0
			? [
					costText ? theme.fg("text", costText) : "",
					m.input + m.output > 0 ? theme.fg("muted", `↑${formatTokens(m.input)} ↓${formatTokens(m.output)}`) : "",
					activeCount > 0 ? theme.fg("accent", `⚙ ${activeCount}`) : "",
					m.toolErrors > 0 ? theme.fg("error", `${m.toolErrors} err`) : "",
				]
					.filter(Boolean)
					.join(" ")
			: "";

	const parts = [ctxPart, hitPart, speedPart, sessionPart].filter(Boolean);
	let out = parts[0]!;
	for (let i = 1; i < parts.length; i++) {
		const candidate = out + sep + parts[i]!;
		if (visibleWidth(candidate) <= width) out = candidate;
	}
	return truncateToWidth(out, width, "…");
}
