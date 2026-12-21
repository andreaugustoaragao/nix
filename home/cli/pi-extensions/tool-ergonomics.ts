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

import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isBashToolResult,
	isEditToolResult,
	isReadToolResult,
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
	};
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

	// On non-unique matches, list up to 5 exact line numbers so the model can disambiguate in one retry.
	if (occurrencesMatch) {
		const normalizedOld = oldText.trimEnd();
		const exactHits: number[] = [];
		const startNeedle = oldLines[0] ?? "";
		if (startNeedle) {
			for (let i = 0; i + oldLines.length <= lines.length; i++) {
				if (lines[i] !== startNeedle) continue;
				const slice = lines.slice(i, i + oldLines.length).join("\n");
				if (slice === oldText || slice.trimEnd() === normalizedOld) {
					exactHits.push(i + 1);
				}
			}
		}
		if (exactHits.length > 0) {
			const listed = exactHits.slice(0, 5).map((n) => `line ${n}`).join(", ");
			const more = exactHits.length > 5 ? ` (and ${exactHits.length - 5} more)` : "";
			const excerpts = exactHits.slice(0, 2).map((lineNo) => {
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

	// Pick the most distinctive non-empty line in oldText (fewest hits in file, tie-break by longest trimmed length).
	let bestOldIdx = -1;
	let bestHits: number[] = [];
	let bestLen = -1;
	for (let oi = 0; oi < oldLines.length; oi++) {
		const trimmed = oldLines[oi]!.trim();
		if (trimmed.length === 0) continue;
		const hits: number[] = [];
		for (let i = 0; i < lines.length; i++) {
			if (lines[i]!.includes(trimmed)) hits.push(i);
		}
		if (hits.length === 0) continue;
		if (
			bestOldIdx === -1 ||
			hits.length < bestHits.length ||
			(hits.length === bestHits.length && trimmed.length > bestLen)
		) {
			bestOldIdx = oi;
			bestHits = hits;
			bestLen = trimmed.length;
		}
	}
	if (bestOldIdx === -1 || bestHits.length === 0) return undefined;

	const excerpts = bestHits.slice(0, 2).map((anchorFileIdx) => {
		const alignBase = anchorFileIdx - bestOldIdx;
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
		const centerIdx = divFileIdx >= 0 && divFileIdx < lines.length ? divFileIdx : anchorFileIdx;
		const start = Math.max(0, Math.min(anchorFileIdx - 2, centerIdx - 12));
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
): ToolResultEventResult | undefined {
	// Leave nested tool calls (e.g. codemode scripts) untouched; they read
	// structuredContent directly and do their own filtering.
	if (event.parentToolCallId) return undefined;

	if (isEditToolResult(event)) {
		if (event.isError) {
			const first = event.content[0];
			const filePath = typeof event.input.path === "string" ? event.input.path : "";
			if (!first || first.type !== "text" || !filePath) return undefined;
			const edits = Array.isArray(event.input.edits) ? (event.input.edits as Array<{ oldText?: unknown }>) : [];
			const idxMatch = /edits\[(\d+)\]/.exec(first.text);
			const editIdx = idxMatch ? Number(idxMatch[1]) : 0;
			const rawNeedle = edits[editIdx]?.oldText ?? edits[0]?.oldText ?? (event.input as { oldText?: unknown }).oldText;
			const needle = typeof rawNeedle === "string" ? rawNeedle : "";
			if (!needle) return undefined;
			try {
				const ctx = formatEditMismatchContext(filePath, readFileSync(filePath, "utf8"), needle, first.text);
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
		if (config.editDiffMaxChars <= 0) return undefined;
		const diff = event.details?.diff;
		if (typeof diff !== "string" || diff.trim() === "") return undefined;
		const first = event.content[0];
		if (!first || first.type !== "text") return undefined;
		if (first.text.includes("Changed lines (- old, + new):")) return undefined;

		const snippet = formatEditDiffSnippet(diff, config.editDiffMaxChars);
		const updated = [
			{ ...first, text: `${first.text}\nChanged lines (- old, + new):\n${snippet}` },
			...event.content.slice(1),
		];
		return withPreservedStructuredContent(event, { content: updated });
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
	"In codemode scripts, filter/slice results before returning (avoid returning raw tools.read/tools.bash arrays); never batch tools.edit in Promise.all; do not run parallel nix commands in Promise.all; `tools.read` appends a truncation footer on large files (use `jq` via tools.bash for JSON parsing instead of `JSON.parse(await tools.read(...))`); `process` is unavailable in the sandbox.";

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

	pi.on("tool_call", (event) => {
		if (!isToolCallEventType("bash", event)) return;
		if (config.defaultBashTimeoutS > 0 && event.input.timeout === undefined) {
			event.input.timeout = config.defaultBashTimeoutS;
		}
		const cmd = event.input.command ?? "";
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
	});

	pi.on("tool_result", (event) => handleToolResult(event, config));
}
