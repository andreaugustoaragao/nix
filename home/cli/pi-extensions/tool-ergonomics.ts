/**
 * Pi extension: cherry-picked tool ergonomics inspired by huggingface/oppi,
 * implemented via Pi's native `tool_call` / `tool_result` / `before_agent_start`
 * hooks so skills, codemode (`structuredContent`), custom tools, streaming
 * output, and TUI renderers remain untouched.
 *
 * 1. `edit` results: append a capped unified diff (from `details.diff`) so the
 *    model sees the exact changed lines instead of a bare "Successfully replaced"
 *    message, avoiding redundant follow-up `read` calls.
 * 2. `read` image results: include the file path in the image header text
 *    (`Image <path> [image/png]`) so multiple images stay distinguishable.
 * 3. `bash` results: collapse `\r` progress-bar frames and keep 1/3 head + 2/3
 *    tail (instead of tail-only) when output exceeds `PI_BASH_MAX_OUTPUT_CHARS`,
 *    preserving first-error lines and pointing to the full output log.
 * 4. `bash` default timeout: apply `PI_BASH_DEFAULT_TIMEOUT` (default 300s,
 *    set to `0` to disable) when the model omits `timeout`.
 */

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	isBashToolResult,
	isEditToolResult,
	isReadToolResult,
	isWriteToolResult,
	isToolCallEventType,
	type ExtensionAPI,
	type ToolResultEvent,
	type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_BASH_TIMEOUT_S = 300;
const DEFAULT_BASH_MAX_OUTPUT_CHARS = 16_000;
const DEFAULT_EDIT_DIFF_MAX_CHARS = 1_200;
const MAX_IN_MEMORY_LOG_BYTES = 2 * 1024 * 1024;
const LARGE_LOG_SLICE_BYTES = 64 * 1024;

const BASH_STATUS_PATTERN =
	/(?:^|\n\n)(Command (?:exited with code \d+|timed out after [\s\S]+|aborted|terminated without an exit code))$/;

// Reuse an existing pi-rs recovery log path instead of writing a duplicate
// /tmp/pi-bash-*.log copy when pi-rs already archived the full command output.
const PI_RS_RECOVERY_PATH_PATTERN = /(?:^|\n)(?:\[full output: |  \.\.\. \[\d+ bytes elided — full output: )([^\]]+)\]/;

export function extractPiRsRecoveryPath(text: string): string | undefined {
	const match = text.match(PI_RS_RECOVERY_PATH_PATTERN);
	return match?.[1]?.trim() || undefined;
}

export interface ToolErgonomicsConfig {
	defaultBashTimeoutS: number;
	maxBashOutputChars: number;
	editDiffMaxChars: number;
	outputDir: string;
	autoFormatNix: boolean;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function resolveConfig(env: NodeJS.ProcessEnv = process.env): ToolErgonomicsConfig {
	return {
		defaultBashTimeoutS: parseNonNegativeInt(env.PI_BASH_DEFAULT_TIMEOUT, DEFAULT_BASH_TIMEOUT_S),
		maxBashOutputChars: parsePositiveInt(env.PI_BASH_MAX_OUTPUT_CHARS, DEFAULT_BASH_MAX_OUTPUT_CHARS),
		editDiffMaxChars: parseNonNegativeInt(env.PI_EDIT_DIFF_MAX_CHARS, DEFAULT_EDIT_DIFF_MAX_CHARS),
		outputDir: env.PI_BASH_OUTPUT_DIR || tmpdir(),
		autoFormatNix: env.PI_AUTO_NIXFMT !== "0",
	};
}

export function maybeAutoFormatNix(filePath: string, cwd: string | undefined, enabled: boolean): boolean {
	if (!enabled || !filePath.endsWith(".nix")) return false;
	const resolvedPath = resolve(cwd ?? process.cwd(), filePath);
	try {
		const before = readFileSync(resolvedPath);
		execFileSync("nixfmt", [resolvedPath], {
			stdio: ["ignore", "ignore", "ignore"],
			timeout: 10_000,
		});
		const after = readFileSync(resolvedPath);
		return !before.equals(after);
	} catch {
		return false;
	}
}

/**
 * Keep what a terminal would display: the text after the last carriage return
 * on each line, collapsing progress-bar frames (`10%\r50%\r100%` -> `100%`).
 */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			if (!line.includes("\r")) return line;
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) {
				if (parts[i] !== "") return parts[i]!;
			}
			return "";
		})
		.join("\n");
}

function countLines(text: string): number {
	if (text === "") return 0;
	return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function formatRecoveryHint(fullPath: string, totalLines?: number): string {
	const prefix =
		totalLines !== undefined ? ` Full output (${totalLines} lines): ${fullPath}.` : ` Full output: ${fullPath}.`;
	if (fullPath.endsWith(".gz")) {
		return `${prefix} Search with pi-rs read ${fullPath} --grep PATTERN -C 2 or --from LINE --lines N.`;
	}
	return `${prefix} Search with rg -n PATTERN ${fullPath} or read with offset/limit.`;
}

/**
 * Truncate `text` to approximately `limit` chars, preserving 1/3 head and 2/3
 * tail aligned on line boundaries, with an omission marker in the middle.
 */
export function truncateMiddle(
	text: string,
	limit: number,
	fullPath?: string,
): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };

	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;

	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) {
		headEnd = headBudget;
	} else {
		headEnd += 1;
	}

	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) {
		tailStart = text.length - tailBudget;
	} else {
		tailStart += 1;
	}

	if (tailStart <= headEnd) {
		return { text, truncated: false };
	}

	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const totalLines = countLines(text);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const tailLines = countLines(tail);
	const lastOmitted = Math.max(
		firstOmitted,
		totalLines - tailLines + (tail.startsWith("\n") || text[tailStart - 1] === "\n" ? 0 : 1),
	);
	const omittedChars = tailStart - headEnd;
	const where = fullPath ? formatRecoveryHint(fullPath, totalLines) : "";
	const leadingNl = head.endsWith("\n") || head === "" ? "" : "\n";
	const marker = `${leadingNl}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${lastOmitted} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

/**
 * Build a head+tail excerpt directly from Pi's saved full-output file.
 * Reads full files up to 2 MiB (so collapsing `\r` can recover progress-bar
 * output completely) and slices head/tail chunks for larger logs in O(1) RAM.
 */
export function truncateMiddleFromFile(
	filePath: string,
	limit: number,
): { text: string; truncated: boolean } | undefined {
	let size: number;
	try {
		size = statSync(filePath).size;
	} catch {
		return undefined;
	}

	if (size <= MAX_IN_MEMORY_LOG_BYTES) {
		try {
			const raw = readFileSync(filePath, "utf8");
			const collapsed = collapseCarriageReturns(raw);
			return truncateMiddle(collapsed, limit, filePath);
		} catch {
			return undefined;
		}
	}

	let fd: number | undefined;
	try {
		fd = openSync(filePath, "r");
		const headBuf = Buffer.alloc(Math.min(LARGE_LOG_SLICE_BYTES, size));
		const headRead = readSync(fd, headBuf, 0, headBuf.length, 0);
		const tailLen = Math.min(LARGE_LOG_SLICE_BYTES, size);
		const tailBuf = Buffer.alloc(tailLen);
		const tailRead = readSync(fd, tailBuf, 0, tailLen, Math.max(0, size - tailLen));

		const headText = collapseCarriageReturns(headBuf.subarray(0, headRead).toString("utf8"));
		const tailText = collapseCarriageReturns(tailBuf.subarray(0, tailRead).toString("utf8"));

		const headBudget = Math.floor(limit / 3);
		const tailBudget = limit - headBudget;

		let headSlice = headText.slice(0, headBudget);
		const lastNl = headSlice.lastIndexOf("\n");
		if (lastNl >= headBudget / 2) headSlice = headSlice.slice(0, lastNl + 1);

		let tailSlice = tailText.slice(Math.max(0, tailText.length - tailBudget));
		const firstNl = tailSlice.indexOf("\n");
		if (firstNl !== -1 && firstNl <= tailBudget / 2) tailSlice = tailSlice.slice(firstNl + 1);

		const leadingNl = headSlice.endsWith("\n") || headSlice === "" ? "" : "\n";
		const marker = `${leadingNl}[... middle omitted from large output (${size} bytes).${formatRecoveryHint(filePath)} ...]\n`;
		return { text: headSlice + marker + tailSlice, truncated: true };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}

/**
 * Separate Pi's trailing bash status note (`\n\nCommand exited with code N`,
 * timeout, or abort) from the command output body so truncation never clips it.
 */
export function splitBashStatusSuffix(text: string): { body: string; suffix: string } {
	const match = BASH_STATUS_PATTERN.exec(text);
	if (!match) return { body: text, suffix: "" };
	const body = text.slice(0, match.index);
	const suffix = text.slice(match.index);
	return { body, suffix };
}

/**
 * Cap an edit diff to `maxChars`, cutting cleanly at a newline boundary.
 */
export function formatEditDiffSnippet(diff: string, maxChars = DEFAULT_EDIT_DIFF_MAX_CHARS): string {
	if (diff.length <= maxChars) return diff;
	let cut = diff.lastIndexOf("\n", maxChars);
	if (cut < maxChars / 2) cut = maxChars;
	return `${diff.slice(0, cut)}\n[... diff truncated; use read to inspect the rest]`;
}

function saveFullOutput(content: string, outputDir: string): string | undefined {
	const path = join(outputDir, `pi-bash-${randomBytes(8).toString("hex")}.log`);
	try {
		writeFileSync(path, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
		return path;
	} catch {
		return undefined;
	}
}

function withPreservedStructuredContent(
	event: ToolResultEvent,
	patch: ToolResultEventResult,
): ToolResultEventResult {
	// Pi drops `structuredContent` whenever a `tool_result` handler replaces
	// `content` without echoing `structuredContent`. Preserve it so structured
	// consumers stay intact.
	if (event.structuredContent !== undefined && patch.structuredContent === undefined) {
		return { ...patch, structuredContent: event.structuredContent };
	}
	return patch;
}

export function formatEditMismatchContext(
	filePath: string,
	content: string,
	oldText: string,
	errorText = "",
): string | undefined {
	const oldLines = oldText.split("\n");
	const lines = content.split("\n");
	const occurrencesMatch = /Found (\d+) occurrences/.exec(errorText);

	// On non-unique matches, list up to 5 exact (or fuzzy-normalized fallback) line numbers so the model can disambiguate in one retry.
	if (occurrencesMatch) {
		const normalizeLoose = (s: string) =>
			s
				.normalize("NFKC")
				.trimEnd()
				.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
				.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
				.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
				.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
		const normalizedOld = oldText.trimEnd();
		const looseOld = oldLines.map(normalizeLoose).join("\n");
		const exactHits: number[] = [];
		const looseHits: number[] = [];
		const startNeedle = oldLines[0] ?? "";
		const looseStart = normalizeLoose(startNeedle);
		if (startNeedle) {
			for (let i = 0; i + oldLines.length <= lines.length; i++) {
				if (lines[i] === startNeedle) {
					const slice = lines.slice(i, i + oldLines.length).join("\n");
					if (slice === oldText || slice.trimEnd() === normalizedOld) {
						exactHits.push(i + 1);
						continue;
					}
				}
				if (normalizeLoose(lines[i]!) === looseStart) {
					const looseSlice = lines
						.slice(i, i + oldLines.length)
						.map(normalizeLoose)
						.join("\n");
					if (looseSlice === looseOld) {
						looseHits.push(i + 1);
					}
				}
			}
		}
		const hits = exactHits.length > 0 ? exactHits : looseHits;
		if (hits.length > 0) {
			const listed = hits
				.slice(0, 5)
				.map((n) => `line ${n}`)
				.join(", ");
			const more = hits.length > 5 ? ` (and ${hits.length - 5} more)` : "";
			const excerpts = hits.slice(0, 2).map((lineNo) => {
				const start = Math.max(0, lineNo - 3);
				const end = Math.min(lines.length, lineNo + Math.min(oldLines.length, 6) + 2);
				return lines
					.slice(start, end)
					.map((l, off) => `${String(start + off + 1).padStart(4)}| ${l}`)
					.join("\n");
			});
			return `Matches at ${listed}${more} in ${filePath}:\n${excerpts.join("\n---\n")}`;
		}
	}

	// Best-window multi-line voting alignment (resilient to long blocks and inserted/deleted lines).
	const trimmedFile = lines.map((l) => l.trim());
	const freq = new Map<string, number[]>();
	for (let i = 0; i < trimmedFile.length; i++) {
		const key = trimmedFile[i]!;
		if (key.length === 0) continue;
		const arr = freq.get(key);
		if (arr) arr.push(i);
		else freq.set(key, [i]);
	}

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
	let bestStarts: number[];
	if (!matchedAny) {
		const tokenRe = /[A-Za-z0-9_./-]{3,}/g;
		const queryTokens = new Map<string, number[]>();
		for (let oi = 0; oi < oldLines.length; oi++) {
			const seenOld = new Set(oldLines[oi]!.match(tokenRe) ?? []);
			for (const tok of seenOld) {
				const arr = queryTokens.get(tok);
				if (arr) arr.push(oi);
				else queryTokens.set(tok, [oi]);
			}
		}
		if (queryTokens.size === 0) return undefined;

		const tokenHits = new Map<string, number[]>();
		for (let fi = 0; fi < lines.length; fi++) {
			const toks = lines[fi]!.match(tokenRe);
			if (!toks) continue;
			const seen = new Set<string>();
			for (const tok of toks) {
				if (!queryTokens.has(tok) || seen.has(tok)) continue;
				seen.add(tok);
				const arr = tokenHits.get(tok);
				if (arr) arr.push(fi);
				else tokenHits.set(tok, [fi]);
			}
		}

		const stats = new Map<number, { score: number; distinct: Set<string>; maxLen: number }>();
		for (const [tok, fileIndices] of tokenHits) {
			if (fileIndices.length === 0 || fileIndices.length > 25) continue;
			const weight = 1 / Math.sqrt(fileIndices.length) + Math.min(tok.length, 32) / 32;
			for (const fi of fileIndices) {
				for (const oi of queryTokens.get(tok)!) {
					const start = fi - oi;
					let entry = stats.get(start);
					if (!entry) {
						entry = { score: 0, distinct: new Set(), maxLen: 0 };
						stats.set(start, entry);
					}
					if (!entry.distinct.has(tok)) {
						entry.distinct.add(tok);
						entry.score += weight;
						if (tok.length > entry.maxLen) entry.maxLen = tok.length;
					}
				}
			}
		}
		bestStarts = [...stats.entries()]
			.filter(([, s]) => s.distinct.size >= 2 || s.maxLen >= 8)
			.sort((a, b) => b[1].score - a[1].score)
			.slice(0, 2)
			.map(([start]) => start);
		if (bestStarts.length === 0) return undefined;
	} else if (votes.size === 0) {
		const firstNonBlank = oldLines.find((l) => l.trim().length > 0)?.trim();
		const hits = firstNonBlank ? (freq.get(firstNonBlank) ?? []) : [];
		if (hits.length === 0) return undefined;
		bestStarts = hits.slice(0, 1);
	} else {
		bestStarts = [...votes.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 2)
			.map(([start]) => start);
	}

	const excerpts = bestStarts.map((rawStart) => {
		const alignBase = Math.max(0, Math.min(lines.length - 1, rawStart));
		let divOldIdx = -1;
		let divFileIdx = -1;
		for (let oi = 0; oi < oldLines.length; oi++) {
			const fi = alignBase + oi;
			if (fi < 0 || fi >= lines.length || lines[fi] !== oldLines[oi]) {
				divOldIdx = oi;
				divFileIdx = fi;
				break;
			}
		}
		const centerIdx = divFileIdx >= 0 && divFileIdx < lines.length ? divFileIdx : alignBase;
		const start = Math.max(0, Math.min(alignBase - 2, centerIdx - 12));
		const end = Math.min(lines.length, Math.max(start + 25, centerIdx + 13));
		const slice = lines
			.slice(start, end)
			.map((l, off) => `${String(start + off + 1).padStart(4)}| ${l}`)
			.join("\n");
		if (divOldIdx !== -1 && divFileIdx >= 0 && divFileIdx < lines.length) {
			const diffLine = `First mismatch at line ${divFileIdx + 1}:\n- expected: ${oldLines[divOldIdx]}\n+ actual:   ${lines[divFileIdx]}`;
			return `${diffLine}\n${slice}`;
		}
		return slice;
	});
	return `Nearby context in ${filePath}:\n${excerpts.join("\n---\n")}`;
}

export function handleToolResult(
	event: ToolResultEvent,
	config: ToolErgonomicsConfig,
	cwd?: string,
): ToolResultEventResult | undefined {
	// Leave nested tool calls (e.g. codemode scripts) untouched; they read
	// structuredContent directly and do their own filtering.
	if (event.parentToolCallId) return undefined;

	if (isEditToolResult(event)) {
		if (event.isError) {
			const first = event.content[0];
			const filePath = typeof event.input.path === "string" ? event.input.path : "";
			if (!first || first.type !== "text" || !filePath) return undefined;
			// Skip if smart-edit already embedded mismatch, duplicate-match, or refreshed hashline context.
			if (
				first.text.includes("Nearby context in ") ||
				first.text.includes("Matches at ") ||
				first.text.includes("Updated lines in ")
			) {
				return undefined;
			}
			const edits = Array.isArray(event.input.edits) ? (event.input.edits as Array<{ oldText?: unknown }>) : [];
			const idxMatch = /edits\[(\d+)\]/.exec(first.text);
			const editIdx = idxMatch ? Number(idxMatch[1]) : 0;
			const rawNeedle = edits[editIdx]?.oldText ?? edits[0]?.oldText ?? (event.input as { oldText?: unknown }).oldText;
			const needle = typeof rawNeedle === "string" ? rawNeedle : "";
			if (!needle) return undefined;
			try {
				const resolvedPath = resolve(cwd ?? process.cwd(), filePath);
				const ctx = formatEditMismatchContext(filePath, readFileSync(resolvedPath, "utf8"), needle, first.text);
				if (ctx) {
					return withPreservedStructuredContent(event, {
						content: [
							{ ...first, text: `${first.text}\n${ctx}` },
							...event.content.slice(1),
						],
					});
				}
			} catch {
				// Ignore unreadable files; return original error.
			}
			return undefined;
		}
		const filePath = typeof event.input.path === "string" ? event.input.path : "";
		const formatted = filePath ? maybeAutoFormatNix(filePath, cwd, config.autoFormatNix) : false;
		const fmtNote = formatted ? "\n[auto-formatted with nixfmt]" : "";
		const first = event.content[0];
		if (!first || first.type !== "text") return undefined;
		if (config.editDiffMaxChars <= 0 || first.text.includes("Changed lines (- old, + new):")) {
			if (!formatted) return undefined;
			return withPreservedStructuredContent(event, {
				content: [{ ...first, text: `${first.text}${fmtNote}` }, ...event.content.slice(1)],
			});
		}
		const diff = event.details?.diff;
		if (typeof diff !== "string" || diff.trim() === "") {
			if (!formatted) return undefined;
			return withPreservedStructuredContent(event, {
				content: [{ ...first, text: `${first.text}${fmtNote}` }, ...event.content.slice(1)],
			});
		}

		const snippet = formatEditDiffSnippet(diff, config.editDiffMaxChars);
		const updated = [
			{ ...first, text: `${first.text}${fmtNote}\nChanged lines (- old, + new):\n${snippet}` },
			...event.content.slice(1),
		];
		return withPreservedStructuredContent(event, { content: updated });
	}

	if (isWriteToolResult(event)) {
		if (event.isError) return undefined;
		const filePath = typeof event.input.path === "string" ? event.input.path : "";
		if (!filePath || !maybeAutoFormatNix(filePath, cwd, config.autoFormatNix)) return undefined;
		const first = event.content[0];
		if (!first || first.type !== "text") return undefined;
		return withPreservedStructuredContent(event, {
			content: [{ ...first, text: `${first.text}\n[auto-formatted with nixfmt]` }, ...event.content.slice(1)],
		});
	}

	if (isReadToolResult(event)) {
		if (event.isError) return undefined;
		const filePath = typeof event.input.path === "string" ? event.input.path : "";
		if (!filePath) return undefined;
		let changed = false;
		const updated = event.content.map((block) => {
			if (block.type === "text" && block.text.startsWith("Read image file [")) {
				changed = true;
				return {
					...block,
					text: block.text.replace(/^Read image file \[/, `Image ${filePath} [`),
				};
			}
			return block;
		});
		if (!changed) return undefined;
		return withPreservedStructuredContent(event, { content: updated });
	}

	if (isBashToolResult(event)) {
		const first = event.content[0];
		if (!first || first.type !== "text") return undefined;
		const originalText = first.text;
		const { body, suffix } = splitBashStatusSuffix(originalText);

		let nextBody: string;
		let nextDetails = event.details;

		if (event.details?.truncation?.truncated && typeof event.details.fullOutputPath === "string") {
			const rebuilt = truncateMiddleFromFile(event.details.fullOutputPath, config.maxBashOutputChars);
			if (!rebuilt) return undefined;
			nextBody = rebuilt.text;
		} else {
			const collapsed = collapseCarriageReturns(body);
			if (collapsed.length > config.maxBashOutputChars) {
				const existingPath =
					typeof event.details?.fullOutputPath === "string"
						? event.details.fullOutputPath
						: extractPiRsRecoveryPath(collapsed);
				const fullPath = existingPath ?? saveFullOutput(collapsed, config.outputDir);
				nextBody = truncateMiddle(collapsed, config.maxBashOutputChars, fullPath).text;
				if (fullPath && fullPath !== event.details?.fullOutputPath) {
					nextDetails = { ...(event.details ?? {}), fullOutputPath: fullPath };
				}
			} else {
				nextBody = collapsed;
			}
		}

		const nextText = suffix ? (nextBody ? `${nextBody}${suffix}` : suffix.replace(/^\n\n/, "")) : nextBody;
		if (nextText === originalText) return undefined;

		const updated = [{ ...first, text: nextText }, ...event.content.slice(1)];
		return withPreservedStructuredContent(event, {
			content: updated,
			...(nextDetails !== event.details ? { details: nextDetails } : {}),
		});
	}

	return undefined;
}

const DEFAULT_BASH_RG_RULE = "- Use bash for file operations like ls, rg, find";
const CODE_SEARCH_REPLACEMENT_RULE =
	"- Use bash for shell commands and ls/find; use code_search instead of bash rg/grep for repository text searches";
const CODEMODE_GUIDELINE =
	"In codemode scripts, filter/slice results before returning (avoid returning raw tools.read/tools.bash arrays); never batch tools.edit in Promise.all; do not run parallel nix commands in Promise.all; `tools.read` appends a truncation footer on large files (use `jq` via tools.bash for JSON parsing instead of `JSON.parse(await tools.read(...))`); `process` and `setTimeout` are unavailable in the sandbox (use Tyler's `wait_for` instead); MCP tool calls resolve with `{ isError: true }` on failure instead of rejecting, so always assert `!res.isError` inside loops/scripts.";

function splitLeadingIndent(line: string): { indent: string; rest: string } {
	const m = /^([ \t]*)(.*)$/.exec(line);
	return { indent: m?.[1] ?? "", rest: m?.[2] ?? line };
}

/**
 * If `oldText` does not match `fileContent` verbatim, look for a UNIQUE
 * contiguous line window where every non-blank line matches after trimming
 * leading whitespace and shares a single uniform indentation delta.
 * Returns the exact file slice and uniformly re-indented `newText`, or `null`
 * when already exact, unmatched, ambiguous (>1 match), or mixed-indent.
 */
export function realignEditIndentation(
	fileContent: string,
	oldText: string,
	newText: string,
): { oldText: string; newText: string } | null {
	if (!oldText || fileContent.includes(oldText)) return null;
	const hasCRLF = fileContent.includes("\r\n");
	const normFile = hasCRLF ? fileContent.replace(/\r\n/g, "\n") : fileContent;
	const normOld = oldText.replace(/\r\n/g, "\n");
	const normNew = newText.replace(/\r\n/g, "\n");
	if (normFile.includes(normOld)) return null;

	const fileLines = normFile.split("\n");
	const oldLines = normOld.split("\n");
	if (oldLines.length === 0 || oldLines.length > fileLines.length) return null;

	const oldParts = oldLines.map(splitLeadingIndent);
	const firstNonBlankIdx = oldParts.findIndex((p) => p.rest.length > 0);
	if (firstNonBlankIdx === -1) return null;

	const matches: Array<{ startLine: number; baseOldIndent: string; baseFileIndent: string }> = [];
	const maxStart = fileLines.length - oldLines.length;
	for (let s = 0; s <= maxStart; s++) {
		let ok = true;
		let deltaKind: "none" | "add" | "strip" = "none";
		let deltaPrefix = "";
		for (let i = 0; i < oldLines.length; i++) {
			const op = oldParts[i]!;
			const fp = splitLeadingIndent(fileLines[s + i]!);
			if (op.rest !== fp.rest) {
				ok = false;
				break;
			}
			if (op.rest.length === 0) continue;
			if (fp.indent === op.indent) {
				if (deltaKind === "none") {
					deltaKind = "add";
					deltaPrefix = "";
				} else if (deltaPrefix !== "") {
					ok = false;
					break;
				}
			} else if (fp.indent.startsWith(op.indent)) {
				const add = fp.indent.slice(op.indent.length);
				if (deltaKind === "none") {
					deltaKind = "add";
					deltaPrefix = add;
				} else if (deltaKind !== "add" || deltaPrefix !== add) {
					ok = false;
					break;
				}
			} else if (op.indent.startsWith(fp.indent)) {
				const strip = op.indent.slice(fp.indent.length);
				if (deltaKind === "none") {
					deltaKind = "strip";
					deltaPrefix = strip;
				} else if (deltaKind !== "strip" || deltaPrefix !== strip) {
					ok = false;
					break;
				}
			} else {
				ok = false;
				break;
			}
		}
		if (ok) {
			matches.push({
				startLine: s,
				baseOldIndent: oldParts[firstNonBlankIdx]!.indent,
				baseFileIndent: splitLeadingIndent(fileLines[s + firstNonBlankIdx]!).indent,
			});
			if (matches.length > 1) return null; // ambiguous
		}
	}
	if (matches.length !== 1) return null;
	const hit = matches[0]!;
	const matchedSlice = fileLines.slice(hit.startLine, hit.startLine + oldLines.length).join("\n");

	let reindentedNew: string;
	if (hit.baseFileIndent.startsWith(hit.baseOldIndent)) {
		const add = hit.baseFileIndent.slice(hit.baseOldIndent.length);
		reindentedNew = normNew
			.split("\n")
			.map((line) => (line.trim().length === 0 ? line : `${add}${line}`))
			.join("\n");
	} else if (hit.baseOldIndent.startsWith(hit.baseFileIndent)) {
		const strip = hit.baseOldIndent.slice(hit.baseFileIndent.length);
		const newLines = normNew.split("\n");
		// Only strip when every non-blank newText line shares the exact stripped prefix.
		for (const line of newLines) {
			if (line.trim().length > 0 && !line.startsWith(strip)) return null;
		}
		reindentedNew = newLines
			.map((line) => (line.trim().length === 0 ? line : line.slice(strip.length)))
			.join("\n");
	} else {
		return null;
	}

	const eol = hasCRLF ? "\r\n" : "\n";
	return {
		oldText: hasCRLF ? matchedSlice.replace(/\n/g, eol) : matchedSlice,
		newText: hasCRLF ? reindentedNew.replace(/\n/g, eol) : reindentedNew,
	};
}

function unquoteShellToken(tok: string): string {
	const trimmed = tok.trim();
	if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function resolveGitRepoDir(command: string, cwd: string): string {
	const cFlag = /\bgit\s+-C\s+("[^"]+"|'[^']+'|\S+)/.exec(command);
	if (cFlag?.[1]) return resolve(cwd, unquoteShellToken(cFlag[1]));
	const cdMatch = /(?:^|&&|\|\||;|\n)\s*cd\s+("[^"]+"|'[^']+'|\S+)/.exec(command);
	if (cdMatch?.[1]) return resolve(cwd, unquoteShellToken(cdMatch[1]));
	return cwd;
}

function runGitQuiet(repoDir: string, args: string[], timeoutMs = 5_000): string | null {
	try {
		return execFileSync("git", ["-C", repoDir, ...args], {
			encoding: "utf8",
			timeout: timeoutMs,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return null;
	}
}

/**
 * Deterministic pre-flight checks for common multi-session Git hazards:
 * 1. `git add ... && git commit ...` without `--only`/`-o`/`--amend` when
 *    pre-existing staged files are already in the index (prevents sweeping
 *    another session's staged work).
 * 2. `git push` (non-force, non-delete, non-dry-run) when the remote branch
 *    is ahead of local HEAD (fast-fails before running slow pre-push hooks).
 */
export function checkGitBashGuardrails(
	command: string,
	cwd: string,
): { block: true; reason: string } | undefined {
	const hasGitAdd = /(?:^|&&|\|\||;|\n)\s*git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+add\b/.test(command);
	const commitMatch = /(?:^|&&|\|\||;|\n)\s*git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+commit\b([^\n;&|]*)/.exec(command);
	if (hasGitAdd && commitMatch) {
		const commitArgs = commitMatch[1] ?? "";
		const hasOnly = /(?:^|\s)(?:--only|-o|--amend)(?:\s|$)/.test(commitArgs);
		if (!hasOnly) {
			const repoDir = resolveGitRepoDir(command, cwd);
			const staged = runGitQuiet(repoDir, ["diff", "--cached", "--name-only"]);
			if (staged) {
				const files = staged.split("\n").filter(Boolean);
				const preview = files.slice(0, 5).join(", ") + (files.length > 5 ? ` (+${files.length - 5} more)` : "");
				return {
					block: true,
					reason: `Blocked \`git add && git commit\` because ${files.length} file(s) are already staged in ${repoDir}: ${preview}. Use \`git commit --only <files> -m "..."\` to avoid sweeping concurrent edits.`,
				};
			}
		}
	}

	const pushMatch = /(?:^|&&|\|\||;|\n)\s*git(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+push\b([^\n;&|]*)/.exec(command);
	if (pushMatch) {
		const rawArgs = (pushMatch[1] ?? "").trim();
		if (/(?:^|\s)(?:-f|--force|--force-with-lease|--delete|-d|--dry-run|-n|--tags|--all)(?:\s|$)/.test(rawArgs)) {
			return undefined;
		}
		const repoDir = resolveGitRepoDir(command, cwd);
		// Skip when the same command already ran git merge/rebase/pull (it may advance HEAD right before push).
		if (/\bgit(?:\s+-C\s+(?:"[^"]+"|'[^']+'|\S+))?\s+(?:merge|rebase|pull)\b/.test(command)) {
			return undefined;
		}
		const tokens = rawArgs.split(/\s+/).filter((t) => t && !t.startsWith("-"));
		const remote = tokens[0] || "origin";
		let branch: string | undefined = tokens[1];
		if (!branch) {
			branch = runGitQuiet(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? undefined;
		} else if (branch.includes(":")) {
			branch = branch.split(":")[1] ?? "";
		}
		if (!branch || branch === "HEAD") return undefined;

		const lsRemote = runGitQuiet(repoDir, ["ls-remote", "--heads", remote, `refs/heads/${branch}`], 5_000);
		if (!lsRemote) return undefined; // fail-open when offline, auth-gated, or branch does not exist remotely
		const remoteSha = lsRemote.split(/\s+/)[0]?.trim();
		if (!remoteSha || !/^[0-9a-f]{40}$/i.test(remoteSha)) return undefined;
		const isAncestor = runGitQuiet(repoDir, ["merge-base", "--is-ancestor", remoteSha, "HEAD"]);
		if (isAncestor === null) {
			return {
				block: true,
				reason: `Blocked \`git push ${remote} ${branch}\`: remote (${remoteSha.slice(0, 8)}) is ahead of local HEAD. Run \`git fetch ${remote} && git merge/rebase ${remote}/${branch}\` first.`,
			};
		}
	}

	return undefined;
}

export function classifySerializedLock(cmd: string): "nix" | "git" | undefined {
	if (/(?:^|&&|\|\||;|\||\n)\s*(?:pi-rs\s+)?nix\s+(?:build|run|eval|flake|develop)\b/.test(cmd)) {
		return "nix";
	}
	if (/(?:^|&&|\|\||;|\||\n)\s*(?:pi-rs\s+)?git\s+(?:-C\s+\S+\s+)?(?:add|commit|rebase|merge|checkout|switch|reset|stash|cherry-pick|apply|am|worktree|rm|mv)\b/.test(cmd)) {
		return "git";
	}
	return undefined;
}

export default function toolErgonomics(pi: ExtensionAPI) {
	const config = resolveConfig();

	pi.on("before_agent_start", (event) => {
		const guidelines = event.systemPromptOptions.promptGuidelines;
		if (config.defaultBashTimeoutS > 0) {
			const marker = "bash commands default to a";
			if (!guidelines.some((g) => g.includes(marker))) {
				guidelines.push(
					`Uncapped bash commands default to a ${config.defaultBashTimeoutS}s timeout; pass an explicit timeout (seconds) for longer builds or tests.`,
				);
			}
		}
		const selected = event.systemPromptOptions.selectedTools;
		if ((!selected || selected.includes("codemode")) && !guidelines.some((g) => g.includes("In codemode scripts"))) {
			guidelines.push(CODEMODE_GUIDELINE);
		}
		// Replace Pi's built-in "Use bash for file operations like ls, rg, find"
		// bullet when code_search is active so <rules> does not steer models away
		// from code_search.
		if (
			selected?.includes("code_search") &&
			!selected.includes("grep") &&
			event.systemPromptOptions.sections &&
			!event.systemPromptOptions.sections.rules &&
			typeof event.systemPrompt === "string"
		) {
			const match = /<rules>\n([\s\S]*?)\n<\/rules>/.exec(event.systemPrompt);
			if (match?.[1]?.includes(DEFAULT_BASH_RG_RULE)) {
				event.systemPromptOptions.sections.rules = match[1].replace(
					DEFAULT_BASH_RG_RULE,
					CODE_SEARCH_REPLACEMENT_RULE,
				);
			}
		}
	});

	const activeLocks = new Map<string, string>();
	const heldLocks = new Map<string, string>();

	const releaseToolLock = (toolCallId?: string) => {
		if (!toolCallId) return;
		const key = heldLocks.get(toolCallId);
		if (!key) return;
		heldLocks.delete(toolCallId);
		if (activeLocks.get(key) === toolCallId) activeLocks.delete(key);
	};

	const clearAllToolLocks = () => {
		heldLocks.clear();
		activeLocks.clear();
	};

	const claimToolLock = (toolCallId: string | undefined, key: string): { block: true; reason: string } | undefined => {
		if (!toolCallId) return undefined;
		const holder = activeLocks.get(key);
		if (holder && holder !== toolCallId) {
			const label = key === "nix" ? "nix" : "git index";
			return {
				block: true,
				reason: `Blocked concurrent ${label} bash command (already claimed by tool call ${holder}); run ${label} commands sequentially in separate turns (do not emit them in the same parallel batch).`,
			};
		}
		activeLocks.set(key, toolCallId);
		heldLocks.set(toolCallId, key);
		return undefined;
	};

	pi.on("tool_call", (event, ctx) => {
		const cwd = ctx?.cwd ?? process.cwd();
		if (!isToolCallEventType("bash", event)) return;
		if (config.defaultBashTimeoutS > 0 && event.input.timeout === undefined) {
			event.input.timeout = config.defaultBashTimeoutS;
		}
		const cmd = event.input.command ?? "";
		if (/(?:^|&&|\|\||;|\||\n)\s*(?:env\s+)?sudo\b/.test(cmd)) {
			return {
				block: true,
				reason: "Blocked raw `sudo` in bash; use the `elevate` tool for privileged commands.",
			};
		}
		const gitGuard = checkGitBashGuardrails(cmd, cwd);
		if (gitGuard) return gitGuard;
		const nixBuildInCmdPos = /(?:^|&&|\|\||;|\||\n)\s*(?:pi-rs\s+)?nix\s+build\b/.test(cmd);
		const m = /(?:^|[\s'"])\.?#(?:checks|packages|devShells|apps|legacyPackages)\.(x86_64-linux|aarch64-linux|aarch64-darwin|x86_64-darwin)\b/.exec(cmd);
		if (nixBuildInCmdPos && m && !/--remote\b/.test(cmd) && !/--dry-run\b/.test(cmd)) {
			const hostSys = process.arch === "arm64" ? `aarch64-${process.platform === "darwin" ? "darwin" : "linux"}` : `x86_64-${process.platform === "darwin" ? "darwin" : "linux"}`;
			if (m[1] !== hostSys) {
				return {
					block: true,
					reason: `Blocked cross-system local nix build (.#${m[1]} on ${hostSys}); use \`nix run .#check -- fast\` or \`.#checks.${hostSys}.fast\`.`,
				};
			}
		}
		if (
			/(?:^|&&|\|\||;|\||\n)\s*node\b[^\n]*\s--test\b/.test(cmd) &&
			/(?:home\/cli\/pi-extensions\/|pi-extensions-lifecycle\.test\.ts)/.test(cmd) &&
			!/\bPI_EXTENSION_NODE_MODULES=/.test(cmd)
		) {
			const fileMatch = /(?:home\/cli\/pi-extensions\/[^\s'"]+\.test\.ts|pi-extensions-lifecycle\.test\.ts)/.exec(cmd);
			const hint = fileMatch ? fileMatch[0] : "<file.test.ts>";
			return {
				block: true,
				reason: `Blocked raw \`node --test\` without PI_EXTENSION_NODE_MODULES; use \`nix run .#check -- pi-ext ${hint}\`.`,
			};
		}
		const lockKind = classifySerializedLock(cmd);
		if (lockKind) {
			const lockKey = lockKind === "nix" ? "nix" : `git:${cwd}`;
			return claimToolLock(event.toolCallId, lockKey);
		}
	});

	pi.on("tool_execution_end", (event) => {
		releaseToolLock(event?.toolCallId);
	});

	pi.on("agent_end", () => {
		clearAllToolLocks();
	});

	pi.on("session_shutdown", () => {
		clearAllToolLocks();
	});

	pi.on("tool_result", (event, ctx) => {
		releaseToolLock(event?.toolCallId);
		return handleToolResult(event, config, ctx?.cwd);
	});
}
