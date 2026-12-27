import type {
	AgentToolResult,
	ExtensionAPI,
	Theme,
	ThemeColor,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";

type HandoffRenderContext = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];
import {
	stripTerminalSequences,
	truncateToWidth,
	wrapTextWithAnsi,
	type Component,
} from "@earendil-works/pi-tui";
import { FrameViewport, sectionRule, toolFrame } from "../lib/tool-frame.ts";
import type { HandoffAction } from "./protocol.ts";
import type { EvidenceCheckSnapshot, EvidenceState } from "./evidence.ts";
import { nestedCountParts, nestedWrapperState, type NestedCallSummary } from "./policy.ts";

export const TRANSITION_RECEIPT_TYPE = "orchestrator.receipt.v1";
export const NESTED_RECEIPT_TYPE = "orchestrator.nested.v1";
export const VERIFICATION_ENTRY_TYPE = "orchestrator.verification.v1";

export type VerificationCheckItem = EvidenceCheckSnapshot;

export interface VerificationEntryData {
	status: EvidenceState;
	reason: string;
	checks: VerificationCheckItem[];
	extensionCheck: boolean;
	extensionStatus?: EvidenceState;
	deployStatus?: EvidenceState;
	runtimeMissing?: boolean;
	reviewMissing?: boolean;
	limit?: {
		reviews: number;
		maxReviews: number;
		repairs: number;
		maxRepairs: number;
		handoffs: number;
		maxHandoffs: number;
	};
}

export interface HandoffToolDetails {
	action: HandoffAction;
	accepted: boolean;
	error?: string;
	summary?: string;
	steps?: string[];
	verification?: string[];
	replanTriggers?: string[];
	skipReview?: boolean;
	mandatory?: boolean;
	reason?: string;
	checksRun?: string[];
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

interface RenderState {
	view?: FrameViewport;
}

const EMPTY: Component = { render: () => [], invalidate() {} };

function clean(text: string): string {
	return stripTerminalSequences(text).replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim();
}

function clip(text: string, max: number): string {
	const normalized = clean(text);
	if (normalized.length <= max) return normalized;
	return `${normalized.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
	return `${count} ${count === 1 ? singular : pluralWord}`;
}

function bulletLine(
	theme: Theme,
	dotTone: ThemeColor,
	verbTone: ThemeColor,
	label: string,
	tail?: string,
	options?: { glyph?: string; bold?: boolean },
): string {
	const glyph = options?.glyph ?? "↳";
	const labelText = options?.bold ? theme.bold(theme.fg(verbTone, label)) : theme.fg(verbTone, label);
	const parts = [theme.fg(dotTone, glyph), labelText];
	if (tail) parts.push(theme.fg("muted", tail));
	return parts.join(" ");
}

function actionHeading(action: string | undefined): string {
	if (action === "replan") return "Replan";
	if (action === "review") return "Review";
	return "Executor";
}

function extractResultError(result: AgentToolResult<HandoffToolDetails> | undefined): string | undefined {
	if (!result?.content) return undefined;
	const text = result.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join(" ")
		.trim();
	return text || undefined;
}

export function formatCollapsedReceipt(
	details: HandoffToolDetails | undefined,
	args: Record<string, unknown>,
	options: { isPartial: boolean; isError: boolean; fallbackError?: string },
	theme: Theme,
): string {
	const action = details?.action ?? (typeof args.action === "string" ? args.action : undefined);
	if (options.isPartial) {
		return bulletLine(theme, "dim", "dim", `${actionHeading(action)} …`);
	}
	if (options.isError || details?.accepted === false) {
		const rawError = details?.error ?? options.fallbackError;
		const reason = rawError ? clip(rawError, 72) : undefined;
		return bulletLine(theme, "error", "error", "Handoff rejected", reason ? `· ${reason}` : undefined, { glyph: "✗", bold: true });
	}

	if (action === "replan") {
		const reason = details?.reason ?? (typeof args.reason === "string" ? args.reason : "");
		return bulletLine(theme, "warning", "warning", "Replan", reason ? `· ${clip(reason, 84)}` : undefined, { bold: true });
	}

	if (action === "review") {
		const summary = details?.summary ?? (typeof args.summary === "string" ? args.summary : "");
		const checks = details?.checksRun ?? (Array.isArray(args.checksRun) ? args.checksRun : []);
		const tailParts = [summary ? `· ${clip(summary, 72)}` : ""];
		if (checks.length > 0) tailParts.push(`(${plural(checks.length, "check")})`);
		return bulletLine(theme, "dim", "muted", "Review", tailParts.filter(Boolean).join(" "));
	}

	const summary = details?.summary ?? (typeof args.summary === "string" ? args.summary : "");
	const steps = details?.steps ?? (Array.isArray(args.steps) ? args.steps : []);
	const verification = details?.verification ?? (Array.isArray(args.verification) ? args.verification : []);
	const skipReview = details?.skipReview ?? args.skipReview === true;
	const counts = [
		plural(steps.length, "step"),
		plural(verification.length, "check"),
		...(skipReview ? ["no review"] : details?.mandatory ? ["review required"] : []),
	].join(" · ");
	const tailParts = [summary ? `· ${clip(summary, 72)}` : "", `(${counts})`].filter(Boolean);
	return bulletLine(theme, "dim", "muted", "Executor", tailParts.join(" "));
}

function pushWrapped(out: string[], text: string, width: number, prefix = ""): void {
	const avail = Math.max(8, width - prefix.length);
	const wrapped = wrapTextWithAnsi(clean(text), avail);
	const continuation = " ".repeat(prefix.length);
	for (let i = 0; i < wrapped.length; i++) {
		out.push((i === 0 ? prefix : continuation) + wrapped[i]!);
	}
}

export function buildBriefLines(details: HandoffToolDetails, width: number, theme: Theme): string[] {
	const lines: string[] = [];
	if (!details.accepted || details.error) {
		lines.push(sectionRule("Error", width, theme, "error"));
		pushWrapped(lines, details.error ?? "Handoff rejected.", width);
		return lines;
	}

	if (details.action === "execute") {
		if (details.summary) {
			lines.push(sectionRule("Execution Brief", width, theme));
			pushWrapped(lines, details.summary, width);
		}
		if (details.steps?.length) {
			lines.push(sectionRule(`Steps (${details.steps.length})`, width, theme));
			details.steps.forEach((step, idx) => pushWrapped(lines, step, width, `${idx + 1}. `));
		}
		if (details.verification?.length) {
			lines.push(sectionRule(`Verification (${details.verification.length})`, width, theme));
			details.verification.forEach((check) => pushWrapped(lines, check, width, "• "));
		}
		if (details.replanTriggers?.length) {
			lines.push(sectionRule("Replan Triggers", width, theme));
			details.replanTriggers.forEach((trigger) => pushWrapped(lines, trigger, width, "• "));
		}
		if (details.mandatory) {
			lines.push(sectionRule("Review", width, theme));
			pushWrapped(lines, "Required on the final revision, including after repairs.", width);
		} else if (details.skipReview) {
			lines.push(sectionRule("Review", width, theme));
			pushWrapped(lines, "Conditional: Executor may settle directly only with passing verification evidence.", width);
		}
		return lines;
	}

	if (details.action === "replan") {
		lines.push(sectionRule("Reason", width, theme, "warning"));
		pushWrapped(lines, details.reason ?? "Escalated to Planner.", width);
		return lines;
	}

	if (details.summary) {
		lines.push(sectionRule("Summary", width, theme));
		pushWrapped(lines, details.summary, width);
	}
	if (details.checksRun?.length) {
		lines.push(sectionRule(`Checks Run (${details.checksRun.length})`, width, theme));
		details.checksRun.forEach((check) => pushWrapped(lines, check, width, "• "));
	}
	return lines;
}

export function createHandoffRenderers(events: ExtensionAPI["events"]) {
	return {
		renderShell: "self" as const,
		renderCall(args: Record<string, unknown>, theme: Theme, context: HandoffRenderContext): Component {
			if (!context.isPartial) return EMPTY;
			return {
				invalidate() {},
				render(width: number): string[] {
					const indent = " ".repeat(Math.max(0, context.outputPad));
					const avail = Math.max(1, width - indent.length);
					const line = formatCollapsedReceipt(undefined, args, { isPartial: true, isError: false }, theme);
					return [indent + truncateToWidth(line, avail, "…")];
				},
			};
		},
		renderResult(
			result: AgentToolResult<HandoffToolDetails>,
			options: { expanded: boolean; isPartial: boolean },
			theme: Theme,
			context: HandoffRenderContext,
		): Component {
			if (options.isPartial) return EMPTY;
			const state = context.state as RenderState;
			const details = result.details;

			if (options.expanded && (details || context.isError)) {
				const fallbackError = context.isError ? extractResultError(result) : undefined;
				const effectiveDetails: HandoffToolDetails = details?.accepted !== undefined
					? details
					: {
							action: (typeof (context.args as Record<string, unknown> | undefined)?.action === "string"
								? (context.args as Record<string, unknown>).action
								: "execute") as HandoffAction,
							accepted: false,
							error: fallbackError ?? "Handoff rejected.",
						};
				const view = (state.view ??= new FrameViewport());
				const tone: ThemeColor =
					context.isError || !effectiveDetails.accepted
						? "error"
						: effectiveDetails.action === "replan"
							? "warning"
							: "borderMuted";
				return toolFrame({
					events,
					theme,
					viewport: view,
					redraw: context.invalidate,
					padding: context.outputPad,
					rows: 14,
					tone,
					title: theme.fg("toolTitle", actionHeading(effectiveDetails.action)),
					footer: "click or ctrl+o to collapse",
					body: (width) => buildBriefLines(effectiveDetails, width, theme),
				});
			}

			state.view?.hide();
			return {
				invalidate() {},
				render(width: number): string[] {
					const indent = " ".repeat(Math.max(0, context.outputPad));
					const avail = Math.max(1, width - indent.length);
					const line = formatCollapsedReceipt(
						details,
						(context.args ?? {}) as Record<string, unknown>,
						{ isPartial: false, isError: context.isError, fallbackError: context.isError ? extractResultError(result) : undefined },
						theme,
					);
					return [indent + truncateToWidth(line, avail, "…")];
				},
			};
		},
	};
}

export function formatFallbackReceipt(details: TransitionReceiptDetails | undefined, theme: Theme): string {
	if (details?.kind === "recheck" || details?.kind === "repair") {
		return bulletLine(theme, "warning", "warning", details.kind === "recheck" ? "Recheck stale evidence" : "Repair failed check");
	}
	if (details?.kind === "auto-replan") {
		const count = details.failures ?? 3;
		return bulletLine(
			theme,
			"warning",
			"warning",
			"Auto-replan",
			`(${plural(count, "failed tool call")})`,
			{ bold: true },
		);
	}
	return bulletLine(
		theme,
		"dim",
		"muted",
		details?.finalReview ? "Review (final)" : "Review",
	);
}

export function registerTransitionMessageRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<TransitionReceiptDetails>(TRANSITION_RECEIPT_TYPE, (message, _options, theme) => ({
		invalidate() {},
		render(width: number): string[] {
			const line = ` ${formatFallbackReceipt(message.details, theme)}`;
			return [truncateToWidth(line, Math.max(1, width), "…")];
		},
	}));
}

export function formatNestedReceipt(details: NestedReceiptDetails | undefined, theme: Theme): string {
	const summary = details?.summary;
	if (!summary) {
		return bulletLine(theme, "warning", "warning", "Codemode nested failure");
	}
	const state = nestedWrapperState(summary);
	const hasUnresolved = state === "failed" || state === "partial_failure";
	const tone: ThemeColor = state === "failed" ? "error" : state === "partial_failure" ? "warning" : "muted";
	const label =
		state === "failed"
			? "Codemode nested failure"
			: state === "partial_failure"
				? "Codemode partial failure"
				: state === "recovered"
					? "Codemode nested recovered"
					: "Codemode nested ok";
	return bulletLine(theme, tone, tone, label, `(${nestedCountParts(summary).join(", ")})`, {
		glyph: state === "failed" ? "✗" : state === "partial_failure" ? "⚠" : state === "recovered" ? "↻" : "✓",
		bold: hasUnresolved,
	});
}

export function registerNestedReceiptRenderer(pi: ExtensionAPI): void {
	pi.registerMessageRenderer<NestedReceiptDetails>(NESTED_RECEIPT_TYPE, (message, _options, theme) => ({
		invalidate() {},
		render(width: number): string[] {
			const line = ` ${formatNestedReceipt(message.details, theme)}`;
			return [truncateToWidth(line, Math.max(1, width), "…")];
		},
	}));
}

function stateGlyph(state: EvidenceState, stale?: boolean): { glyph: string; tone: ThemeColor } {
	if (state === "passed") return { glyph: "✓", tone: "success" };
	if (state === "failed") return { glyph: "✗", tone: "error" };
	if (state === "blocked") return { glyph: "⊘", tone: "error" };
	if (stale) return { glyph: "↻", tone: "warning" };
	return { glyph: "○", tone: "warning" };
}

function verificationTitle(data: VerificationEntryData, tone: ThemeColor): string {
	if (tone === "error") return "Verification failed";
	const unpassed = data.checks.filter((c) => c.status !== "passed");
	const gates = missingGateSummary(data);
	if (unpassed.length > 0 && unpassed.every((c) => c.stale) && gates.length === 0 && !data.limit) {
		return "Verification stale (re-run after edit)";
	}
	return "Unverified";
}

function unpassedRank(status: EvidenceState, stale?: boolean): number {
	if (status === "failed") return 0;
	if (status === "blocked") return 1;
	if (stale) return 2;
	return 3;
}

function verificationTone(data: VerificationEntryData): ThemeColor {
	const hasHardError =
		data.status === "failed" ||
		data.status === "blocked" ||
		data.checks.some((c) => c.status === "failed" || c.status === "blocked") ||
		data.extensionStatus === "failed" ||
		data.extensionStatus === "blocked" ||
		data.deployStatus === "failed" ||
		data.deployStatus === "blocked";
	return hasHardError ? "error" : "warning";
}

function missingGateSummary(data: VerificationEntryData): string[] {
	const parts: string[] = [];
	if (data.extensionCheck && data.extensionStatus && data.extensionStatus !== "passed") {
		parts.push(`TS build ${data.extensionStatus}`);
	}
	if (data.deployStatus && data.deployStatus !== "passed") {
		parts.push(`deploy ${data.deployStatus}`);
	}
	if (data.runtimeMissing) {
		parts.push("runtime probe missing");
	}
	if (data.reviewMissing) {
		parts.push("review pending");
	}
	return parts;
}

export function formatCollapsedVerification(
	data: VerificationEntryData,
	theme: Theme,
	expandHint = "ctrl+o",
): string {
	const tone = verificationTone(data);
	const unpassed = data.checks
		.filter((c) => c.status !== "passed")
		.sort((a, b) => unpassedRank(a.status, a.stale) - unpassedRank(b.status, b.stale));
	const gates = missingGateSummary(data);

	const summaryParts: string[] = [];
	if (unpassed.length > 0) {
		const preview = unpassed
			.slice(0, 2)
			.map((c) => clip(c.label, 32))
			.join(", ");
		const more = unpassed.length > 2 ? ` +${unpassed.length - 2}` : "";
		summaryParts.push(`${preview}${more}`);
	}
	if (gates.length > 0) summaryParts.push(...gates);
	if (data.limit) summaryParts.push("cycle limit");
	if (summaryParts.length === 0 && data.reason) {
		summaryParts.push(clip(data.reason, 64));
	}

	const label = verificationTitle(data, tone);
	const suffix = summaryParts.length > 0 ? `· ${summaryParts.join(" · ")}` : "";
	const hint = expandHint ? `(${expandHint})` : "";
	return bulletLine(
		theme,
		tone,
		tone,
		label,
		[suffix, hint].filter(Boolean).join(" "),
		{ glyph: tone === "error" ? "✗" : "⚠", bold: true },
	);
}

export function buildVerificationLines(data: VerificationEntryData, width: number, theme: Theme): string[] {
	const lines: string[] = [];
	const tone = verificationTone(data);

	if (data.checks.length > 0) {
		lines.push(sectionRule(`Checks (${data.checks.length})`, width, theme, tone));
		for (const check of data.checks) {
			const { glyph, tone: itemTone } = stateGlyph(check.status, check.stale);
			const prefix = `${theme.fg(itemTone, glyph)} `;
			const detail = check.expected ? `${check.label} => ${check.expected}` : check.label;
			const statusLabel = check.stale ? "stale (re-run after edit)" : check.status;
			const statusTag = check.status === "passed" ? "" : `  ${theme.fg(itemTone, statusLabel)}`;
			const avail = Math.max(8, width - 2);
			const wrapped = wrapTextWithAnsi(`${clean(detail)}${statusTag}`, avail);
			for (let i = 0; i < wrapped.length; i++) {
				lines.push((i === 0 ? prefix : "  ") + wrapped[i]!);
			}
		}
	}

	const gateRows: { label: string; state: EvidenceState; note: string }[] = [];
	if (data.extensionCheck && data.extensionStatus && data.extensionStatus !== "passed") {
		gateRows.push({ label: "pi-extensions TypeScript build", state: data.extensionStatus, note: data.extensionStatus });
	}
	if (data.deployStatus && data.deployStatus !== "passed") {
		gateRows.push({ label: "Deployment", state: data.deployStatus, note: data.deployStatus });
	}
	if (data.runtimeMissing) {
		gateRows.push({ label: "Runtime acceptance probe", state: "missing", note: "required before binary replacement" });
	}
	if (data.reviewMissing) {
		gateRows.push({ label: "Planner review", state: "missing", note: "no substantive review evidence" });
	}
	if (gateRows.length > 0) {
		lines.push(sectionRule(`Gates (${gateRows.length})`, width, theme, tone));
		for (const gate of gateRows) {
			const { glyph, tone: itemTone } = stateGlyph(gate.state);
			const prefix = `${theme.fg(itemTone, glyph)} `;
			const avail = Math.max(8, width - 2);
			const wrapped = wrapTextWithAnsi(`${gate.label}  ${theme.fg(itemTone, gate.note)}`, avail);
			for (let i = 0; i < wrapped.length; i++) {
				lines.push((i === 0 ? prefix : "  ") + wrapped[i]!);
			}
		}
	}

	if (data.limit) {
		const { reviews, maxReviews, repairs, maxRepairs, handoffs, maxHandoffs } = data.limit;
		lines.push(sectionRule("Cycle Limit", width, theme, "warning"));
		pushWrapped(
			lines,
			`Reached cycle limit (reviews ${reviews}/${maxReviews}, repairs ${repairs}/${maxRepairs}, handoffs ${handoffs}/${maxHandoffs}). Send a follow-up prompt to continue.`,
			width,
		);
	}

	if (lines.length === 0) {
		lines.push(sectionRule("Status", width, theme, tone));
		pushWrapped(lines, data.reason || "Verification incomplete.", width);
	}
	return lines;
}

export function registerVerificationEntryRenderer(pi: ExtensionAPI): void {
	if (typeof pi.registerEntryRenderer !== "function") return;
	const viewports = new WeakMap<object, FrameViewport>();
	pi.registerEntryRenderer<VerificationEntryData>(VERIFICATION_ENTRY_TYPE, (entry, options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const key = entry as object;
		const tone = verificationTone(data);
		if (options.expanded) {
			let view = viewports.get(key);
			if (!view) {
				view = new FrameViewport();
				viewports.set(key, view);
			}
			const hint = typeof options.keyText === "function" ? options.keyText("app.tools.expand") || "ctrl+o" : "ctrl+o";
			return toolFrame({
				events: pi.events,
				theme,
				viewport: view,
				redraw: () => {},
				padding: 1,
				rows: 12,
				tone,
				title: theme.fg(tone, verificationTitle(data, tone)),
				footer: `${hint} to collapse`,
				body: (width) => buildVerificationLines(data, width, theme),
			});
		}
		viewports.get(key)?.hide();
		const hint = typeof options.keyText === "function" ? options.keyText("app.tools.expand") || "ctrl+o" : "ctrl+o";
		return {
			invalidate() {},
			render(width: number): string[] {
				const line = ` ${formatCollapsedVerification(data, theme, hint)}`;
				return [truncateToWidth(line, Math.max(1, width), "…")];
			},
		};
	});
}
