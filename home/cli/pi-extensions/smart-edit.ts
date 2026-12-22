/**
 * Pi extension: `smart-edit` — overrides the built-in `edit` tool with a
 * deterministic 6-tier matching cascade, per-edit scoped normalization (fixing
 * Pi's batch-wide fuzzy corruption and fuzzy duplicate-count bugs),
 * `replaceAll` / `replace_all`, multi-error reporting across all edits[],
 * sequential/incremental-edit detection, and LCS-aligned mismatch context.
 *
 * Omits `renderCall` / `renderResult` so Pi inherits the built-in TUI diff
 * renderers verbatim. Returns `EditToolDetails`-compatible `details` plus
 * `matchTiers` and `replacedCount` for auditing.
 */

import { createHash } from "node:crypto";
import { constants, readFileSync, statSync } from "node:fs";
import { access as fsAccess, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Type } from "typebox";
import {
	generateDiffString,
	generateUnifiedPatch,
	isReadToolResult,
	isWriteToolResult,
	withFileMutationQueue,
	type EditOperations,
	type EditToolDetails,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
	applyHashlineEdits,
	formatReadOutputWithHashlines,
	type HashlineEditOp,
	type HashlineOpKind,
} from "./lib/hashline.ts";

export type MatchTier =
	| "exact"
	| "trimmed-unicode"
	| "line-trimmed-indent"
	| "escape-unescaped"
	| "strip-line-prefixes"
	| "block-anchor"
	| "hashline";

export type EditMode = "hashline" | "replace";

export const DEFAULT_HASHLINE_MODELS_PATTERN = /hydrogen|flash|qwen|bonsai|glm|deepseek|grok|minimax|devstral|-local/i;

export function resolveEditMode(modelId: string | undefined, env: Record<string, string | undefined> = process.env): EditMode {
	const raw = env.PI_EDIT_MODE?.trim().toLowerCase();
	if (raw === "hashline") return "hashline";
	if (raw === "replace") return "replace";
	if (!modelId) return "replace";
	const custom = env.PI_HASHLINE_MODELS?.trim();
	if (custom) {
		try {
			return new RegExp(custom, "i").test(modelId) ? "hashline" : "replace";
		} catch {
			return DEFAULT_HASHLINE_MODELS_PATTERN.test(modelId) ? "hashline" : "replace";
		}
	}
	return DEFAULT_HASHLINE_MODELS_PATTERN.test(modelId) ? "hashline" : "replace";
}

export interface FileSnapshot {
	sha256: string;
	mtimeMs: number;
	size: number;
}

export interface FileStalenessStore {
	recordContent(absPath: string, content: string | Buffer): void;
	recordFromDisk(absPath: string): void;
	isExternallyModified(absPath: string, currentContent: string): boolean;
	get(absPath: string): FileSnapshot | undefined;
	clear(): void;
}

function sha256Hex(content: string | Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

export function createFileStalenessStore(): FileStalenessStore {
	const snapshots = new Map<string, FileSnapshot>();
	return {
		recordContent(absPath: string, content: string | Buffer) {
			let mtimeMs = 0;
			let size = typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.length;
			try {
				const st = statSync(absPath);
				mtimeMs = st.mtimeMs;
				size = st.size;
			} catch {
				// Best effort stat metadata.
			}
			snapshots.set(absPath, { sha256: sha256Hex(content), mtimeMs, size });
		},
		recordFromDisk(absPath: string) {
			try {
				const st = statSync(absPath);
				if (!st.isFile() || st.size > 10 * 1024 * 1024) return;
				const buf = readFileSync(absPath);
				snapshots.set(absPath, { sha256: sha256Hex(buf), mtimeMs: st.mtimeMs, size: st.size });
			} catch {
				// Ignore unreadable/missing files.
			}
		},
		isExternallyModified(absPath: string, currentContent: string): boolean {
			const snap = snapshots.get(absPath);
			if (!snap) return false;
			return snap.sha256 !== sha256Hex(currentContent);
		},
		get(absPath: string) {
			return snapshots.get(absPath);
		},
		clear() {
			snapshots.clear();
		},
	};
}

export interface SmartEditItem {
	oldText: string;
	newText: string;
	replaceAll?: boolean;
}

export interface SmartEditDetails extends EditToolDetails {
	matchTiers: MatchTier[];
	replacedCount: number;
}

export interface TextRangeReplacement {
	editIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
	tier: MatchTier;
}

interface LineSpan {
	start: number;
	end: number; // excludes trailing '\n'
	fullEnd: number; // includes trailing '\n' if present
	text: string;
}

const replaceEditSchema = Type.Object({
	oldText: Type.String({
		description:
			"Text for one targeted replacement. Must match uniquely unless replaceAll is true, and must not overlap with other edits[].oldText.",
	}),
	newText: Type.String({ description: "Replacement text for this targeted edit." }),
	replaceAll: Type.Optional(
		Type.Boolean({ description: "Replace all non-overlapping occurrences of oldText in the file." }),
	),
});

const hashlineEditSchema = Type.Object({
	op: Type.Optional(
		Type.Union([
			Type.Literal("replace"),
			Type.Literal("insert_after"),
			Type.Literal("insert_before"),
			Type.Literal("delete"),
		]),
	),
	start: Type.String({ description: 'Line anchor from read output, e.g. "42sr" or "42:sr".' }),
	end: Type.Optional(Type.String({ description: 'Inclusive end line anchor for "replace" / "delete".' })),
	content: Type.Optional(Type.String({ description: "Replacement or inserted text (omit for delete)." })),
});

const editSchema = Type.Object({
	path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
	edits: Type.Optional(
		Type.Array(replaceEditSchema, {
			description:
				"One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
		}),
	),
	lines: Type.Optional(
		Type.Array(hashlineEditSchema, {
			description:
				"Alternative hashline-anchored edits using LINE+HASH anchors returned by read (e.g. start: '42sr'). Cannot be combined with edits in the same call.",
		}),
	),
	replaceAll: Type.Optional(
		Type.Boolean({ description: "Default replaceAll setting for edits that do not specify their own." }),
	),
});

const SNIPPET =
	"Make precise file edits with exact or resilient text replacement, including multiple disjoint edits and replaceAll in one call";
const GUIDELINES = [
	"Use edit for targeted changes. Batch changes to one file in a single call.",
	"Each edits[].oldText is matched against the original file and must be unique (or set replaceAll: true). Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions.",
];

const DEFAULT_OPERATIONS: EditOperations = {
	readFile: (path) => fsReadFile(path),
	writeFile: (path, content) => fsWriteFile(path, content, "utf-8"),
	access: (path) => fsAccess(path, constants.R_OK | constants.W_OK),
};

function splitBom(text: string): { bom: string; text: string } {
	return text.startsWith("\uFEFF") ? { bom: "\uFEFF", text: text.slice(1) } : { bom: "", text };
}

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function getLineEndingAt(content: string, offset: number): string {
	let lineFeed = content.indexOf("\n", offset);
	if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
	if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
	return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

function applyReplacementsToOriginal(
	originalContent: string,
	replacements: Array<{ matchIndex: number; matchLength: number; newText: string }>,
): string {
	let crlfBefore = 0;
	let nextCrlf = originalContent.indexOf("\r\n");
	const toOriginal = (offset: number): number => {
		while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
			crlfBefore++;
			nextCrlf = originalContent.indexOf("\r\n", nextCrlf + 2);
		}
		return offset + crlfBefore;
	};
	const parts: string[] = [];
	let endsWithCr = false;
	const push = (part: string) => {
		if (part.length === 0) return;
		if (endsWithCr && part[0] === "\n") parts.push("\n");
		parts.push(part);
		endsWithCr = part[part.length - 1] === "\r";
	};
	let position = 0;
	for (const replacement of replacements) {
		const start = toOriginal(replacement.matchIndex);
		push(originalContent.slice(position, start));
		const ending = getLineEndingAt(originalContent, start);
		push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
		position = toOriginal(replacement.matchIndex + replacement.matchLength);
	}
	push(originalContent.slice(position));
	return parts.join("");
}

function applyReplacements(
	content: string,
	replacements: Array<{ matchIndex: number; matchLength: number; newText: string }>,
): string {
	const sorted = [...replacements].sort((a, b) => b.matchIndex - a.matchIndex);
	let result = content;
	for (const r of sorted) {
		result = result.substring(0, r.matchIndex) + r.newText + result.substring(r.matchIndex + r.matchLength);
	}
	return result;
}

function normalizeUnicodePunctuation(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function normalizeLineForFuzzy(line: string): string {
	return normalizeUnicodePunctuation(line).trimEnd();
}

function getLineSpans(content: string): LineSpan[] {
	const spans: LineSpan[] = [];
	let pos = 0;
	while (pos <= content.length) {
		const nl = content.indexOf("\n", pos);
		if (nl === -1) {
			spans.push({
				start: pos,
				end: content.length,
				fullEnd: content.length,
				text: content.slice(pos),
			});
			break;
		}
		spans.push({
			start: pos,
			end: nl,
			fullEnd: nl + 1,
			text: content.slice(pos, nl),
		});
		pos = nl + 1;
	}
	return spans;
}

function offsetToLineNumber(content: string, offset: number): number {
	let line = 1;
	for (let i = 0; i < offset && i < content.length; i++) {
		if (content.charCodeAt(i) === 10) line++;
	}
	return line;
}

function splitLeadingIndent(line: string): { indent: string; rest: string } {
	let i = 0;
	while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
	return { indent: line.slice(0, i), rest: line.slice(i) };
}

function detectIndentUnit(lines: string[]): { char: "\t" | " "; width: number } {
	let tabLines = 0;
	let spaceLines = 0;
	const diffs: number[] = [];
	let prev = 0;
	for (const line of lines) {
		const { indent, rest } = splitLeadingIndent(line);
		if (rest.length === 0 || indent.length === 0) {
			if (rest.length > 0) prev = 0;
			continue;
		}
		if (indent.includes("\t")) tabLines++;
		else spaceLines++;
		const width = indent.length;
		if (width > prev && width - prev <= 8) diffs.push(width - prev);
		prev = width;
	}
	if (tabLines > spaceLines) return { char: "\t", width: 1 };
	if (diffs.length === 0) return { char: " ", width: 2 };
	const freq = new Map<number, number>();
	for (const d of diffs) freq.set(d, (freq.get(d) ?? 0) + 1);
	let best = 2;
	let bestCount = -1;
	for (const [d, c] of freq) {
		if (c > bestCount || (c === bestCount && d < best)) {
			best = d;
			bestCount = c;
		}
	}
	return { char: " ", width: best };
}

function indentColumns(indent: string, tabWidth = 4): number {
	let cols = 0;
	for (const ch of indent) {
		cols += ch === "\t" ? tabWidth : 1;
	}
	return cols;
}

/**
 * Re-indent `newText` so its base indentation and indentation style (tabs vs
 * spaces) match the matched file block while preserving relative indentation.
 */
function adaptIndentation(
	matchedLines: string[],
	oldLines: string[],
	newText: string,
	allFileLines?: string[],
): string {
	const fileFirstNonBlank = matchedLines.find((l) => l.trim().length > 0);
	const oldFirstNonBlank = oldLines.find((l) => l.trim().length > 0);
	if (fileFirstNonBlank === undefined || oldFirstNonBlank === undefined) return newText;

	const fileBaseIndent = splitLeadingIndent(fileFirstNonBlank).indent;
	const oldBaseIndent = splitLeadingIndent(oldFirstNonBlank).indent;
	if (fileBaseIndent === oldBaseIndent && !oldLines.some((l) => l.startsWith("\t") !== fileBaseIndent.startsWith("\t"))) {
		return newText;
	}

	const fileUnit = detectIndentUnit(allFileLines ?? matchedLines);
	const oldUnit = detectIndentUnit(oldLines);
	const hasTrailingNl = newText.endsWith("\n");
	const newLines = hasTrailingNl ? newText.slice(0, -1).split("\n") : newText.split("\n");

	// Fast path: same indent character style — uniform shift from oldBaseIndent to fileBaseIndent.
	const sameStyle = fileUnit.char === oldUnit.char;
	const oldBaseCols = indentColumns(oldBaseIndent, fileUnit.char === "\t" ? 4 : oldUnit.width || 4);

	const adapted = newLines.map((line) => {
		if (line.trim().length === 0) return "";
		const { indent, rest } = splitLeadingIndent(line);

		if (sameStyle) {
			if (indent.startsWith(oldBaseIndent)) {
				return fileBaseIndent + indent.slice(oldBaseIndent.length) + rest;
			}
			const relCols = indentColumns(indent) - indentColumns(oldBaseIndent);
			const baseCols = indentColumns(fileBaseIndent);
			const targetCols = Math.max(0, baseCols + relCols);
			return (fileUnit.char === "\t" ? "\t".repeat(Math.max(0, Math.round(targetCols / 4))) : " ".repeat(targetCols)) + rest;
		}

		// Cross-style (tabs <-> spaces): convert relative depth to file's style.
		const relCols = indentColumns(indent, 4) - oldBaseCols;
		if (fileUnit.char === "\t") {
			const relSteps = Math.round(relCols / Math.max(1, oldUnit.width));
			const baseTabs = Math.max(0, fileBaseIndent.length + relSteps);
			return "\t".repeat(baseTabs) + rest;
		}
		const relSpaces = Math.round((relCols / Math.max(1, oldUnit.char === "\t" ? 4 : oldUnit.width)) * fileUnit.width);
		const targetSpaces = Math.max(0, fileBaseIndent.length + relSpaces);
		return " ".repeat(targetSpaces) + rest;
	});

	return adapted.join("\n") + (hasTrailingNl ? "\n" : "");
}

function unescapeLiteral(text: string): string {
	return text.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\r/g, "\r");
}

function hasOnlyLiteralEscapes(text: string): boolean {
	return !text.includes("\n") && /\\[ntr]/.test(text);
}

const DISPLAY_PREFIX_RE = /^(?:\s*\d+[a-z]{0,2}\||\s*\d+:\s)/;

function stripDisplayPrefixes(text: string): { stripped: string; didStrip: boolean } {
	const hasTrailingNl = text.endsWith("\n");
	const lines = hasTrailingNl ? text.slice(0, -1).split("\n") : text.split("\n");
	const nonBlank = lines.filter((l) => l.trim().length > 0);
	if (nonBlank.length === 0) return { stripped: text, didStrip: false };
	if (!nonBlank.every((l) => DISPLAY_PREFIX_RE.test(l))) {
		return { stripped: text, didStrip: false };
	}
	const strippedLines = lines.map((l) => (l.trim().length === 0 ? "" : l.replace(DISPLAY_PREFIX_RE, "")));
	return {
		stripped: strippedLines.join("\n") + (hasTrailingNl ? "\n" : ""),
		didStrip: true,
	};
}

/**
 * Normalized similarity between two strings in [0, 1].
 * Uses Levenshtein for bounded sizes and line/token fallback for huge blocks.
 */
function textSimilarity(a: string, b: string): number {
	if (a === b) return 1;
	if (a.length === 0 || b.length === 0) return 0;
	const maxLen = Math.max(a.length, b.length);
	if (a.length * b.length > 250_000) {
		const aLines = a.split("\n");
		const bLines = b.split("\n");
		const matched = lcsLength(aLines, bLines);
		return (2 * matched) / (aLines.length + bLines.length);
	}
	// Two-row Levenshtein distance
	let prev = new Uint32Array(b.length + 1);
	let curr = new Uint32Array(b.length + 1);
	for (let j = 0; j <= b.length; j++) prev[j] = j;
	for (let i = 1; i <= a.length; i++) {
		curr[0] = i;
		const ca = a.charCodeAt(i - 1);
		for (let j = 1; j <= b.length; j++) {
			const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
			curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
		}
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}
	return 1 - prev[b.length]! / maxLen;
}

function lcsLength(a: string[], b: string[]): number {
	const m = a.length;
	const n = b.length;
	if (m === 0 || n === 0) return 0;
	if (m * n > 100_000) {
		// Bag-of-lines upper-bounded overlap fallback for huge inputs
		const counts = new Map<string, number>();
		for (const line of a) counts.set(line, (counts.get(line) ?? 0) + 1);
		let hits = 0;
		for (const line of b) {
			const c = counts.get(line) ?? 0;
			if (c > 0) {
				hits++;
				counts.set(line, c - 1);
			}
		}
		return hits;
	}
	let prev = new Uint32Array(n + 1);
	let curr = new Uint32Array(n + 1);
	for (let i = 1; i <= m; i++) {
		for (let j = 1; j <= n; j++) {
			curr[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
		}
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}
	return prev[n]!;
}

/**
 * Find the exact non-overlapping substring matches of `needle` in `haystack`.
 */
function findExactOccurrences(haystack: string, needle: string): number[] {
	const hits: number[] = [];
	if (needle.length === 0) return hits;
	const step = Math.max(1, needle.length);
	let pos = 0;
	while (pos <= haystack.length - needle.length) {
		const idx = haystack.indexOf(needle, pos);
		if (idx === -1) break;
		hits.push(idx);
		pos = idx + step;
	}
	return hits;
}

/**
 * Map a character position inside a normalized line back to the original line's offset.
 */
function mapNormalizedColumnToOriginal(origLine: string, normCol: number): number {
	if (normCol <= 0) return 0;
	let consumed = 0;
	for (let i = 0; i < origLine.length; i++) {
		if (consumed >= normCol) return i;
		const mapped = normalizeUnicodePunctuation(origLine[i]!);
		consumed += mapped.length;
	}
	return origLine.length;
}

interface TierMatchSuccess {
	ok: true;
	tier: MatchTier;
	matches: Array<{ matchIndex: number; matchLength: number; newText: string }>;
}

interface TierMatchDuplicate {
	ok: false;
	reason: "duplicate";
	tier: MatchTier;
	lineNumbers: number[];
}

interface TierMatchMiss {
	ok: false;
	reason: "not_found";
}

type TierMatchResult = TierMatchSuccess | TierMatchDuplicate | TierMatchMiss;

function tryExactTier(content: string, oldText: string, newText: string, replaceAll: boolean): TierMatchResult {
	const hits = findExactOccurrences(content, oldText);
	if (hits.length === 0) return { ok: false, reason: "not_found" };
	if (hits.length > 1 && !replaceAll) {
		return {
			ok: false,
			reason: "duplicate",
			tier: "exact",
			lineNumbers: hits.map((idx) => offsetToLineNumber(content, idx)),
		};
	}
	return {
		ok: true,
		tier: "exact",
		matches: hits.map((idx) => ({ matchIndex: idx, matchLength: oldText.length, newText })),
	};
}

function tryTrimmedUnicodeTier(
	content: string,
	oldText: string,
	newText: string,
	replaceAll: boolean,
): TierMatchResult {
	const spans = getLineSpans(content);
	const normLines = spans.map((s) => normalizeLineForFuzzy(s.text));
	const normOldLines = oldText.split("\n").map(normalizeLineForFuzzy);
	const normOld = normOldLines.join("\n");
	if (normOld.length === 0) return { ok: false, reason: "not_found" };

	// Build normalized full text and per-line start offsets in normalized space.
	const normContent = normLines.join("\n");
	const normLineStarts: number[] = [];
	let cursor = 0;
	for (let i = 0; i < normLines.length; i++) {
		normLineStarts.push(cursor);
		cursor += normLines[i]!.length + 1;
	}

	const normHits = findExactOccurrences(normContent, normOld);
	if (normHits.length === 0) return { ok: false, reason: "not_found" };

	const findLineIdx = (normPos: number): number => {
		let lo = 0;
		let hi = normLineStarts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (normLineStarts[mid]! <= normPos) lo = mid;
			else hi = mid - 1;
		}
		return lo;
	};

	const mapped = normHits.map((normStart) => {
		const normEnd = normStart + normOld.length;
		const startLine = findLineIdx(normStart);
		const endLine = findLineIdx(Math.max(normStart, normEnd - 1));
		const startColNorm = normStart - normLineStarts[startLine]!;
		const origStart = spans[startLine]!.start + mapNormalizedColumnToOriginal(spans[startLine]!.text, startColNorm);

		let origEnd: number;
		const endsWithNewline = normOld.endsWith("\n");
		if (endsWithNewline) {
			// Ends right after newline following endLine
			origEnd = spans[endLine]!.fullEnd;
		} else {
			const endColNorm = normEnd - normLineStarts[endLine]!;
			const normEndLineLen = normLines[endLine]!.length;
			if (endColNorm >= normEndLineLen && startLine < endLine) {
				// Multi-line match covering full end line content: preserve any trailing whitespace only if we want,
				// or consume through line end so trailing whitespace mismatch doesn't linger.
				origEnd = spans[endLine]!.end;
			} else if (endColNorm >= normEndLineLen && oldText.split("\n").length === 1) {
				// Single-line match reaching normalized end: consume trailing whitespace on that line.
				origEnd = spans[endLine]!.end;
			} else {
				origEnd = spans[endLine]!.start + mapNormalizedColumnToOriginal(spans[endLine]!.text, endColNorm);
			}
		}
		return {
			matchIndex: origStart,
			matchLength: Math.max(0, origEnd - origStart),
			newText,
			lineNumber: startLine + 1,
		};
	});

	if (mapped.length > 1 && !replaceAll) {
		return {
			ok: false,
			reason: "duplicate",
			tier: "trimmed-unicode",
			lineNumbers: mapped.map((m) => m.lineNumber),
		};
	}

	return {
		ok: true,
		tier: "trimmed-unicode",
		matches: mapped.map(({ matchIndex, matchLength, newText: nt }) => ({ matchIndex, matchLength, newText: nt })),
	};
}

function tryLineTrimmedIndentTier(
	content: string,
	oldText: string,
	newText: string,
	replaceAll: boolean,
): TierMatchResult {
	const hasTrailingNl = oldText.endsWith("\n");
	const oldLines = hasTrailingNl ? oldText.slice(0, -1).split("\n") : oldText.split("\n");
	if (oldLines.length === 0) return { ok: false, reason: "not_found" };
	const trimmedOld = oldLines.map((l) => l.trim());
	if (!trimmedOld.some((l) => l.length > 0)) return { ok: false, reason: "not_found" };

	const spans = getLineSpans(content);
	if (oldLines.length > spans.length) return { ok: false, reason: "not_found" };
	const fileLines = spans.map((s) => s.text);
	const trimmedFile = fileLines.map((l) => l.trim());

	const hitStarts: number[] = [];
	for (let s = 0; s <= spans.length - oldLines.length; s++) {
		let ok = true;
		for (let i = 0; i < oldLines.length; i++) {
			if (trimmedFile[s + i] !== trimmedOld[i]) {
				ok = false;
				break;
			}
		}
		if (ok) {
			hitStarts.push(s);
			s += oldLines.length - 1; // non-overlapping
		}
	}

	if (hitStarts.length === 0) return { ok: false, reason: "not_found" };
	if (hitStarts.length > 1 && !replaceAll) {
		return {
			ok: false,
			reason: "duplicate",
			tier: "line-trimmed-indent",
			lineNumbers: hitStarts.map((s) => s + 1),
		};
	}

	const matches = hitStarts.map((s) => {
		const lastIdx = s + oldLines.length - 1;
		const start = spans[s]!.start;
		const end = hasTrailingNl ? spans[lastIdx]!.fullEnd : spans[lastIdx]!.end;
		const matchedLines = fileLines.slice(s, lastIdx + 1);
		const adaptedNew = adaptIndentation(matchedLines, oldLines, newText, fileLines);
		return { matchIndex: start, matchLength: end - start, newText: adaptedNew };
	});

	return { ok: true, tier: "line-trimmed-indent", matches };
}

function tryBlockAnchorTier(content: string, oldText: string, newText: string): TierMatchResult {
	const hasTrailingNl = oldText.endsWith("\n");
	const oldLines = hasTrailingNl ? oldText.slice(0, -1).split("\n") : oldText.split("\n");
	if (oldLines.length < 3) return { ok: false, reason: "not_found" };

	const firstOffset = oldLines.findIndex((l) => l.trim().length > 0);
	let lastOffset = -1;
	for (let i = oldLines.length - 1; i >= 0; i--) {
		if (oldLines[i]!.trim().length > 0) {
			lastOffset = i;
			break;
		}
	}
	if (firstOffset === -1 || lastOffset <= firstOffset) return { ok: false, reason: "not_found" };

	const firstAnchor = oldLines[firstOffset]!.trim();
	const lastAnchor = oldLines[lastOffset]!.trim();
	const oldInterior = oldLines
		.slice(firstOffset + 1, lastOffset)
		.map((l) => l.trim())
		.join("\n");

	const spans = getLineSpans(content);
	const fileLines = spans.map((s) => s.text);
	const trimmedFile = fileLines.map((l) => l.trim());
	const expectedSpan = lastOffset - firstOffset + 1;
	const tolerance = Math.max(3, Math.floor(oldLines.length * 0.2));
	const minSpan = Math.max(2, expectedSpan - tolerance);
	const maxSpan = expectedSpan + tolerance;

	const candidates: Array<{ start: number; end: number; score: number }> = [];
	for (let s = 0; s < spans.length; s++) {
		if (trimmedFile[s] !== firstAnchor) continue;
		const eMin = s + minSpan - 1;
		const eMax = Math.min(spans.length - 1, s + maxSpan - 1);
		for (let e = eMin; e <= eMax; e++) {
			if (trimmedFile[e] !== lastAnchor) continue;
			const candInterior = fileLines
				.slice(s + 1, e)
				.map((l) => l.trim())
				.join("\n");
			const score = textSimilarity(oldInterior, candInterior);
			if (score >= 0.85) {
				candidates.push({ start: s, end: e, score });
			}
		}
	}

	if (candidates.length === 0) return { ok: false, reason: "not_found" };
	if (candidates.length > 1) {
		return {
			ok: false,
			reason: "duplicate",
			tier: "block-anchor",
			lineNumbers: candidates.map((c) => c.start + 1),
		};
	}

	const hit = candidates[0]!;
	const blockStart = Math.max(0, hit.start - firstOffset);
	const blockEnd = Math.min(spans.length - 1, hit.end + (oldLines.length - 1 - lastOffset));
	const matchIndex = spans[blockStart]!.start;
	const matchEnd = hasTrailingNl ? spans[blockEnd]!.fullEnd : spans[blockEnd]!.end;
	const matchedLines = fileLines.slice(blockStart, blockEnd + 1);
	const adaptedNew = adaptIndentation(matchedLines, oldLines, newText, fileLines);

	return {
		ok: true,
		tier: "block-anchor",
		matches: [{ matchIndex, matchLength: matchEnd - matchIndex, newText: adaptedNew }],
	};
}

function tryBaseTiers(content: string, oldText: string, newText: string, replaceAll: boolean): TierMatchResult {
	const t1 = tryExactTier(content, oldText, newText, replaceAll);
	if (t1.ok || t1.reason === "duplicate") return t1;

	const t2 = tryTrimmedUnicodeTier(content, oldText, newText, replaceAll);
	if (t2.ok || t2.reason === "duplicate") return t2;

	const t3 = tryLineTrimmedIndentTier(content, oldText, newText, replaceAll);
	if (t3.ok || t3.reason === "duplicate") return t3;

	return { ok: false, reason: "not_found" };
}

export function matchSingleEdit(
	content: string,
	oldText: string,
	newText: string,
	replaceAll = false,
): TierMatchResult {
	const base = tryBaseTiers(content, oldText, newText, replaceAll);
	if (base.ok || base.reason === "duplicate") return base;

	if (hasOnlyLiteralEscapes(oldText)) {
		const unescapedOld = unescapeLiteral(oldText);
		const unescapedNew = hasOnlyLiteralEscapes(newText) ? unescapeLiteral(newText) : newText;
		const t4 = tryBaseTiers(content, unescapedOld, unescapedNew, replaceAll);
		if (t4.ok) return { ...t4, tier: "escape-unescaped" };
		if (t4.reason === "duplicate") return { ...t4, tier: "escape-unescaped" };
	}

	const oldStripped = stripDisplayPrefixes(oldText);
	if (oldStripped.didStrip) {
		const newStripped = stripDisplayPrefixes(newText);
		const t5 = tryBaseTiers(
			content,
			oldStripped.stripped,
			newStripped.didStrip ? newStripped.stripped : newText,
			replaceAll,
		);
		if (t5.ok) return { ...t5, tier: "strip-line-prefixes" };
		if (t5.reason === "duplicate") return { ...t5, tier: "strip-line-prefixes" };
	}

	if (!replaceAll) {
		const t6 = tryBlockAnchorTier(content, oldText, newText);
		if (t6.ok || t6.reason === "duplicate") return t6;
	}

	return { ok: false, reason: "not_found" };
}

/**
 * Find the best matching window in `fileLines` for `oldLines` using line-frequency
 * votes + LCS verification, then report the exact first divergence inside that window.
 */
export function formatBestWindowMismatch(filePath: string, content: string, oldText: string): string | undefined {
	const fileLines = content.split("\n");
	const oldLines = oldText.split("\n");
	if (fileLines.length === 0 || oldLines.length === 0) return undefined;

	// Build trimmed-line -> file line indices map (skipping very common lines for voting).
	const trimmedFile = fileLines.map((l) => l.trim());
	const freq = new Map<string, number[]>();
	for (let i = 0; i < trimmedFile.length; i++) {
		const key = trimmedFile[i]!;
		if (key.length === 0) continue;
		const arr = freq.get(key);
		if (arr) arr.push(i);
		else freq.set(key, [i]);
	}

	// Vote on candidate start offsets (anchorFileIdx - oldIdx).
	const votes = new Map<number, number>();
	let matchedAny = false;
	for (let oi = 0; oi < oldLines.length; oi++) {
		const key = oldLines[oi]!.trim();
		if (key.length === 0) continue;
		const hits = freq.get(key);
		if (!hits || hits.length === 0) continue;
		matchedAny = true;
		if (hits.length > 25) continue;
		const weight = 1 / Math.sqrt(hits.length) + Math.min(key.length, 40) / 80;
		for (const fi of hits) {
			const start = fi - oi;
			votes.set(start, (votes.get(start) ?? 0) + weight);
		}
	}

	if (!matchedAny) return undefined;

	// If all lines were too common (>25 hits), fall back to the first matching line.
	let bestStarts: number[];
	if (votes.size === 0) {
		const fallbackLine = oldLines.find((l) => l.trim().length > 0)?.trim();
		const hits = fallbackLine ? freq.get(fallbackLine) ?? [] : [];
		if (hits.length === 0) return undefined;
		bestStarts = hits.slice(0, 1);
	} else {
		bestStarts = [...votes.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 2)
			.map(([start]) => start);
	}

	const excerpts = bestStarts.map((rawStart) => {
		const clampedStart = Math.max(0, Math.min(fileLines.length - 1, rawStart));
		const winEnd = Math.min(fileLines.length, clampedStart + oldLines.length + 6);
		const winStart = Math.max(0, clampedStart - 3);
		const winLines = fileLines.slice(winStart, winEnd);

		// Align oldLines against winLines via LCS-aware walk to find the true first divergence.
		const div = findFirstDivergence(oldLines, winLines, winStart, clampedStart - winStart);
		const center = div ? div.fileLineIdx : clampedStart;
		const showStart = Math.max(0, center - 8);
		const showEnd = Math.min(fileLines.length, center + 16);
		const slice = fileLines
			.slice(showStart, showEnd)
			.map((l, off) => `${String(showStart + off + 1).padStart(4)}| ${l}`)
			.join("\n");

		if (div) {
			return `First mismatch at line ${div.fileLineIdx + 1}:\n- expected: ${div.expected}\n+ actual:   ${div.actual}\n${slice}`;
		}
		return slice;
	});

	return `Nearby context in ${filePath}:\n${excerpts.join("\n---\n")}`;
}

function findFirstDivergence(
	oldLines: string[],
	winLines: string[],
	winStart: number,
	initialOffset: number,
): { fileLineIdx: number; expected: string; actual: string } | undefined {
	let oi = 0;
	let wi = Math.max(0, initialOffset);

	// Advance past leading exact/trimmed matches.
	while (oi < oldLines.length && wi < winLines.length && oldLines[oi] === winLines[wi]) {
		oi++;
		wi++;
	}

	if (oi < oldLines.length && wi < winLines.length) {
		// Check if oldLines[oi] matches slightly later (insertion in file) or oldLines[oi+1] matches winLines[wi] (deletion).
		return {
			fileLineIdx: winStart + wi,
			expected: oldLines[oi] ?? "",
			actual: winLines[wi] ?? "",
		};
	}
	if (oi < oldLines.length) {
		const idx = Math.min(winStart + winLines.length - 1, winStart + wi);
		return {
			fileLineIdx: Math.max(0, idx),
			expected: oldLines[oi] ?? "",
			actual: "<end of window>",
		};
	}
	return undefined;
}

function formatDuplicateContext(filePath: string, content: string, lineNumbers: number[]): string {
	const lines = content.split("\n");
	const uniqueLines = [...new Set(lineNumbers)].sort((a, b) => a - b);
	const listed = uniqueLines
		.slice(0, 5)
		.map((n) => `line ${n}`)
		.join(", ");
	const more = uniqueLines.length > 5 ? ` (and ${uniqueLines.length - 5} more)` : "";
	const excerpts = uniqueLines.slice(0, 2).map((lineNo) => {
		const start = Math.max(0, lineNo - 3);
		const end = Math.min(lines.length, lineNo + 4);
		return lines
			.slice(start, end)
			.map((l, off) => `${String(start + off + 1).padStart(4)}| ${l}`)
			.join("\n");
	});
	return `Matches at ${listed}${more} in ${filePath}:\n${excerpts.join("\n---\n")}`;
}

export interface AppliedSmartEdits {
	baseContent: string;
	newContent: string;
	replacements: TextRangeReplacement[];
	matchTiers: MatchTier[];
	replacedCount: number;
}

export function applySmartEdits(
	normalizedContent: string,
	edits: SmartEditItem[],
	path: string,
	defaultReplaceAll = false,
): AppliedSmartEdits {
	const normalizedEdits = edits.map((edit) => ({
		oldText: normalizeToLF(edit.oldText),
		newText: normalizeToLF(edit.newText),
		replaceAll: edit.replaceAll ?? defaultReplaceAll,
	}));

	const errors: string[] = [];
	const allReplacements: TextRangeReplacement[] = [];
	const matchTiers: MatchTier[] = [];
	let incrementalBase = normalizedContent;
	let appliedPrior = 0;

	for (let i = 0; i < normalizedEdits.length; i++) {
		const edit = normalizedEdits[i]!;
		const label = normalizedEdits.length === 1 ? "the text" : `edits[${i}]`;

		if (edit.oldText.length === 0) {
			errors.push(`${normalizedEdits.length === 1 ? "oldText" : `edits[${i}].oldText`} must not be empty in ${path}.`);
			continue;
		}

		const result = matchSingleEdit(normalizedContent, edit.oldText, edit.newText, edit.replaceAll);
		if (result.ok) {
			matchTiers.push(result.tier);
			const editReplacements: TextRangeReplacement[] = result.matches.map((m) => ({
				editIndex: i,
				matchIndex: m.matchIndex,
				matchLength: m.matchLength,
				newText: m.newText,
				tier: result.tier,
			}));
			allReplacements.push(...editReplacements);

			// Maintain an incremental preview buffer to detect models assuming sequential application.
			try {
				const priorMatched = allReplacements.filter((r) => r.editIndex <= i);
				const sortedPrior = [...priorMatched].sort((a, b) => a.matchIndex - b.matchIndex);
				let noOverlap = true;
				for (let k = 1; k < sortedPrior.length; k++) {
					if (sortedPrior[k - 1]!.matchIndex + sortedPrior[k - 1]!.matchLength > sortedPrior[k]!.matchIndex) {
						noOverlap = false;
						break;
					}
				}
				if (noOverlap) {
					incrementalBase = applyReplacements(normalizedContent, sortedPrior);
					appliedPrior++;
				}
			} catch {
				// Ignore incremental tracking errors.
			}
			continue;
		}

		if (result.reason === "duplicate") {
			const ctx = formatDuplicateContext(path, normalizedContent, result.lineNumbers);
			errors.push(
				`Found ${result.lineNumbers.length} occurrences of ${label} in ${path}. Each oldText must be unique (or set replaceAll: true). Please provide more context to make it unique.\n${ctx}`,
			);
			continue;
		}

		// not_found: check if it matched incrementally after prior edits.
		let incrementalHint = "";
		if (appliedPrior > 0 && incrementalBase !== normalizedContent) {
			const incMatch = matchSingleEdit(incrementalBase, edit.oldText, edit.newText, edit.replaceAll);
			if (incMatch.ok) {
				incrementalHint = `\nNote: ${label} matched after applying earlier edit(s) in this call. edits[] are matched against the original file, not incrementally — merge nearby changes into one edit or issue sequentially.`;
			}
		}
		const ctx = formatBestWindowMismatch(path, normalizedContent, edit.oldText);
		errors.push(
			`Could not find ${label} in ${path}. The oldText must match the file content (checked exact, trimmed/unicode, indentation-flexible, escaped, line-prefix-stripped, and block-anchor tiers).${incrementalHint}${ctx ? `\n${ctx}` : ""}`,
		);
	}

	if (errors.length > 0) {
		throw new Error(errors.join("\n\n"));
	}

	// Check overlaps across all matched ranges.
	const sorted = [...allReplacements].sort((a, b) => a.matchIndex - b.matchIndex);
	const overlapErrors: string[] = [];
	for (let i = 1; i < sorted.length; i++) {
		const prev = sorted[i - 1]!;
		const curr = sorted[i]!;
		if (prev.matchIndex + prev.matchLength > curr.matchIndex) {
			overlapErrors.push(
				`edits[${prev.editIndex}] and edits[${curr.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`,
			);
		}
	}
	if (overlapErrors.length > 0) {
		throw new Error(overlapErrors.join("\n"));
	}

	const newContent = applyReplacements(normalizedContent, sorted);
	if (newContent === normalizedContent) {
		throw new Error(
			normalizedEdits.length === 1
				? `No changes made to ${path}. The replacement produced identical content.`
				: `No changes made to ${path}. The replacements produced identical content.`,
		);
	}

	return {
		baseContent: normalizedContent,
		newContent,
		replacements: sorted,
		matchTiers,
		replacedCount: sorted.length,
	};
}

function isSingleEditObject(value: unknown): value is SmartEditItem {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const rec = value as Record<string, unknown>;
	return typeof rec.oldText === "string" && typeof rec.newText === "string";
}

function normalizeEditEntry(entry: unknown): unknown {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
	const rec = entry as Record<string, unknown>;
	if (typeof rec.replace_all === "boolean" && rec.replaceAll === undefined) {
		const { replace_all, ...rest } = rec;
		return { ...rest, replaceAll: replace_all };
	}
	return entry;
}

function normalizeHashlineEntry(entry: unknown): unknown {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
	const rec = entry as Record<string, unknown>;
	const out: Record<string, unknown> = { ...rec };
	if (typeof out.start_anchor === "string" && out.start === undefined) {
		out.start = out.start_anchor;
		delete out.start_anchor;
	}
	if (typeof out.end_anchor === "string" && out.end === undefined) {
		out.end = out.end_anchor;
		delete out.end_anchor;
	}
	return out;
}

export interface SmartEditToolInput {
	path: string;
	edits?: SmartEditItem[];
	lines?: HashlineEditOp[];
	replaceAll?: boolean;
}

export function prepareSmartEditArguments(input: unknown): SmartEditToolInput {
	if (!input || typeof input !== "object") return input as SmartEditToolInput;
	const args: Record<string, unknown> = { ...(input as Record<string, unknown>) };

	if (typeof args.replace_all === "boolean" && args.replaceAll === undefined) {
		args.replaceAll = args.replace_all;
	}
	delete args.replace_all;

	if (typeof args.edits === "string") {
		try {
			const parsed: unknown = JSON.parse(args.edits);
			if (Array.isArray(parsed)) args.edits = parsed;
			else if (isSingleEditObject(parsed)) args.edits = [parsed];
		} catch {
			// Leave invalid JSON for schema validation to report.
		}
	} else if (isSingleEditObject(args.edits)) {
		args.edits = [args.edits];
	}

	if (typeof args.lines === "string") {
		try {
			const parsed: unknown = JSON.parse(args.lines);
			if (Array.isArray(parsed)) args.lines = parsed;
			else if (parsed && typeof parsed === "object") args.lines = [parsed];
		} catch {
			// Leave invalid JSON for schema validation to report.
		}
	} else if (args.lines && typeof args.lines === "object" && !Array.isArray(args.lines)) {
		args.lines = [args.lines];
	}

	if (Array.isArray(args.edits)) {
		args.edits = args.edits.map(normalizeEditEntry);
	}
	if (Array.isArray(args.lines)) {
		args.lines = args.lines.map(normalizeHashlineEntry);
	}

	if (typeof args.oldText === "string" && typeof args.newText === "string") {
		const existing = Array.isArray(args.edits) ? [...args.edits] : [];
		existing.push(
			normalizeEditEntry({
				oldText: args.oldText,
				newText: args.newText,
				...(typeof args.replaceAll === "boolean" ? { replaceAll: args.replaceAll } : {}),
			}),
		);
		delete args.oldText;
		delete args.newText;
		args.edits = existing;
	}

	return args as unknown as SmartEditToolInput;
}

/**
 * Fast, zero-spawn post-edit syntax check. Currently validates `.json` files
 * (excluding `.jsonc`) via `JSON.parse` after stripping an optional UTF-8 BOM.
 */
export function checkPostEditSyntax(path: string, content: string): string | undefined {
	if (!path.toLowerCase().endsWith(".json")) return undefined;
	const { text } = splitBom(content);
	try {
		JSON.parse(text);
		return undefined;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return `\n[Syntax check — invalid JSON in ${path}: ${msg}]`;
	}
}

export interface SmartEditOptions {
	operations?: EditOperations;
	staleness?: FileStalenessStore;
	env?: Record<string, string | undefined>;
}

const HASHLINE_GUIDELINE =
	"read output includes LINE+HASH|TEXT anchors for this model; prefer edit with lines: [{ op, start, end?, content? }] referencing those anchors directly (no need to reproduce oldText).";

export function createSmartEditToolDefinition(
	operations: EditOperations = DEFAULT_OPERATIONS,
	options: Omit<SmartEditOptions, "operations"> = {},
) {
	const staleness = options.staleness;
	const env = options.env ?? process.env;
	return {
		name: "edit",
		label: "edit",
		description:
			"Edit a single file using exact/resilient multi-tier text replacement (edits[]) or hashline-anchored line operations (lines[]). Every edit is matched against the original file. Do not mix edits[] and lines[] in one call.",
		promptSnippet: SNIPPET,
		promptGuidelines: [...GUIDELINES],
		parameters: editSchema,
		constrainedSampling: { type: "json_schema" as const, strict: "prefer" as const },
		renderShell: "self" as const,
		prepareArguments: prepareSmartEditArguments,
		async execute(
			_toolCallId: string,
			input: SmartEditToolInput,
			signal: AbortSignal | undefined,
			_onUpdate: unknown,
			ctx: { cwd?: string } | undefined,
		) {
			const hasEdits = Array.isArray(input.edits) && input.edits.length > 0;
			const hasLines = Array.isArray(input.lines) && input.lines.length > 0;
			if (hasEdits && hasLines) {
				throw new Error("Edit tool input is invalid. Pass either edits[] or lines[], not both in one call.");
			}
			if (!hasEdits && !hasLines) {
				throw new Error("Edit tool input is invalid. Provide at least one replacement in edits[] or lines[].");
			}
			const path = input.path;
			const absolutePath = resolve(ctx?.cwd || process.cwd(), path);
			return withFileMutationQueue(absolutePath, async () => {
				const throwIfAborted = () => {
					if (signal?.aborted) throw new Error("Operation aborted");
				};
				throwIfAborted();
				try {
					await operations.access(absolutePath);
				} catch (error) {
					throwIfAborted();
					const msg =
						error instanceof Error && "code" in error
							? `Error code: ${(error as NodeJS.ErrnoException).code}`
							: String(error);
					throw new Error(`Could not edit file: ${path}. ${msg}.`);
				}
				throwIfAborted();
				const buffer = await operations.readFile(absolutePath);
				const rawContent = buffer.toString("utf-8");
				throwIfAborted();
				const externallyModified = staleness ? staleness.isExternallyModified(absolutePath, rawContent) : false;
				if (externallyModified && env.PI_EDIT_STRICT_STALENESS === "1") {
					throw new Error(`File ${path} changed on disk since your last read/edit. Re-read the file before editing.`);
				}
				const { bom, text: content } = splitBom(rawContent);
				const normalizedContent = normalizeToLF(content);
				let baseContent: string;
				let newContent: string;
				let replacements: Array<{ matchIndex: number; matchLength: number; newText: string }>;
				let matchTiers: MatchTier[];
				let replacedCount: number;
				let note = "";

				try {
					if (hasLines) {
						const ops = input.lines!.map((l) => ({
							op: (l.op ?? "replace") as HashlineOpKind,
							start: l.start,
							end: l.end,
							content: l.content,
						}));
						const applied = applyHashlineEdits(normalizedContent, ops, path);
						baseContent = applied.baseContent;
						newContent = applied.newContent;
						replacements = applied.replacements;
						matchTiers = ops.map(() => "hashline" as MatchTier);
						replacedCount = applied.replacedCount;
						if (applied.strippedPrefixes) {
							note = "\nNote: auto-stripped hashline display prefixes from content before writing.";
						}
					} else {
						const applied = applySmartEdits(normalizedContent, input.edits!, path, input.replaceAll ?? false);
						baseContent = applied.baseContent;
						newContent = applied.newContent;
						replacements = applied.replacements;
						matchTiers = applied.matchTiers;
						replacedCount = applied.replacedCount;
					}
				} catch (err) {
					if (externallyModified && err instanceof Error) {
						throw new Error(`Note: ${path} changed on disk since your last read/edit.\n${err.message}`);
					}
					throw err;
				}

				const { diff, firstChangedLine } = generateDiffString(baseContent, newContent);
				const patch = generateUnifiedPatch(path, baseContent, newContent);
				throwIfAborted();
				const finalContent =
					bom + (content === normalizedContent ? newContent : applyReplacementsToOriginal(content, replacements));
				await operations.writeFile(absolutePath, finalContent);
				staleness?.recordContent(absolutePath, finalContent);
				throwIfAborted();
				const syntaxNote = checkPostEditSyntax(path, finalContent) ?? "";
				const opTotal = hasLines ? input.lines!.length : input.edits!.length;
				const countNote =
					replacedCount !== opTotal ? `${opTotal} edit(s) (${replacedCount} occurrences)` : `${opTotal} block(s)`;
				const details: SmartEditDetails = {
					diff,
					patch,
					firstChangedLine,
					matchTiers,
					replacedCount,
				};
				return {
					content: [
						{
							type: "text" as const,
							text: `Successfully replaced ${countNote} in ${path}.${note}${syntaxNote}`,
						},
					],
					details,
				};
			});
		},
	};
}

export default function smartEdit(pi: ExtensionAPI) {
	const staleness = createFileStalenessStore();
	pi.registerTool(createSmartEditToolDefinition(DEFAULT_OPERATIONS, { staleness }));

	pi.on("session_start", () => {
		staleness.clear();
	});
	pi.on("session_shutdown", () => {
		staleness.clear();
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (resolveEditMode(ctx?.model?.id) !== "hashline") return;
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (!guidelines.some((g) => g.includes("LINE+HASH|TEXT anchors"))) {
			guidelines.push(HASHLINE_GUIDELINE);
		}
	});

	pi.on("tool_result", (event, ctx) => {
		const cwd = ctx?.cwd ?? process.cwd();
		if (isWriteToolResult(event) && !event.isError) {
			const filePath = typeof event.input.path === "string" ? event.input.path : "";
			if (filePath) staleness.recordFromDisk(resolve(cwd, filePath));
			return undefined;
		}
		if (!isReadToolResult(event) || event.isError) return undefined;
		const filePath = typeof event.input.path === "string" ? event.input.path : "";
		if (filePath) staleness.recordFromDisk(resolve(cwd, filePath));

		// Leave nested tool calls (e.g. codemode scripts) and image reads untouched.
		if (event.parentToolCallId) return undefined;
		if (resolveEditMode(ctx?.model?.id) !== "hashline") return undefined;
		const first = event.content[0];
		if (!first || first.type !== "text") return undefined;
		if (first.text.startsWith("Read image file [") || first.text.startsWith("Image ")) return undefined;
		if (event.content.some((b) => b.type === "image")) return undefined;

		const rawOffset = (event.input as { offset?: unknown }).offset;
		const startLine = typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset >= 1 ? Math.floor(rawOffset) : 1;
		const anchored = formatReadOutputWithHashlines(first.text, startLine);
		if (anchored === first.text) return undefined;

		const patch = {
			content: [{ ...first, text: anchored }, ...event.content.slice(1)],
			...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
		};
		return patch;
	});
}
