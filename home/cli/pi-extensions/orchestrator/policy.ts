import type { EvidenceState } from "./evidence.ts";
import type { Phase } from "./protocol.ts";

export const ROUTE_ENTRY = "orchestrator.route.v1";
export const ACCEPTANCE_ENTRY = "orchestrator.acceptance.v1";
export const policies = ["standard", "direct", "isolated", "adaptive"] as const;
export type Policy = (typeof policies)[number];
export type Route = "direct" | "delegated" | "warm" | "isolated";

export function policy(value: unknown): Policy {
	return policies.find(p => p === value) ?? "standard";
}

/** Live policy is explicitly selected. Shadow recommendations are never an input. */
export function chooseRoute(mode: Policy, input: {
	contextTokens: number; hit: number | null; plannerGap: number; selfContained: boolean;
	steps: number; checks: number; initial: boolean; mandatory: boolean;
}): Route {
	if (mode === "direct") return "direct";
	const warm = input.hit !== null && input.hit >= 75 && input.plannerGap <= 2;
	const canIsolate = input.selfContained && input.initial && !input.mandatory;
	if (mode === "isolated" && canIsolate) return "isolated";
	if (mode === "adaptive" && !warm && input.contextTokens >= 200_000) {
		if (input.steps === 1 && input.checks === 1 && !input.mandatory) return "direct";
		if (canIsolate) return "isolated";
	}
	return warm ? "warm" : "delegated";
}

export type Recovery = "pause" | "review" | "recheck" | "repair" | "settle";
export interface RecoveryInput {
	phase: Phase;
	status: EvidenceState;
	hasWork: boolean;
	reviewable: boolean;
	needsReview: boolean;
	reviewed: boolean;
	reviewRetried: boolean;
	canReview: boolean;
	staleOnly: boolean;
	canRecheck: boolean;
	canRepair: boolean;
	operatorBlocked: boolean;
}

/** One decision per settlement, never a dispatch of the brief's text. */
export function recover(s: RecoveryInput): Recovery {
	if (s.phase === "review") {
		return !s.reviewed && s.hasWork && s.reviewable && !s.reviewRetried && s.canReview ? "review" : "settle";
	}
	if (!s.hasWork && s.status !== "passed") return "pause";
	if (s.phase === "execute" && !s.operatorBlocked) {
		if (s.staleOnly && s.canRecheck) return "recheck";
		if (s.status === "failed" && s.canRepair) return "repair";
	}
	if (s.needsReview && s.canReview && s.reviewable && s.hasWork) return "review";
	if (s.operatorBlocked || s.status === "blocked") return "pause";
	if (s.status !== "passed" && s.reviewable && s.canReview && !s.staleOnly) return "review";
	return "settle";
}

export type ToolCategory = "benign" | "blocked" | "cancelled" | "failed" | "passed";
export function category(failure: "none" | "benign" | "real", details: unknown): ToolCategory {
	if (failure === "none") return "passed";
	const status = (details as { status?: unknown } | null)?.status;
	if (status === "cancelled" || status === "canceled") return "cancelled";
	if (status === "denied" || status === "unavailable" || status === "locked" || status === "auth_failed") return "blocked";
	return failure === "benign" ? "benign" : "failed";
}

export type NestedWrapperState = "ok" | "recovered" | "partial_failure" | "failed";

export interface NestedCallSummary {
	total: number;
	succeeded: number;
	failed: number;
	recovered: number;
	unresolved: number;
	blocked: number;
	cancelled: number;
	benign: number;
	unknown: number;
	outerIsError: boolean;
	byStatus: Record<string, number>;
	byTool: Record<string, number>;
	byErrorKind: Record<string, number>;
}

export interface ObservedNestedCall {
	id?: string;
	toolName: string;
	category: ToolCategory;
	status: string;
	errorKind?: string;
	/** Strictly in-memory canonical [toolName, args] key for explicit retry proof; never emitted. */
	retryKey?: string;
	/** Completion sequence among live child events (calls[] itself is START order). */
	seq?: number;
}

const TOOL_ALIASES: Record<string, string> = {
	mcp__tyler__tyler_call: "tyler_call",
	mcp__tyler__call: "tyler_call",
	mcp__tyler__tyler_help: "tyler_help",
	mcp__tyler__help: "tyler_help",
	mcp__tyler__tyler_vault_status: "tyler_vault_status",
	mcp__tyler__vault_status: "tyler_vault_status",
};

const SAFE_TOOL_NAMES = new Set([
	"bash",
	"shell",
	"read",
	"edit",
	"write",
	"ast_edit",
	"ast_grep",
	"ls",
	"find",
	"grep",
	"code_search",
	"code_summary",
	"tool_search",
	"session_search",
	"race_recall",
	"web_fetch",
	"web_search",
	"context7",
	"nixos",
	"lsp",
	"subagent",
	"codemode",
	"elevate",
	"ask_user",
	"work_plan",
	"orchestrator_handoff",
	"tyler_help",
	"tyler_call",
	"tyler_vault_status",
	"gws",
	"email-send",
	"chat-send",
	"other",
]);

const STATUS_ALIASES: Record<string, string> = {
	canceled: "cancelled",
	policy_denied: "denied",
};

const SAFE_STATUSES = new Set([
	"ok",
	"success",
	"passed",
	"recovered",
	"error",
	"failed",
	"timeout",
	"blocked",
	"denied",
	"cancelled",
	"unavailable",
	"locked",
	"auth_failed",
	"benign",
	"unknown",
]);

const SAFE_ERROR_KINDS = new Set([
	"invalid_argument",
	"action_failed",
	"policy_denied",
	"io_error",
	"timeout",
	"cancelled",
	"rate_limit",
	"unavailable",
	"conflict",
	"error",
	"unknown",
]);

const ERROR_KIND_ALIASES: Record<string, string> = {
	canceled: "cancelled",
	validation: "invalid_argument",
	validation_error: "invalid_argument",
	invalid_args: "invalid_argument",
	invalid_params: "invalid_argument",
	invalid_input: "invalid_argument",
	bad_request: "invalid_argument",
	denied: "policy_denied",
	blocked: "policy_denied",
	permission: "policy_denied",
	permission_denied: "policy_denied",
	forbidden: "policy_denied",
	unauthorized: "policy_denied",
	auth_failed: "policy_denied",
	locked: "policy_denied",
	not_found: "io_error",
	enoent: "io_error",
	eacces: "io_error",
	eio: "io_error",
	network: "io_error",
	connection_error: "io_error",
	failed: "action_failed",
};

const ERROR_PATTERNS: readonly (readonly [RegExp, string])[] = [
	[/\b(?:invalid[_ ]arg(?:ument)?s?|invalid[_ ]param(?:eter)?s?|validation failed|missing required|unknown argument|unexpected argument|schema validation)\b/i, "invalid_argument"],
	[/\b(?:policy[_ ]denied|permission denied|not allowed|blocked|forbidden|unauthorized|auth[_ ]failed|access denied|approval required|operator denied|locked)\b/i, "policy_denied"],
	[/\b(?:timed? ?out|deadline exceeded|etimedout)\b/i, "timeout"],
	[/\b(?:cancel(?:l?ed)?|aborted)\b/i, "cancelled"],
	[/\b(?:rate[_ ]limit|too many requests|429|quota exceeded)\b/i, "rate_limit"],
	[/\b(?:unavailable|service unavailable|503|temporarily unavailable|busy)\b/i, "unavailable"],
	[/\b(?:conflict|already exists|409|stale|precondition failed)\b/i, "conflict"],
	[/\b(?:enoent|eio|epipe|econnrefused|econnreset|no such file|failed to read|failed to write|i\/o error|io_error|network error|connection refused|broken pipe)\b/i, "io_error"],
	[/\b(?:action[_ ]failed|command exited with code|exit(?:ed)? (?:with )?(?:status|code) [1-9]|execution failed)\b/i, "action_failed"],
];

function normalizeToolName(raw: unknown): string {
	if (typeof raw !== "string") return "other";
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	const aliased = TOOL_ALIASES[lower] ?? trimmed;
	return SAFE_TOOL_NAMES.has(aliased) ? aliased : "other";
}

function normalizeStatus(raw: unknown): string {
	if (typeof raw !== "string") return "unknown";
	const lower = raw.trim().toLowerCase();
	const aliased = STATUS_ALIASES[lower] ?? lower;
	return SAFE_STATUSES.has(aliased) ? aliased : "unknown";
}

/**
 * Map known machine codes and safe error patterns to a fixed allowlist bucket.
 * Never returns or retains free-form error text, args, or previews.
 */
export function classifyNestedErrorKind(status: string, rawKind?: unknown, rawError?: unknown): string {
	// 1. Explicit machine code takes precedence.
	if (typeof rawKind === "string") {
		const lower = rawKind.trim().toLowerCase();
		const mapped = ERROR_KIND_ALIASES[lower] ?? lower;
		if (SAFE_ERROR_KINDS.has(mapped) && mapped !== "unknown" && mapped !== "error") return mapped;
	}
	// 2. Fixed patterns over free-form error text (strictly in memory; never retained)
	//    refine generic status strings like "failed" / "error" (e.g. ENOENT -> io_error).
	if (typeof rawError === "string" && rawError.trim()) {
		for (const [re, bucket] of ERROR_PATTERNS) {
			if (re.test(rawError)) return bucket;
		}
	}
	// 3. Fall back to bounded status alias mapping.
	if (typeof status === "string") {
		const lower = status.trim().toLowerCase();
		const mapped = ERROR_KIND_ALIASES[lower] ?? lower;
		if (SAFE_ERROR_KINDS.has(mapped) && mapped !== "unknown" && mapped !== "error") return mapped;
	}
	if (status === "error") return "error";
	return "unknown";
}

export function canonicalRetryKey(toolName: string, input: unknown): string | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const stable = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(stable);
		if (value && typeof value === "object") {
			const out: Record<string, unknown> = {};
			for (const k of Object.keys(value as Record<string, unknown>).sort()) {
				out[k] = stable((value as Record<string, unknown>)[k]);
			}
			return out;
		}
		return value;
	};
	try {
		return JSON.stringify([normalizeToolName(toolName), stable(input)]);
	} catch {
		return undefined;
	}
}

function statusToCategory(status: string, isError: boolean): ToolCategory | "recovered" | "unknown" {
	switch (status) {
		case "recovered":
			return "recovered";
		case "cancelled":
			return "cancelled";
		case "blocked":
		case "denied":
		case "unavailable":
		case "locked":
		case "auth_failed":
			return "blocked";
		case "benign":
			return "benign";
		case "error":
		case "failed":
		case "timeout":
			return "failed";
		case "ok":
		case "success":
		case "passed":
			return "passed";
		default:
			return isError ? "failed" : "unknown";
	}
}

function incCount(map: Record<string, number>, key: string): void {
	map[key] = (map[key] ?? 0) + 1;
}

interface MergedRecord {
	toolName: string;
	category: ToolCategory | "recovered" | "unknown";
	status: string;
	errorKind?: string;
	explicitRecovered: boolean;
	retryKey?: string;
	seq?: number;
}

function mergeChildAndCall(
	child: ObservedNestedCall | undefined,
	rawCall: Record<string, unknown> | undefined,
): MergedRecord {
	const rawName = rawCall ? (rawCall.toolName ?? rawCall.tool ?? rawCall.name) : child?.toolName;
	const toolName = normalizeToolName(rawName ?? child?.toolName);
	const rawStatus = rawCall?.status;
	const callStatus = normalizeStatus(rawStatus);
	const callIsError = rawCall?.isError === true;
	const explicitRecovered = rawCall?.recovered === true || callStatus === "recovered";
	const rawKind = rawCall ? (rawCall.errorKind ?? rawCall.errorType ?? rawCall.code ?? rawCall.kind) : undefined;
	const rawError = rawCall ? rawCall.error : undefined;

	let category: ToolCategory | "recovered" | "unknown";
	let status: string;
	if (child) {
		const callCat = statusToCategory(callStatus, callIsError);
		// Observed child dispositions (benign, blocked, cancelled, failed) come
		// from live hooks and take precedence over coarser details.calls strings
		// (e.g. a benign grep exit-1 logged as status:"error"). However, if the
		// child appeared to pass while details.calls explicitly reports an error,
		// do not hide the wrapper error.
		if (child.category === "passed" && (callCat === "failed" || callCat === "blocked" || callCat === "cancelled")) {
			category = callCat;
			status = callStatus === "unknown" && callIsError ? "error" : callStatus;
		} else {
			category = explicitRecovered && child.category === "failed" ? "recovered" : child.category;
			status = explicitRecovered && child.category === "failed"
				? "recovered"
				: callStatus !== "unknown" && child.category === "failed"
					? callStatus
					: normalizeStatus(child.status);
		}
	} else {
		category = statusToCategory(callStatus, callIsError);
		status = callStatus === "unknown" && callIsError ? "error" : callStatus;
	}

	const needsKind = category === "failed" || category === "blocked" || category === "cancelled" || category === "recovered";
	let errorKind: string | undefined;
	if (needsKind) {
		const childKind = child?.errorKind;
		const callKind = classifyNestedErrorKind(status, rawKind, rawError);
		const isGeneric = (k?: string) => !k || k === "unknown" || k === "error" || k === "action_failed";
		errorKind = !isGeneric(childKind) ? childKind : !isGeneric(callKind) ? callKind : (childKind ?? callKind);
	}

	return {
		toolName,
		category,
		status,
		errorKind,
		explicitRecovered: explicitRecovered || category === "recovered",
		retryKey: child?.retryKey,
		seq: child?.seq,
	};
}

/**
 * Compute a strictly bounded, sanitized summary of nested tool calls inside a
 * codemode wrapper. Never emits raw args, previews, tool outputs, paths,
 * arbitrary tool names, or raw error text.
 *
 * Recovery is NEVER guessed from tool names or clipped args previews (and
 * `details.calls[]` is start-ordered). A call is marked recovered only with
 * explicit proof (`recovered: true` / `status: "recovered"`, or a live
 * ObservedNestedCall whose exact canonical input succeeded at a later
 * completion sequence), and NEVER reported as wrapper-recovered when
 * `outerIsError` is true.
 */
export function summarizeNestedCalls(
	outerIsError: boolean,
	details: unknown,
	observedChildren?: readonly ObservedNestedCall[],
): NestedCallSummary | undefined {
	const rawCalls =
		details && typeof details === "object" && !Array.isArray(details)
			? (details as { calls?: unknown }).calls
			: undefined;

	const callList = Array.isArray(rawCalls)
		? rawCalls.filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object" && !Array.isArray(c)))
		: [];
	const children = observedChildren ?? [];

	if (callList.length === 0 && children.length === 0) return undefined;

	const records: MergedRecord[] = [];
	const callListHasIds = callList.some((r) => typeof r.id === "string" && r.id.length > 0);
	if (callList.length === 0) {
		for (const child of children) {
			records.push(mergeChildAndCall(child, undefined));
		}
	} else if (callListHasIds) {
		const childById = new Map<string, ObservedNestedCall>();
		for (const child of children) {
			if (child.id) childById.set(child.id, child);
		}
		const consumedIds = new Set<string>();
		for (const rec of callList) {
			const id = typeof rec.id === "string" && rec.id ? rec.id : undefined;
			let matched: ObservedNestedCall | undefined;
			if (id && childById.has(id) && !consumedIds.has(id)) {
				matched = childById.get(id);
				consumedIds.add(id);
			}
			records.push(mergeChildAndCall(matched, rec));
		}
		// Append unconsumed live children (e.g. pre-execution blocked children
		// omitted from details.calls) without double-counting matched IDs.
		for (const child of children) {
			if (child.id && consumedIds.has(child.id)) continue;
			records.push(mergeChildAndCall(child, undefined));
		}
	} else {
		// details.calls has no IDs: match 1-to-1 to the earliest unconsumed live
		// child with the same normalized tool name so dispositions are preserved
		// without double-counting. Only append extra blocked children that could
		// not have been in details.calls.
		const consumed = new Array<boolean>(children.length).fill(false);
		for (const rec of callList) {
			const callTool = normalizeToolName(rec.toolName ?? rec.tool ?? rec.name);
			let matchedIdx = -1;
			for (let i = 0; i < children.length; i++) {
				if (!consumed[i] && normalizeToolName(children[i]!.toolName) === callTool) {
					matchedIdx = i;
					break;
				}
			}
			if (matchedIdx >= 0) {
				consumed[matchedIdx] = true;
				records.push(mergeChildAndCall(children[matchedIdx], rec));
			} else {
				records.push(mergeChildAndCall(undefined, rec));
			}
		}
		if (children.length > callList.length) {
			for (let i = 0; i < children.length; i++) {
				if (!consumed[i] && children[i]!.category === "blocked") {
					records.push(mergeChildAndCall(children[i], undefined));
				}
			}
		}
	}

	// Compute latest passing completion sequence per exact canonical retryKey
	// strictly from live ObservedNestedCall records (never clipped previews,
	// never tool names alone, never start-order details.calls).
	const latestPassSeq = new Map<string, number>();
	for (const rec of records) {
		if (rec.category === "passed" && rec.retryKey && rec.seq !== undefined) {
			const prev = latestPassSeq.get(rec.retryKey);
			if (prev === undefined || rec.seq > prev) latestPassSeq.set(rec.retryKey, rec.seq);
		}
	}

	const summary: NestedCallSummary = {
		total: records.length,
		succeeded: 0,
		failed: 0,
		recovered: 0,
		unresolved: 0,
		blocked: 0,
		cancelled: 0,
		benign: 0,
		unknown: 0,
		outerIsError,
		byStatus: {},
		byTool: {},
		byErrorKind: {},
	};

	for (const rec of records) {
		incCount(summary.byStatus, rec.status);
		incCount(summary.byTool, rec.toolName);
		const retryPassedLater =
			!outerIsError &&
			rec.category === "failed" &&
			Boolean(rec.retryKey && rec.seq !== undefined && (latestPassSeq.get(rec.retryKey) ?? -1) > rec.seq);
		const isRecovered = !outerIsError && (rec.explicitRecovered || retryPassedLater);

		switch (rec.category) {
			case "passed":
				summary.succeeded++;
				break;
			case "benign":
				summary.benign++;
				break;
			case "unknown":
				summary.unknown++;
				break;
			case "blocked":
				summary.blocked++;
				summary.failed++;
				if (rec.errorKind) incCount(summary.byErrorKind, rec.errorKind);
				break;
			case "cancelled":
				summary.cancelled++;
				summary.failed++;
				if (rec.errorKind) incCount(summary.byErrorKind, rec.errorKind);
				break;
			case "recovered":
			case "failed":
				summary.failed++;
				if (isRecovered) summary.recovered++;
				else summary.unresolved++;
				if (rec.errorKind) incCount(summary.byErrorKind, rec.errorKind);
				break;
		}
	}

	return summary;
}

export function nestedWrapperState(summary: NestedCallSummary): NestedWrapperState {
	if (summary.unresolved > 0 || summary.blocked > 0 || summary.cancelled > 0) {
		return summary.outerIsError ? "failed" : "partial_failure";
	}
	if (summary.recovered > 0) {
		return summary.outerIsError ? "failed" : "recovered";
	}
	return summary.outerIsError ? "failed" : "ok";
}

export function hasNestedIssues(summary: NestedCallSummary): boolean {
	return summary.failed > 0 || summary.blocked > 0 || summary.cancelled > 0;
}

export function nestedCountParts(summary: NestedCallSummary): string[] {
	return [
		`${summary.succeeded}/${summary.total} ok`,
		...(summary.unresolved > 0 ? [`${summary.unresolved} unresolved`] : []),
		...(summary.recovered > 0 ? [`${summary.recovered} recovered`] : []),
		...(summary.blocked > 0 ? [`${summary.blocked} blocked`] : []),
		...(summary.cancelled > 0 ? [`${summary.cancelled} cancelled`] : []),
		...(summary.benign > 0 ? [`${summary.benign} benign`] : []),
		...(summary.unknown > 0 ? [`${summary.unknown} unknown`] : []),
	];
}

function sortedCountPairs(counts: Record<string, number>, maxItems = 6): string {
	return Object.entries(counts)
		.sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
		.slice(0, maxItems)
		.map(([k, v]) => `${k}:${v}`)
		.join(", ");
}

export function formatNestedSummary(summary: NestedCallSummary): string {
	const state = nestedWrapperState(summary);
	const label = state === "partial_failure" ? "partial failure" : state;
	const counts = nestedCountParts(summary).join(", ");
	const kinds = Object.keys(summary.byErrorKind).length > 0 ? ` [${sortedCountPairs(summary.byErrorKind)}]` : "";
	const action =
		state === "recovered"
			? "Explicitly recovered inside wrapper; verify final state before retrying."
			: "Inspect failed step kind before retrying; never auto-retry side effects.";
	return `Orchestrator: codemode nested ${label} (${counts})${kinds}. ${action}`;
}
