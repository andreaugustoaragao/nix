import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { AUDIT, deployment, Evidence, nonInvalidatingBash, shadow, validateCheck } from "./evidence.ts";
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
	registerTransitionMessageRenderer,
	registerVerificationEntryRenderer,
	TRANSITION_RECEIPT_TYPE,
	VERIFICATION_ENTRY_TYPE,
	type HandoffToolDetails,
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
	verification: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Mandatory pre-deploy checks: 'bash: <exact standalone test command>', 'read: <path>', or 'runtime: <isolated test command> => <exact success line>'. No prose, chains or install steps." }),
	),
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
	pendingTransition?: { phase: Phase; skipReview: boolean; brief?: Extract<HandoffPayload, { action: "execute" }> };
	evidence?: Evidence;
	contextTokens: number;
	directEdits: number;
	entryPending: boolean;
	repairPending?: boolean;
	reviewRetried: boolean;
	batchSize: number;
	inFlight: Map<string, { name: string; args: Record<string, unknown>; revision: number }>;
}

function createRun(locked = false): Run {
	return {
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

export function registerOrchestrator(pi: ExtensionAPI, env: Record<string, string | undefined> = process.env): void {
	const base = defaults(env);
	const childRole = resolveChildRole(env);
	let run: Run | undefined;
	let deferred = false;
	let lastStatus: string | undefined;
	let lastEntry: { model: string; hit: number; timestamp: number } | undefined;
	const recentHit = (ctx: ExtensionContext) => lastEntry && Date.now() - lastEntry.timestamp < 300_000 &&
		lastEntry.model === (overrides(ctx).executor ?? base.executor) ? lastEntry.hit : null;
	const reviewEvent = (e: Evidence) => ({ kind: "review", status: e.reviewed ? "substantive" : "insufficient", repair: false });
	const verificationReason = (current: Run, e: Evidence): string =>
		e.gaps ||
		(current.phase === "review" && !e.reviewed
			? "no substantive review evidence"
			: current.phase !== "review" && current.needsReview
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
				: current.phase !== "review" && current.needsReview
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
		const spec = phase === "execute" ? pair.executor : pair.planner;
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
				// Fresh user prompt or mid-run steering/follow-up resets cycle budgets,
				// while preserving `needsReview` for any mutations already executed.
				run.reviews = 0;
				run.handoffs = 0;
				run.repairs = 0;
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
			const role: Role = run.phase === "execute" ? "executor" : "planner";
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
				if (run.reviews >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || (run.reviews > 0 && run.repairs >= MAX_REPAIRS)) {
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
				if (run.reviews > 0) run.repairs++;
				run.handoffs++;
				const runtime = payload.verification.some(check => /^runtime[:\s]/.test(check));
				const skipReview = !runtime && Boolean(payload.skipReview) && (!run.needsReview || run.phase === "review");
				run.pendingTransition = { phase: "execute", skipReview, brief: payload };
				return {
					content: [{ type: "text", text: transitionNote("execute", { skipReview }) }],
					details: {
						action: "execute",
						accepted: true,
						summary: payload.summary,
						steps: payload.steps,
						verification: payload.verification,
						replanTriggers: payload.replanTriggers,
						skipReview,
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
			run.reviews++;
			run.pendingTransition = { phase: "review", skipReview: false };
			const finalReview = run.reviews >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || run.repairs >= MAX_REPAIRS || locked;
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
		run = createRun(isPlanMode(ctx));
		syncStatus(ctx);
	});

	pi.on("message_start", (event, ctx) => {
		// Mid-run user steering/follow-ups skip `before_agent_start`; flip back to Planner immediately.
		if (!isActive(ctx) || !run || event.message.role !== "user") return;
		if (run.phase === "execute") pi.appendEntry(AUDIT, { kind: "interrupted" });
		if (run.phase === "review") {
			if (!run.evidence?.reviewed) run.needsReview = true;
			else {
				// Clear stale evidence from a completed review before handling the new follow-up.
				run.evidence = undefined;
				run.needsReview = false;
				run.reviewRetried = false;
			}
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

	pi.on("tool_call", (event, ctx) => {
		if (!isActive(ctx)) return;
		const phase = run?.phase ?? "plan";
		const locked = isPlanMode(ctx);
		const args = (event.input ?? {}) as Record<string, unknown>;
		if (run && !locked && phase !== "review" && deployment(event.toolName, args)) {
			run.evidence ??= new Evidence(ctx.cwd);
			if (run.batchSize > 1 || event.parentToolCallId) {
				run.evidence.blocked(event.toolName, args);
				return { block: true, reason: "Run deployment alone, outside codemode, after verification completes." };
			}
		}
		if (run && event.toolName !== HANDOFF_TOOL) {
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
		if (run.phase === "plan" && !event.isError && ["write", "edit", "ast_edit"].includes(event.toolName)) run.directEdits++;
		const nonInvalidating = event.toolName === "bash" && nonInvalidatingBash(String(args.command ?? ""));
		if (mutating && !nonInvalidating && /home\/cli\/(?:pi-extensions\/|[^/]*extension\.ts)/.test(String(args.path ?? args.command ?? ""))) {
			run.evidence ??= new Evidence(ctx.cwd);
		}
		const output = run.evidence ? event.content.map(b => b.type === "text" ? b.text : "").join("\n") : "";
		const truncated = Boolean((event.details as { truncation?: unknown } | undefined)?.truncation);
		const edited = run.evidence?.observe(event.toolName, args, failure === "none", mutating, run.phase === "review", output, started, truncated);
		if (run.phase !== "execute") return;
		if (edited && run.repairPending !== undefined) run.repairPending = true;
		run.seenResultIds.add(event.toolCallId);

		// Multi-step commands can mutate state even when exiting non-zero; review conservatively unless skipReview was chosen.
		if (mutating && !run.skipReview) run.needsReview = true;

		if (failure === "real") {
			// Count distinct failing calls without double-counting a codemode wrapper propagating a child error.
			const childAlreadyRecorded = [...run.failedCalls].some((id) => id.startsWith(`${event.toolCallId}/`));
			if (!childAlreadyRecorded) {
				const key = event.parentToolCallId ? `${event.parentToolCallId}/${event.toolCallId}` : event.toolCallId;
				run.failedCalls.add(key);
			}
		} else if (failure === "none" && (mutating || nonInvalidating)) {
			run.recoveredThisTurn = true;
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!isActive(ctx) || !run || event.toolName === HANDOFF_TOOL) return;
		const pending = run.inFlight.get(event.toolCallId);
		if (pending && event.isError) run.evidence?.blocked(pending.name, pending.args);
		run.inFlight.delete(event.toolCallId);
		if (run.phase === "execute" && !run.seenResultIds.has(event.toolCallId) && event.isError) {
			run.failedCalls.add(event.toolCallId);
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
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
			run.seenResultIds.clear();
			return;
		}

		if (run.pendingTransition) {
			const { brief, phase } = run.pendingTransition;
			if (brief) {
				const fromPlan = run.phase === "plan";
				if (run.phase === "review") run.repairPending = false;
				run.evidence ??= new Evidence(ctx.cwd);
				run.evidence.add(brief, { replan: fromPlan && run.evidence.checks.length > 0 });
				run.evidence.reviewed = false;
				run.entryPending = true;
				run.needsReview = !run.pendingTransition.skipReview;
				pi.appendEntry(AUDIT, shadow(run.contextTokens, recentHit(ctx), brief));
			} else if (run.evidence) {
				pi.appendEntry(AUDIT, run.evidence.audit(false));
				if (phase === "review") run.evidence.reviewed = false;
			}
			run.phase = phase;
			run.skipReview = run.pendingTransition.skipReview;
			run.pendingTransition = undefined;
			run.failures = 0;
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
			run.seenResultIds.clear();
			syncStatus(ctx);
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
			if (run.evidence) pi.appendEntry(AUDIT, run.evidence.audit(false));
			return fallbackTransition(
				run,
				"plan",
				event.entries,
				transitionNote("plan", { planOnly: locked, autoReplan: true }),
				{ kind: "auto-replan", failures: run.failures },
				ctx,
			);
		}
	});

	pi.on("agent_before_settle", (event, ctx) => {
		if (!isActive(ctx) || !run || event.outcome !== "completed" || event.context.pendingMessages.length || event.continue) return;
		const e = run.evidence;
		if (!run.handoffs && !run.reviews) pi.appendEntry(AUDIT, shadow(run.contextTokens, recentHit(ctx), undefined, run.directEdits));
		if (!e) return;
		const reviewing = run.phase === "review";
		const retry = reviewing && !e.reviewed && !run.reviewRetried && e.reviewable;
		const fallback = !reviewing && (run.needsReview || (e.status !== "passed" && e.reviewable));
		const again = (retry || fallback) && run.reviews < MAX_REVIEWS;
		if (run.repairPending !== undefined && (e.status === "passed" || !again)) {
			pi.appendEntry(AUDIT, { kind: "review", status: "substantive", repair: run.repairPending && e.status === "passed" });
			run.repairPending = undefined;
		}
		if (reviewing && !again) pi.appendEntry(AUDIT, reviewEvent(e));
		const outcome = e.audit(!again);
		if (reviewing && !e.reviewed && outcome.status === "passed") outcome.status = "missing";
		pi.appendEntry(AUDIT, outcome);
		if (!again) {
			if (ctx.hasUI) {
				const reason = verificationReason(run, e);
				if (reason) {
					return {
						entries: [
							...event.entries,
							{
								type: "custom" as const,
								customType: VERIFICATION_ENTRY_TYPE,
								data: verificationEntry(run, e, reason),
							},
						],
					};
				}
			}
			return;
		}
		if (retry) run.reviewRetried = true;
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
		if (event.aborted && run?.phase === "execute") pi.appendEntry(AUDIT, { kind: "interrupted" });
		reset(ctx);
		syncHandoffTool(ctx);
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
		if (run?.phase === "execute") pi.appendEntry(AUDIT, { kind: "interrupted" });
		lastEntry = undefined;
		reset(ctx);
		syncHandoffTool(ctx);
	});

	pi.registerCommand(MODEL, {
		description: "/orchestrator [status | planner <provider/id[:thinking]> | executor <spec> | reset]",
		getArgumentCompletions: (prefix) =>
			["status", "planner ", "executor ", "reset"]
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
					`Orchestrator (${PROVIDER}/${MODEL}): ${stateLabel}\nPlanner:  ${pair.planner}\nExecutor: ${pair.executor}`,
					"info",
				);
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait for the current response to settle before changing Orchestrator models.", "warning");
				return;
			}
			if (cmd === "reset" && !spec) {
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
			ctx.ui.notify("Usage: /orchestrator [status | planner <provider/id[:thinking]> | executor <spec> | reset]", "warning");
		},
	});
}

export default function orchestrator(pi: ExtensionAPI): void {
	registerOrchestrator(pi);
}
