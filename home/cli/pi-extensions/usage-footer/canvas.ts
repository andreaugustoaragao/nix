/**
 * Pure-TypeScript HiDPI RGBA vector/SDF rasterizer and fast PNG encoder
 * for Kitty Graphics Protocol status bar telemetry charts.
 */

import { colorToRgb, mixColors, type Color, type RgbColor } from "@earendil-works/pi-tui";
import { crc32, deflateSync } from "node:zlib";
import { loadDefaultFontFamily, selectFontFace, type FontWeight, type TrueTypeFont } from "./ttf.ts";

export type { FontWeight };

export function rgbOf(color: Color): RgbColor {
	return colorToRgb(color);
}

export function lerpRgb(a: RgbColor, b: RgbColor, t: number): RgbColor {
	const k = Math.max(0, Math.min(1, t));
	return {
		r: Math.round(a.r + (b.r - a.r) * k),
		g: Math.round(a.g + (b.g - a.g) * k),
		b: Math.round(a.b + (b.b - a.b) * k),
	};
}

export function mixRgb(a: Color, b: Color, amount: number): RgbColor {
	return colorToRgb(mixColors(a, b, amount, "oklch"));
}

function clamp(v: number, lo: number, hi: number): number {
	return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
	const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
	return t * t * (3 - 2 * t);
}

/** Distance from point (px, py) to segment (x1, y1)-(x2, y2). */
function sdSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
	const vx = x2 - x1;
	const vy = y2 - y1;
	const wx = px - x1;
	const wy = py - y1;
	const lenSq = vx * vx + vy * vy;
	if (lenSq < 1e-6) return Math.hypot(wx, wy);
	const t = clamp((wx * vx + wy * vy) / lenSq, 0, 1);
	return Math.hypot(wx - t * vx, wy - t * vy);
}

/** Signed distance to axis-aligned rounded rectangle centered at (cx, cy) with half-extents (bx, by). */
function sdRoundedBox(px: number, py: number, cx: number, cy: number, bx: number, by: number, r: number): number {
	const qx = Math.abs(px - cx) - bx + r;
	const qy = Math.abs(py - cy) - by + r;
	return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

type Stroke = readonly (readonly [number, number])[];

interface GlyphDef {
	w: number; // width ratio relative to height
	strokes: readonly Stroke[];
}

/**
 * Geometric DIN/instrument-style vector stroke font.
 * Coordinates are normalized to x in [0, w], y in [0, 1] (top = 0, bottom = 1).
 */
const GLYPHS: Record<string, GlyphDef> = {
	"0": { w: 0.62, strokes: [[[0.18, 0.04], [0.44, 0.04], [0.58, 0.18], [0.58, 0.82], [0.44, 0.96], [0.18, 0.96], [0.04, 0.82], [0.04, 0.18], [0.18, 0.04]], [[0.14, 0.78], [0.48, 0.22]]] },
	"1": { w: 0.44, strokes: [[[0.10, 0.22], [0.26, 0.04], [0.26, 0.96]], [[0.08, 0.96], [0.42, 0.96]]] },
	"2": { w: 0.60, strokes: [[[0.06, 0.22], [0.18, 0.04], [0.44, 0.04], [0.56, 0.18], [0.56, 0.36], [0.44, 0.50], [0.06, 0.96], [0.58, 0.96]]] },
	"3": { w: 0.60, strokes: [[[0.06, 0.16], [0.18, 0.04], [0.44, 0.04], [0.56, 0.18], [0.56, 0.34], [0.42, 0.48], [0.22, 0.48]], [[0.42, 0.48], [0.56, 0.62], [0.56, 0.82], [0.44, 0.96], [0.18, 0.96], [0.06, 0.84]]] },
	"4": { w: 0.62, strokes: [[[0.46, 0.96], [0.46, 0.04], [0.04, 0.66], [0.60, 0.66]]] },
	"5": { w: 0.60, strokes: [[[0.54, 0.04], [0.08, 0.04], [0.06, 0.46], [0.42, 0.46], [0.56, 0.58], [0.56, 0.82], [0.44, 0.96], [0.16, 0.96], [0.06, 0.84]]] },
	"6": { w: 0.60, strokes: [[[0.50, 0.12], [0.40, 0.04], [0.20, 0.04], [0.06, 0.22], [0.06, 0.82], [0.18, 0.96], [0.44, 0.96], [0.56, 0.82], [0.56, 0.58], [0.44, 0.46], [0.18, 0.46], [0.06, 0.58]]] },
	"7": { w: 0.58, strokes: [[[0.06, 0.04], [0.56, 0.04], [0.24, 0.96]]] },
	"8": { w: 0.60, strokes: [[[0.20, 0.48], [0.08, 0.36], [0.08, 0.16], [0.20, 0.04], [0.40, 0.04], [0.52, 0.16], [0.52, 0.36], [0.40, 0.48], [0.20, 0.48], [0.06, 0.60], [0.06, 0.82], [0.18, 0.96], [0.42, 0.96], [0.54, 0.82], [0.54, 0.60], [0.40, 0.48]]] },
	"9": { w: 0.60, strokes: [[[0.54, 0.42], [0.42, 0.54], [0.18, 0.54], [0.06, 0.40], [0.06, 0.18], [0.18, 0.04], [0.42, 0.04], [0.54, 0.18], [0.54, 0.78], [0.40, 0.96], [0.18, 0.96], [0.08, 0.88]]] },

	"A": { w: 0.64, strokes: [[[0.04, 0.96], [0.32, 0.04], [0.60, 0.96]], [[0.14, 0.66], [0.50, 0.66]]] },
	"B": { w: 0.60, strokes: [[[0.06, 0.96], [0.06, 0.04], [0.40, 0.04], [0.52, 0.16], [0.52, 0.36], [0.40, 0.48], [0.06, 0.48]], [[0.40, 0.48], [0.56, 0.60], [0.56, 0.84], [0.42, 0.96], [0.06, 0.96]]] },
	"C": { w: 0.60, strokes: [[[0.56, 0.20], [0.44, 0.04], [0.20, 0.04], [0.06, 0.20], [0.06, 0.80], [0.20, 0.96], [0.44, 0.96], [0.56, 0.80]]] },
	"D": { w: 0.62, strokes: [[[0.06, 0.96], [0.06, 0.04], [0.38, 0.04], [0.56, 0.22], [0.56, 0.78], [0.38, 0.96], [0.06, 0.96]]] },
	"E": { w: 0.54, strokes: [[[0.52, 0.04], [0.06, 0.04], [0.06, 0.96], [0.52, 0.96]], [[0.06, 0.48], [0.42, 0.48]]] },
	"F": { w: 0.52, strokes: [[[0.50, 0.04], [0.06, 0.04], [0.06, 0.96]], [[0.06, 0.50], [0.42, 0.50]]] },
	"G": { w: 0.64, strokes: [[[0.58, 0.20], [0.46, 0.04], [0.20, 0.04], [0.06, 0.20], [0.06, 0.80], [0.20, 0.96], [0.46, 0.96], [0.58, 0.82], [0.58, 0.54], [0.34, 0.54]]] },
	"H": { w: 0.60, strokes: [[[0.06, 0.04], [0.06, 0.96]], [[0.54, 0.04], [0.54, 0.96]], [[0.06, 0.48], [0.54, 0.48]]] },
	"I": { w: 0.34, strokes: [[[0.17, 0.04], [0.17, 0.96]], [[0.06, 0.04], [0.28, 0.04]], [[0.06, 0.96], [0.28, 0.96]]] },
	"J": { w: 0.52, strokes: [[[0.44, 0.04], [0.44, 0.78], [0.32, 0.96], [0.14, 0.96], [0.06, 0.82]]] },
	"K": { w: 0.60, strokes: [[[0.06, 0.04], [0.06, 0.96]], [[0.54, 0.04], [0.08, 0.54]], [[0.22, 0.40], [0.56, 0.96]]] },
	"L": { w: 0.50, strokes: [[[0.06, 0.04], [0.06, 0.96], [0.48, 0.96]]] },
	"M": { w: 0.74, strokes: [[[0.06, 0.96], [0.06, 0.04], [0.37, 0.58], [0.68, 0.04], [0.68, 0.96]]] },
	"N": { w: 0.62, strokes: [[[0.06, 0.96], [0.06, 0.04], [0.56, 0.96], [0.56, 0.04]]] },
	"O": { w: 0.64, strokes: [[[0.20, 0.04], [0.44, 0.04], [0.58, 0.20], [0.58, 0.80], [0.44, 0.96], [0.20, 0.96], [0.06, 0.80], [0.06, 0.20], [0.20, 0.04]]] },
	"P": { w: 0.58, strokes: [[[0.06, 0.96], [0.06, 0.04], [0.40, 0.04], [0.54, 0.18], [0.54, 0.38], [0.40, 0.52], [0.06, 0.52]]] },
	"Q": { w: 0.64, strokes: [[[0.20, 0.04], [0.44, 0.04], [0.58, 0.20], [0.58, 0.80], [0.44, 0.96], [0.20, 0.96], [0.06, 0.80], [0.06, 0.20], [0.20, 0.04]], [[0.38, 0.72], [0.60, 0.98]]] },
	"R": { w: 0.60, strokes: [[[0.06, 0.96], [0.06, 0.04], [0.40, 0.04], [0.54, 0.18], [0.54, 0.38], [0.40, 0.52], [0.06, 0.52]], [[0.34, 0.52], [0.56, 0.96]]] },
	"S": { w: 0.58, strokes: [[[0.52, 0.16], [0.40, 0.04], [0.18, 0.04], [0.06, 0.18], [0.06, 0.34], [0.18, 0.46], [0.42, 0.52], [0.54, 0.66], [0.54, 0.82], [0.42, 0.96], [0.16, 0.96], [0.06, 0.84]]] },
	"T": { w: 0.58, strokes: [[[0.04, 0.04], [0.54, 0.04]], [[0.29, 0.04], [0.29, 0.96]]] },
	"U": { w: 0.60, strokes: [[[0.06, 0.04], [0.06, 0.78], [0.20, 0.96], [0.40, 0.96], [0.54, 0.78], [0.54, 0.04]]] },
	"V": { w: 0.62, strokes: [[[0.04, 0.04], [0.31, 0.96], [0.58, 0.04]]] },
	"W": { w: 0.80, strokes: [[[0.04, 0.04], [0.20, 0.96], [0.40, 0.40], [0.60, 0.96], [0.76, 0.04]]] },
	"X": { w: 0.58, strokes: [[[0.06, 0.04], [0.52, 0.96]], [[0.52, 0.04], [0.06, 0.96]]] },
	"Y": { w: 0.58, strokes: [[[0.04, 0.04], [0.29, 0.50], [0.54, 0.04]], [[0.29, 0.50], [0.29, 0.96]]] },
	"Z": { w: 0.58, strokes: [[[0.06, 0.04], [0.54, 0.04], [0.06, 0.96], [0.54, 0.96]]] },

	// Lowercase glyphs for compact telemetry labels and units.
	"a": { w: 0.50, strokes: [[[0.06, 0.46], [0.17, 0.36], [0.33, 0.36], [0.44, 0.46], [0.44, 0.96]], [[0.44, 0.58], [0.17, 0.58], [0.06, 0.69], [0.06, 0.85], [0.17, 0.96], [0.33, 0.96], [0.44, 0.85]]] },
	"b": { w: 0.52, strokes: [[[0.06, 0.04], [0.06, 0.96]], [[0.06, 0.46], [0.16, 0.36], [0.36, 0.36], [0.46, 0.46], [0.46, 0.86], [0.36, 0.96], [0.16, 0.96], [0.06, 0.86]]] },
	"c": { w: 0.48, strokes: [[[0.42, 0.45], [0.33, 0.36], [0.16, 0.36], [0.06, 0.46], [0.06, 0.86], [0.16, 0.96], [0.33, 0.96], [0.42, 0.87]]] },
	"d": { w: 0.52, strokes: [[[0.46, 0.04], [0.46, 0.96]], [[0.46, 0.46], [0.36, 0.36], [0.16, 0.36], [0.06, 0.46], [0.06, 0.86], [0.16, 0.96], [0.36, 0.96], [0.46, 0.86]]] },
	"e": { w: 0.52, strokes: [[[0.06, 0.64], [0.46, 0.64], [0.46, 0.46], [0.36, 0.36], [0.16, 0.36], [0.06, 0.46], [0.06, 0.86], [0.16, 0.96], [0.36, 0.96], [0.46, 0.88]]] },
	"f": { w: 0.38, strokes: [[[0.34, 0.08], [0.24, 0.04], [0.16, 0.14], [0.16, 0.96]], [[0.06, 0.38], [0.32, 0.38]]] },
	"g": { w: 0.52, strokes: [[[0.46, 0.36], [0.46, 1.13], [0.35, 1.24], [0.16, 1.24], [0.06, 1.17]], [[0.46, 0.46], [0.36, 0.36], [0.16, 0.36], [0.06, 0.46], [0.06, 0.85], [0.16, 0.95], [0.36, 0.95], [0.46, 0.85]]] },
	"h": { w: 0.52, strokes: [[[0.06, 0.04], [0.06, 0.96]], [[0.06, 0.46], [0.16, 0.36], [0.36, 0.36], [0.46, 0.46], [0.46, 0.96]]] },
	"i": { w: 0.21, strokes: [[[0.105, 0.18]], [[0.105, 0.36], [0.105, 0.96]]] },
	"j": { w: 0.28, strokes: [[[0.18, 0.18]], [[0.18, 0.36], [0.18, 1.14], [0.10, 1.24], [0.04, 1.24]]] },
	"k": { w: 0.52, strokes: [[[0.06, 0.04], [0.06, 0.96]], [[0.46, 0.36], [0.08, 0.68]], [[0.20, 0.58], [0.48, 0.96]]] },
	"l": { w: 0.21, strokes: [[[0.105, 0.04], [0.105, 0.96]]] },
	"m": { w: 0.72, strokes: [[[0.06, 0.96], [0.06, 0.36]], [[0.06, 0.48], [0.18, 0.36], [0.28, 0.36], [0.36, 0.46], [0.36, 0.96]], [[0.36, 0.48], [0.48, 0.36], [0.58, 0.36], [0.66, 0.46], [0.66, 0.96]]] },
	"n": { w: 0.52, strokes: [[[0.06, 0.36], [0.06, 0.96]], [[0.06, 0.46], [0.16, 0.36], [0.36, 0.36], [0.46, 0.46], [0.46, 0.96]]] },
	"o": { w: 0.52, strokes: [[[0.18, 0.36], [0.34, 0.36], [0.46, 0.48], [0.46, 0.84], [0.34, 0.96], [0.18, 0.96], [0.06, 0.84], [0.06, 0.48], [0.18, 0.36]]] },
	"p": { w: 0.52, strokes: [[[0.06, 0.36], [0.06, 1.24]], [[0.06, 0.46], [0.16, 0.36], [0.36, 0.36], [0.46, 0.46], [0.46, 0.86], [0.36, 0.96], [0.16, 0.96], [0.06, 0.86]]] },
	"q": { w: 0.52, strokes: [[[0.46, 0.36], [0.46, 1.24]], [[0.46, 0.46], [0.36, 0.36], [0.16, 0.36], [0.06, 0.46], [0.06, 0.86], [0.16, 0.96], [0.36, 0.96], [0.46, 0.86]]] },
	"r": { w: 0.38, strokes: [[[0.06, 0.36], [0.06, 0.96]], [[0.06, 0.49], [0.18, 0.36], [0.32, 0.36]]] },
	"s": { w: 0.48, strokes: [[[0.42, 0.44], [0.34, 0.36], [0.16, 0.36], [0.06, 0.46], [0.06, 0.56], [0.16, 0.64], [0.34, 0.68], [0.44, 0.76], [0.44, 0.86], [0.34, 0.96], [0.14, 0.96], [0.06, 0.88]]] },
	"t": { w: 0.40, strokes: [[[0.18, 0.12], [0.18, 0.86], [0.28, 0.96], [0.36, 0.96]], [[0.06, 0.36], [0.34, 0.36]]] },
	"u": { w: 0.52, strokes: [[[0.06, 0.36], [0.06, 0.86], [0.16, 0.96], [0.36, 0.96], [0.46, 0.86]], [[0.46, 0.36], [0.46, 0.96]]] },
	"v": { w: 0.52, strokes: [[[0.06, 0.36], [0.26, 0.96], [0.46, 0.36]]] },
	"w": { w: 0.72, strokes: [[[0.04, 0.36], [0.18, 0.96], [0.36, 0.54], [0.54, 0.96], [0.68, 0.36]]] },
	"x": { w: 0.48, strokes: [[[0.06, 0.36], [0.42, 0.96]], [[0.42, 0.36], [0.06, 0.96]]] },
	"y": { w: 0.52, strokes: [[[0.06, 0.36], [0.26, 0.92]], [[0.46, 0.36], [0.14, 1.24]]] },
	"z": { w: 0.48, strokes: [[[0.06, 0.36], [0.42, 0.36], [0.06, 0.96], [0.42, 0.96]]] },

	"%": { w: 0.70, strokes: [[[0.10, 0.94], [0.60, 0.06]], [[0.14, 0.08], [0.24, 0.08], [0.24, 0.24], [0.14, 0.24], [0.14, 0.08]], [[0.46, 0.76], [0.56, 0.76], [0.56, 0.92], [0.46, 0.92], [0.46, 0.76]]] },
	"$": { w: 0.58, strokes: [[[0.29, 0.00], [0.29, 1.00]], [[0.50, 0.20], [0.40, 0.10], [0.18, 0.10], [0.08, 0.22], [0.08, 0.36], [0.18, 0.46], [0.40, 0.52], [0.52, 0.64], [0.52, 0.80], [0.40, 0.90], [0.16, 0.90], [0.06, 0.80]]] },
	".": { w: 0.22, strokes: [[[0.11, 0.88], [0.11, 0.96]]] },
	"…": { w: 0.66, strokes: [[[0.11, 0.90]], [[0.33, 0.90]], [[0.55, 0.90]]] },
	",": { w: 0.24, strokes: [[[0.14, 0.84], [0.08, 1.02]]] },
	":": { w: 0.22, strokes: [[[0.11, 0.30], [0.11, 0.36]], [[0.11, 0.82], [0.11, 0.88]]] },
	"/": { w: 0.44, strokes: [[[0.06, 0.96], [0.38, 0.04]]] },
	"-": { w: 0.44, strokes: [[[0.06, 0.52], [0.38, 0.52]]] },
	"_": { w: 0.52, strokes: [[[0.04, 0.98], [0.48, 0.98]]] },
	"—": { w: 0.58, strokes: [[[0.04, 0.52], [0.54, 0.52]]] },
	"+": { w: 0.50, strokes: [[[0.06, 0.52], [0.44, 0.52]], [[0.25, 0.28], [0.25, 0.76]]] },
	"~": { w: 0.56, strokes: [[[0.04, 0.56], [0.18, 0.42], [0.38, 0.62], [0.52, 0.46]]] },
	"·": { w: 0.28, strokes: [[[0.14, 0.48], [0.14, 0.52]]] },
	"!": { w: 0.24, strokes: [[[0.12, 0.04], [0.12, 0.68]], [[0.12, 0.88], [0.12, 0.94]]] },
	"?": { w: 0.54, strokes: [[[0.08, 0.22], [0.20, 0.04], [0.38, 0.04], [0.48, 0.18], [0.48, 0.36], [0.28, 0.52], [0.28, 0.68]], [[0.28, 0.88], [0.28, 0.94]]] },
	"(": { w: 0.32, strokes: [[[0.26, 0.04], [0.12, 0.24], [0.08, 0.50], [0.12, 0.76], [0.26, 0.96]]] },
	")": { w: 0.32, strokes: [[[0.06, 0.04], [0.20, 0.24], [0.24, 0.50], [0.20, 0.76], [0.06, 0.96]]] },
	"[": { w: 0.30, strokes: [[[0.24, 0.04], [0.08, 0.04], [0.08, 0.96], [0.24, 0.96]]] },
	"]": { w: 0.30, strokes: [[[0.06, 0.04], [0.22, 0.04], [0.22, 0.96], [0.06, 0.96]]] },
	"@": { w: 0.72, strokes: [[[0.52, 0.58], [0.44, 0.66], [0.30, 0.66], [0.22, 0.56], [0.22, 0.42], [0.32, 0.32], [0.44, 0.32], [0.52, 0.42], [0.52, 0.66], [0.62, 0.66], [0.68, 0.54], [0.68, 0.26], [0.54, 0.08], [0.24, 0.08], [0.06, 0.26], [0.06, 0.74], [0.24, 0.92], [0.58, 0.92]]] },
	"#": { w: 0.62, strokes: [[[0.22, 0.08], [0.14, 0.92]], [[0.48, 0.08], [0.40, 0.92]], [[0.06, 0.34], [0.56, 0.34]], [[0.04, 0.66], [0.54, 0.66]]] },
	"*": { w: 0.48, strokes: [[[0.24, 0.16], [0.24, 0.56]], [[0.08, 0.26], [0.40, 0.46]], [[0.40, 0.26], [0.08, 0.46]]] },
	"↑": { w: 0.50, strokes: [[[0.25, 0.94], [0.25, 0.08]], [[0.06, 0.32], [0.25, 0.08], [0.44, 0.32]]] },
	"↓": { w: 0.50, strokes: [[[0.25, 0.06], [0.25, 0.92]], [[0.06, 0.68], [0.25, 0.92], [0.44, 0.68]]] },
	"×": { w: 0.46, strokes: [[[0.08, 0.28], [0.38, 0.76]], [[0.38, 0.28], [0.08, 0.76]]] },
	" ": { w: 0.36, strokes: [] },
};

function lookupGlyph(ch: string): GlyphDef {
	return GLYPHS[ch] ?? GLYPHS[ch.toUpperCase()] ?? GLYPHS[" "]!;
}

/** Whether `ch` has a dedicated glyph in the active TrueType font or vector fallback. */
export function hasGlyph(ch: string): boolean {
	if (ch === " ") return true;
	const family = loadDefaultFontFamily();
	if (family) {
		const cp = ch.codePointAt(0);
		if (cp !== undefined && family.medium.hasCodePoint(cp)) return true;
	}
	return Object.prototype.hasOwnProperty.call(GLYPHS, ch) || Object.prototype.hasOwnProperty.call(GLYPHS, ch.toUpperCase());
}

function inferWeight(height: number, strokeWidth?: number, tracking = 0.14): FontWeight {
	if (strokeWidth !== undefined && height > 0) {
		const ratio = strokeWidth / height;
		if (ratio >= 0.125) return "semibold";
		if (ratio >= 0.106) return "medium";
		return "regular";
	}
	if (tracking <= 0.112) return "semibold";
	return "medium";
}

function resolveTtfFace(weight: FontWeight): TrueTypeFont | null {
	const family = loadDefaultFontFamily();
	return family ? selectFontFace(family, weight) : null;
}

/** Convert legacy stroke-font tracking (0.06..0.14) to subtle TrueType extra tracking. */
function ttfExtraTracking(tracking: number): number {
	return Math.max(0, (tracking - 0.11) * 0.35);
}

export class Canvas {
	readonly width: number;
	readonly height: number;
	private readonly stride: number;
	private readonly buf: Buffer;

	constructor(width: number, height: number) {
		this.width = Math.max(1, Math.round(width));
		this.height = Math.max(1, Math.round(height));
		this.stride = this.width * 4 + 1;
		// Filter byte 0 at index y * stride is already zero-initialized.
		this.buf = Buffer.alloc(this.stride * this.height);
	}

	/** Alpha-blend a single pixel with straight-alpha over compositing. */
	blend(x: number, y: number, r: number, g: number, b: number, a: number): void {
		if (x < 0 || y < 0 || x >= this.width || y >= this.height || a <= 0.002) return;
		const i = y * this.stride + 1 + x * 4;
		const sa = a >= 1 ? 1 : a;
		const da = this.buf[i + 3]! / 255;
		const outA = sa + da * (1 - sa);
		if (outA <= 0) return;
		if (sa >= 0.999) {
			this.buf[i] = r;
			this.buf[i + 1] = g;
			this.buf[i + 2] = b;
			this.buf[i + 3] = 255;
			return;
		}
		const invOut = 1 / outA;
		const keep = da * (1 - sa);
		this.buf[i] = Math.round((r * sa + this.buf[i]! * keep) * invOut);
		this.buf[i + 1] = Math.round((g * sa + this.buf[i + 1]! * keep) * invOut);
		this.buf[i + 2] = Math.round((b * sa + this.buf[i + 2]! * keep) * invOut);
		this.buf[i + 3] = Math.round(outA * 255);
	}

	/** Anti-aliased filled rounded rectangle with optional top-to-bottom gradient. */
	fillRoundedRect(
		x: number,
		y: number,
		w: number,
		h: number,
		radius: number,
		topColor: RgbColor,
		alpha = 1,
		bottomColor?: RgbColor,
	): void {
		if (w <= 0 || h <= 0 || alpha <= 0) return;
		const r = Math.max(0, Math.min(radius, w / 2, h / 2));
		const cx = x + w / 2;
		const cy = y + h / 2;
		const bx = w / 2;
		const by = h / 2;
		const minX = Math.max(0, Math.floor(x - 1));
		const maxX = Math.min(this.width - 1, Math.ceil(x + w + 1));
		const minY = Math.max(0, Math.floor(y - 1));
		const maxY = Math.min(this.height - 1, Math.ceil(y + h + 1));
		const grad = bottomColor !== undefined;
		const innerMinY = Math.ceil(y + r + 1);
		const innerMaxY = Math.floor(y + h - r - 1);
		const innerMinX = Math.max(minX, Math.ceil(x + 1));
		const innerMaxX = Math.min(maxX, Math.floor(x + w - 1));
		const cornerMinX = Math.max(minX, Math.ceil(x + r + 1));
		const cornerMaxX = Math.min(maxX, Math.floor(x + w - r - 1));
		for (let py = minY; py <= maxY; py++) {
			const fy = py + 0.5;
			const c = grad ? lerpRgb(topColor, bottomColor, (fy - y) / h) : topColor;
			const isMiddleY = py >= innerMinY && py <= innerMaxY;
			const fastStart = isMiddleY ? innerMinX : cornerMinX;
			const fastEnd = isMiddleY ? innerMaxX : cornerMaxX;
			if (
				fastStart <= fastEnd &&
				(isMiddleY || (py >= innerMinY - r && py <= innerMaxY + r && fy >= y + 1 && fy <= y + h - 1))
			) {
				for (let px = minX; px < fastStart; px++) {
					const cov = clamp(0.5 - sdRoundedBox(px + 0.5, fy, cx, cy, bx, by, r), 0, 1);
					if (cov > 0) this.blend(px, py, c.r, c.g, c.b, cov * alpha);
				}
				for (let px = fastStart; px <= fastEnd; px++) {
					this.blend(px, py, c.r, c.g, c.b, alpha);
				}
				for (let px = fastEnd + 1; px <= maxX; px++) {
					const cov = clamp(0.5 - sdRoundedBox(px + 0.5, fy, cx, cy, bx, by, r), 0, 1);
					if (cov > 0) this.blend(px, py, c.r, c.g, c.b, cov * alpha);
				}
			} else {
				for (let px = minX; px <= maxX; px++) {
					const cov = clamp(0.5 - sdRoundedBox(px + 0.5, fy, cx, cy, bx, by, r), 0, 1);
					if (cov > 0) this.blend(px, py, c.r, c.g, c.b, cov * alpha);
				}
			}
		}
	}

	/** Anti-aliased filled circle. */
	fillCircle(cx: number, cy: number, radius: number, color: RgbColor, alpha = 1): void {
		if (radius <= 0 || alpha <= 0) return;
		const minX = Math.max(0, Math.floor(cx - radius - 1.5));
		const maxX = Math.min(this.width - 1, Math.ceil(cx + radius + 1.5));
		const minY = Math.max(0, Math.floor(cy - radius - 1.5));
		const maxY = Math.min(this.height - 1, Math.ceil(cy + radius + 1.5));
		for (let py = minY; py <= maxY; py++) {
			const dy = py + 0.5 - cy;
			for (let px = minX; px <= maxX; px++) {
				const d = Math.hypot(px + 0.5 - cx, dy) - radius;
				const cov = clamp(0.5 - d, 0, 1);
				if (cov > 0) this.blend(px, py, color.r, color.g, color.b, cov * alpha);
			}
		}
	}

	/** Soft radial glow halo. */
	fillGlow(cx: number, cy: number, innerRadius: number, outerRadius: number, color: RgbColor, peakAlpha: number): void {
		if (outerRadius <= innerRadius || peakAlpha <= 0) return;
		const minX = Math.max(0, Math.floor(cx - outerRadius));
		const maxX = Math.min(this.width - 1, Math.ceil(cx + outerRadius));
		const minY = Math.max(0, Math.floor(cy - outerRadius));
		const maxY = Math.min(this.height - 1, Math.ceil(cy + outerRadius));
		for (let py = minY; py <= maxY; py++) {
			const dy = py + 0.5 - cy;
			for (let px = minX; px <= maxX; px++) {
				const dist = Math.hypot(px + 0.5 - cx, dy);
				if (dist >= outerRadius) continue;
				const t = 1 - smoothstep(innerRadius, outerRadius, dist);
				this.blend(px, py, color.r, color.g, color.b, peakAlpha * t * t);
			}
		}
	}

	/** Anti-aliased round-capped line segment. */
	drawSegment(x1: number, y1: number, x2: number, y2: number, thickness: number, color: RgbColor, alpha = 1): void {
		if (thickness <= 0 || alpha <= 0) return;
		const r = thickness / 2;
		const pad = Math.ceil(r + 1.5);
		const minX = Math.max(0, Math.floor(Math.min(x1, x2) - pad));
		const maxX = Math.min(this.width - 1, Math.ceil(Math.max(x1, x2) + pad));
		const minY = Math.max(0, Math.floor(Math.min(y1, y2) - pad));
		const maxY = Math.min(this.height - 1, Math.ceil(Math.max(y1, y2) + pad));
		for (let py = minY; py <= maxY; py++) {
			const fy = py + 0.5;
			for (let px = minX; px <= maxX; px++) {
				const d = sdSegment(px + 0.5, fy, x1, y1, x2, y2) - r;
				const cov = clamp(0.5 - d, 0, 1);
				if (cov > 0) this.blend(px, py, color.r, color.g, color.b, cov * alpha);
			}
		}
	}

	/** Dashed horizontal reference hairline. */
	drawDashedHLine(x1: number, x2: number, y: number, dash: number, gap: number, color: RgbColor, alpha = 1): void {
		const py = Math.round(y);
		if (py < 0 || py >= this.height) return;
		const period = Math.max(2, dash + gap);
		const start = Math.max(0, Math.floor(x1));
		const end = Math.min(this.width - 1, Math.ceil(x2));
		for (let px = start; px <= end; px++) {
			if (((px - start) % period) < dash) {
				this.blend(px, py, color.r, color.g, color.b, alpha);
			}
		}
	}

	/**
	 * Anti-aliased radial arc with rounded endcaps and optional gradient callback.
	 * Angles are in radians, clockwise from +X (standard canvas screen coordinates).
	 */
	drawArc(
		cx: number,
		cy: number,
		radius: number,
		thickness: number,
		startRad: number,
		sweepRad: number,
		colorAt: (t: number) => RgbColor,
		alpha = 1,
	): void {
		if (sweepRad <= 0.001 || radius <= 0 || thickness <= 0 || alpha <= 0) return;
		const halfT = thickness / 2;
		const outer = radius + halfT + 1.5;
		const minX = Math.max(0, Math.floor(cx - outer));
		const maxX = Math.min(this.width - 1, Math.ceil(cx + outer));
		const minY = Math.max(0, Math.floor(cy - outer));
		const maxY = Math.min(this.height - 1, Math.ceil(cy + outer));
		const endRad = startRad + sweepRad;
		const sx = cx + Math.cos(startRad) * radius;
		const sy = cy + Math.sin(startRad) * radius;
		const ex = cx + Math.cos(endRad) * radius;
		const ey = cy + Math.sin(endRad) * radius;
		const TAU = Math.PI * 2;
		const fullCircle = sweepRad >= TAU - 1e-3;
		const normStart = ((startRad % TAU) + TAU) % TAU;

		for (let py = minY; py <= maxY; py++) {
			const dy = py + 0.5 - cy;
			for (let px = minX; px <= maxX; px++) {
				const dx = px + 0.5 - cx;
				const dist = Math.hypot(dx, dy);
				if (dist > outer || dist < Math.max(0, radius - halfT - 1.5)) continue;
				const ang = ((Math.atan2(dy, dx) % TAU) + TAU) % TAU;
				let rel = ang - normStart;
				if (rel < 0) rel += TAU;
				let d: number;
				let t: number;
				if (fullCircle || rel <= sweepRad) {
					d = Math.abs(dist - radius) - halfT;
					t = clamp(rel / sweepRad, 0, 1);
				} else {
					const ds = Math.hypot(px + 0.5 - sx, py + 0.5 - sy) - halfT;
					const de = Math.hypot(px + 0.5 - ex, py + 0.5 - ey) - halfT;
					if (ds < de) {
						d = ds;
						t = 0;
					} else {
						d = de;
						t = 1;
					}
				}
				const cov = clamp(0.5 - d, 0, 1);
				if (cov > 0) {
					const c = colorAt(t);
					this.blend(px, py, c.r, c.g, c.b, cov * alpha);
				}
			}
		}
	}

	/**
	 * Smooth anti-aliased area sparkline with vertical gradient fill and glowing terminal point.
	 */
	drawAreaSparkline(
		x: number,
		y: number,
		w: number,
		h: number,
		values: readonly number[],
		minV: number,
		maxV: number,
		strokeColor: RgbColor,
		fillColor: RgbColor,
		topAlpha: number,
		bottomAlpha: number,
		strokeWidth: number,
		highlightLast = true,
	): void {
		if (values.length === 0 || w < 4 || h < 4) return;
		const span = Math.max(1e-6, maxV - minV);
		const padY = Math.max(2, strokeWidth + 1);
		const usableH = Math.max(2, h - padY * 2);
		const pts: { px: number; py: number }[] = [];
		const n = values.length;
		for (let i = 0; i < n; i++) {
			const px = n === 1 ? x + w : x + (i / (n - 1)) * w;
			const norm = clamp((values[i]! - minV) / span, 0, 1);
			const py = y + h - padY - norm * usableH;
			pts.push({ px, py });
		}
		if (n === 1) {
			pts.unshift({ px: x, py: pts[0]!.py });
		}

		// Translucent gradient area fill beneath polyline.
		const bottomY = y + h;
		const minX = Math.max(0, Math.floor(x));
		const maxX = Math.min(this.width - 1, Math.ceil(x + w));
		const minY = Math.max(0, Math.floor(y));
		const maxY = Math.min(this.height - 1, Math.ceil(bottomY));
		let segIdx = 0;
		for (let px = minX; px <= maxX; px++) {
			const fx = px + 0.5;
			while (segIdx < pts.length - 2 && pts[segIdx + 1]!.px < fx) segIdx++;
			const p0 = pts[segIdx]!;
			const p1 = pts[segIdx + 1]!;
			const t = p1.px > p0.px ? clamp((fx - p0.px) / (p1.px - p0.px), 0, 1) : 0;
			const curveY = p0.py + (p1.py - p0.py) * t;
			const startY = Math.max(minY, Math.floor(curveY));
			for (let py = startY; py <= maxY; py++) {
				const fy = py + 0.5;
				const edgeCov = clamp(fy - curveY + 0.5, 0, 1);
				if (edgeCov <= 0) continue;
				const depth = clamp((fy - curveY) / Math.max(1, bottomY - curveY), 0, 1);
				const a = (topAlpha + (bottomAlpha - topAlpha) * depth) * edgeCov;
				this.blend(px, py, fillColor.r, fillColor.g, fillColor.b, a);
			}
		}

		// Crisp anti-aliased polyline stroke.
		for (let i = 0; i < pts.length - 1; i++) {
			const p0 = pts[i]!;
			const p1 = pts[i + 1]!;
			this.drawSegment(p0.px, p0.py, p1.px, p1.py, strokeWidth, strokeColor, 0.96);
		}

		// Glowing latest point dot.
		if (highlightLast) {
			const last = pts[pts.length - 1]!;
			this.fillGlow(last.px, last.py, strokeWidth * 0.8, strokeWidth * 3.2, strokeColor, 0.5);
			this.fillCircle(last.px, last.py, strokeWidth * 1.1, strokeColor, 1);
		}
	}

	/** Measure text width in pixels (uses active TrueType font when available, else vector fallback). */
	static measureText(text: string, height: number, tracking = 0.14, weight?: FontWeight): number {
		if (!text || height <= 0) return 0;
		const face = resolveTtfFace(weight ?? inferWeight(height, undefined, tracking));
		if (face) {
			const extra = ttfExtraTracking(tracking);
			const trackPx = extra * height;
			let total = 0;
			let prevGid = 0;
			let idx = 0;
			for (const ch of text) {
				const cp = ch.codePointAt(0)!;
				if (idx > 0) total += trackPx;
				if (face.hasCodePoint(cp)) {
					const gid = face.getGlyphId(cp);
					if (idx > 0 && prevGid && gid) {
						total += face.getKerningPx(prevGid, gid, height);
					}
					total += face.getAdvancePx(cp, height);
					prevGid = gid;
				} else {
					total += lookupGlyph(ch).w * height;
					prevGid = 0;
				}
				idx++;
			}
			return total;
		}
		let total = 0;
		for (let i = 0; i < text.length; i++) {
			const glyph = lookupGlyph(text[i]!);
			total += glyph.w * height;
			if (i < text.length - 1) total += tracking * height;
		}
		return total;
	}

	measureText(text: string, height: number, tracking = 0.14, weight?: FontWeight): number {
		return Canvas.measureText(text, height, tracking, weight);
	}

	/** Truncate text with an ellipsis so its rendered pixel width fits within `maxPx`. */
	static truncateText(text: string, maxPx: number, height: number, tracking = 0.14, weight?: FontWeight): string {
		if (!text || maxPx <= 0 || height <= 0) return "";
		if (Canvas.measureText(text, height, tracking, weight) <= maxPx) return text;
		const ellipsis = "…";
		const ellW = Canvas.measureText(ellipsis, height, tracking, weight);
		if (ellW > maxPx) return "";
		let end = text.length;
		while (end > 0 && Canvas.measureText(text.slice(0, end) + ellipsis, height, tracking, weight) > maxPx) {
			end--;
		}
		return end > 0 ? text.slice(0, end).trimEnd() + ellipsis : "";
	}

	truncateText(text: string, maxPx: number, height: number, tracking = 0.14, weight?: FontWeight): string {
		return Canvas.truncateText(text, maxPx, height, tracking, weight);
	}

	/** Render smooth anti-aliased text (TrueType analytic coverage with vector stroke fallback). Returns rendered width. */
	drawText(
		text: string,
		x: number,
		y: number,
		height: number,
		strokeWidth: number,
		color: RgbColor,
		alpha = 1,
		tracking = 0.14,
		weight?: FontWeight,
	): number {
		if (!text || height <= 0 || alpha <= 0) return 0;
		const resolvedWeight = weight ?? inferWeight(height, strokeWidth, tracking);
		const face = resolveTtfFace(resolvedWeight);
		if (face) {
			const extraPx = ttfExtraTracking(tracking) * height;
			let cursor = x;
			let prevGid = 0;
			let idx = 0;
			const baseY = Math.round(y);
			for (const ch of text) {
				const cp = ch.codePointAt(0)!;
				if (idx > 0) cursor += extraPx;
				const raster = face.rasterizeGlyph(cp, height);
				if (raster) {
					const gid = face.getGlyphId(cp);
					if (idx > 0 && prevGid && gid) {
						cursor += face.getKerningPx(prevGid, gid, height);
					}
					if (raster.width > 0 && raster.height > 0) {
						const gx = Math.round(cursor) + raster.offsetX;
						const gy = baseY + raster.offsetY;
						const mask = raster.alpha;
						const gw = raster.width;
						const gh = raster.height;
						for (let ry = 0; ry < gh; ry++) {
							const py = gy + ry;
							if (py < 0 || py >= this.height) continue;
							const rowOff = ry * gw;
							for (let rx = 0; rx < gw; rx++) {
								const cov = mask[rowOff + rx]!;
								if (cov === 0) continue;
								this.blend(gx + rx, py, color.r, color.g, color.b, (cov / 255) * alpha);
							}
						}
					}
					cursor += raster.advancePx;
					prevGid = gid;
				} else {
					cursor += this.drawVectorGlyph(ch, cursor, y, height, strokeWidth, color, alpha);
					prevGid = 0;
				}
				idx++;
			}
			return cursor - x;
		}
		let cursor = x;
		for (let i = 0; i < text.length; i++) {
			cursor += this.drawVectorGlyph(text[i]!, cursor, y, height, strokeWidth, color, alpha);
			if (i < text.length - 1) cursor += tracking * height;
		}
		return cursor - x;
	}

	private drawVectorGlyph(
		ch: string,
		x: number,
		y: number,
		height: number,
		strokeWidth: number,
		color: RgbColor,
		alpha: number,
	): number {
		const glyph = lookupGlyph(ch);
		const r = Math.max(0.55, strokeWidth / 2);
		for (const stroke of glyph.strokes) {
			if (stroke.length === 1) {
				const [gx, gy] = stroke[0]!;
				this.fillCircle(x + gx * height, y + gy * height, r * 1.15, color, alpha);
				continue;
			}
			for (let j = 0; j < stroke.length - 1; j++) {
				const [ax, ay] = stroke[j]!;
				const [bx, by] = stroke[j + 1]!;
				this.drawSegment(
					x + ax * height,
					y + ay * height,
					x + bx * height,
					y + by * height,
					strokeWidth,
					color,
					alpha,
				);
			}
		}
		return glyph.w * height;
	}

	/** Render a right-aligned text string ending at rightX. */
	drawTextRight(
		text: string,
		rightX: number,
		y: number,
		height: number,
		strokeWidth: number,
		color: RgbColor,
		alpha = 1,
		tracking = 0.14,
		weight?: FontWeight,
	): number {
		const resolvedWeight = weight ?? inferWeight(height, strokeWidth, tracking);
		const w = this.measureText(text, height, tracking, resolvedWeight);
		return this.drawText(text, rightX - w, y, height, strokeWidth, color, alpha, tracking, resolvedWeight);
	}

	/** Render a centered text string around cx. */
	drawTextCentered(
		text: string,
		cx: number,
		y: number,
		height: number,
		strokeWidth: number,
		color: RgbColor,
		alpha = 1,
		tracking = 0.14,
		weight?: FontWeight,
	): number {
		const resolvedWeight = weight ?? inferWeight(height, strokeWidth, tracking);
		const w = this.measureText(text, height, tracking, resolvedWeight);
		return this.drawText(text, cx - w / 2, y, height, strokeWidth, color, alpha, tracking, resolvedWeight);
	}

	/** Encode RGBA buffer to PNG (fast zlib level 1 for <3ms real-time updates). */
	toPngBuffer(): Buffer {
		const ihdr = Buffer.alloc(13);
		ihdr.writeUInt32BE(this.width, 0);
		ihdr.writeUInt32BE(this.height, 4);
		ihdr[8] = 8; // 8-bit depth
		ihdr[9] = 6; // RGBA
		return Buffer.concat([
			PNG_SIGNATURE,
			pngChunk("IHDR", ihdr),
			pngChunk("IDAT", deflateSync(this.buf, { level: 1 })),
			IEND_CHUNK,
		]);
	}

	toPngBase64(): string {
		return this.toPngBuffer().toString("base64");
	}
}

const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const IEND_CHUNK = pngChunk("IEND", Buffer.alloc(0));

function pngChunk(type: string, data: Buffer): Buffer {
	const chunk = Buffer.alloc(12 + data.length);
	chunk.writeUInt32BE(data.length, 0);
	chunk.write(type, 4, "ascii");
	data.copy(chunk, 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
	return chunk;
}
