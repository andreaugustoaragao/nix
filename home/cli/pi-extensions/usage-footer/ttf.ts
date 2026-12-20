/**
 * Pure-TypeScript TrueType (`glyf` quadratic Bézier) parser and exact analytic
 * scanline coverage rasterizer with LRU glyph caching.
 *
 * Supports static `.ttf` files and `.ttc` TrueType Collections (`ttcf`),
 * simple and compound glyphs, `cmap` format 4 & 12, `hmtx` metrics,
 * `OS/2` cap-height anchoring, `GSUB` `tnum` tabular numerals, and
 * `GPOS` PairPos (Format 1 & 2, Extension Type 9) + `kern` Format 0 kerning.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type FontWeight = "regular" | "medium" | "semibold";

interface ContourPoint {
	x: number;
	y: number;
	onCurve: boolean;
}

interface Edge {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

interface DecodedGlyph {
	advanceUnits: number;
	contours: readonly (readonly ContourPoint[])[];
}

export interface RasterizedGlyph {
	width: number;
	height: number;
	/** Horizontal pixel offset from pen X to bitmap left edge. */
	offsetX: number;
	/** Vertical pixel offset from cap-top Y to bitmap top edge. */
	offsetY: number;
	/** Horizontal advance in pixels at the requested cap height. */
	advancePx: number;
	/** Row-major 0..255 analytic coverage mask (`width * height`). */
	alpha: Uint8Array;
}

interface PairPosSubtable {
	format: 1 | 2;
	offset: number;
	coverageOffset: number;
	valueFormat1: number;
	valueFormat2: number;
	val1Size: number;
	val2Size: number;
	val1XAdvOff: number; // -1 if XAdvance bit not present
	classDef1Offset: number;
	classDef2Offset: number;
	class1Count: number;
	class2Count: number;
}

interface GposKernLookup {
	subtables: PairPosSubtable[];
}

const MAX_CACHE_ENTRIES = 2048;
const CURVE_FLATNESS_PX = 0.12;

export class TrueTypeFont {
	readonly id: string;
	readonly unitsPerEm: number;
	readonly capHeightUnits: number;
	readonly ascentUnits: number;
	readonly descentUnits: number;

	private readonly buf: Buffer;
	private readonly numGlyphs: number;
	private readonly indexToLocFormat: number;
	private readonly numberOfHMetrics: number;
	private readonly locaOffset: number;
	private readonly glyfOffset: number;
	private readonly hmtxOffset: number;
	private readonly cmapFmt4Offset: number;
	private readonly cmapFmt12Offset: number;
	private readonly kernPairs: Map<number, number>;
	private readonly gposKernLookups: GposKernLookup[];
	private readonly tnumSubst: Map<number, number>;

	private readonly cmapCache = new Map<number, number>();
	private readonly kernCache = new Map<number, number>();
	private readonly glyphCache = new Map<number, DecodedGlyph>();
	private readonly bitmapCache = new Map<string, RasterizedGlyph>();

	constructor(buf: Buffer, id: string, faceIndex = 0) {
		this.buf = buf;
		this.id = id;

		let sfntOffset = 0;
		if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "ttcf") {
			const numFonts = buf.readUInt32BE(8);
			if (faceIndex < 0 || faceIndex >= numFonts) {
				throw new Error(`TTC faceIndex ${faceIndex} out of range (${numFonts})`);
			}
			sfntOffset = buf.readUInt32BE(12 + faceIndex * 4);
		}

		const numTables = buf.readUInt16BE(sfntOffset + 4);
		const tables = new Map<string, { offset: number; length: number }>();
		for (let i = 0; i < numTables; i++) {
			const off = sfntOffset + 12 + i * 16;
			const tag = buf.toString("ascii", off, off + 4);
			tables.set(tag, {
				offset: buf.readUInt32BE(off + 8),
				length: buf.readUInt32BE(off + 12),
			});
		}

		const head = requireTable(tables, "head");
		const hhea = requireTable(tables, "hhea");
		const maxp = requireTable(tables, "maxp");
		const cmap = requireTable(tables, "cmap");
		const hmtx = requireTable(tables, "hmtx");
		const loca = requireTable(tables, "loca");
		const glyf = requireTable(tables, "glyf");

		this.unitsPerEm = buf.readUInt16BE(head.offset + 18);
		this.indexToLocFormat = buf.readInt16BE(head.offset + 50);
		this.ascentUnits = buf.readInt16BE(hhea.offset + 4);
		this.descentUnits = buf.readInt16BE(hhea.offset + 6);
		this.numberOfHMetrics = buf.readUInt16BE(hhea.offset + 34);
		this.numGlyphs = buf.readUInt16BE(maxp.offset + 4);
		this.locaOffset = loca.offset;
		this.glyfOffset = glyf.offset;
		this.hmtxOffset = hmtx.offset;

		const { fmt4, fmt12 } = findCmapSubtables(buf, cmap.offset);
		this.cmapFmt4Offset = fmt4;
		this.cmapFmt12Offset = fmt12;

		let cap = 0;
		const os2 = tables.get("OS/2");
		if (os2 && os2.length >= 90) {
			const version = buf.readUInt16BE(os2.offset);
			if (version >= 2) {
				cap = buf.readInt16BE(os2.offset + 88);
			}
		}
		this.capHeightUnits = cap > 0 ? cap : Math.round(this.ascentUnits * 0.72);

		this.kernPairs = parseKernTable(buf, tables.get("kern")?.offset);
		this.gposKernLookups = parseGposKernLookups(buf, tables.get("GPOS")?.offset);
		this.tnumSubst = parseGsubSingleFeature(buf, tables.get("GSUB")?.offset, "tnum");
	}

	/** Map a Unicode code point to a glyph ID (`0` if missing), applying `tnum` tabular numerals when available. */
	getGlyphId(codePoint: number): number {
		const cached = this.cmapCache.get(codePoint);
		if (cached !== undefined) return cached;

		let gid = 0;
		if (this.cmapFmt12Offset > 0) {
			gid = lookupCmapFormat12(this.buf, this.cmapFmt12Offset, codePoint);
		}
		if (gid === 0 && codePoint <= 0xffff && this.cmapFmt4Offset > 0) {
			gid = lookupCmapFormat4(this.buf, this.cmapFmt4Offset, codePoint);
		}
		// Apply OpenType `tnum` (tabular figures) substitution for ASCII digits so live telemetry never jitters.
		if (gid !== 0 && codePoint >= 0x30 && codePoint <= 0x39) {
			const sub = this.tnumSubst.get(gid);
			if (sub !== undefined && sub !== 0) gid = sub;
		}
		this.cmapCache.set(codePoint, gid);
		return gid;
	}

	hasCodePoint(codePoint: number): boolean {
		return codePoint === 0x20 || this.getGlyphId(codePoint) !== 0;
	}

	/** Horizontal kerning adjustment in font units between two glyph IDs (`GPOS` PairPos + `kern` fallback). */
	getKerningUnits(leftGid: number, rightGid: number): number {
		if (leftGid === 0 || rightGid === 0) return 0;
		if (this.gposKernLookups.length === 0 && this.kernPairs.size === 0) return 0;
		const key = (leftGid << 16) | rightGid;
		const cached = this.kernCache.get(key);
		if (cached !== undefined) return cached;

		let delta = 0;
		if (this.gposKernLookups.length > 0) {
			delta = evalGposKernLookups(this.buf, this.gposKernLookups, leftGid, rightGid);
		} else {
			delta = this.kernPairs.get(key) ?? 0;
		}
		if (this.kernCache.size >= MAX_CACHE_ENTRIES) {
			this.kernCache.clear();
		}
		this.kernCache.set(key, delta);
		return delta;
	}

	/** Horizontal kerning adjustment in pixels between two glyph IDs. */
	getKerningPx(leftGid: number, rightGid: number, capHeightPx: number): number {
		const units = this.getKerningUnits(leftGid, rightGid);
		if (units === 0) return 0;
		return (units * capHeightPx) / this.capHeightUnits;
	}

	/** Horizontal advance width of a single code point at `capHeightPx`. */
	getAdvancePx(codePoint: number, capHeightPx: number): number {
		const gid = this.getGlyphId(codePoint);
		if (gid === 0 && codePoint !== 0x20) return 0;
		return (this.readAdvanceUnits(gid) * capHeightPx) / this.capHeightUnits;
	}

	/** Measure string width in pixels at `capHeightPx` with optional extra tracking (fraction of `capHeightPx`). */
	measureText(text: string, capHeightPx: number, extraTracking = 0): number {
		if (!text || capHeightPx <= 0) return 0;
		const scale = capHeightPx / this.capHeightUnits;
		const trackPx = extraTracking * capHeightPx;
		let total = 0;
		let prevGid = 0;
		let count = 0;
		for (const ch of text) {
			const cp = ch.codePointAt(0)!;
			const gid = this.getGlyphId(cp);
			if (count > 0) {
				total += trackPx;
				if (prevGid && gid) {
					const k = this.getKerningUnits(prevGid, gid);
					if (k !== 0) total += k * scale;
				}
			}
			total += this.readAdvanceUnits(gid) * scale;
			prevGid = gid;
			count++;
		}
		return total;
	}

	/** Rasterize (or fetch cached) analytic-coverage alpha bitmap for `codePoint` at `capHeightPx`. */
	rasterizeGlyph(codePoint: number, capHeightPx: number): RasterizedGlyph | undefined {
		const gid = this.getGlyphId(codePoint);
		if (gid === 0 && codePoint !== 0x20) return undefined;

		// Quantize cap height to 0.25px so steady frames hit cache while HiDPI zoom stays exact.
		const qH = Math.max(1, Math.round(capHeightPx * 4)) / 4;
		const key = `${gid}:${qH}`;
		const cached = this.bitmapCache.get(key);
		if (cached) return cached;

		const glyph = this.decodeGlyph(gid);
		const scale = qH / this.capHeightUnits;
		const advancePx = glyph.advanceUnits * scale;

		if (glyph.contours.length === 0) {
			const empty: RasterizedGlyph = {
				width: 0,
				height: 0,
				offsetX: 0,
				offsetY: 0,
				advancePx,
				alpha: new Uint8Array(0),
			};
			this.putCache(key, empty);
			return empty;
		}

		// Flatten all quadratic Bézier contours into screen-space line edges (Y-down, cap top = 0).
		const edges: Edge[] = [];
		let minX = Infinity;
		let maxX = -Infinity;
		let minY = Infinity;
		let maxY = -Infinity;

		const pushEdge = (x0: number, y0: number, x1: number, y1: number) => {
			if (x0 < minX) minX = x0;
			if (x0 > maxX) maxX = x0;
			if (x1 < minX) minX = x1;
			if (x1 > maxX) maxX = x1;
			if (y0 < minY) minY = y0;
			if (y0 > maxY) maxY = y0;
			if (y1 < minY) minY = y1;
			if (y1 > maxY) maxY = y1;
			if (Math.abs(y1 - y0) > 1e-6) {
				edges.push({ x0, y0, x1, y1 });
			}
		};

		const cap = this.capHeightUnits;
		const toX = (ux: number) => ux * scale;
		const toY = (uy: number) => (cap - uy) * scale;

		for (const contour of glyph.contours) {
			flattenContour(contour, toX, toY, pushEdge);
		}

		if (edges.length === 0 || !Number.isFinite(minX)) {
			const empty: RasterizedGlyph = {
				width: 0,
				height: 0,
				offsetX: 0,
				offsetY: 0,
				advancePx,
				alpha: new Uint8Array(0),
			};
			this.putCache(key, empty);
			return empty;
		}

		const ox = Math.floor(minX) - 1;
		const oy = Math.floor(minY) - 1;
		const width = Math.max(1, Math.ceil(maxX) - ox + 1);
		const height = Math.max(1, Math.ceil(maxY) - oy + 1);
		const alpha = rasterizeEdgesAnalytic(edges, ox, oy, width, height);

		const result: RasterizedGlyph = {
			width,
			height,
			offsetX: ox,
			offsetY: oy,
			advancePx,
			alpha,
		};
		this.putCache(key, result);
		return result;
	}

	private putCache(key: string, val: RasterizedGlyph): void {
		if (this.bitmapCache.size >= MAX_CACHE_ENTRIES) {
			// Evict oldest ~25% to keep amortized O(1) without clearing active HUD glyphs.
			let toDrop = Math.floor(MAX_CACHE_ENTRIES / 4);
			for (const k of this.bitmapCache.keys()) {
				this.bitmapCache.delete(k);
				if (--toDrop <= 0) break;
			}
		}
		this.bitmapCache.set(key, val);
	}

	private readAdvanceUnits(gid: number): number {
		const idx = Math.min(gid, this.numberOfHMetrics - 1);
		return this.buf.readUInt16BE(this.hmtxOffset + idx * 4);
	}

	private getGlyphDataRange(gid: number): { start: number; end: number } {
		if (gid < 0 || gid >= this.numGlyphs) return { start: 0, end: 0 };
		if (this.indexToLocFormat === 0) {
			const start = this.buf.readUInt16BE(this.locaOffset + gid * 2) * 2;
			const end = this.buf.readUInt16BE(this.locaOffset + (gid + 1) * 2) * 2;
			return { start, end };
		}
		const start = this.buf.readUInt32BE(this.locaOffset + gid * 4);
		const end = this.buf.readUInt32BE(this.locaOffset + (gid + 1) * 4);
		return { start, end };
	}

	private decodeGlyph(gid: number, depth = 0): DecodedGlyph {
		if (depth === 0) {
			const cached = this.glyphCache.get(gid);
			if (cached) return cached;
		}

		const advanceUnits = this.readAdvanceUnits(gid);
		const { start, end } = this.getGlyphDataRange(gid);
		if (end <= start || depth > 8) {
			const empty: DecodedGlyph = { advanceUnits, contours: [] };
			if (depth === 0) this.glyphCache.set(gid, empty);
			return empty;
		}

		const off = this.glyfOffset + start;
		const numberOfContours = this.buf.readInt16BE(off);
		let contours: ContourPoint[][];

		if (numberOfContours >= 0) {
			contours = this.decodeSimpleGlyph(off + 10, numberOfContours);
		} else {
			contours = this.decodeCompoundGlyph(off + 10, depth + 1);
		}

		const decoded: DecodedGlyph = { advanceUnits, contours };
		if (depth === 0) this.glyphCache.set(gid, decoded);
		return decoded;
	}

	private decodeSimpleGlyph(off: number, numberOfContours: number): ContourPoint[][] {
		if (numberOfContours === 0) return [];
		const b = this.buf;
		const endPts: number[] = new Array(numberOfContours);
		for (let i = 0; i < numberOfContours; i++) {
			endPts[i] = b.readUInt16BE(off);
			off += 2;
		}
		const numPts = endPts[numberOfContours - 1]! + 1;
		const instrLen = b.readUInt16BE(off);
		off += 2 + instrLen;

		const flags = new Uint8Array(numPts);
		for (let i = 0; i < numPts; i++) {
			const f = b[off++]!;
			flags[i] = f;
			if (f & 0x08) {
				const rep = b[off++]!;
				for (let r = 0; r < rep && i + 1 < numPts; r++) {
					flags[++i] = f;
				}
			}
		}

		const xs = new Int32Array(numPts);
		let x = 0;
		for (let i = 0; i < numPts; i++) {
			const f = flags[i]!;
			if (f & 0x02) {
				const dx = b[off++]!;
				x += f & 0x10 ? dx : -dx;
			} else if (!(f & 0x10)) {
				x += b.readInt16BE(off);
				off += 2;
			}
			xs[i] = x;
		}

		const ys = new Int32Array(numPts);
		let y = 0;
		for (let i = 0; i < numPts; i++) {
			const f = flags[i]!;
			if (f & 0x04) {
				const dy = b[off++]!;
				y += f & 0x20 ? dy : -dy;
			} else if (!(f & 0x20)) {
				y += b.readInt16BE(off);
				off += 2;
			}
			ys[i] = y;
		}

		const contours: ContourPoint[][] = [];
		let startIdx = 0;
		for (let c = 0; c < numberOfContours; c++) {
			const endIdx = endPts[c]!;
			const pts: ContourPoint[] = [];
			for (let i = startIdx; i <= endIdx; i++) {
				pts.push({ x: xs[i]!, y: ys[i]!, onCurve: (flags[i]! & 0x01) !== 0 });
			}
			if (pts.length >= 2) contours.push(pts);
			startIdx = endIdx + 1;
		}
		return contours;
	}

	private decodeCompoundGlyph(off: number, depth: number): ContourPoint[][] {
		const b = this.buf;
		const contours: ContourPoint[][] = [];
		let more = true;
		while (more) {
			const flags = b.readUInt16BE(off);
			const compGid = b.readUInt16BE(off + 2);
			off += 4;

			let dx = 0;
			let dy = 0;
			if (flags & 0x0001) {
				// ARG_1_AND_2_ARE_WORDS
				if (flags & 0x0002) {
					dx = b.readInt16BE(off);
					dy = b.readInt16BE(off + 2);
				}
				off += 4;
			} else {
				if (flags & 0x0002) {
					dx = b.readInt8(off);
					dy = b.readInt8(off + 1);
				}
				off += 2;
			}

			let m00 = 1;
			let m01 = 0;
			let m10 = 0;
			let m11 = 1;
			if (flags & 0x0008) {
				// WE_HAVE_A_SCALE
				m00 = m11 = b.readInt16BE(off) / 16384;
				off += 2;
			} else if (flags & 0x0040) {
				// WE_HAVE_AN_X_AND_Y_SCALE
				m00 = b.readInt16BE(off) / 16384;
				m11 = b.readInt16BE(off + 2) / 16384;
				off += 4;
			} else if (flags & 0x0080) {
				// WE_HAVE_A_TWO_BY_TWO
				m00 = b.readInt16BE(off) / 16384;
				m01 = b.readInt16BE(off + 2) / 16384;
				m10 = b.readInt16BE(off + 4) / 16384;
				m11 = b.readInt16BE(off + 6) / 16384;
				off += 8;
			}

			const sub = this.decodeGlyph(compGid, depth);
			for (const c of sub.contours) {
				contours.push(
					c.map((pt) => ({
						x: pt.x * m00 + pt.y * m10 + dx,
						y: pt.x * m01 + pt.y * m11 + dy,
						onCurve: pt.onCurve,
					})),
				);
			}
			more = (flags & 0x0020) !== 0;
		}
		return contours;
	}
}

function requireTable(
	tables: Map<string, { offset: number; length: number }>,
	tag: string,
): { offset: number; length: number } {
	const entry = tables.get(tag);
	if (!entry) throw new Error(`Missing required TrueType table '${tag}'`);
	return entry;
}

function findCmapSubtables(buf: Buffer, cmapOffset: number): { fmt4: number; fmt12: number } {
	const numSub = buf.readUInt16BE(cmapOffset + 2);
	let fmt4 = 0;
	let fmt12 = 0;
	for (let i = 0; i < numSub; i++) {
		const recOff = cmapOffset + 4 + i * 8;
		const platformId = buf.readUInt16BE(recOff);
		const encodingId = buf.readUInt16BE(recOff + 2);
		const subOff = cmapOffset + buf.readUInt32BE(recOff + 4);
		const format = buf.readUInt16BE(subOff);
		if (format === 12 && (platformId === 3 || platformId === 0)) {
			if (!fmt12 || (platformId === 3 && encodingId === 10)) fmt12 = subOff;
		} else if (format === 4 && (platformId === 3 || platformId === 0)) {
			if (!fmt4 || (platformId === 3 && encodingId === 1)) fmt4 = subOff;
		}
	}
	return { fmt4, fmt12 };
}

function lookupCmapFormat4(buf: Buffer, subOff: number, cp: number): number {
	const segCount = buf.readUInt16BE(subOff + 6) >>> 1;
	const endOff = subOff + 14;
	const startOff = endOff + segCount * 2 + 2;
	const deltaOff = startOff + segCount * 2;
	const rangeOff = deltaOff + segCount * 2;

	let lo = 0;
	let hi = segCount - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const end = buf.readUInt16BE(endOff + mid * 2);
		if (cp > end) {
			lo = mid + 1;
		} else {
			const start = buf.readUInt16BE(startOff + mid * 2);
			if (cp < start) {
				hi = mid - 1;
			} else {
				const delta = buf.readInt16BE(deltaOff + mid * 2);
				const ro = buf.readUInt16BE(rangeOff + mid * 2);
				if (ro === 0) return (cp + delta) & 0xffff;
				const idx = rangeOff + mid * 2 + ro + (cp - start) * 2;
				const gid = buf.readUInt16BE(idx);
				return gid === 0 ? 0 : (gid + delta) & 0xffff;
			}
		}
	}
	return 0;
}

function lookupCmapFormat12(buf: Buffer, subOff: number, cp: number): number {
	const nGroups = buf.readUInt32BE(subOff + 12);
	let lo = 0;
	let hi = nGroups - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const o = subOff + 16 + mid * 12;
		const start = buf.readUInt32BE(o);
		const end = buf.readUInt32BE(o + 4);
		if (cp < start) hi = mid - 1;
		else if (cp > end) lo = mid + 1;
		else return buf.readUInt32BE(o + 8) + (cp - start);
	}
	return 0;
}

function parseKernTable(buf: Buffer, kernOffset: number | undefined): Map<number, number> {
	const map = new Map<number, number>();
	if (kernOffset === undefined) return map;
	const version = buf.readUInt16BE(kernOffset);
	if (version !== 0) return map;
	const nTables = buf.readUInt16BE(kernOffset + 2);
	let off = kernOffset + 4;
	for (let t = 0; t < nTables; t++) {
		const len = buf.readUInt16BE(off + 2);
		const coverage = buf.readUInt16BE(off + 4);
		const format = coverage >>> 8;
		const horizontal = (coverage & 0x01) !== 0;
		if (format === 0 && horizontal) {
			const nPairs = buf.readUInt16BE(off + 6);
			let pOff = off + 14;
			for (let i = 0; i < nPairs; i++) {
				const left = buf.readUInt16BE(pOff);
				const right = buf.readUInt16BE(pOff + 2);
				const val = buf.readInt16BE(pOff + 4);
				if (val !== 0) map.set((left << 16) | right, val);
				pOff += 6;
			}
		}
		off += len;
	}
	return map;
}

function popcount16(v: number): number {
	let x = v & 0xffff;
	let c = 0;
	while (x) {
		x &= x - 1;
		c++;
	}
	return c;
}

function collectFeatureLookupIndices(buf: Buffer, tableOffset: number, featureTag: string): number[] {
	const featListOff = tableOffset + buf.readUInt16BE(tableOffset + 6);
	const featCount = buf.readUInt16BE(featListOff);
	const seen = new Set<number>();
	for (let i = 0; i < featCount; i++) {
		const recOff = featListOff + 2 + i * 6;
		if (buf.toString("ascii", recOff, recOff + 4) !== featureTag) continue;
		const featOff = featListOff + buf.readUInt16BE(recOff + 4);
		const lookupCount = buf.readUInt16BE(featOff + 2);
		for (let j = 0; j < lookupCount; j++) {
			seen.add(buf.readUInt16BE(featOff + 4 + j * 2));
		}
	}
	return [...seen].sort((a, b) => a - b);
}

function readCoverageGlyphs(buf: Buffer, covOff: number): number[] {
	const format = buf.readUInt16BE(covOff);
	const out: number[] = [];
	if (format === 1) {
		const count = buf.readUInt16BE(covOff + 2);
		for (let i = 0; i < count; i++) out.push(buf.readUInt16BE(covOff + 4 + i * 2));
	} else if (format === 2) {
		const rangeCount = buf.readUInt16BE(covOff + 2);
		for (let i = 0; i < rangeCount; i++) {
			const ro = covOff + 4 + i * 6;
			const start = buf.readUInt16BE(ro);
			const end = buf.readUInt16BE(ro + 2);
			for (let g = start; g <= end; g++) out.push(g);
		}
	}
	return out;
}

function lookupCoverageIndex(buf: Buffer, covOff: number, gid: number): number {
	const format = buf.readUInt16BE(covOff);
	if (format === 1) {
		const count = buf.readUInt16BE(covOff + 2);
		let lo = 0;
		let hi = count - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const g = buf.readUInt16BE(covOff + 4 + mid * 2);
			if (gid < g) hi = mid - 1;
			else if (gid > g) lo = mid + 1;
			else return mid;
		}
		return -1;
	}
	if (format === 2) {
		const count = buf.readUInt16BE(covOff + 2);
		let lo = 0;
		let hi = count - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const ro = covOff + 4 + mid * 6;
			const start = buf.readUInt16BE(ro);
			const end = buf.readUInt16BE(ro + 2);
			if (gid < start) hi = mid - 1;
			else if (gid > end) lo = mid + 1;
			else return buf.readUInt16BE(ro + 4) + (gid - start);
		}
	}
	return -1;
}

function lookupClassDef(buf: Buffer, classDefOff: number, gid: number): number {
	const format = buf.readUInt16BE(classDefOff);
	if (format === 1) {
		const start = buf.readUInt16BE(classDefOff + 2);
		const count = buf.readUInt16BE(classDefOff + 4);
		if (gid < start || gid >= start + count) return 0;
		return buf.readUInt16BE(classDefOff + 6 + (gid - start) * 2);
	}
	if (format === 2) {
		const count = buf.readUInt16BE(classDefOff + 2);
		let lo = 0;
		let hi = count - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >>> 1;
			const ro = classDefOff + 4 + mid * 6;
			const start = buf.readUInt16BE(ro);
			const end = buf.readUInt16BE(ro + 2);
			if (gid < start) hi = mid - 1;
			else if (gid > end) lo = mid + 1;
			else return buf.readUInt16BE(ro + 4);
		}
	}
	return 0;
}

/** Parse OpenType `GSUB` SingleSubst (Type 1 / Extension Type 7) for a named feature such as `tnum`. */
function parseGsubSingleFeature(buf: Buffer, gsubOffset: number | undefined, featureTag: string): Map<number, number> {
	const map = new Map<number, number>();
	if (gsubOffset === undefined) return map;
	const lookupIndices = collectFeatureLookupIndices(buf, gsubOffset, featureTag);
	if (lookupIndices.length === 0) return map;
	const lookupListOff = gsubOffset + buf.readUInt16BE(gsubOffset + 8);

	for (const li of lookupIndices) {
		const lo = lookupListOff + buf.readUInt16BE(lookupListOff + 2 + li * 2);
		const ltype = buf.readUInt16BE(lo);
		const subCount = buf.readUInt16BE(lo + 4);
		for (let s = 0; s < subCount; s++) {
			let so = lo + buf.readUInt16BE(lo + 6 + s * 2);
			let realType = ltype;
			if (ltype === 7) {
				realType = buf.readUInt16BE(so + 2);
				so += buf.readUInt32BE(so + 4);
			}
			if (realType !== 1) continue;
			const fmt = buf.readUInt16BE(so);
			const covOff = so + buf.readUInt16BE(so + 2);
			const glyphs = readCoverageGlyphs(buf, covOff);
			if (fmt === 1) {
				const delta = buf.readInt16BE(so + 4);
				for (const g of glyphs) {
					if (!map.has(g)) map.set(g, (g + delta) & 0xffff);
				}
			} else if (fmt === 2) {
				const subGlyphCount = buf.readUInt16BE(so + 4);
				const limit = Math.min(glyphs.length, subGlyphCount);
				for (let i = 0; i < limit; i++) {
					const g = glyphs[i]!;
					if (!map.has(g)) map.set(g, buf.readUInt16BE(so + 6 + i * 2));
				}
			}
		}
	}
	return map;
}

/** Parse OpenType `GPOS` `kern` PairPos (Type 2 / Extension Type 9) lookup descriptors for lazy pair queries. */
function parseGposKernLookups(buf: Buffer, gposOffset: number | undefined): GposKernLookup[] {
	if (gposOffset === undefined) return [];
	const lookupIndices = collectFeatureLookupIndices(buf, gposOffset, "kern");
	if (lookupIndices.length === 0) return [];
	const lookupListOff = gposOffset + buf.readUInt16BE(gposOffset + 8);
	const lookups: GposKernLookup[] = [];

	for (const li of lookupIndices) {
		const lo = lookupListOff + buf.readUInt16BE(lookupListOff + 2 + li * 2);
		const ltype = buf.readUInt16BE(lo);
		const subCount = buf.readUInt16BE(lo + 4);
		const subtables: PairPosSubtable[] = [];

		for (let s = 0; s < subCount; s++) {
			let so = lo + buf.readUInt16BE(lo + 6 + s * 2);
			let realType = ltype;
			if (ltype === 9) {
				realType = buf.readUInt16BE(so + 2);
				so += buf.readUInt32BE(so + 4);
			}
			if (realType !== 2) continue;
			const fmt = buf.readUInt16BE(so);
			if (fmt !== 1 && fmt !== 2) continue;
			const coverageOffset = so + buf.readUInt16BE(so + 2);
			const valueFormat1 = buf.readUInt16BE(so + 4);
			const valueFormat2 = buf.readUInt16BE(so + 6);
			const val1XAdvOff = (valueFormat1 & 0x0004) !== 0 ? popcount16(valueFormat1 & 0x0003) * 2 : -1;
			if (val1XAdvOff < 0) continue; // Only horizontal XAdvance kerning affects advance width.
			const val1Size = popcount16(valueFormat1) * 2;
			const val2Size = popcount16(valueFormat2) * 2;

			if (fmt === 1) {
				subtables.push({
					format: 1,
					offset: so,
					coverageOffset,
					valueFormat1,
					valueFormat2,
					val1Size,
					val2Size,
					val1XAdvOff,
					classDef1Offset: 0,
					classDef2Offset: 0,
					class1Count: 0,
					class2Count: 0,
				});
			} else {
				subtables.push({
					format: 2,
					offset: so,
					coverageOffset,
					valueFormat1,
					valueFormat2,
					val1Size,
					val2Size,
					val1XAdvOff,
					classDef1Offset: so + buf.readUInt16BE(so + 8),
					classDef2Offset: so + buf.readUInt16BE(so + 10),
					class1Count: buf.readUInt16BE(so + 12),
					class2Count: buf.readUInt16BE(so + 14),
				});
			}
		}
		if (subtables.length > 0) lookups.push({ subtables });
	}
	return lookups;
}

function evalGposKernLookups(
	buf: Buffer,
	lookups: readonly GposKernLookup[],
	leftGid: number,
	rightGid: number,
): number {
	let total = 0;
	for (let li = 0; li < lookups.length; li++) {
		const subs = lookups[li]!.subtables;
		for (let si = 0; si < subs.length; si++) {
			const sub = subs[si]!;
			const covIdx = lookupCoverageIndex(buf, sub.coverageOffset, leftGid);
			if (covIdx < 0) continue;

			if (sub.format === 1) {
				const pairSetCount = buf.readUInt16BE(sub.offset + 8);
				if (covIdx >= pairSetCount) continue;
				const pairSetOff = sub.offset + buf.readUInt16BE(sub.offset + 10 + covIdx * 2);
				const pairCount = buf.readUInt16BE(pairSetOff);
				const recSize = 2 + sub.val1Size + sub.val2Size;
				let lo = 0;
				let hi = pairCount - 1;
				let matched = false;
				while (lo <= hi) {
					const mid = (lo + hi) >>> 1;
					const ro = pairSetOff + 2 + mid * recSize;
					const secondGid = buf.readUInt16BE(ro);
					if (rightGid < secondGid) hi = mid - 1;
					else if (rightGid > secondGid) lo = mid + 1;
					else {
						total += buf.readInt16BE(ro + 2 + sub.val1XAdvOff);
						matched = true;
						break;
					}
				}
				if (matched) break;
			} else {
				const c1 = lookupClassDef(buf, sub.classDef1Offset, leftGid);
				const c2 = lookupClassDef(buf, sub.classDef2Offset, rightGid);
				if (c1 < sub.class1Count && c2 < sub.class2Count) {
					const cellSize = sub.val1Size + sub.val2Size;
					const cellOff = sub.offset + 16 + (c1 * sub.class2Count + c2) * cellSize;
					total += buf.readInt16BE(cellOff + sub.val1XAdvOff);
					break;
				}
			}
		}
	}
	return total;
}

/** Expand a TrueType contour (with implicit midpoints) into flattened screen-space edges. */
function flattenContour(
	pts: readonly ContourPoint[],
	toX: (ux: number) => number,
	toY: (uy: number) => number,
	pushEdge: (x0: number, y0: number, x1: number, y1: number) => void,
): void {
	const n = pts.length;
	if (n < 2) return;

	// Determine starting on-curve point.
	const first = pts[0]!;
	const last = pts[n - 1]!;
	let sx: number;
	let sy: number;
	let startIndex: number;

	if (first.onCurve) {
		sx = toX(first.x);
		sy = toY(first.y);
		startIndex = 1;
	} else if (last.onCurve) {
		sx = toX(last.x);
		sy = toY(last.y);
		startIndex = 0;
	} else {
		sx = toX((first.x + last.x) * 0.5);
		sy = toY((first.y + last.y) * 0.5);
		startIndex = 0;
	}

	let cx = sx;
	let cy = sy;
	let ctrlX = 0;
	let ctrlY = 0;
	let hasCtrl = false;

	const count = first.onCurve ? n - 1 : last.onCurve ? n - 1 : n;
	for (let k = 0; k < count; k++) {
		const pt = pts[(startIndex + k) % n]!;
		const px = toX(pt.x);
		const py = toY(pt.y);
		if (pt.onCurve) {
			if (hasCtrl) {
				flattenQuad(cx, cy, ctrlX, ctrlY, px, py, pushEdge, 0);
				hasCtrl = false;
			} else {
				pushEdge(cx, cy, px, py);
			}
			cx = px;
			cy = py;
		} else {
			if (hasCtrl) {
				const mx = (ctrlX + px) * 0.5;
				const my = (ctrlY + py) * 0.5;
				flattenQuad(cx, cy, ctrlX, ctrlY, mx, my, pushEdge, 0);
				cx = mx;
				cy = my;
			}
			ctrlX = px;
			ctrlY = py;
			hasCtrl = true;
		}
	}

	// Close contour back to (sx, sy).
	if (hasCtrl) {
		flattenQuad(cx, cy, ctrlX, ctrlY, sx, sy, pushEdge, 0);
	} else {
		pushEdge(cx, cy, sx, sy);
	}
}

/** Adaptive de Casteljau subdivision of quadratic Bézier to sub-pixel flatness. */
function flattenQuad(
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	pushEdge: (x0: number, y0: number, x1: number, y1: number) => void,
	depth: number,
): void {
	const dx = x0 + x2 - 2 * x1;
	const dy = y0 + y2 - 2 * y1;
	if (depth >= 8 || (dx * dx + dy * dy) * 0.0625 <= CURVE_FLATNESS_PX * CURVE_FLATNESS_PX) {
		pushEdge(x0, y0, x2, y2);
		return;
	}
	const x01 = (x0 + x1) * 0.5;
	const y01 = (y0 + y1) * 0.5;
	const x12 = (x1 + x2) * 0.5;
	const y12 = (y1 + y2) * 0.5;
	const xm = (x01 + x12) * 0.5;
	const ym = (y01 + y12) * 0.5;
	flattenQuad(x0, y0, x01, y01, xm, ym, pushEdge, depth + 1);
	flattenQuad(xm, ym, x12, y12, x2, y2, pushEdge, depth + 1);
}

/**
 * Exact analytic non-zero winding scanline area coverage rasterizer
 * (equivalent to FreeType `ftgrays` / `stb_truetype`).
 */
function rasterizeEdgesAnalytic(
	edges: readonly Edge[],
	ox: number,
	oy: number,
	w: number,
	h: number,
): Uint8Array {
	const area = new Float32Array(w * h);
	const cover = new Float32Array((w + 1) * h);
	const coverStride = w + 1;

	for (let i = 0; i < edges.length; i++) {
		const e = edges[i]!;
		let x0 = e.x0 - ox;
		let y0 = e.y0 - oy;
		let x1 = e.x1 - ox;
		let y1 = e.y1 - oy;
		let dir = 1;
		if (y0 > y1) {
			const tx = x0;
			x0 = x1;
			x1 = tx;
			const ty = y0;
			y0 = y1;
			y1 = ty;
			dir = -1;
		}
		const totalDy = y1 - y0;
		if (totalDy < 1e-6) continue;
		const invSlope = (x1 - x0) / totalDy;

		const yStart = Math.max(0, Math.floor(y0));
		const yEnd = Math.min(h - 1, Math.ceil(y1) - 1);
		for (let py = yStart; py <= yEnd; py++) {
			const sy0 = Math.max(y0, py);
			const sy1 = Math.min(y1, py + 1);
			const dy = sy1 - sy0;
			if (dy <= 1e-7) continue;

			const sx0 = x0 + (sy0 - y0) * invSlope;
			const sx1 = x0 + (sy1 - y0) * invSlope;
			const xLeft = sx0 < sx1 ? sx0 : sx1;
			const xRight = sx0 < sx1 ? sx1 : sx0;

			const rowAreaOff = py * w;
			const rowCoverOff = py * coverStride;

			if (xRight <= 0) {
				cover[rowCoverOff] = cover[rowCoverOff]! + dir * dy;
				continue;
			}
			if (xLeft >= w) {
				continue;
			}

			const dxSpan = xRight - xLeft;
			if (dxSpan < 1e-6) {
				const px = Math.floor(xLeft);
				if (px >= 0 && px < w) {
					const mx = 0.5 * (sx0 + sx1);
					area[rowAreaOff + px] = area[rowAreaOff + px]! + dir * dy * (px + 1 - mx);
					cover[rowCoverOff + px + 1] = cover[rowCoverOff + px + 1]! + dir * dy;
				}
				continue;
			}

			if (xLeft < 0) {
				const leftFrac = -xLeft / dxSpan;
				cover[rowCoverOff] = cover[rowCoverOff]! + dir * dy * leftFrac;
			}

			const pxStart = Math.max(0, Math.floor(xLeft));
			const pxEnd = Math.min(w - 1, Math.ceil(xRight) - 1);
			for (let px = pxStart; px <= pxEnd; px++) {
				const cx0 = xLeft > px ? xLeft : px;
				const cx1 = xRight < px + 1 ? xRight : px + 1;
				if (cx1 <= cx0) continue;
				const subH = (dy * (cx1 - cx0)) / dxSpan;
				const mx = 0.5 * (cx0 + cx1);
				area[rowAreaOff + px] = area[rowAreaOff + px]! + dir * subH * (px + 1 - mx);
				cover[rowCoverOff + px + 1] = cover[rowCoverOff + px + 1]! + dir * subH;
			}
		}
	}

	const out = new Uint8Array(w * h);
	for (let py = 0; py < h; py++) {
		const rowAreaOff = py * w;
		const rowCoverOff = py * coverStride;
		let winding = 0;
		for (let px = 0; px < w; px++) {
			winding += cover[rowCoverOff + px]!;
			const val = Math.abs(winding + area[rowAreaOff + px]!);
			const clamped = val >= 1 ? 255 : Math.round(val * 255);
			out[rowAreaOff + px] = clamped;
		}
	}
	return out;
}

export interface FontFamily {
	name: string;
	regular: TrueTypeFont;
	medium: TrueTypeFont;
	semibold: TrueTypeFont;
}

const HERE = dirname(fileURLToPath(import.meta.url));
let cachedDefaultFamily: FontFamily | null | undefined;

/**
 * Load a named TrueType font family from a directory or `.ttc` collection.
 *
 * Resolution order:
 * 1. Explicit `PI_HUD_FONT_DIR` env override (supports `regular.ttf`/`medium.ttf`/`semibold.ttf`,
 *    `Geist-*.ttf`, or `Inter.ttc`).
 * 2. Extension-local `./fonts/` directory wired by Nix (`home/cli/pi.nix`).
 * 3. Standard Linux / NixOS / Home Manager / macOS font directories.
 */
export function loadDefaultFontFamily(): FontFamily | null {
	if (cachedDefaultFamily !== undefined) return cachedDefaultFamily;
	const candidates = [
		process.env.PI_HUD_FONT_DIR,
		join(HERE, "fonts"),
		join(process.env.HOME ?? "", ".nix-profile/share/fonts/truetype"),
		"/etc/profiles/per-user/" + (process.env.USER ?? "") + "/share/fonts/truetype",
		"/run/current-system/sw/share/fonts/truetype",
	].filter((p): p is string => Boolean(p));

	for (const dir of candidates) {
		const fam = tryLoadFromDir(dir);
		if (fam) {
			cachedDefaultFamily = fam;
			return fam;
		}
	}
	cachedDefaultFamily = null;
	return null;
}

/** Reset cached font family (for tests switching `PI_HUD_FONT_DIR`). */
export function resetFontFamilyCache(): void {
	cachedDefaultFamily = undefined;
}

export function tryLoadFromDir(dir: string): FontFamily | null {
	// 1. Canonical extension-local symlinks (regular.ttf / medium.ttf / semibold.ttf)
	const canonical = tryLoadStaticSet(dir, "bundled", ["regular.ttf", "medium.ttf", "semibold.ttf"]);
	if (canonical) return canonical;

	// 2. Fira Code static TTFs (Nerd Font or standard)
	const firaNerd = tryLoadStaticSet(dir, "FiraCode", [
		"FiraCodeNerdFont-Regular.ttf",
		"FiraCodeNerdFont-Medium.ttf",
		"FiraCodeNerdFont-SemiBold.ttf",
	]);
	if (firaNerd) return firaNerd;
	const fira = tryLoadStaticSet(dir, "FiraCode", ["FiraCode-Regular.ttf", "FiraCode-Medium.ttf", "FiraCode-SemiBold.ttf"]);
	if (fira) return fira;

	// 3. Inter.ttc collection (faces 0=Regular, 10=Medium, 12=SemiBold in Inter 4.1)
	const interTtc = join(dir, "Inter.ttc");
	if (existsSync(interTtc)) {
		try {
			const buf = readFileSync(interTtc);
			const faces = findTtcFacesByName(buf, ["Inter Regular", "Inter Medium", "Inter SemiBold"]);
			if (faces) {
				return {
					name: "Inter",
					regular: new TrueTypeFont(buf, "inter-regular", faces[0]!),
					medium: new TrueTypeFont(buf, "inter-medium", faces[1]!),
					semibold: new TrueTypeFont(buf, "inter-semibold", faces[2]!),
				};
			}
		} catch {
			// fall through to next candidate
		}
	}

	// 3. Geist static TTFs
	const geist = tryLoadStaticSet(dir, "Geist", ["Geist-Regular.ttf", "Geist-Medium.ttf", "Geist-SemiBold.ttf"]);
	if (geist) return geist;

	return null;
}

function tryLoadStaticSet(dir: string, name: string, files: readonly [string, string, string]): FontFamily | null {
	const paths = files.map((f) => join(dir, f));
	if (!paths.every((p) => existsSync(p))) return null;
	try {
		const r = new TrueTypeFont(readFileSync(paths[0]!), `${name}-regular`);
		const m = new TrueTypeFont(readFileSync(paths[1]!), `${name}-medium`);
		const sb = new TrueTypeFont(readFileSync(paths[2]!), `${name}-semibold`);
		return { name, regular: r, medium: m, semibold: sb };
	} catch {
		return null;
	}
}

function findTtcFacesByName(buf: Buffer, targetNames: readonly string[]): number[] | null {
	if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "ttcf") return null;
	const numFonts = buf.readUInt32BE(8);
	const found = new Map<string, number>();
	for (let f = 0; f < numFonts; f++) {
		const fOff = buf.readUInt32BE(12 + f * 4);
		const numTables = buf.readUInt16BE(fOff + 4);
		let nameOff = 0;
		for (let i = 0; i < numTables; i++) {
			const o = fOff + 12 + i * 16;
			if (buf.toString("ascii", o, o + 4) === "name") {
				nameOff = buf.readUInt32BE(o + 8);
				break;
			}
		}
		if (!nameOff) continue;
		const count = buf.readUInt16BE(nameOff + 2);
		const strOff = nameOff + buf.readUInt16BE(nameOff + 4);
		for (let i = 0; i < count; i++) {
			const r = nameOff + 6 + i * 12;
			const plat = buf.readUInt16BE(r);
			const nid = buf.readUInt16BE(r + 6);
			if (nid !== 4 || plat !== 3) continue;
			const len = buf.readUInt16BE(r + 8);
			const off = buf.readUInt16BE(r + 10);
			let full = "";
			for (let j = 0; j < len; j += 2) {
				full += String.fromCharCode(buf.readUInt16BE(strOff + off + j));
			}
			if (targetNames.includes(full) && !found.has(full)) {
				found.set(full, f);
			}
			break;
		}
		if (found.size === targetNames.length) break;
	}
	if (found.size !== targetNames.length) return null;
	return targetNames.map((n) => found.get(n)!);
}

/** Pick the TrueType face matching a stroke-weight tier (`hero` -> semibold, `body` -> medium, `meta` -> regular). */
export function selectFontFace(family: FontFamily, weight: FontWeight): TrueTypeFont {
	if (weight === "semibold") return family.semibold;
	if (weight === "medium") return family.medium;
	return family.regular;
}
