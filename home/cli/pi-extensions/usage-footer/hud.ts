/**
 * High-density Kitty Graphics Protocol HUD renderer and Unicode/ANSI fallback
 * for the Pi status bar.
 */

import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { type CellDimensions, type RgbColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Canvas, lerpRgb, mixRgb, rgbOf } from "./canvas.ts";
import {
	formatCost,
	formatDuration,
	formatTokens,
	type GitStatusSummary,
	type LiveStreamState,
	type SessionMetrics,
} from "./telemetry.ts";

export type CardId = "context" | "cache" | "throughput" | "session";

export interface HudCardHit {
	id: CardId;
	startCol: number;
	endCol: number;
}

export interface HudSnapshot {
	contextPercent: number | null;
	contextTokens: number | null;
	contextWindow: number | null;
	manualCompact: boolean;
	metrics: SessionMetrics;
	pendingCostUsd?: number;
	live: LiveStreamState;
	gitStatus: GitStatusSummary | undefined;
	usingSubscription: boolean;
	raceActive: boolean;
	nowMs: number;
}

interface Palette {
	isLight: boolean;
	cardTop: RgbColor;
	cardBot: RgbColor;
	cardBorder: RgbColor;
	trackBg: RgbColor;
	wellBg: RgbColor;
	sheen: RgbColor;
	text: RgbColor;
	label: RgbColor;
	muted: RgbColor;
	dim: RgbColor;
	accent: RgbColor;
	success: RgbColor;
	teal: RgbColor;
	blue: RgbColor;
	mauve: RgbColor;
	warning: RgbColor;
	error: RgbColor;
}

function buildPalette(theme: Theme): Palette {
	const c = theme.colors;
	const isLight = theme.appearance === "light";
	const base = c.toolPendingBg;
	return {
		isLight,
		cardTop: mixRgb(base, c.selectedBg, isLight ? 0.16 : 0.30),
		cardBot: mixRgb(base, c.selectedBg, isLight ? 0.30 : 0.14),
		cardBorder: mixRgb(c.borderMuted, base, isLight ? 0.25 : 0.32),
		trackBg: mixRgb(base, c.borderMuted, isLight ? 0.22 : 0.36),
		wellBg: mixRgb(base, c.selectedBg, isLight ? 0.06 : 0.10),
		sheen: isLight ? { r: 255, g: 255, b: 255 } : rgbOf(c.text),
		text: rgbOf(c.text),
		label: mixRgb(c.muted, c.text, isLight ? 0.58 : 0.52),
		muted: rgbOf(c.muted),
		dim: rgbOf(c.dim),
		accent: rgbOf(c.accent),
		success: rgbOf(c.success),
		teal: rgbOf(c.mdLinkUrl),
		blue: rgbOf(c.mdLink),
		mauve: rgbOf(c.syntaxNumber),
		warning: rgbOf(c.warning),
		error: rgbOf(c.error),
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

interface CardRect {
	id: CardId;
	x: number;
	y: number;
	w: number;
	h: number;
	startCol: number;
	endCol: number;
}

function layoutCards(cols: number, canvasW: number, canvasH: number, s: number): CardRect[] {
	const specs: { id: CardId; weight: number }[] =
		cols >= 104
			? [
					{ id: "context", weight: 1.22 },
					{ id: "cache", weight: 1.04 },
					{ id: "throughput", weight: 0.96 },
					{ id: "session", weight: 1.00 },
				]
			: cols >= 76
				? [
						{ id: "context", weight: 1.24 },
						{ id: "cache", weight: 1.04 },
						{ id: "throughput", weight: 0.96 },
					]
				: cols >= 48
					? [
							{ id: "context", weight: 1.22 },
							{ id: "cache", weight: 1.00 },
						]
					: [{ id: "context", weight: 1 }];

	const padX = Math.max(2, Math.round(3 * s));
	const padY = Math.max(2, Math.round(3 * s));
	const gap = Math.max(4, Math.round(7 * s));
	const availW = canvasW - padX * 2 - gap * (specs.length - 1);
	const totalWeight = specs.reduce((acc, item) => acc + item.weight, 0);
	const cardH = canvasH - padY * 2;
	const rects: CardRect[] = [];
	let curX = padX;
	for (let i = 0; i < specs.length; i++) {
		const spec = specs[i]!;
		const w = i === specs.length - 1 ? canvasW - padX - curX : Math.round((availW * spec.weight) / totalWeight);
		rects.push({
			id: spec.id,
			x: curX,
			y: padY,
			w,
			h: cardH,
			startCol: Math.floor((curX / canvasW) * cols),
			endCol: Math.ceil(((curX + w) / canvasW) * cols),
		});
		curX += w + gap;
	}
	return rects;
}

function drawPill(
	canvas: Canvas,
	rightX: number,
	y: number,
	text: string,
	textH: number,
	strokeW: number,
	fg: RgbColor,
	bg: RgbColor,
	bgAlpha: number,
	borderColor: RgbColor,
	s: number,
	dotColor?: RgbColor,
): number {
	const padX = 6.5 * s;
	const padY = 3.2 * s;
	const dotSpace = dotColor ? 8.5 * s : 0;
	const tw = canvas.measureText(text, textH, 0.16);
	const pillW = tw + padX * 2 + dotSpace;
	const pillH = textH + padY * 2;
	const px = rightX - pillW;
	const py = y - padY;
	canvas.fillRoundedRect(px, py, pillW, pillH, pillH / 2, bg, bgAlpha);
	canvas.strokeRoundedRect(px, py, pillW, pillH, pillH / 2, Math.max(1, 1.15 * s), borderColor, 0.72);
	if (dotColor) {
		const dcx = px + padX + 2.4 * s;
		const dcy = py + pillH / 2;
		canvas.fillGlow(dcx, dcy, 1.5 * s, 5.2 * s, dotColor, 0.55);
		canvas.fillCircle(dcx, dcy, 2.5 * s, dotColor, 1);
	}
	canvas.drawText(text, px + padX + dotSpace, y, textH, strokeW, fg, 1, 0.16);
	return pillW;
}

function drawCardChrome(
	canvas: Canvas,
	rect: CardRect,
	p: Palette,
	accent: RgbColor,
	title: string,
	s: number,
	compact: boolean,
): { innerLeft: number; innerRight: number; headerY: number; bodyTop: number; bodyBottom: number } {
	const radius = Math.round((compact ? 7 : 9) * s);
	canvas.fillRoundedRect(rect.x, rect.y, rect.w, rect.h, radius, p.cardTop, 0.96, p.cardBot);
	canvas.strokeRoundedRect(rect.x, rect.y, rect.w, rect.h, radius, Math.max(1, 1.1 * s), p.cardBorder, 0.85);
	canvas.drawHorizontalSheen(
		rect.x + radius,
		rect.y + Math.max(1, 1.2 * s),
		Math.max(0, rect.w - radius * 2),
		p.sheen,
		p.isLight ? 0.42 : 0.13,
	);

	// Left status accent pill
	const barW = Math.max(2.5, Math.round(3.5 * s));
	const barInsetY = Math.round((compact ? 6 : 9) * s);
	canvas.fillRoundedRect(
		rect.x + Math.round(5 * s),
		rect.y + barInsetY,
		barW,
		Math.max(6, rect.h - barInsetY * 2),
		barW / 2,
		accent,
		0.95,
	);

	const innerLeft = rect.x + Math.round(14.5 * s);
	const innerRight = rect.x + rect.w - Math.round(11 * s);
	const headerY = rect.y + Math.round((compact ? 5.5 : 7.5) * s);
	const titleH = (compact ? 11.2 : 13.2) * s;
	const titleColor = lerpRgb(p.text, accent, p.isLight ? 0.16 : 0.2);
	canvas.drawText(title, innerLeft, headerY, titleH, Math.max(1.6, (compact ? 1.9 : 2.25) * s), titleColor, 1, 0.2);

	return {
		innerLeft,
		innerRight,
		headerY,
		bodyTop: rect.y + Math.round((compact ? 22.5 : 30) * s),
		bodyBottom: rect.y + rect.h - Math.round((compact ? 5.5 : 7.5) * s),
	};
}

function drawContextCard(
	canvas: Canvas,
	rect: CardRect,
	snap: HudSnapshot,
	p: Palette,
	s: number,
	compact: boolean,
): void {
	const pct = snap.contextPercent;
	const tone = contextColor(pct, p);
	const box = drawCardChrome(canvas, rect, p, tone, "CONTEXT", s, compact);

	const badgeText =
		snap.metrics.compactions > 0
			? `${snap.metrics.compactions}x CMP`
			: snap.manualCompact
				? "MANUAL"
				: "AUTO";
	const badgeColor = snap.manualCompact ? p.warning : snap.metrics.compactions > 0 ? p.mauve : p.label;
	drawPill(
		canvas,
		box.innerRight,
		box.headerY + (compact ? 0.5 : 1) * s,
		badgeText,
		(compact ? 9.2 : 10.6) * s,
		Math.max(1.3, 1.75 * s),
		badgeColor,
		badgeColor,
		p.isLight ? 0.16 : 0.18,
		badgeColor,
		s,
	);

	const availW = box.innerRight - box.innerLeft;
	const availH = box.bodyBottom - box.bodyTop;
	const showArc = availW >= 120 * s && availH >= 38 * s;

	let rightLeft = box.innerLeft;
	if (showArc) {
		const radius = Math.min(availH * 0.48, (compact ? 20 : 28) * s);
		const thickness = Math.max(3.5, (compact ? 4.8 : 6.4) * s);
		const cx = box.innerLeft + radius + thickness * 0.6;
		const cy = box.bodyTop + availH * 0.54;
		const startRad = 0.75 * Math.PI;
		const totalSweep = 1.5 * Math.PI;

		// Track
		canvas.drawArc(cx, cy, radius, thickness, startRad, totalSweep, () => p.trackBg, 0.95);

		// Outer threshold ticks at 70% and 90%
		for (const [mark, col] of [
			[0.7, p.warning],
			[0.9, p.error],
		] as const) {
			const ang = startRad + totalSweep * mark;
			const r1 = radius + thickness * 0.62;
			const r2 = radius + thickness * 1.12;
			canvas.drawSegment(
				cx + Math.cos(ang) * r1,
				cy + Math.sin(ang) * r1,
				cx + Math.cos(ang) * r2,
				cy + Math.sin(ang) * r2,
				Math.max(1.2, 1.4 * s),
				col,
				0.78,
			);
		}

		// Active filled arc with smooth health gradient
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
				(t) => {
					const pos = t * ratio;
					if (pos < 0.55) return lerpRgb(p.teal, p.accent, pos / 0.55);
					if (pos < 0.82) return lerpRgb(p.accent, p.warning, (pos - 0.55) / 0.27);
					return lerpRgb(p.warning, p.error, (pos - 0.82) / 0.18);
				},
				0.98,
			);
			const endAng = startRad + sweep;
			const ex = cx + Math.cos(endAng) * radius;
			const ey = cy + Math.sin(endAng) * radius;
			canvas.fillGlow(ex, ey, thickness * 0.4, thickness * 1.9, tone, 0.55);
			canvas.fillCircle(ex, ey, thickness * 0.42, p.isLight ? tone : p.text, 0.92);
		}

		// Percentage centered inside arc
		const pctStr = pct === null ? "?" : `${Math.round(pct)}%`;
		const pctH = (compact ? 12 : 15.5) * s;
		canvas.drawTextCentered(pctStr, cx, cy - pctH * 0.46, pctH, Math.max(1.7, 2.3 * s), p.text, 1, 0.1);
		rightLeft = cx + radius + thickness + Math.round(12 * s);
	}

	const rightW = box.innerRight - rightLeft;
	if (rightW < 28 * s) return;

	// Token ratio headline
	const ratioStr =
		snap.contextWindow && snap.contextTokens !== null
			? `${formatTokens(snap.contextTokens)}/${formatTokens(snap.contextWindow)}`
			: snap.contextWindow
				? `?/${formatTokens(snap.contextWindow)}`
				: "—";
	const heroH = (compact ? 12.2 : 16.5) * s;
	const heroY = box.bodyTop + (compact ? 0 : 2.5) * s;
	const ratioW = canvas.drawText(ratioStr, rightLeft, heroY, heroH, Math.max(1.7, 2.35 * s), p.text, 1, 0.13);
	if (snap.contextWindow && snap.contextTokens !== null) {
		const freeTokens = Math.max(0, snap.contextWindow - snap.contextTokens);
		const freeStr = `${formatTokens(freeTokens)} FREE`;
		const freeH = (compact ? 9.5 : 11.2) * s;
		const freeW = canvas.measureText(freeStr, freeH, 0.14);
		if (rightLeft + ratioW + 10 * s + freeW <= box.innerRight) {
			canvas.drawTextRight(freeStr, box.innerRight, heroY + heroH - freeH - 0.5 * s, freeH, Math.max(1.3, 1.75 * s), p.label, 0.96, 0.14);
		}
	}

	// Segmented composition bar (cache read / input+write / output within context)
	const barH = Math.max(5, Math.round((compact ? 6.5 : 9) * s));
	const barY = heroY + heroH + (compact ? 5.5 : 10) * s;
	canvas.fillRoundedRect(rightLeft, barY, rightW, barH, barH / 2, p.trackBg, 0.96);

	const lp = snap.metrics.latestPrompt;
	const compTotal = lp.cacheRead + lp.input + lp.cacheWrite + lp.output;
	const fillRatio = pct !== null ? Math.max(0, Math.min(1, pct / 100)) : 0;
	const fillW = Math.round(rightW * fillRatio);
	if (fillW >= 3) {
		if (compTotal > 0) {
			const segs: { val: number; color: RgbColor }[] = [
				{ val: lp.cacheRead, color: p.teal },
				{ val: lp.input + lp.cacheWrite, color: p.blue },
				{ val: lp.output, color: p.mauve },
			].filter((seg) => seg.val > 0);
			let sx = rightLeft;
			for (let i = 0; i < segs.length; i++) {
				const seg = segs[i]!;
				const sw =
					i === segs.length - 1
						? Math.max(1, rightLeft + fillW - sx)
						: Math.max(2, Math.round((fillW * seg.val) / compTotal));
				if (sw > 0 && sx < rightLeft + fillW) {
					canvas.fillRoundedRect(sx, barY, Math.min(sw, rightLeft + fillW - sx), barH, barH / 2, seg.color, 0.95);
					sx += sw + Math.max(1, Math.round(1.5 * s));
				}
			}
		} else {
			canvas.fillRoundedRect(rightLeft, barY, fillW, barH, barH / 2, tone, 0.92);
		}
	}

	// Micro legend below composition bar (rich mode)
	if (!compact && barY + barH + 16 * s <= box.bodyBottom + 6 * s) {
		const legY = barY + barH + 7 * s;
		const legH = 10.8 * s;
		const legStroke = Math.max(1.3, 1.7 * s);
		const items: { label: string; color: RgbColor }[] =
			compTotal > 0
				? [
						{ label: `C ${formatTokens(lp.cacheRead)}`, color: p.teal },
						{ label: `I ${formatTokens(lp.input + lp.cacheWrite)}`, color: p.blue },
						{ label: `O ${formatTokens(lp.output)}`, color: p.mauve },
					]
				: [{ label: pct === null ? "NO CONTEXT" : `${pct.toFixed(1)}% USED`, color: tone }];
		let lx = rightLeft;
		for (const item of items) {
			const tw = canvas.measureText(item.label, legH, 0.15);
			const needed = 9 * s + tw;
			if (lx + needed > box.innerRight + 2 * s) break;
			canvas.fillCircle(lx + 3 * s, legY + legH * 0.5, 2.8 * s, item.color, 1);
			canvas.drawText(item.label, lx + 8.5 * s, legY, legH, legStroke, p.label, 0.98, 0.15);
			lx += needed + 10 * s;
		}
	}
}

function drawCacheCard(
	canvas: Canvas,
	rect: CardRect,
	snap: HudSnapshot,
	p: Palette,
	s: number,
	compact: boolean,
): void {
	const m = snap.metrics;
	const hit = m.latestCacheHit;
	const tone = cacheColor(hit, p);
	const box = drawCardChrome(canvas, rect, p, tone, "CACHE HIT", s, compact);

	// Savings pill (or overall avg pill)
	if (m.cacheSavingsUsd >= 0.005) {
		drawPill(
			canvas,
			box.innerRight,
			box.headerY + (compact ? 0.5 : 1) * s,
			`-${formatCost(m.cacheSavingsUsd)}`,
			(compact ? 9.2 : 10.6) * s,
			Math.max(1.3, 1.75 * s),
			p.success,
			p.success,
			p.isLight ? 0.16 : 0.18,
			p.success,
			s,
		);
	} else if (m.overallCacheHit !== undefined) {
		drawPill(
			canvas,
			box.innerRight,
			box.headerY + (compact ? 0.5 : 1) * s,
			`AVG ${Math.round(m.overallCacheHit)}%`,
			(compact ? 9.2 : 10.6) * s,
			Math.max(1.3, 1.75 * s),
			p.label,
			p.label,
			0.16,
			p.label,
			s,
		);
	}

	const heroH = (compact ? 12.2 : 18.5) * s;
	const heroY = box.bodyTop;
	const hitStr = hit === undefined ? "—" : `${hit.toFixed(hit >= 99.5 ? 0 : 1)}%`;
	const heroW = canvas.drawText(hitStr, box.innerLeft, heroY, heroH, Math.max(1.8, 2.6 * s), hit === undefined ? p.dim : tone, 1, 0.12);

	// Right-aligned R/W totals
	const rwStr = `R ${formatTokens(m.cacheRead)}  W ${formatTokens(m.cacheWrite)}`;
	const rwH = (compact ? 9.6 : 11.2) * s;
	const rwW = canvas.measureText(rwStr, rwH, 0.14);
	if (box.innerLeft + heroW + 8 * s + rwW <= box.innerRight) {
		canvas.drawTextRight(rwStr, box.innerRight, heroY + heroH - rwH - 0.5 * s, rwH, Math.max(1.3, 1.75 * s), p.label, 0.96, 0.14);
	}

	// Area sparkline well
	const chartTop = heroY + heroH + (compact ? 4.5 : 7.5) * s;
	const chartH = box.bodyBottom - chartTop;
	const chartW = box.innerRight - box.innerLeft;
	if (chartH >= 12 * s && chartW >= 24 * s) {
		canvas.fillRoundedRect(box.innerLeft, chartTop, chartW, chartH, 5 * s, p.wellBg, 0.85);
		// 80% target dashed reference line
		const refY = chartTop + chartH - (chartH - 4 * s) * 0.8 - 2 * s;
		canvas.drawDashedHLine(box.innerLeft + 4 * s, box.innerRight - 4 * s, refY, Math.round(3 * s), Math.round(3 * s), p.dim, 0.42);
		if (m.recentCacheHits.length > 0) {
			canvas.drawAreaSparkline(
				box.innerLeft + 3 * s,
				chartTop + 2 * s,
				chartW - 6 * s,
				chartH - 4 * s,
				m.recentCacheHits,
				0,
				100,
				tone,
				tone,
				p.isLight ? 0.34 : 0.38,
				0.03,
				Math.max(1.6, 2.0 * s),
				true,
			);
		} else {
			const msgH = 10 * s;
			canvas.drawTextCentered("AWAITING TURNS", box.innerLeft + chartW / 2, chartTop + (chartH - msgH) / 2, msgH, Math.max(1.2, 1.55 * s), p.muted, 0.8, 0.18);
		}
	}
}

function drawThroughputCard(
	canvas: Canvas,
	rect: CardRect,
	snap: HudSnapshot,
	p: Palette,
	s: number,
	compact: boolean,
): void {
	const live = snap.live;
	const activeRate = live.streaming ? live.liveTokPerSec : live.lastTokPerSec;
	const tone = live.streaming ? p.accent : activeRate ? p.teal : p.dim;
	const box = drawCardChrome(canvas, rect, p, tone, "THROUGHPUT", s, compact);

	if (live.streaming) {
		drawPill(
			canvas,
			box.innerRight,
			box.headerY + (compact ? 0.5 : 1) * s,
			live.phase === "thinking" ? "THINK" : "LIVE",
			(compact ? 9.2 : 10.6) * s,
			Math.max(1.3, 1.75 * s),
			p.accent,
			p.accent,
			0.2,
			p.accent,
			s,
			p.accent,
		);
	} else if (live.lastTtftMs !== undefined) {
		drawPill(
			canvas,
			box.innerRight,
			box.headerY + (compact ? 0.5 : 1) * s,
			`TTFT ${formatDuration(live.lastTtftMs)}`,
			(compact ? 9.2 : 10.6) * s,
			Math.max(1.3, 1.75 * s),
			p.label,
			p.label,
			0.16,
			p.label,
			s,
		);
	}

	const heroH = (compact ? 12.2 : 18.5) * s;
	const heroY = box.bodyTop;
	const rateStr =
		activeRate === undefined
			? "—"
			: live.streaming
				? `~${Math.round(activeRate)}`
				: activeRate >= 100
					? `${Math.round(activeRate)}`
					: activeRate.toFixed(1);
	const heroW = canvas.drawText(rateStr, box.innerLeft, heroY, heroH, Math.max(1.8, 2.6 * s), activeRate === undefined ? p.dim : live.streaming ? p.accent : p.text, 1, 0.12);

	const unitH = (compact ? 9.6 : 11.4) * s;
	const unitX = box.innerLeft + heroW + 5 * s;
	const unitW = canvas.measureText("tok/s", unitH, 0.14);
	if (unitX + unitW <= box.innerRight) {
		canvas.drawText("tok/s", unitX, heroY + heroH - unitH - 0.5 * s, unitH, Math.max(1.3, 1.75 * s), p.label, 0.95, 0.14);
	}

	// Build bar series (recent completed turns + live streaming bar)
	const bars = live.recentRates.slice();
	if (live.streaming && live.liveTokPerSec !== undefined) bars.push(live.liveTokPerSec);

	if (bars.length >= 2) {
		const avg = bars.reduce((a, b) => a + b, 0) / bars.length;
		const avgStr = `AVG ${Math.round(avg)}`;
		const avgH = (compact ? 9.4 : 11) * s;
		const avgW = canvas.measureText(avgStr, avgH, 0.14);
		if (unitX + unitW + 8 * s + avgW <= box.innerRight) {
			canvas.drawTextRight(avgStr, box.innerRight, heroY + heroH - avgH - 0.5 * s, avgH, Math.max(1.3, 1.7 * s), p.label, 0.94, 0.14);
		}
	}

	// Vertical rounded bar equalizer well
	const chartTop = heroY + heroH + (compact ? 4.5 : 7.5) * s;
	const chartH = box.bodyBottom - chartTop;
	const chartW = box.innerRight - box.innerLeft;
	if (chartH >= 12 * s && chartW >= 24 * s) {
		canvas.fillRoundedRect(box.innerLeft, chartTop, chartW, chartH, 5 * s, p.wellBg, 0.85);
		if (bars.length > 0) {
			const maxSlots = 18;
			const shown = bars.slice(-maxSlots);
			const peak = Math.max(20, ...shown);
			const avg = shown.reduce((a, b) => a + b, 0) / shown.length;
			const innerPadX = 5 * s;
			const innerPadY = 4 * s;
			const plotW = chartW - innerPadX * 2;
			const plotH = chartH - innerPadY * 2;

			// Dashed average reference line
			const avgY = chartTop + chartH - innerPadY - (avg / peak) * plotH;
			canvas.drawDashedHLine(box.innerLeft + innerPadX, box.innerRight - innerPadX, avgY, Math.round(3 * s), Math.round(3 * s), p.dim, 0.42);

			const gap = Math.max(2, Math.round(2.5 * s));
			const slotW = (plotW - gap * (maxSlots - 1)) / maxSlots;
			const barW = Math.max(3, slotW);
			const offsetSlots = maxSlots - shown.length;

			for (let i = 0; i < shown.length; i++) {
				const val = shown[i]!;
				const ratio = Math.max(0.08, Math.min(1, val / peak));
				const bh = Math.max(3, Math.round(ratio * plotH));
				const bx = box.innerLeft + innerPadX + (offsetSlots + i) * (slotW + gap);
				const by = chartTop + chartH - innerPadY - bh;
				const isLatest = i === shown.length - 1;
				const barCol =
					isLatest && live.streaming
						? p.accent
						: lerpRgb(p.teal, p.success, ratio);
				canvas.fillRoundedRect(bx, by, barW, bh, Math.min(barW / 2, 3 * s), barCol, isLatest ? 0.98 : 0.72);
				if (isLatest && live.streaming) {
					canvas.fillGlow(bx + barW / 2, by + 2 * s, 1 * s, 6 * s, p.accent, 0.45);
				}
			}
		} else {
			const msgH = 10 * s;
			canvas.drawTextCentered("IDLE", box.innerLeft + chartW / 2, chartTop + (chartH - msgH) / 2, msgH, Math.max(1.2, 1.55 * s), p.muted, 0.8, 0.18);
		}
	}
}

function drawSessionCard(
	canvas: Canvas,
	rect: CardRect,
	snap: HudSnapshot,
	p: Palette,
	s: number,
	compact: boolean,
): void {
	const m = snap.metrics;
	const activeTool = snap.live.activeTools[0];
	const tone = activeTool ? p.accent : m.toolErrors > 0 ? p.warning : p.blue;
	const box = drawCardChrome(canvas, rect, p, tone, "SESSION", s, compact);

	// Right header pill: active tool, or elapsed time (or error badge in compact mode)
	if (activeTool) {
		const toolLabel = `${activeTool.name.slice(0, 8).toUpperCase()} ${formatDuration(Math.max(0, snap.nowMs - activeTool.startedAt))}`;
		drawPill(canvas, box.innerRight, box.headerY + (compact ? 0.5 : 1) * s, toolLabel, (compact ? 9 : 10.4) * s, Math.max(1.3, 1.75 * s), p.accent, p.accent, 0.2, p.accent, s, p.accent);
	} else if (compact && m.toolErrors > 0) {
		drawPill(canvas, box.innerRight, box.headerY + 0.5 * s, `${m.toolErrors} ERR`, 9.2 * s, Math.max(1.3, 1.75 * s), p.error, p.error, 0.18, p.error, s);
	} else if (m.startedAtMs !== undefined) {
		const elapsed = formatDuration(Math.max(1000, snap.nowMs - m.startedAtMs));
		drawPill(canvas, box.innerRight, box.headerY + (compact ? 0.5 : 1) * s, elapsed, (compact ? 9.2 : 10.6) * s, Math.max(1.3, 1.75 * s), p.label, p.label, 0.16, p.label, s);
	}

	const heroH = (compact ? 12.2 : 18.5) * s;
	const heroY = box.bodyTop;
	const totalCost = m.cost + (snap.pendingCostUsd ?? 0);
	let heroEnd = box.innerLeft;
	if (totalCost > 0) {
		heroEnd += canvas.drawText(formatCost(totalCost), box.innerLeft, heroY, heroH, Math.max(1.8, 2.6 * s), p.text, 1, 0.12);
	} else if (snap.usingSubscription) {
		heroEnd += canvas.drawText("SUB", box.innerLeft, heroY, heroH, Math.max(1.8, 2.6 * s), p.text, 1, 0.12);
	} else if (m.totalTokens > 0) {
		const tokW = canvas.drawText(formatTokens(m.totalTokens), box.innerLeft, heroY, heroH, Math.max(1.8, 2.6 * s), p.text, 1, 0.12);
		const unitH = (compact ? 9.6 : 11.2) * s;
		const unitX = box.innerLeft + tokW + 4.5 * s;
		const unitW = canvas.measureText("tok", unitH, 0.14);
		heroEnd = unitX;
		if (unitX + unitW <= box.innerRight) {
			canvas.drawText("tok", unitX, heroY + heroH - unitH - 0.5 * s, unitH, Math.max(1.3, 1.75 * s), p.label, 0.95, 0.14);
			heroEnd = unitX + unitW;
		}
	} else {
		heroEnd += canvas.drawText("$0.00", box.innerLeft, heroY, heroH, Math.max(1.8, 2.6 * s), p.dim, 1, 0.12);
	}

	const ioStr = `↑${formatTokens(m.input)} ↓${formatTokens(m.output)}`;
	const ioH = (compact ? 9.6 : 11.2) * s;
	const ioW = canvas.measureText(ioStr, ioH, 0.14);
	if (heroEnd + 6 * s + ioW <= box.innerRight) {
		canvas.drawTextRight(ioStr, box.innerRight, heroY + heroH - ioH - 0.5 * s, ioH, Math.max(1.3, 1.75 * s), p.label, 0.96, 0.14);
	}

	// Tool activity matrix + turn/tool counts
	const matrixTop = heroY + heroH + (compact ? 4.5 : 7.5) * s;
	const matrixH = compact ? box.bodyBottom - matrixTop : Math.round((box.bodyBottom - matrixTop) * 0.52);
	const matrixW = box.innerRight - box.innerLeft;
	if (matrixH >= 9 * s && matrixW >= 24 * s) {
		canvas.fillRoundedRect(box.innerLeft, matrixTop, matrixW, matrixH, 5 * s, p.wellBg, 0.85);
		const pills = [
			...m.recentTools.map((t) => t.status),
			...snap.live.activeTools.map(() => "running" as const),
		].slice(-24);

		const maxSlots = 24;
		const innerPadX = 5 * s;
		const innerPadY = Math.max(2, 3 * s);
		const plotW = matrixW - innerPadX * 2;
		const capH = Math.max(4, matrixH - innerPadY * 2);
		const gap = Math.max(1.5, 2.2 * s);
		const capW = Math.max(2.5, (plotW - gap * (maxSlots - 1)) / maxSlots);

		for (let i = 0; i < maxSlots; i++) {
			const cx = box.innerLeft + innerPadX + i * (capW + gap);
			const cy = matrixTop + innerPadY;
			const status = i < pills.length ? pills[i] : undefined;
			const col =
				status === "ok"
					? p.success
					: status === "error"
						? p.error
						: status === "running"
							? p.accent
							: p.trackBg;
			const alpha = status ? (status === "running" ? 1 : 0.88) : 0.48;
			canvas.fillRoundedRect(cx, cy, capW, capH, Math.min(capW / 2, 2.5 * s), col, alpha);
			if (status === "running") {
				canvas.fillGlow(cx + capW / 2, cy + capH / 2, 1 * s, 5.5 * s, p.accent, 0.5);
			}
		}
	}

	if (!compact) {
		const footY = matrixTop + matrixH + 5.5 * s;
		const footH = 10.6 * s;
		if (footY + footH <= box.bodyBottom + 5 * s) {
			const summary = `${m.turns}T · ${m.toolCalls} TOOLS`;
			canvas.drawText(summary, box.innerLeft, footY, footH, Math.max(1.3, 1.7 * s), p.label, 0.96, 0.15);
			if (m.toolErrors > 0) {
				canvas.drawTextRight(`${m.toolErrors} FAIL`, box.innerRight, footY, footH, Math.max(1.3, 1.75 * s), p.error, 1, 0.15);
			} else if (snap.raceActive) {
				canvas.drawTextRight("RACE ON", box.innerRight, footY, footH, Math.max(1.3, 1.75 * s), p.accent, 1, 0.15);
			}
		}
	}
}

export interface RenderedHudCanvas {
	pngBase64: string;
	widthPx: number;
	heightPx: number;
	rows: number;
	hits: HudCardHit[];
}

/**
 * Render the full-width Kitty Graphics Protocol HUD canvas at native/HiDPI resolution.
 */
export function renderHudCanvas(
	cols: number,
	rows: 2 | 3,
	cell: CellDimensions,
	theme: Theme,
	snap: HudSnapshot,
): RenderedHudCanvas {
	const nativeW = Math.max(64, cols * cell.widthPx);
	const nativeH = Math.max(24, rows * cell.heightPx);
	// 2x supersample standard-DPI terminals while capping max width for <3ms PNG encode.
	const ss = nativeH < 90 && nativeW * 2 <= 3200 ? 2 : 1;
	const widthPx = nativeW * ss;
	const heightPx = nativeH * ss;
	const compact = rows === 2;
	const s = heightPx / (compact ? 72 : 108);

	const canvas = new Canvas(widthPx, heightPx);
	const palette = buildPalette(theme);
	const rects = layoutCards(cols, widthPx, heightPx, s);

	for (const rect of rects) {
		if (rect.id === "context") drawContextCard(canvas, rect, snap, palette, s, compact);
		else if (rect.id === "cache") drawCacheCard(canvas, rect, snap, palette, s, compact);
		else if (rect.id === "throughput") drawThroughputCard(canvas, rect, snap, palette, s, compact);
		else drawSessionCard(canvas, rect, snap, palette, s, compact);
	}

	return {
		pngBase64: canvas.toPngBase64(),
		widthPx,
		heightPx,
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
	const ctxPct = snap.contextPercent === null ? "?" : `${Math.round(snap.contextPercent)}%`;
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
				(m.cacheSavingsUsd >= 0.01 ? theme.fg("success", ` -${formatCost(m.cacheSavingsUsd)}`) : "")
			: theme.fg("dim", "cache —");

	const rate = snap.live.streaming ? snap.live.liveTokPerSec : snap.live.lastTokPerSec;
	const speedPart =
		rate !== undefined
			? theme.style(`${snap.live.streaming ? "~" : ""}${rate.toFixed(rate >= 100 ? 0 : 1)} tok/s`, {
					fg: snap.live.streaming ? "accent" : "text",
					bold: snap.live.streaming,
				})
			: "";

	const totalCost = m.cost + (snap.pendingCostUsd ?? 0);
	const sessionPart =
		(totalCost > 0
			? theme.fg("text", formatCost(totalCost)) + " "
			: m.totalTokens > 0
				? theme.fg("text", `${formatTokens(m.totalTokens)} tok`) + " "
				: "") +
		theme.fg("muted", `↑${formatTokens(m.input)} ↓${formatTokens(m.output)}`) +
		(m.toolCalls > 0
			? theme.fg(m.toolErrors > 0 ? "error" : "dim", ` · ${m.toolCalls}t${m.toolErrors > 0 ? `/${m.toolErrors}!` : ""}`)
			: "");

	const parts = [ctxPart, hitPart, speedPart, sessionPart].filter(Boolean);
	let out = parts[0]!;
	for (let i = 1; i < parts.length; i++) {
		const candidate = out + sep + parts[i]!;
		if (visibleWidth(candidate) <= width) out = candidate;
	}
	return truncateToWidth(out, width, "…");
}
