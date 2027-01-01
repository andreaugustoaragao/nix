import { randomUUID } from "node:crypto";
import { filePath } from "./check-read.ts";
import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import {
	ACCEPTANCE_ENTRY,
	ROUTE_ENTRY,
	canonicalRetryKey,
	category,
	chooseRoute,
	classifyNestedErrorKind,
	formatNestedSummary,
	hasNestedIssues,
	policies,
	policy,
	recover,
	summarizeNestedCalls,
	type NestedCallSummary,
	type ObservedNestedCall,
	type Route,
	type ToolCategory,
} from "./policy.ts";
import { Type, type Static } from "typebox";
import { AUDIT, deployment, Evidence, nonInvalidatingBash, operation, shadow, validateCheck } from "./evidence.ts";
import { classifyChoice, resolveDecisionUrl } from "../lib/decision.ts";
import { branchData, defaults, overrides, PAIR_ENTRY, shortModelLabel, target, type Role } from "./pair.ts";
import {
	classifyFailure,
	HANDOFF_TOOL,
	readOnly,
	STATIC_PROTOCOL,
	transitionNote,
	validateHandoffInput,
	type HandoffPayload,
	type Phase,
} from "./protocol.ts";
import {
	createHandoffRenderers,
	registerNestedReceiptRenderer,
	registerTransitionMessageRenderer,
	registerVerificationEntryRenderer,
	NESTED_RECEIPT_TYPE,
	TRANSITION_RECEIPT_TYPE,
	VERIFICATION_ENTRY_TYPE,
	type HandoffToolDetails,
	type NestedReceiptDetails,
	type TransitionReceiptDetails,
	type VerificationEntryData,
} from "./ui.ts";

const PROVIDER = "pi";
const MODEL = "orchestrator";
const MAX_REVIEWS = 4; // Initial review + up to 3 targeted repair cycles + final verdict.
const MAX_REPAIRS = 3; // Max review -> execute repair passes per user prompt.
const MAX_HANDOFFS = 6; // Hard cap on plan/review -> execute transitions per user prompt.
const FAILURE_THRESHOLD = 5;

const PHASE_LABELS: Record<Phase, string> = {
	plan: "Planner",
	execute: "Executor",
	review: "Planner review",
};

const field = Type.String({ minLength: 1 });
const CheckSchema = Type.Union([
	Type.Object({ kind: Type.Literal("read"), path: field }, { additionalProperties: false }),
	Type.Object({ kind: Type.Literal("bash"), command: field }, { additionalProperties: false }),
	Type.Object({ kind: Type.Literal("runtime"), command: field, expected: field }, { additionalProperties: false }),
	// Compatibility with stored briefs and providers that use the legacy form.
	Type.String({ minLength: 1 }),
]);
const HandoffSchema = Type.Object({
	action: Type.Union([Type.Literal("execute"), Type.Literal("replan"), Type.Literal("review")], {
		description: "Transition action: execute (Planner -> Executor), replan (Executor -> Planner), or review (Executor -> Planner review).",
	}),
	summary: Type.Optional(
		Type.String({ minLength: 1, maxLength: 600, description: "One-line summary for execute or review." }),
	),
	steps: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Concrete execution steps (execute)." }),
	),
	verification: Type.Optional(Type.Array(CheckSchema, { minItems: 1, description: "Pre-deployment observations. Standalone checks only; exact output line for runtime. Legacy bash:, read:, runtime: labels accepted." })),
	selfContained: Type.Optional(Type.Boolean({ description: "Current user request and brief are sufficient without earlier conversation (execute only)." })),
	replanTriggers: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Optional conditions that should trigger replan (execute)." }),
	),
	skipReview: Type.Optional(
		Type.Boolean({
			description:
				"Skip automatic Planner review (execute). Default true when deterministic verification checks or small/mechanical edits suffice; omit/false for multi-file architectural, security-sensitive, or hard-to-verify changes.",
		}),
	),
	reason: Type.Optional(
		Type.String({ minLength: 1, description: "Specific blocker and evidence (replan)." }),
	),
	checksRun: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Verification checks run and outcomes (review)." }),
	),
});

type HandoffInput = Static<typeof HandoffSchema>;

interface Run {
	taskId: string;
	route: Route;
	attempt: number;
	userSeen: boolean;
	steering: boolean;
	recheckUsed: boolean;
	fixUsed: boolean;
	rechecking: boolean;
	replan: boolean;
	deployments: Set<string>;
	operatorBlocked: boolean;
	mandatory: boolean;
	closed: boolean;
	phase: Phase;
	locked: boolean;
	needsReview: boolean;
	skipReview: boolean;
	reviews: number;
	repairs: number;
	handoffs: number;
	failures: number;
	recoveredThisTurn: boolean;
	failedCalls: Set<string>;
	seenResultIds: Set<string>;
	nestedCalls: Map<string, ObservedNestedCall[]>;
	nestedSeq: number;
	pendingNestedReceipts: NestedReceiptDetails[];
	pendingTransition?: { phase: Phase; skipReview: boolean; brief?: Extract<HandoffPayload, { action: "execute" }> };
	evidence?: Evidence;
	contextTokens: number;
	directEdits: number;
	entryPending: boolean;
	repair?: { cycle: number; edited: boolean };
	reviewRetried: boolean;
	batchSize: number;
	inFlight: Map<string, { name: string; args: Record<string, unknown>; revision: number }>;
}

function createRun(locked = false): Run {
	return {
		taskId: randomUUID(),
		route: "direct",
		attempt: 0,
		userSeen: false,
		steering: false,
		recheckUsed: false,
		fixUsed: false,
		rechecking: false,
		replan: false,
		deployments: new Set(),
		operatorBlocked: false,
		mandatory: false,
		closed: false,
		phase: "plan",
		locked,
		needsReview: false,
		skipReview: false,
		reviews: 0,
		repairs: 0,
		handoffs: 0,
		failures: 0,
		recoveredThisTurn: false,
		failedCalls: new Set(),
		seenResultIds: new Set(),
		nestedCalls: new Map(),
		nestedSeq: 0,
		pendingNestedReceipts: [],
		contextTokens: 0,
		directEdits: 0,
		entryPending: false,
		reviewRetried: false,
		batchSize: 0,
		inFlight: new Map(),
	};
}

function resolveChildRole(env: Record<string, string | undefined>): Role | undefined {
	const depth = Number(env.PI_SUBAGENT_DEPTH ?? "0");
	if (!Number.isFinite(depth) || depth <= 0) return undefined;
	const profile = (env.PI_SUBAGENT_PROFILE ?? "").trim().toLowerCase();
	return profile === "reviewer" || profile === "researcher" ? "planner" : "executor";
}

function rejectedHandoff(action: HandoffToolDetails["action"], error: string) {
	return {
		isError: true,
		content: [{ type: "text" as const, text: error }],
		details: { action, accepted: false, error } satisfies HandoffToolDetails,
	};
}

function extractShadowSettlementState(
	ctx: ExtensionContext,
	settledRun: Run,
): Record<string, unknown> | undefined {
	try {
		const branch = ctx.sessionManager.getBranch();
		let lastUser = "";
		let lastAssistant = "";
		for (let i = branch.length - 1; i >= 0 && (!lastUser || !lastAssistant); i--) {
			const entry = branch[i];
			if (!entry || entry.type !== "message") continue;
			const msg = entry.message as { role?: unknown; content?: unknown };
			const textOf = (content: unknown): string => {
				if (typeof content === "string") return content.trim();
				if (!Array.isArray(content)) return "";
				return content
					.map((b) =>
						b && typeof b === "object" && (b as { type?: unknown }).type === "text"
							? String((b as { text?: unknown }).text ?? "")
							: "",
					)
					.join("\n")
					.trim();
			};
			if (!lastAssistant && msg.role === "assistant") {
				const t = textOf(msg.content);
				if (t) lastAssistant = t.slice(0, 1500);
			} else if (!lastUser && msg.role === "user") {
				const t = textOf(msg.content);
				if (t) lastUser = t.slice(0, 500);
			}
		}
		if (!lastAssistant) return undefined;
		return {
			route: settledRun.route,
			phase: settledRun.phase,
			...(settledRun.evidence ? { evidenceStatus: settledRun.evidence.status } : {}),
			...(lastUser ? { lastUser } : {}),
			lastAssistant,
		};
	} catch {
		return undefined;
	}
}

export function registerOrchestrator(pi: ExtensionAPI, env: Record<string, string | undefined> = process.env): void {
	const base = defaults(env);
	const childRole = resolveChildRole(env);
	let run: Run | undefined;
	let deferred = false;
	let lastStatus: string | undefined;
	let lastEntry: { model: string; hit: number; timestamp: number } | undefined;
	const recentHit = (ctx: ExtensionContext) => lastEntry && Date.now() - lastEntry.timestamp < 300_000 &&
		lastEntry.model === (overrides(ctx).executor ?? base.executor) ? lastEntry.hit : null;
	let plannerGap = 0;
	let steers = 0;
	let followUps = 0;
	const mode = (ctx: ExtensionContext) => policy(branchData(ctx, ROUTE_ENTRY).mode ?? env.PI_ORCHESTRATOR_ROUTING);
	const audit = (r: Run, data: { kind: string; [key: string]: unknown }) =>
		pi.appendEntry(AUDIT, { ...data, taskId: r.taskId });
	const start = (ctx: ExtensionContext) => {
		const current = createRun(isPlanMode(ctx));
		audit(current, { kind: "task", status: "started" });
		return current;
	};
	const toolAttempt = (r: Run, category: ToolCategory, nested: boolean) => {
		audit(r, { kind: "tool", attempt: ++r.attempt, category, nested, phase: r.phase });
	};
	const finishRepair = (r: Run, interrupted = false) => {
		if (!r.repair) return;
		const status = interrupted ? "interrupted" : r.evidence?.status ?? "missing";
		audit(r, { kind: "repair", ...r.repair, status });
		audit(r, { kind: "review", status: "substantive", repair: status === "passed" && r.repair.edited });
		r.repair = undefined;
	};
	const finish = (r: Run, status: "settled" | "blocked" | "interrupted" | "aborted", outcome = "unknown") => {
		if (r.closed) return;
		finishRepair(r, status === "interrupted" || status === "aborted");
		audit(r, { kind: "task", status, outcome, route: r.route });
		r.closed = true;
	};
	const interrupt = (r: Run, aborted = false) => {
		if (r.closed) return;
		if (r.phase === "execute") audit(r, { kind: "interrupted" });
		const e = r.evidence;
		// An inspected or passing intermediate state isn't a settled answer.
		finish(r, aborted ? "aborted" : "interrupted", !e || e.status === "passed" ? "unknown" : e.status);
	};
	const verificationReason = (current: Run, e: Evidence): string =>
		e.gaps || (current.operatorBlocked ? "operator action required" : "") ||
		(current.phase === "review" && !e.reviewed
			? "no substantive review evidence"
			: current.phase !== "review" && (current.needsReview || e.requiresReview)
				? "Planner review pending"
				: "");

	const verificationEntry = (current: Run, e: Evidence, reason: string): VerificationEntryData => {
		const snap = e.snapshot();
		const limitReached =
			current.reviews >= MAX_REVIEWS || current.repairs >= MAX_REPAIRS || current.handoffs >= MAX_HANDOFFS;
		return {
			status: snap.status,
			reason,
			checks: snap.checks,
			extensionCheck: snap.extensionCheck,
			...(snap.extensionCheck ? { extensionStatus: snap.extensionStatus } : {}),
			...(snap.deployStatus !== undefined ? { deployStatus: snap.deployStatus } : {}),
			...(snap.runtimeMissing ? { runtimeMissing: true } : {}),
			...(current.phase === "review" && !e.reviewed
				? { reviewMissing: true }
				: current.phase !== "review" && (current.needsReview || e.requiresReview)
					? { reviewMissing: true }
					: {}),
			...(limitReached
				? {
						limit: {
							reviews: current.reviews,
							maxReviews: MAX_REVIEWS,
							repairs: current.repairs,
							maxRepairs: MAX_REPAIRS,
							handoffs: current.handoffs,
							maxHandoffs: MAX_HANDOFFS,
						},
					}
				: {}),
		};
	};

	const isSelected = (ctx: ExtensionContext) => ctx.model?.provider === PROVIDER && ctx.model.id === MODEL;
	const isActive = (ctx: ExtensionContext) => isSelected(ctx) && !deferred;
	const isPlanMode = (ctx: ExtensionContext) => branchData(ctx, "plan-mode:v1").enabled === true;

	const formatStatus = (phase: Phase, pair: { planner: string; executor: string }): string => {
		const spec = phase === "execute" && run?.route !== "direct" ? pair.executor : pair.planner;
		return `${PHASE_LABELS[phase]} (${shortModelLabel(spec)})`;
	};

	const setHud = (ctx: ExtensionContext, next: string | undefined) => {
		if (!ctx.hasUI || next === lastStatus) return;
		lastStatus = next;
		ctx.ui.setStatus(MODEL, next);
	};

	const syncStatus = (ctx: ExtensionContext) => {
		if (!isSelected(ctx) || !run) {
			setHud(ctx, undefined);
			return;
		}
		const pair = { ...base, ...overrides(ctx) };
		setHud(ctx, formatStatus(run.phase, pair));
	};

	const syncHandoffTool = (ctx: ExtensionContext) => {
		const want = isActive(ctx);
		const active = pi.getActiveTools();
		const has = active.includes(HANDOFF_TOOL);
		if (want && !has) {
			pi.setActiveTools([...active, HANDOFF_TOOL]);
		} else if (!want && has) {
			pi.setActiveTools(active.filter((name) => name !== HANDOFF_TOOL));
		}
	};

	const reset = (ctx: ExtensionContext) => {
		run = undefined;
		deferred = false;
		setHud(ctx, undefined);
	};

	const lookupAnnotations = (toolName: string): ToolAnnotations | undefined => {
		try {
			return pi.getAllTools().find((t) => t.name === toolName)?.annotations;
		} catch {
			return undefined;
		}
	};

	pi.registerVirtualModel({
		provider: PROVIDER,
		id: MODEL,
		name: "Orchestrator",
		thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
		contextWindow: 1_048_576,
		maxTokens: 128_000,
		route(request, ctx) {
			const pair = { ...base, ...overrides(ctx) };
			const safeTarget = (role: Role, spec: string, level: typeof request.thinkingLevel) => {
				try {
					return target(ctx, role, spec, level);
				} catch {
					return target(ctx, role, base[role], level);
				}
			};

			// Direct requests (compaction summaries, side-channel predictions) stay pure on Executor.
			if (request.reason === "direct") {
				const directLevel =
					request.thinkingLevel === "off" || request.thinkingLevel === "minimal" ? request.thinkingLevel : "low";
				return safeTarget("executor", pair.executor, directLevel);
			}

			// Retries keep the failed physical pair without mutating run state or HUD.
			if (request.reason === "retry" && request.failed && request.failed.model.api !== "pi-virtual") {
				return {
					model: request.failed.model,
					thinkingLevel: request.failed.thinkingLevel ?? request.thinkingLevel,
				};
			}

			// Headless child subagents resolve statelessly by profile without orchestration loops.
			if (childRole) {
				return target(ctx, childRole, pair[childRole], request.thinkingLevel);
			}

			// Mid-run switches to Orchestrator defer activation until the next prompt so we never
			// gate tools mid-turn without STATIC_PROTOCOL in `messages[0]` or break tool prefix cache.
			if (deferred) {
				if (request.previous && request.previous.model.api !== "pi-virtual") {
					return {
						model: request.previous.model,
						thinkingLevel: request.previous.thinkingLevel ?? request.thinkingLevel,
					};
				}
				return target(ctx, "planner", pair.planner, request.thinkingLevel);
			}

			run ??= createRun(isPlanMode(ctx));
			run.locked = isPlanMode(ctx);

			if (request.reason === "user") {
				// A steer is still the same task. Only a new task resets budgets.
				run.phase = "plan";
				run.skipReview = false;
				run.failures = 0;
				run.recoveredThisTurn = false;
				run.failedCalls.clear();
			} else if (run.locked && run.phase === "execute") {
				run.phase = "plan";
				run.skipReview = false;
				run.failures = 0;
				run.failedCalls.clear();
			}

			syncStatus(ctx);
			const role: Role = run.phase === "execute" && run.route !== "direct" ? "executor" : "planner";
			return safeTarget(role, pair[role], request.thinkingLevel);
		},
	});

	// Child subagents keep the virtual model resolvable without installing planner gates or continuations.
	// Read-only profiles (scout/reviewer/researcher) still enforce the readOnly tool_call guard.
	if (childRole) {
		const profile = (env.PI_SUBAGENT_PROFILE ?? "").trim().toLowerCase();
		if (profile === "scout" || profile === "reviewer" || profile === "researcher") {
			pi.on("tool_call", (event) => {
				const args = (event.input ?? {}) as Record<string, unknown>;
				if (readOnly(event.toolName, args, lookupAnnotations(event.toolName))) return;
				return {
					block: true,
					reason: `Subagent profile "${profile}" is read-only. Mutating tool "${event.toolName}" is blocked.`,
				};
			});
		}
		return;
	}

	registerTransitionMessageRenderer(pi);
	registerVerificationEntryRenderer(pi);
	registerNestedReceiptRenderer(pi);
	const handoffRenderers = createHandoffRenderers(pi.events);

	pi.registerTool<typeof HandoffSchema, HandoffToolDetails>({
		name: HANDOFF_TOOL,
		label: "Orchestrator Handoff",
		description:
			"Transition between Orchestrator phases (execute: Planner -> Executor; replan: Executor -> Planner; review: Executor -> Planner review). At most one call per turn; takes effect after any sibling tool calls in the turn finish.",
		parameters: HandoffSchema,
		exposure: "model-only",
		defaultActive: false,
		executionMode: "sequential",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		...handoffRenderers,
		async execute(_toolCallId, rawArgs: HandoffInput, _signal, _onUpdate, ctx) {
			const rawAction =
				rawArgs && typeof rawArgs === "object" && (rawArgs.action === "replan" || rawArgs.action === "review")
					? rawArgs.action
					: "execute";

			const parsed = validateHandoffInput(rawArgs);
			if (!parsed.ok) return rejectedHandoff(rawAction, parsed.error);
			const payload = parsed.payload;

			if (!isActive(ctx) || !run) {
				return rejectedHandoff(payload.action, `${HANDOFF_TOOL} is only available when ${PROVIDER}/${MODEL} is selected.`);
			}
			if (run.pendingTransition) {
				return rejectedHandoff(payload.action, `Only one ${HANDOFF_TOOL} call is allowed per turn.`);
			}

			const locked = isPlanMode(ctx);
			run.locked = locked;
			if (locked) {
				return rejectedHandoff(
					payload.action,
					"User /plan mode is active (read-only). Present your plan directly to the user without handing off.",
				);
			}

			if (payload.action === "execute") {
				if (run.phase === "execute") {
					return rejectedHandoff("execute", "Already in Executor phase.");
				}
				if (run.reviews >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || (run.phase === "review" && run.repairs >= MAX_REPAIRS)) {
					return rejectedHandoff(
						"execute",
						`Orchestrator cycle limit reached (reviews ${run.reviews}/${MAX_REVIEWS}, repairs ${run.repairs}/${MAX_REPAIRS}, handoffs ${run.handoffs}/${MAX_HANDOFFS}); clearly explain this limit and remaining issues to the operator.`,
					);
				}
				const invalidChecks = payload.verification
					.map((check, i) => {
						const reason = validateCheck(check);
						return reason ? `verification[${i}] (${reason}): ${check}` : undefined;
					})
					.filter((msg): msg is string => msg !== undefined);
				if (invalidChecks.length > 0) {
					return rejectedHandoff(
						"execute",
						`Invalid verification check(s): ${invalidChecks.join("; ")}. Use 'bash: <standalone cmd>', 'read: <path>', or 'runtime: <cmd> => <expected line>'.`,
					);
				}
				if (run.phase === "review" && !run.evidence?.reviewed) {
					return rejectedHandoff("execute", "Inspect a changed file, patch hunks, or independently run a declared check before requesting repair. Status/stat alone is not review.");
				}
				const runtime = payload.verification.some(check => /^runtime[:\s]/.test(check));
				const forced = runtime || run.evidence?.requiresReview || run.mandatory || run.needsReview;
				const skipReview = !forced && Boolean(payload.skipReview);
				run.pendingTransition = { phase: "execute", skipReview, brief: payload };
				return {
					content: [{ type: "text", text: transitionNote("execute", { skipReview }) + (forced ? " Independent review is mandatory for this revision." : "") }],
					details: {
						action: "execute",
						accepted: true,
						summary: payload.summary,
						steps: payload.steps,
						verification: payload.verification,
						replanTriggers: payload.replanTriggers,
						skipReview,
						mandatory: Boolean(forced),
					},
				};
			}

			if (payload.action === "replan") {
				if (run.phase !== "execute") {
					return rejectedHandoff("replan", 'action "replan" is only valid during Executor phase.');
				}
				run.pendingTransition = { phase: "plan", skipReview: false };
				return {
					content: [{ type: "text", text: transitionNote("plan", { planOnly: locked }) }],
					details: {
						action: "replan",
						accepted: true,
						reason: payload.reason,
					},
				};
			}

			// payload.action === "review"
			if (run.phase !== "execute") {
				return rejectedHandoff("review", 'action "review" is only valid during Executor phase.');
			}
			if (run.reviews >= MAX_REVIEWS) {
				return rejectedHandoff("review", "Review budget exhausted.");
			}
			run.pendingTransition = { phase: "review", skipReview: false };
			const finalReview = run.reviews + 1 >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || run.repairs >= MAX_REPAIRS || locked;
			return {
				content: [{ type: "text", text: transitionNote("review", { finalReview }) + (run.evidence?.gaps ? ` Outstanding: ${run.evidence.gaps}.` : "") }],
				details: {
					action: "review",
					accepted: true,
					summary: payload.summary,
					checksRun: payload.checksRun,
				},
			};
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		deferred = false;
		syncHandoffTool(ctx);
		if (!isSelected(ctx)) {
			delete event.systemPromptOptions.sections.orchestrator;
			return;
		}
		// Static protocol section keeps `messages[0]` and `params.tools` 100% prefix-cache-invariant across phases.
		event.systemPromptOptions.sections.orchestrator = STATIC_PROTOCOL;
		run = start(ctx);
		steers = followUps = 0;
		syncStatus(ctx);
	});

	pi.on("input", (event, ctx) => {
		if (!isActive(ctx) || !run) return;
		if (event.streamingBehavior === "steer") steers++;
		if (event.streamingBehavior === "followUp") followUps++;
	});

	pi.on("message_start", (event, ctx) => {
		if (!isActive(ctx) || !run || event.message.role !== "user") return;
		if (!run.userSeen) {
			run.userSeen = true;
			return;
		}
		// Pi drains steering before queued follow-ups. Unknown sources preserve
		// obligations too: inspection is not equivalent to settlement.
		if (steers === 0 && followUps > 0) {
			followUps--;
			interrupt(run);
			run = start(ctx);
			run.userSeen = true;
		} else {
			if (steers) steers--;
			if (run.phase === "execute") audit(run, { kind: "interrupted" });
			if (run.phase === "review") run.needsReview = true;
			run.steering = true;
			finishRepair(run, true);
			run.rechecking = false;
			run.replan = false;
		}
		run.phase = "plan";
		run.skipReview = false;
		run.pendingTransition = undefined;
		run.entryPending = false;
		run.failures = 0;
		run.recoveredThisTurn = false;
		run.failedCalls.clear();
		syncStatus(ctx);
	});

	// Opt-in history isolation is a projection, never an edit to the session.
	// Preserve the full current request (including user constraints and sibling
	// calls). Pi restores the system prompt and tool set after this hook.
	pi.on("context", (event, ctx) => {
		if (!isActive(ctx) || run?.phase !== "execute" || run.route !== "isolated" || run.steering) return;
		const start = event.messages.findLastIndex(m => m.role === "user");
		if (start > 0) return { messages: event.messages.slice(start) };
	});

	pi.on("tool_call", (event, ctx) => {
		if (!isActive(ctx)) return;
		const phase = run?.phase ?? "plan";
		const locked = isPlanMode(ctx);
		const args = (event.input ?? {}) as Record<string, unknown>;
		const deploying = deployment(event.toolName, args);
		if (run?.rechecking && event.toolName !== HANDOFF_TOOL) {
			const declared = event.toolName === "bash" && typeof args.command === "string" && run.evidence?.matchesDeclaredBash(args.command);
			if (deploying || (!declared && !readOnly(event.toolName, args, lookupAnnotations(event.toolName)))) {
				return { block: true, reason: "Rechecking evidence only. Do not repeat deployment or edits. Request replan for changes." };
			}
		}
		if (run && !locked && phase !== "review" && deploying) {
			run.evidence ??= new Evidence(ctx.cwd);
			if (run.deployments.has(operation(event.toolName, args))) {
				return { block: true, reason: "This deployment already succeeded on this revision. Inspect current state instead of replaying it." };
			}
			if (event.toolName === "elevate" && (ctx.mode === "print" || ctx.mode === "json")) {
				run.operatorBlocked = true;
				run.evidence.blocked(event.toolName, args);
				return { block: true, reason: "Deployment requires an interactive approval channel. Preserve verification and report this blocker." };
			}
			if (run.operatorBlocked) {
				run.evidence.blocked(event.toolName, args);
				return { block: true, reason: "Operator action required. Do not repeat deployment; reconcile current state and request a new prompt." };
			}
			if (run.batchSize > 1 || event.parentToolCallId) {
				run.evidence.blocked(event.toolName, args);
				return { block: true, reason: "Run deployment alone, outside codemode, after verification completes." };
			}
		}
		if (run && event.toolName !== HANDOFF_TOOL) {
			// Protect parallel schedulers as well as nested calls. Different resources remain independent.
			const writes = (name: string) => name === "edit" || name === "write" || name === "ast_edit";
			if (writes(event.toolName) && typeof args.path === "string") {
				const path = filePath(ctx.cwd, args.path);
				for (const active of run.inFlight.values()) {
					if (writes(active.name) && typeof active.args.path === "string" && filePath(ctx.cwd, active.args.path) === path) {
						return { block: true, reason: "Write already in flight for this file. Wait for it, refresh the affected range and batch the remaining changes." };
					}
				}
			}
			run.inFlight.set(event.toolCallId, { name: event.toolName, args, revision: run.evidence?.revision ?? 0 });
			const reason = !locked && phase !== "review" && run.evidence?.guard(event.toolName, args);
			if (reason) return { block: true, reason };
		}
		if (!locked && phase !== "review") return;

		if (readOnly(event.toolName, args, lookupAnnotations(event.toolName))) return;
		if (
			!locked &&
			phase === "review" &&
			event.toolName === "bash" &&
			typeof args.command === "string" &&
			(nonInvalidatingBash(args.command, ctx.cwd) || Boolean(run?.evidence?.matchesDeclaredBash(args.command)))
		) {
			return;
		}

		if (locked) {
			return {
				block: true,
				reason: "Planner (/plan enabled) is read-only. Present your plan directly to the user and wait for `/plan off`.",
			};
		}
		return {
			block: true,
			reason: `Planner review is read-only (do not retry mutating tools). Inspect changes read-only, then summarize or call ${HANDOFF_TOOL}(action: "execute").`,
		};
	});

	pi.on("tool_result", (event, ctx) => {
		if (!isActive(ctx) || !run || event.toolName === HANDOFF_TOOL) return;
		const started = run.inFlight.get(event.toolCallId)?.revision;
		run.inFlight.delete(event.toolCallId);
		const args = (event.input ?? {}) as Record<string, unknown>;
		const mutating = !readOnly(event.toolName, args, lookupAnnotations(event.toolName));
		const failure = classifyFailure(event.toolName, args, event.isError, event.structuredContent, event.content);
		const disposition = category(failure, event.details);
		toolAttempt(run, disposition, Boolean(event.parentToolCallId));
		if (event.parentToolCallId) {
			const children = run.nestedCalls.get(event.parentToolCallId) ?? [];
			const detailsObj = event.details as { status?: unknown; errorKind?: unknown; code?: unknown; error?: unknown } | null;
			const rawStatus = detailsObj?.status;
			const status = typeof rawStatus === "string" ? rawStatus : disposition === "passed" ? "ok" : disposition;
			const needsErrorKind = disposition === "failed" || disposition === "blocked" || disposition === "cancelled";
			const rawErrText = needsErrorKind
				? typeof detailsObj?.error === "string" && detailsObj.error.trim()
					? detailsObj.error
					: event.content.map((b) => (b.type === "text" ? b.text : "")).join(" ")
				: undefined;
			const errorKind = needsErrorKind
				? classifyNestedErrorKind(status, detailsObj?.errorKind ?? detailsObj?.code, rawErrText)
				: undefined;
			children.push({
				id: event.toolCallId,
				toolName: event.toolName,
				category: disposition,
				status,
				errorKind,
				retryKey: canonicalRetryKey(event.toolName, args),
				seq: ++run.nestedSeq,
			});
			run.nestedCalls.set(event.parentToolCallId, children);
		}
		if (event.toolName === "codemode") {
			const observedChildren = run.nestedCalls.get(event.toolCallId);
			run.nestedCalls.delete(event.toolCallId);
			const summary: NestedCallSummary | undefined = summarizeNestedCalls(event.isError, event.details, observedChildren);
			if (summary && hasNestedIssues(summary)) {
				audit(run, {
					kind: "nested",
					phase: run.phase,
					toolCallId: event.toolCallId,
					...summary,
				});
				const message = formatNestedSummary(summary);
				run.pendingNestedReceipts.push({
					kind: "nested-summary",
					message,
					summary,
				});
				if (run.phase === "execute" && !event.isError) {
					if (summary.unresolved > 0 || summary.blocked > 0 || summary.cancelled > 0) {
						// Record the distinct wrapper-detected unresolved nested failure
						// without double-counting already-recorded child events.
						const childAlreadyRecorded = [...run.failedCalls].some((id) => id.startsWith(`${event.toolCallId}/`));
						if (!childAlreadyRecorded) {
							run.failedCalls.add(`${event.toolCallId}/nested`);
						}
					} else {
						// All nested failures were explicitly recovered (or were benign) inside
						// the wrapper: drop child entries so they never drive auto-replan.
						for (const id of [...run.failedCalls]) {
							if (id.startsWith(`${event.toolCallId}/`)) {
								run.failedCalls.delete(id);
							}
						}
					}
				}
			}
		}
		const deploy = deployment(event.toolName, args);
		if (deploy && disposition === "passed") run.deployments.add(operation(event.toolName, args));
		if (disposition === "cancelled" || disposition === "blocked") run.operatorBlocked = true;
		if (run.phase === "plan" && !event.isError && ["write", "edit", "ast_edit"].includes(event.toolName)) run.directEdits++;
		const nonInvalidating = event.toolName === "bash" && nonInvalidatingBash(String(args.command ?? ""), ctx.cwd);
		if (mutating && !nonInvalidating && /home\/cli\/(?:pi-extensions\/|[^/]*extension\.ts)/.test(String(args.path ?? args.command ?? ""))) {
			run.evidence ??= new Evidence(ctx.cwd);
		}
		const output = run.evidence ? event.content.map(b => b.type === "text" ? b.text : "").join("\n") : "";
		const truncated = Boolean((event.details as { truncation?: unknown } | undefined)?.truncation);
		if ((disposition === "cancelled" || disposition === "blocked") && deploy) {
			run.evidence?.blocked(event.toolName, args);
		} else {
			const edited = run.evidence?.observe(event.toolName, args, failure === "none", mutating, run.phase === "review", output, started, truncated, event.details);
			if (edited) {
				if (!deploy) run.deployments.clear();
				if (run.repair) run.repair.edited = true;
			}
		}
		run.seenResultIds.add(event.toolCallId);
		if (run.phase !== "execute") return;

		// Multi-step commands can mutate state even when exiting non-zero; review conservatively unless skipReview was chosen.
		if (mutating && !run.skipReview) run.needsReview = true;

		if (failure === "real") {
			// Count distinct failing calls without double-counting a codemode wrapper propagating a child error.
			const childAlreadyRecorded = [...run.failedCalls].some((id) => id.startsWith(`${event.toolCallId}/`));
			if (!childAlreadyRecorded) {
				const key = event.parentToolCallId ? `${event.parentToolCallId}/${event.toolCallId}` : event.toolCallId;
				run.failedCalls.add(key);
			}
		} else if (failure === "none" && (mutating || nonInvalidating) && event.toolName !== "codemode") {
			run.recoveredThisTurn = true;
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!isActive(ctx) || !run || event.toolName === HANDOFF_TOOL) return;
		const pending = run.inFlight.get(event.toolCallId);
		if (pending && event.isError) run.evidence?.blocked(pending.name, pending.args);
		run.inFlight.delete(event.toolCallId);
		if (!run.seenResultIds.has(event.toolCallId) && event.isError) {
			// Blocked before execution: distinguish a recoverable policy gate
			// from a tool that actually ran and returned an operator denial.
			toolAttempt(run, "blocked", Boolean(event.parentToolCallId));
			if (event.parentToolCallId) {
				const children = run.nestedCalls.get(event.parentToolCallId) ?? [];
				children.push({
					id: event.toolCallId,
					toolName: event.toolName,
					category: "blocked",
					status: "blocked",
					errorKind: "policy_denied",
					seq: ++run.nestedSeq,
				});
				run.nestedCalls.set(event.parentToolCallId, children);
			}
			if (run.phase === "execute") {
				const key = event.parentToolCallId ? `${event.parentToolCallId}/${event.toolCallId}` : event.toolCallId;
				run.failedCalls.add(key);
			}
		}
	});

	// Keep TUI assistant messages clean so unverified notices never enter LLM
	// context or trigger mimicry loops; emit a collapsible custom entry once on
	// settlement in TUI mode. Headless (!ctx.hasUI) keeps one deduplicated banner.
	pi.on("message_end", (event, ctx) => {
		const msg = event.message;
		if (!isActive(ctx) || !run || msg.role !== "assistant") return;
		run.batchSize = msg.content.filter(b => b.type === "toolCall").length;
		const tokens = msg.usage.input + msg.usage.cacheRead + msg.usage.cacheWrite;
		run.contextTokens = tokens + msg.usage.output;
		if (run.phase === "execute" && run.route !== "direct") plannerGap = 0;
		else plannerGap++;
		if (run.entryPending && tokens && msg.stopReason !== "error") {
			lastEntry = { model: overrides(ctx).executor ?? base.executor, hit: 100 * msg.usage.cacheRead / tokens, timestamp: Date.now() };
			run.entryPending = false;
		}
		if (ctx.hasUI) return;
		const e = run.evidence;
		if (!e || msg.stopReason !== "stop" || msg.content.some(b => b.type === "toolCall")) return;
		const reason = verificationReason(run, e);
		if (!reason) return;
		const firstText = msg.content.findIndex(b => b.type === "text");
		if (firstText < 0) return;
		const firstBlock = msg.content[firstText];
		if (!firstBlock || firstBlock.type !== "text" || !firstBlock.text.trim()) return;
		if (firstBlock.text.trimStart().startsWith("Orchestrator: not verified —")) return;
		const limitReached = run.reviews >= MAX_REVIEWS || run.repairs >= MAX_REPAIRS || run.handoffs >= MAX_HANDOFFS;
		const limitNote = limitReached
			? ` Cycle limit reached (reviews ${run.reviews}/${MAX_REVIEWS}, repairs ${run.repairs}/${MAX_REPAIRS}, handoffs ${run.handoffs}/${MAX_HANDOFFS}); send a follow-up prompt to continue fixing the remaining issues.`
			: "";
		const banner = `Orchestrator: not verified — ${reason}.${limitNote}`;
		const content = msg.content.map((b, i) => i === firstText && b.type === "text"
			? { ...b, text: `${banner}\n\n${b.text}` }
			: b);
		return { message: { ...msg, content } };
	});

	const fallbackTransition = (
		current: Run,
		next: Phase,
		entries: SessionBoundaryDraft[],
		note: string,
		details: TransitionReceiptDetails,
		ctx: ExtensionContext,
	) => {
		current.phase = next;
		current.failures = 0;
		current.recoveredThisTurn = false;
		current.failedCalls.clear();
		syncStatus(ctx);
		return {
			entries: [
				...entries,
				{
					type: "custom_message" as const,
					customType: TRANSITION_RECEIPT_TYPE,
					display: true,
					content: note,
					details,
				},
			],
			continue: true,
		};
	};

	pi.on("turn_end", (event, ctx) => {
		if (!isActive(ctx) || !run) return;
		if (event.outcome !== "completed" || event.message.role !== "assistant") {
			run.pendingTransition = undefined;
			run.pendingNestedReceipts.length = 0;
			run.nestedCalls.clear();
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
			run.seenResultIds.clear();
			return;
		}

		const nestedEntries: SessionBoundaryDraft[] = run.pendingNestedReceipts.splice(0).map((details) => ({
			type: "custom_message" as const,
			customType: NESTED_RECEIPT_TYPE,
			display: true,
			content: details.message,
			details,
		}));

		if (run.pendingTransition) {
			const { brief, phase } = run.pendingTransition;
			if (brief) {
				const repairing = run.phase === "review";
				if (repairing) {
					run.repair = { cycle: ++run.repairs, edited: false };
					audit(run, { kind: "repair", ...run.repair, status: "started" });
				}
				run.evidence ??= new Evidence(ctx.cwd);
				run.evidence.add(brief, { replan: run.replan && !repairing });
				run.replan = false;
				run.evidence.reviewed = false;
				run.mandatory ||= run.evidence.requiresReview || !run.pendingTransition.skipReview;
				run.needsReview = run.mandatory;
				const hit = recentHit(ctx);
				run.route = chooseRoute(mode(ctx), {
					contextTokens: run.contextTokens, hit, plannerGap, selfContained: brief.selfContained === true,
					steps: brief.steps.length, checks: brief.verification.length, initial: !run.handoffs && !run.steering && !run.directEdits,
					mandatory: run.mandatory,
				});
				run.handoffs++;
				run.entryPending = run.route !== "direct";
				audit(run, { ...shadow(run.contextTokens, hit, brief), actual: run.route === "direct" ? "planner" : "executor", route: run.route });
			} else if (run.evidence) {
				finishRepair(run, phase === "plan");
				audit(run, run.evidence.audit(false));
				run.replan = phase === "plan";
				if (phase === "review") {
					run.reviews++;
					run.needsReview = false;
					run.evidence.reviewed = false;
				}
			}
			run.phase = phase;
			run.skipReview = run.pendingTransition.skipReview;
			run.rechecking = false;
			run.pendingTransition = undefined;
			run.failures = 0;
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
			run.seenResultIds.clear();
			syncStatus(ctx);
			if (nestedEntries.length > 0) {
				return { entries: [...event.entries, ...nestedEntries] };
			}
			return;
		}

		if (run.failedCalls.size > 0) {
			run.failures += 1;
		} else if (run.recoveredThisTurn) {
			run.failures = 0;
		}
		run.recoveredThisTurn = false;
		run.failedCalls.clear();
		run.seenResultIds.clear();

		const locked = isPlanMode(ctx);
		run.locked = locked;

		if (run.phase === "execute" && run.failures >= FAILURE_THRESHOLD && event.context.pendingMessages.length === 0) {
			finishRepair(run, true);
			if (run.evidence) audit(run, run.evidence.audit(false));
			run.rechecking = false;
			run.replan = true;
			return fallbackTransition(
				run,
				"plan",
				[...event.entries, ...nestedEntries],
				transitionNote("plan", { planOnly: locked, autoReplan: true }),
				{ kind: "auto-replan", failures: run.failures },
				ctx,
			);
		}
		if (nestedEntries.length > 0) {
			return { entries: [...event.entries, ...nestedEntries] };
		}
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (!isActive(ctx) || !run || event.outcome !== "completed" || event.context.pendingMessages.length || event.continue) return;
		const e = run.evidence;
		if (!run.handoffs && !run.reviews) audit(run, shadow(run.contextTokens, recentHit(ctx), undefined, run.directEdits));
		if (!e) {
			finish(run, run.operatorBlocked ? "blocked" : "settled");
			return;
		}
		const reviewing = run.phase === "review";
		const snap = e.snapshot();
		const decision = recover({
			phase: run.phase, status: e.status, hasWork: e.hasWork || run.directEdits > 0, reviewable: e.reviewable,
			needsReview: run.needsReview || (!reviewing && (e.requiresReview || (e.status === "blocked" && snap.extensionCheck))),
			reviewed: e.reviewed, reviewRetried: run.reviewRetried,
			canReview: run.reviews < MAX_REVIEWS, operatorBlocked: run.operatorBlocked,
			staleOnly: e.staleOnly, canRecheck: !run.recheckUsed && !isPlanMode(ctx),
			canRepair: !run.fixUsed && !isPlanMode(ctx) && !snap.deployStatus && snap.checks.some(c => c.status === "failed"),
		});
		if (decision === "recheck" || decision === "repair") {
			const recheck = decision === "recheck";
			if (recheck) run.recheckUsed = true;
			else run.fixUsed = true;
			run.rechecking = recheck;
			audit(run, e.audit(false));
			audit(run, { kind: "recovery", status: decision });
			const note = recheck
				? "Only stale evidence remains. Recheck these previously authorized observations, not deployment: " + e.recheck.join(", ")
				: "A declared assertion failed. Diagnose and repair its cause within the approved scope, then verify. Do not repeat the same failure unchanged. " + e.gaps;
			return fallbackTransition(run, "execute", event.entries,
				"[Orchestrator → Executor] " + note + ". If unsafe or unavailable, report the blocker. Never repeat side effects.",
				{ kind: decision }, ctx);
		}
		const again = decision === "review";
		const retry = reviewing && again;
		if (again || decision === "pause") audit(run, { kind: "recovery", status: decision });
		finishRepair(run);
		if (reviewing && !again) audit(run, { kind: "review", status: e.reviewed ? "substantive" : "insufficient", repair: false });
		const outcome = e.audit(!again);
		if (decision === "pause" && outcome.status !== "failed") outcome.status = "blocked";
		if (outcome.status === "passed" && run.operatorBlocked) outcome.status = "blocked";
		if (outcome.status === "passed" && (reviewing ? !e.reviewed : run.needsReview || e.requiresReview)) outcome.status = "missing";
		audit(run, outcome);
		if (!again) {
			finish(run, outcome.status === "blocked" ? "blocked" : "settled", outcome.status);
			if (ctx.hasUI) {
				const reason = verificationReason(run, e) || (outcome.status !== "passed" ? "verification incomplete" : "");
				if (reason) {
					return {
						entries: [
							...event.entries,
							{
								type: "custom" as const,
								customType: VERIFICATION_ENTRY_TYPE,
								data: { ...verificationEntry(run, e, reason), status: outcome.status },
							},
						],
					};
				}
			}
			return;
		}
		if (retry) run.reviewRetried = true;
		// An interrupted inspection cannot count for the new review.
		e.reviewed = false;
		run.reviews++;
		run.needsReview = false;
		const finalReview = run.reviews >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || run.repairs >= MAX_REPAIRS || isPlanMode(ctx);
		const directPlan = run.phase === "plan" && !run.handoffs;
		return fallbackTransition(
			run,
			"review",
			event.entries,
			transitionNote("review", { finalReview, fallbackReview: true, directPlan }) +
				(e.gaps ? ` Outstanding checks: ${e.gaps}.` : "") +
				(retry ? " Status alone is insufficient. Inspect changed code or independently verify a check now." : ""),
			{ kind: "fallback-review", finalReview },
			ctx,
		);
	});

	pi.on("agent_settled", (event, ctx) => {
		const settledRun = run;
		const normalSettle = Boolean(settledRun && settledRun.closed && !event.aborted);
		const decisionUrl = normalSettle ? resolveDecisionUrl(env) : null;
		const shadowSnapshot =
			normalSettle && decisionUrl && settledRun
				? {
						taskId: settledRun.taskId,
						route: settledRun.route,
						evidenceStatus: settledRun.evidence?.status,
						sessionId: (() => {
							try {
								return ctx.sessionManager.getSessionId();
							} catch {
								return undefined;
							}
						})(),
						state: extractShadowSettlementState(ctx, settledRun),
					}
				: undefined;
		if (run && !run.closed) interrupt(run, event.aborted);
		reset(ctx);
		syncHandoffTool(ctx);
		if (shadowSnapshot?.state && decisionUrl) {
			void classifyChoice(
				shadowSnapshot.state,
				"settlement_audit",
				"Advisory post-settle audit: classify whether this settled task appears complete and verified.",
				{
					complete_and_verified: "The final answer addresses the request and cites relevant observed checks/verification.",
					missing_verification: "Work was done or claimed finished without citing observed verification checks.",
					follow_up_needed: "Open questions, partial work, or unresolved issues still need follow-up.",
				},
				{ url: decisionUrl, timeoutMs: 1800 },
			)
				.then((result) => {
					if (!result) return;
					try {
						if (
							shadowSnapshot.sessionId !== undefined &&
							ctx.sessionManager.getSessionId() !== shadowSnapshot.sessionId
						) {
							return;
						}
						pi.appendEntry(AUDIT, {
							kind: "decision_shadow",
							taskId: shadowSnapshot.taskId,
							route: shadowSnapshot.route,
							...(shadowSnapshot.evidenceStatus
								? { evidenceStatus: shadowSnapshot.evidenceStatus }
								: {}),
							choice: result.choice,
							probability: result.probability,
							advisory: true,
						});
					} catch {
						// Advisory shadow telemetry must never throw.
					}
				})
				.catch(() => {
					// Advisory shadow telemetry must never fail settlement.
				});
		}
	});
	pi.on("cache_warming_decision", (_event, ctx) => {
		if (!isSelected(ctx) || run) return;
		const pair = { ...base, ...overrides(ctx) };
		let plannerModel;
		try {
			plannerModel = target(ctx, "planner", pair.planner, "medium").model;
		} catch {
			return;
		}
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type !== "message") continue;
			const msg = entry.message as { role?: string; api?: string; provider?: string; model?: string; stopReason?: string };
			if (msg.role === "assistant" && msg.api !== "pi-virtual" && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
				if (msg.provider !== plannerModel.provider || msg.model !== plannerModel.id) {
					return { action: "stop" };
				}
				return;
			}
		}
	});
	pi.on("session_start", (_e, ctx) => {
		lastEntry = undefined;
		reset(ctx);
		syncHandoffTool(ctx);
	});
	pi.on("session_tree", (_e, ctx) => {
		lastEntry = undefined;
		reset(ctx);
		syncHandoffTool(ctx);
	});
	pi.on("session_shutdown", (_e, ctx) => {
		if (run && run.userSeen) interrupt(run);
		reset(ctx);
		pi.unregisterVirtualModel(PROVIDER, MODEL);
	});
	pi.on("model_select", (e, ctx) => {
		if (e.model.provider === PROVIDER && e.model.id === MODEL) {
			if (!ctx.isIdle()) {
				deferred = true;
				syncHandoffTool(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify("Orchestrator will activate on the next prompt.", "info");
				}
				return;
			}
			deferred = false;
			syncHandoffTool(ctx);
			return;
		}
		if (run) interrupt(run);
		lastEntry = undefined;
		reset(ctx);
		syncHandoffTool(ctx);
	});

	pi.registerCommand(MODEL, {
		description: "/orchestrator [status | planner <spec> | executor <spec> | routing <policy> | accept | reject | reopen | reset]",
		getArgumentCompletions: (prefix) =>
			["status", "planner ", "executor ", "accept", "reject", "reopen", ...policies.map(p => "routing " + p), "reset"]
				.filter((c) => c.startsWith(prefix))
				.map((c) => ({ value: c, label: c.trim() })),
		async handler(args, ctx) {
			const [cmd = "status", spec, ...extra] = args.trim().split(/\s+/).filter(Boolean);
			const saved = overrides(ctx);
			const pair = { ...base, ...saved };

			if (cmd === "status" && !spec) {
				const stateLabel = isSelected(ctx)
					? deferred
						? "deferred (next prompt)"
						: run
							? formatStatus(run.phase, pair)
							: "idle"
					: "not selected";
				ctx.ui.notify(
					`Orchestrator (${PROVIDER}/${MODEL}): ${stateLabel}\nPlanner:  ${pair.planner}\nExecutor: ${pair.executor}\nRouting: ${mode(ctx)}`,
					"info",
				);
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait for the current response to settle before changing Orchestrator models.", "warning");
				return;
			}
			if (cmd === "routing" && spec && !extra.length && policies.some(p => p === spec)) {
				pi.appendEntry(ROUTE_ENTRY, { mode: spec });
				ctx.ui.notify("Orchestrator routing: " + spec, "info");
				return;
			}
			if ((cmd === "accept" || cmd === "reject" || cmd === "reopen") && !spec) {
				const entry = ctx.sessionManager.getBranch().findLast(e => e.type === "custom" && e.customType === AUDIT &&
					(e.data as { kind?: string } | undefined)?.kind === "task");
				const last = entry?.type === "custom" ? entry.data as { taskId?: string; status?: string } : undefined;
				if (!last?.taskId || !["settled", "blocked"].includes(last.status ?? "")) {
					ctx.ui.notify("No finished Orchestrator task on this branch to grade.", "warning");
					return;
				}
				const status = { accept: "accepted", reject: "rejected", reopen: "reopened" }[cmd];
				pi.appendEntry(ACCEPTANCE_ENTRY, { taskId: last.taskId, status });
				ctx.ui.notify("Task " + last.taskId.slice(0, 8) + ": " + status + " (operator grade only).", "info");
				return;
			}
			if (cmd === "reset" && !spec) {
				pi.appendEntry(ROUTE_ENTRY, {});
				pi.appendEntry(PAIR_ENTRY, {});
				ctx.ui.notify(
					`Restored default Orchestrator pair (planner=${base.planner}, executor=${base.executor}).`,
					"info",
				);
				return;
			}
			if ((cmd === "planner" || cmd === "executor") && spec && extra.length === 0) {
				try {
					const resolved = target(ctx, cmd, spec, "medium");
					if (typeof ctx.modelRegistry.hasConfiguredAuth === "function" && !ctx.modelRegistry.hasConfiguredAuth(resolved.model)) {
						ctx.ui.notify(`No configured authentication for ${resolved.model.provider}/${resolved.model.id}.`, "error");
						return;
					}
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					return;
				}
				pi.appendEntry(PAIR_ENTRY, { ...saved, [cmd]: spec });
				syncStatus(ctx);
				ctx.ui.notify(`Orchestrator ${cmd} set to ${spec} for this branch.`, "info");
				return;
			}
			ctx.ui.notify("Usage: /orchestrator [status | planner <spec> | executor <spec> | routing standard|direct|adaptive|isolated | accept | reject | reopen | reset]", "warning");
		},
	});
}

export default function orchestrator(pi: ExtensionAPI): void {
	registerOrchestrator(pi);
}
