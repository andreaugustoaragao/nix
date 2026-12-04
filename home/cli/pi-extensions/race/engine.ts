/**
 * Pure, deterministic RACE-inspired context masking engine for Pi.
 *
 * Non-destructive: computes an outgoing view over Pi's message transcript
 * without mutating persisted session entries. Between epoch cuts, the exact
 * committed stub set is replayed so the provider prompt-cache prefix remains
 * byte-identical.
 */
import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";

export type RacePolicy = "auto" | "mask";

export type MaskReason =
  | "superseded by later read"
  | "superseded by write"
  | "file changed by later edit"
  | "duplicate output appears later"
  | "older tool output"
  | "superseded error output";

export type CutKind = "none" | "voluntary" | "cold" | "forced" | "manual" | "refused";

export interface PricingRatios {
  /** Cache read price / base input price (e.g. 0.10 or 0.25). */
  readRatio: number;
  /** Cache write / miss price / base input price (e.g. 1.0 or 1.25). */
  writeRatio: number;
}

export interface ModelLike {
  provider?: string;
  id?: string;
  contextWindow?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
  promptCache?: {
    short?: number;
    long?: number;
  };
}

export interface MaskedStubRecord {
  stub: string;
  rawTokens: number;
  stubTokens: number;
  tier: number;
  reason: MaskReason;
  toolName: string;
  /** Original source entry ID for recall (remaps chained race_recall results). */
  recallTargetId: string;
}

export interface RaceStateEntryData {
  enabled: boolean;
  policy: RacePolicy;
}

export interface RaceEpochDeltaData {
  added: Record<string, MaskedStubRecord>;
  lastLandedTokens: number;
  modelCalls: number;
  emaGrowthPerStep?: number;
  kind?: CutKind;
}

export interface EngineConfig {
  policy: RacePolicy;
  minMaskSaving: number;
  minTier2ReadTokens: number;
  minGrowthTokens: number;
  minEpochSaving: number;
  protectTurns: number;
  protectRecentResults: number;
  protectErrorTurns: number;
  protectRecallTurns: number;
  activeEditTurns: number;
  undigestedCap: number;
  horizonSteps: number;
  minVoluntaryCooldownCalls: number;
  rewriteMargin: number;
  ceilingFrac: number;
  forcedLandFrac: number;
  recallOverheadTokens: number;
  maxExpectedRecallTokens: number;
  explicitCacheRatio?: PricingRatios;
  explicitCeiling?: number;
  defaultCacheTtlSec: number;
}

export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
  policy: "auto",
  minMaskSaving: 160,
  minTier2ReadTokens: 350,
  minGrowthTokens: 4_000,
  minEpochSaving: 1_500,
  protectTurns: 2,
  protectRecentResults: 4,
  protectErrorTurns: 4,
  protectRecallTurns: 4,
  activeEditTurns: 6,
  undigestedCap: 16_000,
  horizonSteps: 8,
  minVoluntaryCooldownCalls: 4,
  rewriteMargin: 1.15,
  ceilingFrac: 0.80,
  forcedLandFrac: 0.70,
  recallOverheadTokens: 280,
  maxExpectedRecallTokens: 3_200,
  defaultCacheTtlSec: 300,
};

export interface EngineStats {
  requests: number;
  epochs: number;
  voluntaryEpochs: number;
  coldEpochs: number;
  forcedEpochs: number;
  manualEpochs: number;
  epochsRefused: number;
  prefixBreaks: number;
  recalls: number;
  recallChars: number;
}

export interface CommittedEngineState {
  masked: Map<string, MaskedStubRecord>;
  lastLandedTokens: number;
  modelCalls: number;
  emaGrowthPerStep: number;
  lastVoluntaryCutCall: number;
  prevSentCount: number;
  prevSentHashes: string[];
  stats: EngineStats;
}

export interface RequestTelemetry {
  type: "request";
  seq: number;
  model: string;
  policy: RacePolicy;
  rawEstTokens: number;
  viewEstTokens: number;
  maskedCount: number;
  maskedTokensSaved: number;
  prefixUnchanged: boolean;
  prefixChangedAt: number | null;
  cacheCold: boolean;
  cutDecision: CutKind;
}

export interface EpochTelemetry {
  type: "epoch";
  seq: number;
  kind: Exclude<CutKind, "none" | "refused">;
  newlyMasked: number;
  tokensSaved: number;
  resentSurvivingOld: number;
  rewriteCost: number;
  netGain: number;
  cutFrom: number;
}

export interface StagedEpochCommit {
  delta: RaceEpochDeltaData;
  nextLastLandedTokens: number;
  nextModelCalls: number;
  nextEmaGrowthPerStep: number;
  nextLastVoluntaryCutCall: number;
  nextPrevSentCount: number;
  nextPrevSentHashes: string[];
  cutDecision: CutKind;
  prefixBreak: boolean;
  epochTelemetry?: EpochTelemetry;
}

export interface PlanRequestInput {
  messages: AgentMessage[];
  projection: SessionProjection;
  branch: SessionEntry[];
  cwd: string;
  model?: ModelLike;
  /** Optional upstream catalog model (e.g. from ModelRegistry) used when proxy/litellm model reports cost.input===0. */
  catalogModel?: ModelLike;
  effectiveReserveTokens: number;
  nowMs: number;
  config: EngineConfig;
  committed: CommittedEngineState;
  forceManualCut?: boolean;
}

export interface PlanRequestResult {
  messages: AgentMessage[];
  changed: boolean;
  staged: StagedEpochCommit;
  requestTelemetry: RequestTelemetry;
}

export function createEmptyStats(): EngineStats {
  return {
    requests: 0,
    epochs: 0,
    voluntaryEpochs: 0,
    coldEpochs: 0,
    forcedEpochs: 0,
    manualEpochs: 0,
    epochsRefused: 0,
    prefixBreaks: 0,
    recalls: 0,
    recallChars: 0,
  };
}

export function createCommittedState(): CommittedEngineState {
  return {
    masked: new Map(),
    lastLandedTokens: 0,
    modelCalls: 0,
    emaGrowthPerStep: 2_500,
    lastVoluntaryCutCall: -10,
    prevSentCount: 0,
    prevSentHashes: [],
    stats: createEmptyStats(),
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strip ANSI CSI/OSC sequences, C0/C1 control chars, and Unicode BiDi
 * override characters so untrusted tool output cannot spoof stubs or UI.
 */
export function sanitizeInline(input: string): string {
  return input
    // CSI sequences
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, " ")
    // OSC sequences
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, " ")
    // Remaining ESC sequences
    .replace(/\u001b[@-_]/g, " ")
    // C0/C1 control chars and BiDi formatting overrides
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    // Normalize quotes and stub delimiters so preview cannot forge stub syntax
    .replace(/"/g, "'")
    .replace(/[;()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function clipInline(input: string, maxChars: number): string {
  const clean = sanitizeInline(input);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 1)}…`;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(message: AgentMessage): number {
  if (!message || typeof message !== "object") return 0;
  if (message.role === "system") {
    let chars = typeof message.content === "string"
      ? message.content.length
      : Array.isArray(message.content)
        ? message.content.reduce((sum, b) => sum + (b.type === "text" ? b.text.length : 0), 0)
        : 0;
    if (message.sections) {
      for (const [k, v] of Object.entries(message.sections)) {
        chars += k.length + (typeof v === "string" ? v.length : 4);
      }
    }
    if (message.toolsAdded) {
      chars += JSON.stringify(message.toolsAdded).length;
    }
    return Math.ceil(chars / 4);
  }
  if (message.role === "user") {
    if (typeof message.content === "string") return estimateTextTokens(message.content);
    let chars = 0;
    for (const block of message.content) {
      chars += block.type === "text" ? block.text.length : 4_800;
    }
    return Math.ceil(chars / 4);
  }
  if (message.role === "assistant") {
    let chars = 0;
    for (const block of message.content) {
      if (block.type === "text") chars += block.text.length;
      else if (block.type === "thinking") chars += block.thinking.length;
      else if (block.type === "toolCall") {
        chars += block.name.length + JSON.stringify(block.arguments ?? {}).length + 16;
      }
    }
    return Math.ceil(chars / 4);
  }
  if (message.role === "toolResult") {
    let chars = message.toolName.length + 16;
    for (const block of message.content) {
      chars += block.type === "text" ? block.text.length : 4_800;
    }
    return Math.ceil(chars / 4);
  }
  // Custom / bashExecution / summary messages
  return Math.ceil(JSON.stringify(message).length / 4);
}

/** Fast deterministic 64-bit FNV-1a hex digest for duplicate and prefix checks. */
export function hashString64(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function hashAgentMessage(message: AgentMessage): string {
  if (message.role === "toolResult") {
    const textParts = message.content
      .map((b) => (b.type === "text" ? `t:${b.text}` : `i:${b.mimeType}:${b.data.length}`))
      .join("\u0000");
    return hashString64(`tr|${message.toolCallId}|${message.toolName}|${message.isError ? 1 : 0}|${textParts}`);
  }
  if (message.role === "assistant") {
    const parts = message.content
      .map((b) => {
        if (b.type === "text") return `t:${b.text}`;
        if (b.type === "thinking") return `k:${b.thinking.length}`;
        return `c:${b.id}:${b.name}:${JSON.stringify(b.arguments ?? {})}`;
      })
      .join("\u0000");
    return hashString64(`as|${parts}`);
  }
  if (message.role === "user") {
    const body = typeof message.content === "string"
      ? message.content
      : message.content.map((b) => (b.type === "text" ? `t:${b.text}` : `i:${b.mimeType}:${b.data.length}`)).join("\u0000");
    return hashString64(`us|${body}`);
  }
  return hashString64(JSON.stringify(message));
}

export function extractToolResultText(message: ToolResultMessage): string | null {
  if (!Array.isArray(message.content) || message.content.length === 0) return null;
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type !== "text") return null; // Multimodal/image results are never masked.
    parts.push(block.text);
  }
  return parts.join("\n");
}

export function parseCacheRatioFlag(raw: string | undefined): PricingRatios | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parts = trimmed.split(":");
  if (parts.length > 2) return undefined;
  const r = Number(parts[0]);
  const w = parts.length === 2 ? Number(parts[1]) : 1.0;
  if (!Number.isFinite(r) || r <= 0 || r > 1) return undefined;
  if (!Number.isFinite(w) || w < r || w > 5) return undefined;
  return { readRatio: r, writeRatio: w };
}

export function resolvePricingRatios(
  model: ModelLike | undefined,
  explicit?: PricingRatios,
  catalogModel?: ModelLike,
): PricingRatios {
  if (explicit) return explicit;
  const id = (model?.id ?? "").toLowerCase();
  const provider = (model?.provider ?? "").toLowerCase();
  const familyFallback = (): PricingRatios => {
    if (id.includes("claude") || provider.includes("anthropic")) {
      return { readRatio: 0.10, writeRatio: 1.25 };
    }
    if (/(?:^|[-_/])grok-4\.[67]/.test(id) || id.includes("grok")) {
      return { readRatio: 0.25, writeRatio: 1.0 };
    }
    if (/(?:^|[-_/])gemini-4(?:\b|[-_])/.test(id)) {
      return { readRatio: 0.05, writeRatio: 1.0 };
    }
    if (id.includes("gemini") || id.includes("gemma") || provider.includes("google")) {
      return { readRatio: 0.10, writeRatio: 1.0 };
    }
    if (/(?:^|[-_/])gpt-6\.[12](?:\b|[-_])/.test(id)) {
      return { readRatio: 0.05, writeRatio: 1.25 };
    }
    if (/(?:^|[-_/])(gpt|codex|o[134])/.test(id) || id.includes("deepseek")) {
      return { readRatio: 0.10, writeRatio: 1.0 };
    }
    return { readRatio: 0.10, writeRatio: 1.0 };
  };

  const fallback = familyFallback();
  const costSource = (model?.cost?.input ?? 0) > 0
    ? model?.cost
    : (catalogModel?.cost?.input ?? 0) > 0
      ? catalogModel?.cost
      : undefined;
  const input = costSource?.input ?? 0;
  if (input > 0) {
    const cacheRead = costSource?.cacheRead ?? 0;
    const cacheWrite = costSource?.cacheWrite ?? 0;
    // Built-in OpenAI/Google catalogs encode cache misses inside ordinary input (cacheWrite === 0).
    // Never treat cacheWrite === 0 as w = 0 (free rewrites).
    const readRatio = cacheRead > 0 && cacheRead <= input ? cacheRead / input : fallback.readRatio;
    const writeRatio = cacheWrite > 0 ? cacheWrite / input : 1.0;
    return { readRatio, writeRatio: Math.max(writeRatio, readRatio) };
  }
  return fallback;
}

export function resolveCacheTtlSec(
  model: ModelLike | undefined,
  branch: SessionEntry[],
  defaultTtlSec: number,
): number {
  let saw1hWrite = false;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "message" && entry.message.role === "assistant") {
      if ((entry.message.usage?.cacheWrite1h ?? 0) > 0) saw1hWrite = true;
      break;
    }
  }
  if (saw1hWrite) {
    return model?.promptCache?.long ?? 3_600;
  }
  if (typeof model?.promptCache?.short === "number" && model.promptCache.short > 0) {
    return model.promptCache.short;
  }
  return defaultTtlSec;
}

/**
 * Latest timestamp of any provider prompt-cache activity on the branch,
 * including both assistant responses and CacheWarmer usage entries.
 */
export function findLastCacheActivityMs(branch: SessionEntry[]): number | null {
  let latest: number | null = null;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "message" && entry.message.role === "assistant") {
      const ts = typeof entry.message.timestamp === "number"
        ? entry.message.timestamp
        : Date.parse(entry.timestamp);
      if (Number.isFinite(ts) && (latest === null || ts > latest)) latest = ts;
    } else if (entry.type === "usage") {
      const ts = Date.parse(entry.timestamp);
      if (Number.isFinite(ts) && (latest === null || ts > latest)) latest = ts;
    }
  }
  return latest;
}

export function normalizeToolPath(rawPath: string, cwd: string): string {
  const stripped = rawPath.trim().replace(/^@+/, "");
  if (!stripped) return "";
  return resolve(cwd, stripped);
}

const READ_LIKE_TOOLS = new Set(["read", "code_summary", "code_hash"]);
const FAILURE_SCAN_TOOLS = new Set([
  "bash",
  "powershell",
  "codemode",
  "lsp",
  "web_fetch",
  "web_search",
]);
const FAILURE_LINE_PATTERNS: RegExp[] = [
  /Command exited with code [1-9]\d*/i,
  /\bexit status [1-9]\d*/i,
  /"exit_code"\s*:\s*[1-9]\d*/,
  /^FAIL\t/m,
  /^--- FAIL:/m,
  /\bFAILED\b/,
  /panicked at/i,
  /Traceback \(most recent call last\)/,
  /\berror\[E\d+\]/,
  /\bAssertionError\b/,
];

function shouldScanTextForFailure(toolName: string): boolean {
  return FAILURE_SCAN_TOOLS.has(toolName) || toolName.startsWith("mcp__");
}

export function looksLikeFailure(message: ToolResultMessage, text: string): boolean {
  if (message.isError === true) return true;
  if (isRecord(message.details)) {
    if (typeof message.details.error === "string" && message.details.error.trim().length > 0) {
      return true;
    }
    if (Array.isArray(message.details.calls)) {
      for (const call of message.details.calls) {
        if (isRecord(call) && call.status === "error") return true;
      }
    }
  }
  if (message.nestedCalls?.calls.some((c) => c.status === "error")) {
    return true;
  }
  const structured = (message as unknown as Record<string, unknown>).structuredContent;
  if (isRecord(structured) && typeof structured.exit_code === "number" && structured.exit_code !== 0) {
    return true;
  }
  if (READ_LIKE_TOOLS.has(message.toolName) || !shouldScanTextForFailure(message.toolName)) {
    return false;
  }
  // Scan full text up to 64 KiB, or head 16 KiB + tail 16 KiB for larger blobs.
  const scanSlice = text.length <= 65_536
    ? text
    : `${text.slice(0, 16_384)}\n${text.slice(-16_384)}`;
  return FAILURE_LINE_PATTERNS.some((re) => re.test(scanSlice));
}

function isReadTruncated(message: ToolResultMessage, text: string): boolean {
  if (isRecord(message.details) && isRecord(message.details.truncation) && message.details.truncation.truncated === true) {
    return true;
  }
  return text.includes("[Output truncated") || text.includes("Use offset=") || text.includes("more lines in file.");
}

interface PairedCallMeta {
  toolName: string;
  targetHint: string;
  commandText?: string;
  canonicalPath?: string;
  readOffset?: number;
  readLimit?: number;
  isFullWrite?: boolean;
  isPartialEdit?: boolean;
}

const VERIFICATION_COMMAND_RE =
  /\b(go\s+test|cargo\s+(test|check)|npm\s+test|pnpm\s+test|yarn\s+test|pytest|vitest|jest|nix\s+build|nix\s+flake\s+check)\b/i;

function extractCallMeta(call: ToolCall, cwd: string): PairedCallMeta {
  const args = isRecord(call.arguments) ? call.arguments : {};
  const name = call.name;
  const rawPath = typeof args.path === "string"
    ? args.path
    : typeof args.file_path === "string"
      ? args.file_path
      : typeof args.file === "string"
        ? args.file
        : undefined;
  const canonicalPath = rawPath ? normalizeToolPath(rawPath, cwd) : undefined;
  const readOffset = typeof args.offset === "number" ? args.offset : undefined;
  const readLimit = typeof args.limit === "number" ? args.limit : undefined;
  const commandText = typeof args.command === "string" ? args.command : undefined;

  let targetHint = "";
  if (rawPath) {
    if (name === "read" && (readOffset !== undefined || readLimit !== undefined)) {
      const rangeSuffix = `:${readOffset ?? 1}${readLimit !== undefined ? `+${readLimit}` : "+"}`;
      targetHint = ` ${clipInline(rawPath, 40)}${rangeSuffix}`;
    } else {
      targetHint = ` ${clipInline(rawPath, 48)}`;
    }
  } else if (commandText) {
    targetHint = ` '${clipInline(commandText, 44)}'`;
  } else if (typeof args.pattern === "string") {
    targetHint = ` '${clipInline(args.pattern, 44)}'`;
  } else if (typeof args.pat === "string") {
    targetHint = ` '${clipInline(args.pat, 44)}'`;
  } else if (typeof args.query === "string") {
    targetHint = ` '${clipInline(args.query, 44)}'`;
  } else if (typeof args.url === "string") {
    targetHint = ` ${clipInline(args.url, 48)}`;
  }

  const isFullWrite = name === "write";
  const isPartialEdit = name === "edit" || (name === "ast_edit" && args.apply === true);

  return {
    toolName: name,
    targetHint,
    commandText,
    canonicalPath: canonicalPath || undefined,
    readOffset,
    readLimit,
    isFullWrite,
    isPartialEdit,
  };
}

export function buildStubPreview(text: string): string {
  const lines = text.split(/\r?\n/);
  const nonEmpty: string[] = [];
  for (const line of lines) {
    const cleaned = sanitizeInline(line);
    if (cleaned.length > 0) nonEmpty.push(cleaned);
  }
  if (nonEmpty.length === 0) return `${lines.length} empty lines`;
  if (nonEmpty.length === 1) {
    return `${lines.length} line: '${clipInline(nonEmpty[0], 80)}'`;
  }
  const first = clipInline(nonEmpty[0], 80);
  const last = clipInline(nonEmpty[nonEmpty.length - 1], 80);
  return `${lines.length} lines, first '${first}', last '${last}'`;
}

export function formatStub(
  recallTargetId: string,
  toolName: string,
  targetHint: string,
  rawTokens: number,
  reason: MaskReason,
  text: string,
): string {
  const safeTool = sanitizeInline(toolName) || "tool";
  const preview = buildStubPreview(text);
  return `[race] id:${recallTargetId} (${safeTool}${targetHint}, ~${rawTokens}t, ${reason}; ${preview}; call race_recall(id="${recallTargetId}") for exact text)`;
}

function baseReusePrior(toolName: string, ageTurns: number): number {
  let prior = 0.05;
  if (
    toolName === "bash" ||
    toolName === "powershell" ||
    toolName === "code_search" ||
    toolName === "ast_grep" ||
    toolName === "web_search" ||
    toolName === "code_summary" ||
    toolName === "code_hash"
  ) {
    prior = 0.03;
  } else if (toolName === "write" || toolName === "edit" || toolName === "ast_edit") {
    prior = 0.02;
  } else if (toolName === "read" || toolName === "web_fetch" || toolName === "lsp") {
    prior = 0.055;
  }
  // Gentle decay with turn age so older results become safer to mask.
  const decay = 1 / (1 + Math.max(0, ageTurns - 2) * 0.12);
  return Math.max(0.008, prior * decay);
}

interface MappedToolResult {
  msgIndex: number;
  entryId: string;
  recallTargetId: string;
  assistantTurn: number;
  message: ToolResultMessage;
  text: string;
  textHash: string;
  rawTokens: number;
  isFailure: boolean;
  isTruncatedRead: boolean;
  meta: PairedCallMeta;
}

interface Candidate {
  item: MappedToolResult;
  tier: number;
  reason: MaskReason;
  pReuse: number;
  stub: string;
  stubTokens: number;
  saving: number;
  canTriggerVoluntary: boolean;
}

/**
 * Reconstruct committed RACE state from the active branch after the latest
 * compaction entry, folding all `race.epoch.v1` delta entries in branch order.
 */
export function reconstructCommittedState(
  branch: SessionEntry[],
  projection: SessionProjection,
): CommittedEngineState {
  const state = createCommittedState();
  const activeEntryIds = new Set<string>();
  for (const projected of projection.entries) {
    if (projected.messages.length > 0) {
      activeEntryIds.add(projected.sourceEntry.id);
    }
  }

  // Only replay epochs after the latest compaction on the branch.
  let startIndex = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i].type === "compaction") {
      startIndex = i + 1;
      break;
    }
  }

  for (let i = startIndex; i < branch.length; i++) {
    const entry = branch[i];
    if (entry.type !== "custom" || entry.customType !== "race.epoch.v1") continue;
    if (!isRecord(entry.data)) continue;
    let addedCount = 0;
    const added = entry.data.added;
    if (isRecord(added)) {
      for (const [entryId, rawRec] of Object.entries(added)) {
        if (!activeEntryIds.has(entryId) || !isRecord(rawRec)) continue;
        if (
          typeof rawRec.stub === "string" &&
          typeof rawRec.rawTokens === "number" &&
          typeof rawRec.stubTokens === "number" &&
          typeof rawRec.tier === "number" &&
          typeof rawRec.reason === "string" &&
          typeof rawRec.toolName === "string"
        ) {
          state.masked.set(entryId, {
            stub: rawRec.stub,
            rawTokens: rawRec.rawTokens,
            stubTokens: rawRec.stubTokens,
            tier: rawRec.tier,
            reason: rawRec.reason as MaskReason,
            toolName: rawRec.toolName,
            recallTargetId: typeof rawRec.recallTargetId === "string" ? rawRec.recallTargetId : entryId,
          });
          addedCount++;
        }
      }
    }
    if (addedCount > 0) {
      state.stats.epochs++;
      const kind = entry.data.kind;
      if (kind === "voluntary") {
        state.stats.voluntaryEpochs++;
        if (typeof entry.data.modelCalls === "number" && Number.isFinite(entry.data.modelCalls)) {
          state.lastVoluntaryCutCall = entry.data.modelCalls;
        }
      } else if (kind === "cold") {
        state.stats.coldEpochs++;
      } else if (kind === "forced") {
        state.stats.forcedEpochs++;
      } else if (kind === "manual") {
        state.stats.manualEpochs++;
      }
    }
    if (typeof entry.data.lastLandedTokens === "number" && Number.isFinite(entry.data.lastLandedTokens)) {
      state.lastLandedTokens = entry.data.lastLandedTokens;
    }
    if (typeof entry.data.modelCalls === "number" && Number.isFinite(entry.data.modelCalls)) {
      state.modelCalls = entry.data.modelCalls;
    }
    if (typeof entry.data.emaGrowthPerStep === "number" && Number.isFinite(entry.data.emaGrowthPerStep)) {
      state.emaGrowthPerStep = entry.data.emaGrowthPerStep;
    }
  }

  return state;
}

/**
 * Resolve unique `toolCallId -> { entryId, message }` from the current session projection.
 * Any ambiguous `toolCallId` (appearing >1 time) is omitted so provenance is never guessed.
 */
function buildUniqueProjectionToolMap(
  projection: SessionProjection,
): Map<string, { entryId: string; message: ToolResultMessage }> {
  const counts = new Map<string, number>();
  const raw = new Map<string, { entryId: string; message: ToolResultMessage }>();
  for (const projected of projection.entries) {
    for (const msg of projected.messages) {
      if (msg.role !== "toolResult") continue;
      const count = (counts.get(msg.toolCallId) ?? 0) + 1;
      counts.set(msg.toolCallId, count);
      raw.set(msg.toolCallId, { entryId: projected.sourceEntry.id, message: msg });
    }
  }
  const unique = new Map<string, { entryId: string; message: ToolResultMessage }>();
  for (const [id, item] of raw.entries()) {
    if (counts.get(id) === 1) unique.set(id, item);
  }
  return unique;
}

/**
 * Fail-safe application of already-committed stubs onto an outgoing message list.
 * Runs independently of epoch planning so an unexpected planner error never
 * drops committed stubs or blows a warm prompt cache.
 */
export function applyCommittedStubs(
  messages: AgentMessage[],
  projection: SessionProjection,
  committedMasked: ReadonlyMap<string, MaskedStubRecord>,
): { messages: AgentMessage[]; changed: boolean; activeMaskedCount: number; activeTokensSaved: number } {
  if (committedMasked.size === 0) {
    return { messages, changed: false, activeMaskedCount: 0, activeTokensSaved: 0 };
  }
  const uniqueProj = buildUniqueProjectionToolMap(projection);
  const eventCounts = new Map<string, number>();
  for (const msg of messages) {
    if (msg.role === "toolResult") {
      eventCounts.set(msg.toolCallId, (eventCounts.get(msg.toolCallId) ?? 0) + 1);
    }
  }

  let changed = false;
  let activeMaskedCount = 0;
  let activeTokensSaved = 0;
  const out = messages.map((msg) => {
    if (msg.role !== "toolResult") return msg;
    if (eventCounts.get(msg.toolCallId) !== 1) return msg;
    const proj = uniqueProj.get(msg.toolCallId);
    if (!proj) return msg;
    const rec = committedMasked.get(proj.entryId);
    if (!rec) return msg;
    activeMaskedCount++;
    activeTokensSaved += Math.max(0, rec.rawTokens - rec.stubTokens);
    changed = true;
    const content: TextContent[] = [{ type: "text", text: rec.stub }];
    return { ...msg, content };
  });

  return { messages: changed ? out : messages, changed, activeMaskedCount, activeTokensSaved };
}

/**
 * Pure request-time RACE planner. Does not mutate `committed`; callers commit
 * `result.staged` when `turn_end` completes with `outcome === "completed"`.
 */
export function planRequest(input: PlanRequestInput): PlanRequestResult {
  const { messages, projection, branch, cwd, model, effectiveReserveTokens, nowMs, config, committed } = input;
  const seq = committed.stats.requests + 1;
  const modelLabel = model?.provider && model?.id ? `${model.provider}/${model.id}` : (model?.id ?? "unknown");

  const uniqueProj = buildUniqueProjectionToolMap(projection);
  const eventToolIdCounts = new Map<string, number>();
  const toolCallsById = new Map<string, ToolCall>();

  // First pass: index tool calls, count assistant turns, locate last digestion checkpoint.
  // Reasoning models often omit prose text between tool calls, so both prose AND file-mutating
  // tool calls (`edit`/`write`/`ast_edit(apply:true)`) advance the digestion boundary.
  let assistantTurns = 0;
  let lastDigestionIndex = -1;
  const msgAssistantTurn: number[] = new Array<number>(messages.length);
  const rawMsgTokens: number[] = new Array<number>(messages.length);

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    rawMsgTokens[i] = estimateMessageTokens(msg);
    if (msg.role === "assistant") {
      assistantTurns++;
      const asst = msg as AssistantMessage;
      let digested = false;
      for (const block of asst.content) {
        if (block.type === "toolCall") {
          toolCallsById.set(block.id, block);
          if (
            block.name === "edit" ||
            block.name === "write" ||
            (block.name === "ast_edit" && isRecord(block.arguments) && block.arguments.apply === true)
          ) {
            digested = true;
          }
        } else if (block.type === "text" && block.text.trim().length > 0) {
          digested = true;
        }
      }
      if (digested) lastDigestionIndex = i;
    } else if (msg.role === "toolResult") {
      eventToolIdCounts.set(msg.toolCallId, (eventToolIdCounts.get(msg.toolCallId) ?? 0) + 1);
    }
    msgAssistantTurn[i] = assistantTurns;
  }

  // Second pass: map all unambiguously-provenanced text toolResults.
  const mappedResults: MappedToolResult[] = [];
  const mappedByMsgIndex = new Map<number, MappedToolResult>();
  const activeEntryIds = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role !== "toolResult") continue;
    if (eventToolIdCounts.get(msg.toolCallId) !== 1) continue;
    const proj = uniqueProj.get(msg.toolCallId);
    if (!proj) continue;
    activeEntryIds.add(proj.entryId);

    const text = extractToolResultText(msg);
    const projText = extractToolResultText(proj.message);
    if (text === null || projText === null) continue;
    // Never overwrite a toolResult that an earlier `context` hook modified differently from session text.
    if (!committed.masked.has(proj.entryId) && text !== projText) continue;

    const call = toolCallsById.get(msg.toolCallId);
    const meta: PairedCallMeta = call
      ? extractCallMeta(call, cwd)
      : { toolName: msg.toolName, targetHint: "" };

    // If this is a race_recall result, point any future re-masking back to the original target ID.
    let recallTargetId = proj.entryId;
    if (msg.toolName === "race_recall" && isRecord(msg.details) && typeof msg.details.targetId === "string") {
      recallTargetId = msg.details.targetId;
    }

    const item: MappedToolResult = {
      msgIndex: i,
      entryId: proj.entryId,
      recallTargetId,
      assistantTurn: msgAssistantTurn[i],
      message: msg,
      text,
      textHash: hashString64(text),
      rawTokens: estimateTextTokens(text),
      isFailure: looksLikeFailure(msg, text),
      isTruncatedRead: msg.toolName === "read" && isReadTruncated(msg, text),
      meta,
    };
    mappedResults.push(item);
    mappedByMsgIndex.set(i, item);
  }

  // Compute current view tokens with already-committed masks applied.
  const curMsgTokens = rawMsgTokens.slice();
  let rawEstTokens = 0;
  let existingMaskedCount = 0;
  let existingMaskedSaved = 0;
  for (let i = 0; i < messages.length; i++) {
    rawEstTokens += rawMsgTokens[i];
    const mapped = mappedByMsgIndex.get(i);
    if (!mapped) continue;
    const rec = committed.masked.get(mapped.entryId);
    if (rec) {
      const saved = Math.max(0, rec.rawTokens - rec.stubTokens);
      curMsgTokens[i] = Math.max(16, curMsgTokens[i] - saved);
      existingMaskedCount++;
      existingMaskedSaved += saved;
    }
  }
  let viewEstTokens = 0;
  for (const t of curMsgTokens) viewEstTokens += t;

  const contextWindow = model?.contextWindow ?? 0;
  const forcedCeiling = config.explicitCeiling !== undefined
    ? config.explicitCeiling
    : contextWindow > 0
      ? Math.min(
          Math.floor(contextWindow * config.ceilingFrac),
          Math.max(0, contextWindow - effectiveReserveTokens - 16_384),
        )
      : 0;
  const overForced = forcedCeiling > 0 && viewEstTokens > forcedCeiling;

  const lastCacheActivityMs = findLastCacheActivityMs(branch);
  const cacheTtlSec = resolveCacheTtlSec(model, branch, config.defaultCacheTtlSec);
  const cacheCold =
    lastCacheActivityMs !== null &&
    nowMs - lastCacheActivityMs > cacheTtlSec * 1_000;

  const baselineLanded = committed.lastLandedTokens > 0 ? committed.lastLandedTokens : viewEstTokens;
  const growthSinceLanded = viewEstTokens - baselineLanded;
  const prevStepTokens = committed.prevSentCount > 0
    ? curMsgTokens.slice(0, Math.min(committed.prevSentCount, curMsgTokens.length)).reduce((a, b) => a + b, 0)
    : viewEstTokens;
  const stepGrowth = Math.max(0, viewEstTokens - prevStepTokens);
  const nextEmaGrowthPerStep = committed.modelCalls === 0
    ? Math.max(1_000, stepGrowth || 2_500)
    : Math.max(500, 0.8 * committed.emaGrowthPerStep + 0.2 * stepGrowth);
  const tryManual = input.forceManualCut === true;
  const tryCold = cacheCold && !overForced && config.policy === "auto";

  // Cooldown guard: never execute back-to-back voluntary warm cuts within minVoluntaryCooldownCalls.
  const cooldownSatisfied =
    committed.lastVoluntaryCutCall < 0 ||
    committed.modelCalls - committed.lastVoluntaryCutCall >= config.minVoluntaryCooldownCalls;

  // Terminal-turn guard: if the agent already edited files and the very last tool result is a
  // passing verification command (`go test`, `cargo test`, etc.), the next response is very likely
  // a final h=0 summary turn; suppress voluntary warm cuts so we don't burn a cache rewrite for 0 turns.
  const hasSuccessfulMutation = mappedResults.some(
    (item) => !item.isFailure && (item.meta.isFullWrite || item.meta.isPartialEdit),
  );
  const latestMapped = mappedResults.length > 0 ? mappedResults[mappedResults.length - 1] : undefined;
  const isPostPassingVerification =
    hasSuccessfulMutation &&
    latestMapped !== undefined &&
    latestMapped.msgIndex === messages.length - 1 &&
    !latestMapped.isFailure &&
    latestMapped.message.toolName === "bash" &&
    typeof latestMapped.meta.commandText === "string" &&
    VERIFICATION_COMMAND_RE.test(latestMapped.meta.commandText);

  const tryVoluntary =
    !overForced &&
    !tryCold &&
    !tryManual &&
    config.policy === "auto" &&
    cooldownSatisfied &&
    !isPostPassingVerification &&
    growthSinceLanded >= config.minGrowthTokens;

  // Analyze file versions, duplicates, latest failures, and protection sets.
  const newlyMasked = new Map<string, MaskedStubRecord>();
  let cutDecision: CutKind = "none";
  let epochTelemetry: EpochTelemetry | undefined;

  if (overForced || tryCold || tryVoluntary || tryManual) {
    // 1. Track latest failure per tool & latest completion per tool.
    const latestFailureMsgByTool = new Map<string, number>();
    const latestResultMsgByTool = new Map<string, number>();
    for (const item of mappedResults) {
      latestResultMsgByTool.set(item.message.toolName, item.msgIndex);
      if (item.isFailure) {
        latestFailureMsgByTool.set(item.message.toolName, item.msgIndex);
      }
    }

    // 2. Track file operations (only successful writes/edits invalidate reads; include nestedCalls).
    interface FileEvent {
      msgIndex: number;
      assistantTurn: number;
      kind: "full-read" | "range-read" | "write" | "edit";
      offset?: number;
      limit?: number;
    }
    const fileEvents = new Map<string, FileEvent[]>();
    const pushFileEvent = (path: string, ev: FileEvent) => {
      let list = fileEvents.get(path);
      if (!list) {
        list = [];
        fileEvents.set(path, list);
      }
      list.push(ev);
    };

    for (const item of mappedResults) {
      const p = item.meta.canonicalPath;
      if (p) {
        if (item.message.toolName === "read" && !item.isFailure) {
          const isFull = item.meta.readOffset === undefined && item.meta.readLimit === undefined && !item.isTruncatedRead;
          pushFileEvent(p, {
            msgIndex: item.msgIndex,
            assistantTurn: item.assistantTurn,
            kind: isFull ? "full-read" : "range-read",
            offset: item.meta.readOffset,
            limit: item.meta.readLimit,
          });
        } else if (item.meta.isFullWrite && !item.isFailure) {
          pushFileEvent(p, { msgIndex: item.msgIndex, assistantTurn: item.assistantTurn, kind: "write" });
        } else if (item.meta.isPartialEdit && !item.isFailure) {
          pushFileEvent(p, { msgIndex: item.msgIndex, assistantTurn: item.assistantTurn, kind: "edit" });
        }
      }
      // Track nested calls (e.g. codemode scripts editing/writing files).
      if (item.message.nestedCalls) {
        for (const nested of item.message.nestedCalls.calls) {
          if (nested.status !== "ok" || !isRecord(nested.arguments)) continue;
          const np = typeof nested.arguments.path === "string"
            ? normalizeToolPath(nested.arguments.path, cwd)
            : "";
          if (!np) continue;
          if (nested.name === "write") {
            pushFileEvent(np, { msgIndex: item.msgIndex, assistantTurn: item.assistantTurn, kind: "write" });
          } else if (nested.name === "edit" || (nested.name === "ast_edit" && nested.arguments.apply === true)) {
            pushFileEvent(np, { msgIndex: item.msgIndex, assistantTurn: item.assistantTurn, kind: "edit" });
          }
        }
      }
    }

    // Determine latest intact read for recently edited files.
    const activeReadEntryIds = new Set<string>();
    for (const [path, events] of fileEvents.entries()) {
      const lastEdit = [...events].reverse().find((e) => e.kind === "edit" || e.kind === "write");
      if (!lastEdit) continue;
      if (assistantTurns - lastEdit.assistantTurn > config.activeEditTurns) continue;
      const lastRead = [...events].reverse().find((e) => e.kind === "full-read" || e.kind === "range-read");
      if (lastRead) {
        const mapped = mappedByMsgIndex.get(lastRead.msgIndex);
        if (mapped && mapped.meta.canonicalPath === path) {
          activeReadEntryIds.add(mapped.entryId);
        }
      }
    }

    // 3. Latest unmasked copy of each textHash for duplicate detection.
    const latestHashIndex = new Map<string, number>();
    for (const item of mappedResults) {
      if (committed.masked.has(item.entryId)) continue;
      latestHashIndex.set(item.textHash, item.msgIndex);
    }

    // 4. Protected recent results (last protectRecentResults tool results).
    const recentProtected = new Set<string>();
    for (let i = mappedResults.length - 1; i >= 0 && recentProtected.size < config.protectRecentResults; i--) {
      recentProtected.add(mappedResults[i].entryId);
    }

    // 5. Undigested burst: newest toolResults after lastDigestionIndex up to undigestedCap tokens.
    const undigestedProtected = new Set<string>();
    let undigestedTokens = 0;
    for (let i = mappedResults.length - 1; i >= 0; i--) {
      const item = mappedResults[i];
      if (item.msgIndex <= lastDigestionIndex) break;
      if (committed.masked.has(item.entryId)) continue;
      if (undigestedTokens + item.rawTokens > config.undigestedCap && undigestedProtected.size > 0) {
        break;
      }
      undigestedTokens += item.rawTokens;
      undigestedProtected.add(item.entryId);
    }

    // 6. Classify every unmasked mapped toolResult into candidates.
    const candidates: Candidate[] = [];
    const lastResultIndex = mappedResults.length > 0 ? mappedResults[mappedResults.length - 1].msgIndex : -1;

    for (const item of mappedResults) {
      if (committed.masked.has(item.entryId)) continue;
      if (item.msgIndex === lastResultIndex) continue; // Never mask the very newest tool result.

      const ageTurns = Math.max(0, assistantTurns - item.assistantTurn);

      // Failure handling: protect latest failure per tool and recent failures strictly;
      // allow older superseded failed bash/lsp results into Tier 2 with elevated pReuse.
      if (item.isFailure) {
        const isLatestFail = latestFailureMsgByTool.get(item.message.toolName) === item.msgIndex;
        const latestToolMsg = latestResultMsgByTool.get(item.message.toolName) ?? item.msgIndex;
        const hasNewerSameTool = latestToolMsg > item.msgIndex;
        const canSupersedeError =
          (item.message.toolName === "bash" || item.message.toolName === "lsp") &&
          !isLatestFail &&
          hasNewerSameTool &&
          ageTurns > config.protectErrorTurns;
        if (!canSupersedeError) continue;

        const stub = formatStub(
          item.recallTargetId,
          item.message.toolName,
          item.meta.targetHint,
          item.rawTokens,
          "superseded error output",
          item.text,
        );
        const stubTokens = estimateTextTokens(stub);
        const saving = item.rawTokens - stubTokens;
        if (saving < config.minMaskSaving) continue;
        candidates.push({
          item,
          tier: 2,
          reason: "superseded error output",
          pReuse: 0.08,
          stub,
          stubTokens,
          saving,
          canTriggerVoluntary: true,
        });
        continue;
      }

      // Check Tier 0 (superseded read / stale by edit).
      let tier0Reason: MaskReason | null = null;
      let canTriggerVoluntary = true;
      if (item.message.toolName === "read" && item.meta.canonicalPath) {
        const events = fileEvents.get(item.meta.canonicalPath) ?? [];
        for (const ev of events) {
          if (ev.msgIndex <= item.msgIndex) continue;
          if (ev.kind === "write") {
            tier0Reason = "superseded by write";
            canTriggerVoluntary = true;
            break;
          }
          if (ev.kind === "full-read") {
            tier0Reason = "superseded by later read";
            canTriggerVoluntary = true;
            break;
          }
          if (ev.kind === "range-read") {
            const itStart = item.meta.readOffset ?? 1;
            const evStart = ev.offset ?? 1;
            const exactSame = ev.offset === item.meta.readOffset && ev.limit === item.meta.readLimit;
            const coversRange =
              item.meta.readLimit !== undefined &&
              ev.limit !== undefined &&
              evStart <= itStart &&
              evStart + ev.limit >= itStart + item.meta.readLimit;
            if (exactSame || coversRange) {
              tier0Reason = "superseded by later read";
              canTriggerVoluntary = true;
              break;
            }
          }
          if (ev.kind === "edit" && tier0Reason === null) {
            tier0Reason = "file changed by later edit";
            canTriggerVoluntary = false;
          }
        }
      }

      const isDuplicate = latestHashIndex.get(item.textHash) !== undefined &&
        latestHashIndex.get(item.textHash)! > item.msgIndex;

      // Determine protection status (Tier 3 = forced-only).
      const isRecentTurn = ageTurns < config.protectTurns;
      const isRecentResult = recentProtected.has(item.entryId);
      const isUndigested = undigestedProtected.has(item.entryId);
      const isRecentRecall = item.message.toolName === "race_recall" && ageTurns < config.protectRecallTurns;
      // Protect the latest read of a recently edited file even after an edit marks it stale-by-edit,
      // unless a later read or whole-file write truly superseded it.
      const isActiveEditedRead =
        activeReadEntryIds.has(item.entryId) &&
        (tier0Reason === null || tier0Reason === "file changed by later edit");

      let tier: number;
      let reason: MaskReason;
      let pReuse: number;

      if (tier0Reason !== null && !isActiveEditedRead) {
        tier = 0;
        reason = tier0Reason;
        pReuse = tier0Reason === "file changed by later edit" ? 0.025 : 0.005;
      } else if (isDuplicate) {
        tier = 1;
        reason = "duplicate output appears later";
        pReuse = 0.005;
        canTriggerVoluntary = true;
      } else if (isRecentTurn || isRecentResult || isUndigested || isRecentRecall || isActiveEditedRead) {
        tier = 3;
        reason = tier0Reason ?? "older tool output";
        pReuse = isActiveEditedRead ? 0.14 : 0.18;
        canTriggerVoluntary = false;
      } else {
        tier = 2;
        reason = "older tool output";
        pReuse = baseReusePrior(item.message.toolName, ageTurns);
        canTriggerVoluntary = true;
      }

      // Keep small intact source files (<350t) unmasked in Tier 2 so we never pay ~280t recall overhead
      // to recover a 30-line source file.
      if (tier === 2 && item.message.toolName === "read" && item.rawTokens < config.minTier2ReadTokens) {
        continue;
      }

      const stub = formatStub(
        item.recallTargetId,
        item.message.toolName,
        item.meta.targetHint,
        item.rawTokens,
        reason,
        item.text,
      );
      const stubTokens = estimateTextTokens(stub);
      const saving = item.rawTokens - stubTokens;
      if (saving < config.minMaskSaving) continue;

      candidates.push({
        item,
        tier,
        reason,
        pReuse,
        stub,
        stubTokens,
        saving,
        canTriggerVoluntary,
      });
    }

    const pricing = resolvePricingRatios(model, config.explicitCacheRatio, input.catalogModel);
    const r = pricing.readRatio;
    const w = pricing.writeRatio;
    const h = config.horizonSteps;
    const prevSentEnd = Math.min(committed.prevSentCount, messages.length);

    const calcReuseRisk = (c: Candidate): number => {
      const expectedRecall = Math.min(c.saving, config.maxExpectedRecallTokens);
      return c.pReuse * ((w + 0.5 * h * r) * expectedRecall + config.recallOverheadTokens);
    };

    const commitCandidate = (c: Candidate) => {
      newlyMasked.set(c.item.entryId, {
        stub: c.stub,
        rawTokens: c.item.rawTokens,
        stubTokens: c.stubTokens,
        tier: c.tier,
        reason: c.reason,
        toolName: c.item.message.toolName,
        recallTargetId: c.item.recallTargetId,
      });
    };

    if (overForced) {
      // Forced cut: land at forcedLandFrac * forcedCeiling.
      const targetView = Math.floor(forcedCeiling * config.forcedLandFrac);
      const ordered = candidates.slice().sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        return (a.pReuse / a.saving) - (b.pReuse / b.saving);
      });
      let projectedView = viewEstTokens;
      let totalSaved = 0;
      let earliestCut = messages.length;
      for (const c of ordered) {
        if (projectedView <= targetView) break;
        commitCandidate(c);
        projectedView -= c.saving;
        totalSaved += c.saving;
        if (c.item.msgIndex < earliestCut) earliestCut = c.item.msgIndex;
      }
      // Sweep remaining profitable Tier 0-2 candidates behind the already-paid prefix break.
      if (earliestCut < messages.length) {
        for (const c of ordered) {
          if (newlyMasked.has(c.item.entryId)) continue;
          if (c.tier > 2 || c.item.msgIndex < earliestCut) continue;
          const marginal = c.saving * (1 + h) * r;
          if (marginal > calcReuseRisk(c)) {
            commitCandidate(c);
            totalSaved += c.saving;
          }
        }
      }
      if (newlyMasked.size > 0) {
        cutDecision = "forced";
        const { resentSurvivingOld, rewriteCost } = computeRewriteMetrics(
          curMsgTokens,
          prevSentEnd,
          earliestCut,
          newlyMasked,
          mappedByMsgIndex,
          r,
          w,
        );
        epochTelemetry = {
          type: "epoch",
          seq,
          kind: "forced",
          newlyMasked: newlyMasked.size,
          tokensSaved: totalSaved,
          resentSurvivingOld,
          rewriteCost,
          netGain: totalSaved * (1 + h) * r - rewriteCost,
          cutFrom: earliestCut,
        };
      }
    } else if (tryCold || tryManual) {
      // Cold cache or explicit manual `/race cut`: C_rewrite = 0; mask all profitable Tier 0-2 candidates.
      let totalSaved = 0;
      let earliestCut = messages.length;
      let totalNet = 0;
      for (const c of candidates) {
        if (c.tier > 2) continue;
        const marginal = c.saving * (w + h * r);
        const risk = calcReuseRisk(c);
        if (!tryManual && marginal <= risk) continue;
        commitCandidate(c);
        totalSaved += c.saving;
        totalNet += marginal - risk;
        if (c.item.msgIndex < earliestCut) earliestCut = c.item.msgIndex;
      }
      if (newlyMasked.size > 0 && (tryManual || totalSaved >= config.minEpochSaving)) {
        cutDecision = tryManual ? "manual" : "cold";
        epochTelemetry = {
          type: "epoch",
          seq,
          kind: cutDecision,
          newlyMasked: newlyMasked.size,
          tokensSaved: totalSaved,
          resentSurvivingOld: 0,
          rewriteCost: 0,
          netGain: totalNet,
          cutFrom: earliestCut,
        };
      } else {
        newlyMasked.clear();
        if (candidates.some((c) => c.tier <= 2)) cutDecision = "refused";
      }
    } else if (tryVoluntary) {
      // Voluntary warm cut: scan suffix cut points using post-cut surviving cached tokens.
      const eligible = candidates
        .filter((c) => c.tier <= 2)
        .filter((c) => {
          const isOld = c.item.msgIndex < prevSentEnd;
          const marginal = isOld ? c.saving * (1 + h) * r : c.saving * (w + h * r);
          return marginal > calcReuseRisk(c);
        })
        .sort((a, b) => a.item.msgIndex - b.item.msgIndex);

      if (eligible.some((c) => c.canTriggerVoluntary)) {
        // Prefix sums of pre-cut tokens in [0 .. prevSentEnd).
        const oldSuffixTokens: number[] = new Array<number>(messages.length + 1).fill(0);
        for (let i = prevSentEnd - 1; i >= 0; i--) {
          oldSuffixTokens[i] = oldSuffixTokens[i + 1] + curMsgTokens[i];
        }

        let bestNet = 0;
        let bestStartIdx = -1;
        let bestSaved = 0;
        let bestResentSurviving = 0;
        let bestRewriteCost = 0;

        for (let start = 0; start < eligible.length; start++) {
          const cutFrom = eligible[start].item.msgIndex;
          // At least one candidate in the chosen suffix must be allowed to trigger a voluntary cut.
          let hasTrigger = false;
          let sumMarginal = 0;
          let sumRisk = 0;
          let totalSaved = 0;
          let oldSaved = 0;

          for (let j = start; j < eligible.length; j++) {
            const c = eligible[j];
            if (c.canTriggerVoluntary) hasTrigger = true;
            const isOld = c.item.msgIndex < prevSentEnd;
            sumMarginal += isOld ? c.saving * (1 + h) * r : c.saving * (w + h * r);
            sumRisk += calcReuseRisk(c);
            totalSaved += c.saving;
            if (isOld) oldSaved += c.saving;
          }
          if (!hasTrigger || totalSaved < config.minEpochSaving) continue;

          const preCutOldFromCut = cutFrom < prevSentEnd ? oldSuffixTokens[cutFrom] : 0;
          // Key algebraic fix: rewrite penalty applies ONLY to post-cut surviving cached tokens.
          const resentSurvivingOld = Math.max(0, preCutOldFromCut - oldSaved);
          const rewriteCost = Math.max(0, w - r) * resentSurvivingOld;
          const netGain = sumMarginal - sumRisk - config.rewriteMargin * rewriteCost;

          // Wilson EOQ batching threshold: avoid micro-cutting every 1-2 turns on high cache-read
          // ratios (e.g. Gemini 25%) when waiting 1-2 more turns yields a larger, cheaper batch.
          const eoqMinBatch = rewriteCost > 0
            ? Math.min(20_000, Math.sqrt((2 * Math.max(800, nextEmaGrowthPerStep) * rewriteCost) / Math.max(0.01, r)))
            : config.minEpochSaving;
          if (totalSaved < Math.max(config.minEpochSaving, eoqMinBatch * 0.75)) continue;

          if (netGain > bestNet) {
            bestNet = netGain;
            bestStartIdx = start;
            bestSaved = totalSaved;
            bestResentSurviving = resentSurvivingOld;
            bestRewriteCost = rewriteCost;
          }
        }

        if (bestStartIdx >= 0) {
          const cutFrom = eligible[bestStartIdx].item.msgIndex;
          for (let j = bestStartIdx; j < eligible.length; j++) {
            commitCandidate(eligible[j]);
          }
          cutDecision = "voluntary";
          epochTelemetry = {
            type: "epoch",
            seq,
            kind: "voluntary",
            newlyMasked: newlyMasked.size,
            tokensSaved: bestSaved,
            resentSurvivingOld: bestResentSurviving,
            rewriteCost: bestRewriteCost,
            netGain: bestNet,
            cutFrom,
          };
        } else {
          cutDecision = "refused";
        }
      }
    }
  }

  // Merge committed + newlyMasked for this request's view.
  const effectiveMasked = newlyMasked.size > 0
    ? new Map<string, MaskedStubRecord>([...committed.masked.entries(), ...newlyMasked.entries()])
    : committed.masked;

  const applied = applyCommittedStubs(messages, projection, effectiveMasked);
  const finalMessages = applied.messages;

  // Compute post-cut view tokens and exact prefix match against previous request.
  let postViewTokens = viewEstTokens;
  if (newlyMasked.size > 0) {
    let newlySaved = 0;
    for (const rec of newlyMasked.values()) {
      newlySaved += Math.max(0, rec.rawTokens - rec.stubTokens);
    }
    postViewTokens = Math.max(0, viewEstTokens - newlySaved);
  }

  const nextHashes = finalMessages.map(hashAgentMessage);
  let prefixChangedAt: number | null = null;
  const commonLen = Math.min(committed.prevSentHashes.length, nextHashes.length);
  for (let i = 0; i < commonLen; i++) {
    if (committed.prevSentHashes[i] !== nextHashes[i]) {
      prefixChangedAt = i;
      break;
    }
  }
  if (prefixChangedAt === null && nextHashes.length < committed.prevSentHashes.length) {
    prefixChangedAt = nextHashes.length;
  }
  const prefixUnchanged = committed.prevSentHashes.length === 0 || prefixChangedAt === null;
  const prefixBreak = committed.prevSentHashes.length > 0 && !prefixUnchanged;

  const addedRecord: Record<string, MaskedStubRecord> = {};
  for (const [k, v] of newlyMasked.entries()) {
    addedRecord[k] = v;
  }

  const nextLastLandedTokens =
    newlyMasked.size > 0
      ? postViewTokens
      : committed.lastLandedTokens > 0
        ? committed.lastLandedTokens
        : postViewTokens;

  const nextModelCalls = committed.modelCalls + 1;
  const nextLastVoluntaryCutCall =
    cutDecision === "voluntary" ? nextModelCalls : committed.lastVoluntaryCutCall;

  const staged: StagedEpochCommit = {
    delta: {
      added: addedRecord,
      lastLandedTokens: nextLastLandedTokens,
      modelCalls: nextModelCalls,
      emaGrowthPerStep: Math.round(nextEmaGrowthPerStep),
      kind: cutDecision,
    },
    nextLastLandedTokens,
    nextModelCalls,
    nextEmaGrowthPerStep,
    nextLastVoluntaryCutCall,
    nextPrevSentCount: finalMessages.length,
    nextPrevSentHashes: nextHashes,
    cutDecision,
    prefixBreak,
    epochTelemetry,
  };

  const requestTelemetry: RequestTelemetry = {
    type: "request",
    seq,
    model: modelLabel,
    policy: config.policy,
    rawEstTokens,
    viewEstTokens: postViewTokens,
    maskedCount: applied.activeMaskedCount,
    maskedTokensSaved: applied.activeTokensSaved,
    prefixUnchanged,
    prefixChangedAt,
    cacheCold,
    cutDecision,
  };

  return {
    messages: finalMessages,
    changed: applied.changed,
    staged,
    requestTelemetry,
  };
}

function computeRewriteMetrics(
  curMsgTokens: number[],
  prevSentEnd: number,
  cutFrom: number,
  newlyMasked: Map<string, MaskedStubRecord>,
  mappedByMsgIndex: Map<number, MappedToolResult>,
  r: number,
  w: number,
): { resentSurvivingOld: number; rewriteCost: number } {
  let preCutOld = 0;
  let oldSaved = 0;
  for (let i = cutFrom; i < prevSentEnd; i++) {
    preCutOld += curMsgTokens[i];
    const mapped = mappedByMsgIndex.get(i);
    if (mapped) {
      const rec = newlyMasked.get(mapped.entryId);
      if (rec) oldSaved += Math.max(0, rec.rawTokens - rec.stubTokens);
    }
  }
  const resentSurvivingOld = Math.max(0, preCutOld - oldSaved);
  return {
    resentSurvivingOld,
    rewriteCost: Math.max(0, w - r) * resentSurvivingOld,
  };
}

export function applyStagedCommit(state: CommittedEngineState, staged: StagedEpochCommit): void {
  state.stats.requests++;
  if (staged.prefixBreak) state.stats.prefixBreaks++;
  if (staged.cutDecision === "refused") state.stats.epochsRefused++;

  const addedEntries = Object.entries(staged.delta.added);
  if (addedEntries.length > 0) {
    for (const [id, rec] of addedEntries) {
      state.masked.set(id, rec);
    }
    state.stats.epochs++;
    if (staged.cutDecision === "voluntary") state.stats.voluntaryEpochs++;
    else if (staged.cutDecision === "cold") state.stats.coldEpochs++;
    else if (staged.cutDecision === "forced") state.stats.forcedEpochs++;
    else if (staged.cutDecision === "manual") state.stats.manualEpochs++;
  }

  state.lastLandedTokens = staged.nextLastLandedTokens;
  state.modelCalls = staged.nextModelCalls;
  state.emaGrowthPerStep = staged.nextEmaGrowthPerStep;
  state.lastVoluntaryCutCall = staged.nextLastVoluntaryCutCall;
  state.prevSentCount = staged.nextPrevSentCount;
  state.prevSentHashes = staged.nextPrevSentHashes;
}
