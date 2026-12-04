/**
 * `race_recall` tool: exact, branch-safe, bounded retrieval of masked tool
 * outputs from the active Pi session projection.
 */
import type { SessionProjection } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";
import { extractToolResultText } from "./engine.ts";

export const RECALL_DEFAULT_MAX_CHARS = 16_000;
export const RECALL_DIGEST_HEAD_CHARS = 8_000;
export const RECALL_DIGEST_TAIL_CHARS = 4_000;
export const RECALL_EXPLICIT_MAX_CHARS = 32_000;
export const RECALL_SEARCH_MAX_LINES = 200;

export const RaceRecallParams = Type.Object({
  id: Type.String({
    description: "Entry ID from a [race] stub (e.g. 'c3d4e5f6' or 'id:c3d4e5f6').",
  }),
  offset: Type.Optional(
    Type.Integer({
      description: "1-based starting line number.",
      minimum: 1,
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      description: "Maximum number of lines to return.",
      minimum: 1,
      maximum: 2000,
    }),
  ),
  search: Type.Optional(
    Type.String({
      description: "Case-insensitive literal substring filter (not regex); returns matching lines with context.",
    }),
  ),
  char_offset: Type.Optional(
    Type.Integer({
      description: "0-based starting character offset (for minified single-line outputs).",
      minimum: 0,
    }),
  ),
  char_limit: Type.Optional(
    Type.Integer({
      description: "Maximum characters to return with char_offset (capped at 32000).",
      minimum: 1,
      maximum: RECALL_EXPLICIT_MAX_CHARS,
    }),
  ),
});

export type RaceRecallInput = Static<typeof RaceRecallParams>;

export interface RecallResult {
  ok: boolean;
  text: string;
  targetId: string;
  totalLines: number;
  totalChars: number;
  truncated: boolean;
  sliced: boolean;
}

export function normalizeRecallId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("id:")) return trimmed.slice(3).trim();
  return trimmed;
}

/** Surrogate-pair safe substring slicing so UTF-16 code units are never split mid-pair. */
function safeSlice(text: string, start: number, end: number): string {
  let s = Math.max(0, Math.min(start, text.length));
  let e = Math.max(s, Math.min(end, text.length));
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) s++;
  }
  if (e > s && e < text.length) {
    const code = text.charCodeAt(e - 1);
    if (code >= 0xd800 && code <= 0xdbff) e--;
  }
  return text.slice(s, e);
}

function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${safeSlice(text, 0, maxChars)}\n... [truncated at ${maxChars} chars]`,
    truncated: true,
  };
}

function findProjectedToolResult(
  projection: SessionProjection,
  targetId: string,
): { toolName: string; text: string } | { error: string } {
  for (const projected of projection.entries) {
    if (projected.sourceEntry.id !== targetId) continue;
    if (projected.sourceEntry.type !== "message") {
      return { error: `Entry '${targetId}' is not a message entry (type=${projected.sourceEntry.type}).` };
    }
    if (projected.messages.length === 0) {
      return { error: `Entry '${targetId}' is omitted from active model context and cannot be recalled.` };
    }
    const msg = projected.messages[0];
    if (msg.role !== "toolResult") {
      return { error: `Entry '${targetId}' is not a tool result (role=${msg.role}).` };
    }
    const text = extractToolResultText(msg);
    if (text === null) {
      return { error: `Entry '${targetId}' has no recallable text content.` };
    }
    return { toolName: msg.toolName, text };
  }
  return { error: `Entry '${targetId}' was not found on the active session branch.` };
}

export function executeRecall(projection: SessionProjection, params: RaceRecallInput): RecallResult {
  const targetId = normalizeRecallId(params.id);
  if (!targetId) {
    return {
      ok: false,
      text: "race_recall failed: id must be non-empty.",
      targetId: "",
      totalLines: 0,
      totalChars: 0,
      truncated: false,
      sliced: false,
    };
  }

  const found = findProjectedToolResult(projection, targetId);
  if ("error" in found) {
    return {
      ok: false,
      text: `race_recall failed: ${found.error}`,
      targetId,
      totalLines: 0,
      totalChars: 0,
      truncated: false,
      sliced: false,
    };
  }

  const fullText = found.text;
  const lines = fullText.split(/\r?\n/);
  const totalLines = lines.length;
  const totalChars = fullText.length;
  const header = `[race_recall id:${targetId} tool:${found.toolName} lines:${totalLines} chars:${totalChars}]`;

  // 1. Explicit character-range slice (for minified single-line outputs).
  if (params.char_offset !== undefined || params.char_limit !== undefined) {
    const start = Math.max(0, params.char_offset ?? 0);
    const limit = Math.min(RECALL_EXPLICIT_MAX_CHARS, Math.max(1, params.char_limit ?? RECALL_DEFAULT_MAX_CHARS));
    if (start >= totalChars) {
      return {
        ok: true,
        text: `${header}\n(char_offset ${start} is past end of output, totalChars=${totalChars})`,
        targetId,
        totalLines,
        totalChars,
        truncated: false,
        sliced: true,
      };
    }
    const body = safeSlice(fullText, start, start + limit);
    const end = start + body.length;
    const more = end < totalChars ? `\n... [${totalChars - end} more chars; next char_offset=${end}]` : "";
    return {
      ok: true,
      text: `${header} chars ${start}..${end}\n${body}${more}`,
      targetId,
      totalLines,
      totalChars,
      truncated: end < totalChars,
      sliced: true,
    };
  }

  // 2. Search mode (case-insensitive substring with context).
  if (params.search !== undefined && params.search.length > 0) {
    const needle = params.search.toLowerCase();
    // Single-line huge blob: emit ±200-char windows around matches.
    if (totalLines <= 2 && totalChars > RECALL_DEFAULT_MAX_CHARS) {
      const lower = fullText.toLowerCase();
      const snippets: string[] = [];
      let pos = 0;
      let totalLen = 0;
      while (snippets.length < 25) {
        const idx = lower.indexOf(needle, pos);
        if (idx < 0) break;
        const winStart = Math.max(0, idx - 200);
        const winEnd = Math.min(totalChars, idx + needle.length + 200);
        const snippet = `@${winStart}..${winEnd}: ${safeSlice(fullText, winStart, winEnd)}`;
        if (totalLen + snippet.length > RECALL_EXPLICIT_MAX_CHARS) break;
        snippets.push(snippet);
        totalLen += snippet.length;
        pos = winEnd;
      }
      if (snippets.length === 0) {
        return {
          ok: true,
          text: `${header}\nNo matches for ${JSON.stringify(params.search)}.`,
          targetId,
          totalLines,
          totalChars,
          truncated: false,
          sliced: true,
        };
      }
      return {
        ok: true,
        text: `${header} search=${JSON.stringify(params.search)}\n${snippets.join("\n---\n")}`,
        targetId,
        totalLines,
        totalChars,
        truncated: pos < totalChars && lower.indexOf(needle, pos) >= 0,
        sliced: true,
      };
    }

    const matchedLineIndices = new Set<number>();
    for (let i = 0; i < totalLines; i++) {
      if (lines[i].toLowerCase().includes(needle)) {
        for (let c = Math.max(0, i - 2); c <= Math.min(totalLines - 1, i + 2); c++) {
          matchedLineIndices.add(c);
        }
      }
    }
    const sorted = [...matchedLineIndices].sort((a, b) => a - b);
    if (sorted.length === 0) {
      return {
        ok: true,
        text: `${header}\nNo matches for ${JSON.stringify(params.search)}.`,
        targetId,
        totalLines,
        totalChars,
        truncated: false,
        sliced: true,
      };
    }
    const outLines: string[] = [];
    let prev = -2;
    let omittedByLimit = false;
    for (const idx of sorted) {
      if (outLines.length >= RECALL_SEARCH_MAX_LINES) {
        omittedByLimit = true;
        break;
      }
      if (prev >= 0 && idx > prev + 1) outLines.push("...");
      outLines.push(`${idx + 1}|${lines[idx]}`);
      prev = idx;
    }
    const capped = capText(outLines.join("\n"), RECALL_EXPLICIT_MAX_CHARS);
    const suffix = omittedByLimit ? `\n... [more matches omitted; narrow search or use offset/limit]` : "";
    return {
      ok: true,
      text: `${header} search=${JSON.stringify(params.search)}\n${capped.text}${suffix}`,
      targetId,
      totalLines,
      totalChars,
      truncated: omittedByLimit || capped.truncated,
      sliced: true,
    };
  }

  // 3. Explicit line-range slice (`offset` / `limit`).
  if (params.offset !== undefined || params.limit !== undefined) {
    const startLine = Math.max(1, params.offset ?? 1);
    const maxLines = Math.min(2000, Math.max(1, params.limit ?? 200));
    if (startLine > totalLines) {
      return {
        ok: true,
        text: `${header}\n(offset ${startLine} is past end of output, totalLines=${totalLines})`,
        targetId,
        totalLines,
        totalChars,
        truncated: false,
        sliced: true,
      };
    }
    const endLine = Math.min(totalLines, startLine + maxLines - 1);
    const numbered: string[] = [];
    let charsUsed = 0;
    let hitCharCap = false;
    let lastIncluded = startLine - 1;
    for (let ln = startLine; ln <= endLine; ln++) {
      const formatted = `${ln}|${lines[ln - 1]}`;
      if (charsUsed + formatted.length > RECALL_EXPLICIT_MAX_CHARS) {
        if (numbered.length === 0) {
          // Single line itself exceeds char cap: slice safely and hint char_offset.
          numbered.push(`${ln}|${safeSlice(lines[ln - 1], 0, RECALL_EXPLICIT_MAX_CHARS)}`);
          lastIncluded = ln;
        }
        hitCharCap = true;
        break;
      }
      numbered.push(formatted);
      charsUsed += formatted.length + 1;
      lastIncluded = ln;
    }
    const remainingLines = totalLines - lastIncluded;
    const hint = hitCharCap
      ? `\n... [char cap ${RECALL_EXPLICIT_MAX_CHARS} reached at line ${lastIncluded}; use offset=${lastIncluded + 1} or char_offset]`
      : remainingLines > 0
        ? `\n... [${remainingLines} more lines; use offset=${lastIncluded + 1}]`
        : "";
    return {
      ok: true,
      text: `${header} lines ${startLine}..${lastIncluded}\n${numbered.join("\n")}${hint}`,
      targetId,
      totalLines,
      totalChars,
      truncated: hitCharCap || remainingLines > 0,
      sliced: true,
    };
  }

  // 4. Whole output (when <= RECALL_DEFAULT_MAX_CHARS), otherwise bounded head+tail digest.
  if (totalChars <= RECALL_DEFAULT_MAX_CHARS) {
    return {
      ok: true,
      text: `${header}\n${fullText}`,
      targetId,
      totalLines,
      totalChars,
      truncated: false,
      sliced: false,
    };
  }

  // Whole-line head + tail digest when multi-line; char head + tail when single-line blob.
  if (totalLines <= 2) {
    const head = safeSlice(fullText, 0, RECALL_DIGEST_HEAD_CHARS);
    const tailStart = Math.max(head.length, totalChars - RECALL_DIGEST_TAIL_CHARS);
    const tail = safeSlice(fullText, tailStart, totalChars);
    return {
      ok: true,
      text: [
        `${header} [digest: chars 0..${head.length} and ${tailStart}..${totalChars}]`,
        head,
        `... [${tailStart - head.length} chars omitted; call race_recall(id="${targetId}", char_offset=${head.length}, char_limit=${RECALL_DEFAULT_MAX_CHARS}) or use search]`,
        tail,
      ].join("\n"),
      targetId,
      totalLines,
      totalChars,
      truncated: true,
      sliced: false,
    };
  }

  const headLines: string[] = [];
  let headChars = 0;
  let headEndLine = 0;
  for (let i = 0; i < totalLines; i++) {
    const next = `${i + 1}|${lines[i]}`;
    if (headChars + next.length > RECALL_DIGEST_HEAD_CHARS && headLines.length > 0) break;
    headLines.push(next.length > RECALL_DIGEST_HEAD_CHARS ? `${i + 1}|${safeSlice(lines[i], 0, RECALL_DIGEST_HEAD_CHARS)}` : next);
    headChars += next.length + 1;
    headEndLine = i + 1;
  }

  const tailLines: string[] = [];
  let tailChars = 0;
  let tailStartLine = totalLines + 1;
  for (let i = totalLines - 1; i >= headEndLine; i--) {
    const next = `${i + 1}|${lines[i]}`;
    if (tailChars + next.length > RECALL_DIGEST_TAIL_CHARS && tailLines.length > 0) break;
    tailLines.push(next.length > RECALL_DIGEST_TAIL_CHARS ? `${i + 1}|${safeSlice(lines[i], 0, RECALL_DIGEST_TAIL_CHARS)}` : next);
    tailChars += next.length + 1;
    tailStartLine = i + 1;
  }
  tailLines.reverse();

  const omittedStart = headEndLine + 1;
  const omittedEnd = tailStartLine - 1;
  const omitBanner = omittedStart <= omittedEnd
    ? `... [lines ${omittedStart}..${omittedEnd} omitted; call race_recall(id="${targetId}", offset=${omittedStart}, limit=${Math.min(400, omittedEnd - omittedStart + 1)}) or use search]`
    : "... [middle omitted]";

  return {
    ok: true,
    text: `${header} [digest]\n${headLines.join("\n")}\n${omitBanner}\n${tailLines.join("\n")}`,
    targetId,
    totalLines,
    totalChars,
    truncated: true,
    sliced: false,
  };
}
