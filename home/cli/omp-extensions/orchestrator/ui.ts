import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { EvidenceCheckSnapshot, EvidenceState } from "../../pi-extensions/orchestrator/evidence.ts";
import { nestedCountParts, nestedWrapperState, type NestedCallSummary } from "../../pi-extensions/orchestrator/policy.ts";
import type { HandoffAction } from "../../pi-extensions/orchestrator/protocol.ts";

export const TRANSITION_RECEIPT_TYPE = "orchestrator.transition.v1";
export const NESTED_RECEIPT_TYPE = "orchestrator.nested.v1";
export const VERIFICATION_ENTRY_TYPE = "orchestrator.verification.v1";

export interface HandoffToolDetails {
	action: HandoffAction;
	accepted: boolean;
	summary?: string;
	steps?: string[];
	verification?: string[];
	replanTriggers?: string[];
	skipReview?: boolean;
	mandatory?: boolean;
	reason?: string;
	checksRun?: string[];
	error?: string;
}

export interface TransitionReceiptDetails {
	kind: "auto-replan" | "fallback-review" | "recheck" | "repair";
	failures?: number;
	finalReview?: boolean;
}

export interface NestedReceiptDetails {
	kind: "nested-summary";
	message: string;
	summary: NestedCallSummary;
}
export interface VerificationEntryData {
	status: EvidenceState;
	reason: string;
	checks: EvidenceCheckSnapshot[];
	deployStatus?: EvidenceState;
	reviewRequired: boolean;
	reviewed: boolean;
	operatorBlocked: boolean;
	cycleLimit?: {
		reviews: number;
		maxReviews: number;
		repairs: number;
		maxRepairs: number;
		handoffs: number;
		maxHandoffs: number;
	};
}

interface ThemeLike {
	fg?: (token: string, text: string) => string;
	bold?: (text: string) => string;
}

function fg(theme: ThemeLike | undefined, token: string, text: string): string {
	return typeof theme?.fg === "function" ? theme.fg(token, text) : text;
}

function bold(theme: ThemeLike | undefined, text: string): string {
	return typeof theme?.bold === "function" ? theme.bold(text) : text;
}

function clip(text: string, width: number): string {
	if (width <= 0) return "";
	return text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text;
}

function rowsRenderer(lines: string[]) {
	return {
		render(width: number) {
			return lines.map((line) => clip(line, Math.max(20, width)));
		},
	};
}

export function registerOrchestratorRenderers(pi: ExtensionAPI): void {
	if (typeof pi.registerMessageRenderer !== "function") return;

	pi.registerMessageRenderer(TRANSITION_RECEIPT_TYPE, (message: unknown, _options: unknown, theme: unknown) => {
		const t = theme as ThemeLike | undefined;
		const details = (message as { details?: TransitionReceiptDetails } | undefined)?.details;
		let label = "Orchestrator";
		let note = "";
		let tone = "accent";
		if (details?.kind === "auto-replan") {
			label = "Auto-replan → Planner";
			note = details.failures ? `${details.failures} consecutive failures` : "consecutive failures";
			tone = "warning";
		} else if (details?.kind === "recheck") {
			label = "Recheck → Executor";
			note = "refresh stale evidence";
			tone = "warning";
		} else if (details?.kind === "repair") {
			label = "Repair → Executor";
			note = "failed check repair";
			tone = "warning";
		} else if (details?.kind === "fallback-review") {
			label = details.finalReview ? "Final review → Planner" : "Review → Planner";
			note = "verify completed changes";
			tone = "accent";
		}
		const line = `${fg(t, tone, bold(t, label))}${note ? fg(t, "muted", ` · ${note}`) : ""}`;
		return rowsRenderer([line]);
	});

	pi.registerMessageRenderer(NESTED_RECEIPT_TYPE, (message: unknown, _options: unknown, theme: unknown) => {
		const t = theme as ThemeLike | undefined;
		const details = (message as { details?: NestedReceiptDetails } | undefined)?.details;
		if (!details?.summary) {
			const content = String((message as { content?: unknown } | undefined)?.content ?? "");
			return rowsRenderer([fg(t, "muted", content)]);
		}
		const state = nestedWrapperState(details.summary);
		const parts = nestedCountParts(details.summary);
		const tone = state === "failed" ? "error" : state === "recovered" ? "warning" : "muted";
		const header = `${fg(t, tone, bold(t, `Nested calls (${state})`))} ${fg(t, "muted", parts.join(" · "))}`;
		return rowsRenderer([header]);
	});

	pi.registerMessageRenderer(VERIFICATION_ENTRY_TYPE, (message: unknown, options: unknown, theme: unknown) => {
		const t = theme as ThemeLike | undefined;
		const expanded = Boolean((options as { expanded?: boolean } | undefined)?.expanded);
		const details = (message as { details?: VerificationEntryData } | undefined)?.details;
		if (!details) {
			return rowsRenderer([fg(t, "warning", "Orchestrator: verification incomplete")]);
		}
		const tone = details.status === "failed" ? "error" : "warning";
		const badge = fg(t, tone, bold(t, `Orchestrator: not verified (${details.status})`));
		const lines = [`${badge} ${fg(t, "muted", `— ${details.reason}`)}`];
		if (expanded && details.checks.length > 0) {
			for (const check of details.checks) {
				const mark = check.status === "passed" ? "✓" : check.status === "failed" ? "✗" : "○";
				const cTone = check.status === "passed" ? "success" : check.status === "failed" ? "error" : "warning";
				lines.push(`  ${fg(t, cTone, mark)} ${check.label} ${fg(t, "dim", `(${check.status})`)}`);
			}
		}
		if (details.cycleLimit) {
			const { reviews, maxReviews, repairs, maxRepairs, handoffs, maxHandoffs } = details.cycleLimit;
			lines.push(
				fg(
					t,
					"muted",
					`  Cycle limit: reviews ${reviews}/${maxReviews}, repairs ${repairs}/${maxRepairs}, handoffs ${handoffs}/${maxHandoffs}`,
				),
			);
		}
		return rowsRenderer(lines);
	});
}

export function createHandoffRenderers() {
	return {
		renderCall(args: unknown, _options: unknown, theme: unknown) {
			const t = theme as ThemeLike | undefined;
			const data = (args ?? {}) as Record<string, unknown>;
			const action = String(data.action ?? "execute");
			const summary = typeof data.summary === "string" ? data.summary : typeof data.reason === "string" ? data.reason : "";
			const title =
				action === "execute"
					? "Planner → Executor"
					: action === "review"
						? "Executor → Planner review"
						: "Executor → Planner (replan)";
			return rowsRenderer([`${fg(t, "accent", bold(t, title))}${summary ? fg(t, "muted", ` · ${summary}`) : ""}`]);
		},
		renderResult(result: unknown, options: unknown, theme: unknown) {
			const t = theme as ThemeLike | undefined;
			const expanded = Boolean((options as { expanded?: boolean } | undefined)?.expanded);
			const details = (result as { details?: HandoffToolDetails } | undefined)?.details;
			if (!details) return undefined;
			if (!details.accepted) {
				return rowsRenderer([fg(t, "error", `Rejected (${details.action}): ${details.error ?? "invalid handoff"}`)]);
			}
			const lines: string[] = [];
			if (details.action === "execute") {
				const flags = [
					details.skipReview ? "skipReview" : "review",
					...(details.mandatory ? ["mandatory"] : []),
				].join(", ");
				lines.push(
					`${fg(t, "success", bold(t, "Execution Brief"))} ${fg(t, "muted", `(${flags})`)}` +
						(details.summary ? ` — ${details.summary}` : ""),
				);
				if (expanded) {
					for (const [i, step] of (details.steps ?? []).entries()) {
						lines.push(`  ${i + 1}. ${step}`);
					}
					for (const check of details.verification ?? []) {
						lines.push(`  ${fg(t, "accent", "check:")} ${check}`);
					}
				}
			} else if (details.action === "review") {
				lines.push(`${fg(t, "accent", bold(t, "Handoff → Review"))} ${details.summary ?? ""}`.trim());
			} else {
				lines.push(`${fg(t, "warning", bold(t, "Replan requested"))} ${details.reason ?? ""}`.trim());
			}
			return rowsRenderer(lines);
		},
	};
}
