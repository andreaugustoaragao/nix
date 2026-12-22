/**
 * Pure-TypeScript hashline implementation, bit-for-bit compatible with
 * `home/cli/pi-rs/crates/pi-rs/src/hashline.rs` and oh-my-pi (OMP 19.6).
 *
 * Zero subprocess spawns: uses standard xxHash32 (seed=0) over UTF-8 bytes
 * mod 647 into the exact 647-entry bigram table from `cmd/bigrams.json`.
 */

const BIGRAMS_RAW =
	"aaabacadaeafagahaiajakalamanaoapaqarasatauavawaxayazbabbbcbdbebfbgbhbibjbkblbmbnbobpbrbsbtbubvbwbxbybzcacbcccdcecfcgchcicjckclcmcncocpcqcrcsctcucvcwcxcyczdadbdcdddedfdgdhdidjdkdldmdndodpdqdrdsdtdudvdwdxdydzeaebecedeeefegeheiejekelemeneoepeqereseteuevewexeyezfafbfcfdfefffgfhfifjfkflfmfnfofpfqfrfsftfufvfwfxfyfzgagbgcgdgegfggghgigjglgmgngogpgrgsgtgugvgwgxgygzhahbhchdhehfhghhhihjhkhlhmhnhohphqhrhshthuhvhwhxhyhziaibicidieifigihiiijikiliminioipiqirisitiuiviwixiyizjajbjcjdjejfjgjhjijjjkjljmjnjojpjqjrjsjtjujwjxjykakbkckdkekfkgkhkikjkkklkmknkokpkrksktkukvkwkxkylalblcldlelflglhliljlklllmlnlolplrlsltlulvlwlxlylzmambmcmdmemfmgmhmimjmkmlmmmnmompmqmrmsmtmumvmwmxmymznanbncndnenfngnhninjnknlnmnnnonpnrnsntnunvnwnxnynzoaobocodoeofogohoiojokolomonooopoqorosotouovowoxoyozpapbpcpdpepfpgphpipjpkplpmpnpopppqprpsptpupvpwpxpypzqaqbqcqdqeqhqiqlqmqnqoqpqqqrqsqtquqwqxqyrarbrcrdrerfrgrhrirkrlrmrnrorprqrrrsrtrurvrwrxryrzsasbscsdsesfsgshsisjskslsmsnsospsqsrssstsusvswsxsysztatbtctdtetftgthtitjtktltmtntotptrtstttutvtwtxtytzuaubucudueufuguhuiujukulumunuoupuqurusutuuuvuwuxuyuzvavbvcvdvevfvgvhvivjvkvlvmvnvovpvqvrvsvtvuvvvwvxvyvzwawbwcwdwewfwgwhwiwjwkwlwmwnwowpwrwswtwuwvwwwxwyxaxbxcxdxexfxhxixlxmxnxoxpxrxsxtxuxxxyxzyaybycydyeyfygyhyiyjykylymynyoypyrysytyuyvywyxyyyzzazbzczdzezfzgzhzizkzlzmznzozpzrzsztzuzwzxzyzz";

export const HL_BIGRAMS_COUNT = 647;
export const HL_BODY_SEP = "|";

const PRIME32_1 = 0x9e3779b1;
const PRIME32_2 = 0x85ebca77;
const PRIME32_3 = 0xc2b2ae3d;
const PRIME32_4 = 0x27d4eb2f;
const PRIME32_5 = 0x165667b1;

const encoder = new TextEncoder();

function rotl32(x: number, r: number): number {
	return ((x << r) | (x >>> (32 - r))) >>> 0;
}

function readU32LE(buf: Uint8Array, offset: number): number {
	return (
		(buf[offset]! |
			(buf[offset + 1]! << 8) |
			(buf[offset + 2]! << 16) |
			(buf[offset + 3]! << 24)) >>>
		0
	);
}

/** Standard xxHash32 returning an unsigned 32-bit integer. */
export function xxh32(input: Uint8Array, seed = 0): number {
	const len = input.length;
	let h32: number;
	let i = 0;

	if (len >= 16) {
		let v1 = (seed + PRIME32_1 + PRIME32_2) >>> 0;
		let v2 = (seed + PRIME32_2) >>> 0;
		let v3 = seed >>> 0;
		let v4 = (seed - PRIME32_1) >>> 0;

		const limit = len - 16;
		while (i <= limit) {
			v1 = Math.imul(rotl32((v1 + Math.imul(readU32LE(input, i), PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;
			i += 4;
			v2 = Math.imul(rotl32((v2 + Math.imul(readU32LE(input, i), PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;
			i += 4;
			v3 = Math.imul(rotl32((v3 + Math.imul(readU32LE(input, i), PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;
			i += 4;
			v4 = Math.imul(rotl32((v4 + Math.imul(readU32LE(input, i), PRIME32_2)) >>> 0, 13), PRIME32_1) >>> 0;
			i += 4;
		}
		h32 = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
	} else {
		h32 = (seed + PRIME32_5) >>> 0;
	}

	h32 = (h32 + len) >>> 0;

	while (i + 4 <= len) {
		h32 = (h32 + Math.imul(readU32LE(input, i), PRIME32_3)) >>> 0;
		h32 = Math.imul(rotl32(h32, 17), PRIME32_4) >>> 0;
		i += 4;
	}
	while (i < len) {
		h32 = (h32 + Math.imul(input[i]!, PRIME32_5)) >>> 0;
		h32 = Math.imul(rotl32(h32, 11), PRIME32_1) >>> 0;
		i += 1;
	}

	h32 ^= h32 >>> 15;
	h32 = Math.imul(h32, PRIME32_2) >>> 0;
	h32 ^= h32 >>> 13;
	h32 = Math.imul(h32, PRIME32_3) >>> 0;
	h32 ^= h32 >>> 16;

	return h32 >>> 0;
}

/**
 * Compute the 2-character bigram anchor for a single line.
 * Strips `\r` and trailing whitespace before hashing, matching `pi-rs` and OMP.
 */
export function computeLineHash(line: string): string {
	const trimmed = line.replace(/\r/g, "").trimEnd();
	const idx = xxh32(encoder.encode(trimmed), 0) % HL_BIGRAMS_COUNT;
	return BIGRAMS_RAW.slice(idx * 2, idx * 2 + 2);
}

/** Format one line as `LINE+HASH|TEXT`, e.g. `42sr|function hi() {`. */
export function formatHashLine(lineNumber: number, line: string): string {
	return `${lineNumber}${computeLineHash(line)}${HL_BODY_SEP}${line}`;
}

/** Format an entire text buffer with `LINE+HASH|TEXT` anchors starting at `startLine` (1-indexed). */
export function formatHashLines(text: string, startLine = 1): string {
	const lines = text.split("\n");
	const out = new Array<string>(lines.length);
	for (let i = 0; i < lines.length; i++) {
		out[i] = formatHashLine(startLine + i, lines[i]!);
	}
	return out.join("\n");
}

const READ_FOOTER_RE =
	/\n\n(\[(?:Showing lines \d+-\d+ of \d+(?: \([^)]+\))?\. Use offset=\d+ to continue\.|\d+ more lines in file\. Use offset=\d+ to continue\.)\])$/;

/**
 * Format Pi's `read` text output with hashline anchors while leaving trailing
 * truncation/continuation notices un-hashed.
 */
export function formatReadOutputWithHashlines(text: string, startLine = 1): string {
	if (!text) return text;
	// Leave single-line oversize notices untouched.
	if (text.startsWith("[Line ") && text.includes("exceeds ") && text.endsWith("]")) {
		return text;
	}
	const match = READ_FOOTER_RE.exec(text);
	if (!match) {
		return formatHashLines(text, startLine);
	}
	const body = text.slice(0, match.index);
	const footer = text.slice(match.index);
	return formatHashLines(body, startLine) + footer;
}

export interface ParsedAnchor {
	line: number;
	hash: string;
}

const ANCHOR_RE = /^(\d+):?([a-z]{2})(?:\|.*)?$/i;

/** Parse an anchor like `"42sr"`, `"42:sr"`, or `"42sr|function hi() {"`. */
export function parseAnchor(raw: string): ParsedAnchor {
	const trimmed = raw.trim();
	const m = ANCHOR_RE.exec(trimmed);
	if (!m) {
		throw new Error(`Invalid hashline anchor "${raw}". Expected format like "42sr" or "42:sr".`);
	}
	const line = Number(m[1]);
	if (!Number.isInteger(line) || line < 1) {
		throw new Error(`Invalid line number in anchor "${raw}". Line numbers are 1-indexed.`);
	}
	return { line, hash: m[2]!.toLowerCase() };
}

export type HashlineOpKind = "replace" | "insert_after" | "insert_before" | "delete";

export interface HashlineEditOp {
	op?: HashlineOpKind;
	start: string;
	end?: string;
	content?: string;
}

export interface HashlineReplacement {
	opIndex: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

export interface AppliedHashlineEdits {
	baseContent: string;
	newContent: string;
	replacements: HashlineReplacement[];
	replacedCount: number;
	strippedPrefixes: boolean;
}

const HASHLINE_PREFIX_RE = /^\s*\d+[a-z]{2}\|/;

function stripAccidentalHashlinePrefixes(content: string): { text: string; stripped: boolean } {
	if (!content) return { text: content, stripped: false };
	const hasTrailingNl = content.endsWith("\n");
	const lines = hasTrailingNl ? content.slice(0, -1).split("\n") : content.split("\n");
	const nonBlank = lines.filter((l) => l.trim().length > 0);
	if (nonBlank.length === 0) return { text: content, stripped: false };
	if (!nonBlank.every((l) => HASHLINE_PREFIX_RE.test(l))) {
		return { text: content, stripped: false };
	}
	const strippedLines = lines.map((l) => (l.trim().length === 0 ? "" : l.replace(HASHLINE_PREFIX_RE, "")));
	return {
		text: strippedLines.join("\n") + (hasTrailingNl ? "\n" : ""),
		stripped: true,
	};
}

interface LineSpan {
	start: number;
	end: number;
	fullEnd: number;
	text: string;
}

function getLineSpans(content: string): LineSpan[] {
	const spans: LineSpan[] = [];
	let pos = 0;
	while (pos <= content.length) {
		const nl = content.indexOf("\n", pos);
		if (nl === -1) {
			spans.push({ start: pos, end: content.length, fullEnd: content.length, text: content.slice(pos) });
			break;
		}
		spans.push({ start: pos, end: nl, fullEnd: nl + 1, text: content.slice(pos, nl) });
		pos = nl + 1;
	}
	return spans;
}

function formatSnippet(fileLines: string[], lineNo: number, radius = 4): string {
	const start = Math.max(0, lineNo - 1 - radius);
	const end = Math.min(fileLines.length, lineNo - 1 + radius + 1);
	const out: string[] = [];
	for (let i = start; i < end; i++) {
		out.push(formatHashLine(i + 1, fileLines[i]!));
	}
	return out.join("\n");
}

function findRelocatedHash(fileLines: string[], targetLine: number, hash: string, radius = 15): number | undefined {
	const start = Math.max(0, targetLine - 1 - radius);
	const end = Math.min(fileLines.length, targetLine - 1 + radius + 1);
	const hits: number[] = [];
	for (let i = start; i < end; i++) {
		if (i === targetLine - 1) continue;
		if (computeLineHash(fileLines[i]!) === hash) hits.push(i + 1);
	}
	return hits.length === 1 ? hits[0] : undefined;
}

function normalizeNewlines(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/**
 * Apply one or more hashline-anchored edits atomically.
 * All anchors are validated before mutating; every error is collected in one
 * message with refreshed `LINE+HASH|TEXT` snippets and relocation hints.
 */
export function applyHashlineEdits(
	normalizedContent: string,
	ops: HashlineEditOp[],
	path: string,
): AppliedHashlineEdits {
	if (ops.length === 0) {
		throw new Error("Edit tool input is invalid. lines must contain at least one operation.");
	}

	const spans = getLineSpans(normalizedContent);
	const fileLines = spans.map((s) => s.text);
	const errors: string[] = [];
	let strippedPrefixes = false;

	interface PlannedOp {
		opIndex: number;
		sortLine: number;
		startLine: number; // 1-indexed inclusive (for overlap check)
		endLine: number; // 1-indexed inclusive
		isInsert: boolean;
		matchIndex: number;
		matchLength: number;
		newText: string;
	}

	const planned: PlannedOp[] = [];

	const verifyAnchor = (label: string, raw: string): ParsedAnchor | undefined => {
		let parsed: ParsedAnchor;
		try {
			parsed = parseAnchor(raw);
		} catch (err) {
			errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
			return undefined;
		}
		if (parsed.line > fileLines.length) {
			errors.push(`${label}: line ${parsed.line} is out of range (${fileLines.length} lines in ${path}).`);
			return undefined;
		}
		const actualHash = computeLineHash(fileLines[parsed.line - 1]!);
		if (actualHash !== parsed.hash) {
			const moved = findRelocatedHash(fileLines, parsed.line, parsed.hash);
			const moveHint = moved !== undefined ? ` (hash ${parsed.hash} now at line ${moved})` : "";
			errors.push(
				`${label}: hash mismatch at line ${parsed.line} (expected ${parsed.hash}, got ${actualHash})${moveHint}.\nUpdated lines in ${path}:\n${formatSnippet(fileLines, parsed.line)}`,
			);
			return undefined;
		}
		return parsed;
	};

	for (let i = 0; i < ops.length; i++) {
		const rawOp = ops[i]!;
		const kind: HashlineOpKind = rawOp.op ?? "replace";
		const label = ops.length === 1 ? `lines[0] (${kind})` : `lines[${i}] (${kind})`;

		const startAnchor = verifyAnchor(`${label}.start`, rawOp.start);
		let endAnchor: ParsedAnchor | undefined;
		if (rawOp.end !== undefined) {
			endAnchor = verifyAnchor(`${label}.end`, rawOp.end);
		}
		if (!startAnchor || (rawOp.end !== undefined && !endAnchor)) {
			continue;
		}

		const endLine = endAnchor ? endAnchor.line : startAnchor.line;
		if (endLine < startAnchor.line) {
			errors.push(`${label}: end line ${endLine} is before start line ${startAnchor.line}.`);
			continue;
		}

		let contentText = normalizeNewlines(rawOp.content ?? "");
		if (kind !== "delete") {
			if (rawOp.content === undefined) {
				errors.push(`${label}: content is required for "${kind}" operations.`);
				continue;
			}
			const stripRes = stripAccidentalHashlinePrefixes(contentText);
			if (stripRes.stripped) {
				strippedPrefixes = true;
				contentText = stripRes.text;
			}
		}

		if (kind === "replace") {
			// Boundary-duplication guard: reject if non-trivial first/last line of content duplicates
			// adjacent untouched line when the replaced boundary did not already match it, or if an
			// omitted `end` anchor causes content to restate line `start` and untouched line `start + 1`.
			const newLines = contentText.endsWith("\n") ? contentText.slice(0, -1).split("\n") : contentText.split("\n");
			if (
				rawOp.end === undefined &&
				startAnchor.line < fileLines.length &&
				newLines.length >= 2 &&
				newLines[0] === fileLines[startAnchor.line - 1] &&
				newLines[1]!.trim().length > 0 &&
				newLines[1] === fileLines[startAnchor.line]
			) {
				errors.push(
					`${label}: missing \`end\` anchor — content restates untouched line ${startAnchor.line + 1} right below line ${startAnchor.line}. Pass \`end\` covering the full replaced range, or use op: "insert_after" instead.`,
				);
				continue;
			}
			if (startAnchor.line > 1 && newLines.length > 0) {
				const above = fileLines[startAnchor.line - 2]!;
				const replacedFirst = fileLines[startAnchor.line - 1]!;
				const newFirst = newLines[0]!;
				if (newFirst.trim().length >= 12 && newFirst === above && replacedFirst !== above) {
					errors.push(
						`${label}: content duplicates untouched line ${startAnchor.line - 1} (just above the range). Remove the duplicated boundary line or widen start.`,
					);
					continue;
				}
			}
			if (endLine < fileLines.length && newLines.length > 0) {
				const below = fileLines[endLine]!;
				const replacedLast = fileLines[endLine - 1]!;
				const newLast = newLines[newLines.length - 1]!;
				if (newLast.trim().length >= 12 && newLast === below && replacedLast !== below) {
					errors.push(
						`${label}: content duplicates untouched line ${endLine + 1} (just below the range). Remove the duplicated boundary line or widen end.`,
					);
					continue;
				}
			}

			const startSpan = spans[startAnchor.line - 1]!;
			const endSpan = spans[endLine - 1]!;
			const cleaned = contentText.endsWith("\n") ? contentText.slice(0, -1) : contentText;
			planned.push({
				opIndex: i,
				sortLine: startAnchor.line,
				startLine: startAnchor.line,
				endLine,
				isInsert: false,
				matchIndex: startSpan.start,
				matchLength: endSpan.end - startSpan.start,
				newText: cleaned,
			});
		} else if (kind === "delete") {
			const startSpan = spans[startAnchor.line - 1]!;
			const endSpan = spans[endLine - 1]!;
			if (endSpan.fullEnd > endSpan.end) {
				// Has trailing newline: remove the entire line(s) including trailing newline.
				planned.push({
					opIndex: i,
					sortLine: startAnchor.line,
					startLine: startAnchor.line,
					endLine,
					isInsert: false,
					matchIndex: startSpan.start,
					matchLength: endSpan.fullEnd - startSpan.start,
					newText: "",
				});
			} else if (startAnchor.line > 1) {
				// Last line without trailing newline: also remove preceding newline.
				planned.push({
					opIndex: i,
					sortLine: startAnchor.line,
					startLine: startAnchor.line,
					endLine,
					isInsert: false,
					matchIndex: startSpan.start - 1,
					matchLength: endSpan.end - (startSpan.start - 1),
					newText: "",
				});
			} else {
				planned.push({
					opIndex: i,
					sortLine: startAnchor.line,
					startLine: startAnchor.line,
					endLine,
					isInsert: false,
					matchIndex: startSpan.start,
					matchLength: endSpan.end - startSpan.start,
					newText: "",
				});
			}
		} else if (kind === "insert_after") {
			const targetSpan = spans[endLine - 1]!;
			const cleaned = contentText.endsWith("\n") ? contentText.slice(0, -1) : contentText;
			planned.push({
				opIndex: i,
				sortLine: endLine,
				startLine: endLine,
				endLine,
				isInsert: true,
				matchIndex: targetSpan.end,
				matchLength: 0,
				newText: `\n${cleaned}`,
			});
		} else if (kind === "insert_before") {
			const targetSpan = spans[startAnchor.line - 1]!;
			const cleaned = contentText.endsWith("\n") ? contentText.slice(0, -1) : contentText;
			planned.push({
				opIndex: i,
				sortLine: startAnchor.line,
				startLine: startAnchor.line,
				endLine: startAnchor.line,
				isInsert: true,
				matchIndex: targetSpan.start,
				matchLength: 0,
				newText: `${cleaned}\n`,
			});
		} else {
			errors.push(`${label}: unknown op "${String(kind)}".`);
		}
	}

	if (errors.length > 0) {
		throw new Error(errors.join("\n\n"));
	}

	// Reject overlapping non-insert ranges or duplicate exact insert points.
	const byOffset = [...planned].sort((a, b) => a.matchIndex - b.matchIndex || a.matchLength - b.matchLength);
	for (let i = 1; i < byOffset.length; i++) {
		const prev = byOffset[i - 1]!;
		const curr = byOffset[i]!;
		if (prev.isInsert && curr.isInsert && prev.matchIndex === curr.matchIndex) {
			errors.push(`lines[${prev.opIndex}] and lines[${curr.opIndex}] insert at the same position in ${path}. Combine them into one operation.`);
		} else if (!prev.isInsert && !curr.isInsert && prev.matchIndex + prev.matchLength > curr.matchIndex) {
			errors.push(`lines[${prev.opIndex}] and lines[${curr.opIndex}] overlap in ${path}. Merge them into one operation or target disjoint ranges.`);
		} else if (
			(!prev.isInsert && curr.isInsert && curr.matchIndex > prev.matchIndex && curr.matchIndex < prev.matchIndex + prev.matchLength) ||
			(prev.isInsert && !curr.isInsert && prev.matchIndex > curr.matchIndex && prev.matchIndex < curr.matchIndex + curr.matchLength)
		) {
			errors.push(`lines[${prev.opIndex}] and lines[${curr.opIndex}] overlap in ${path}.`);
		}
	}
	if (errors.length > 0) {
		throw new Error(errors.join("\n"));
	}

	// Apply descending by matchIndex; at the same matchIndex, apply non-zero-length
	// replace/delete before zero-length insert_before so the insert lands before the replacement.
	const desc = [...planned].sort(
		(a, b) => b.matchIndex - a.matchIndex || b.matchLength - a.matchLength || b.opIndex - a.opIndex,
	);
	let newContent = normalizedContent;
	for (const p of desc) {
		newContent = newContent.substring(0, p.matchIndex) + p.newText + newContent.substring(p.matchIndex + p.matchLength);
	}

	if (newContent === normalizedContent) {
		throw new Error(`No changes made to ${path}. The replacement produced identical content.`);
	}

	const replacements: HashlineReplacement[] = byOffset.map((p) => ({
		opIndex: p.opIndex,
		matchIndex: p.matchIndex,
		matchLength: p.matchLength,
		newText: p.newText,
	}));

	return {
		baseContent: normalizedContent,
		newContent,
		replacements,
		replacedCount: planned.length,
		strippedPrefixes,
	};
}
