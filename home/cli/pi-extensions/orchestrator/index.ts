import type { ExtensionAPI, ExtensionContext, SessionBoundaryDraft, ToolAnnotations } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { branchData, defaults, overrides, PAIR_ENTRY, shortModelLabel, target, type Role } from "./pair.ts";
import {
	classifyFailure,
	HANDOFF_TOOL,
	readOnly,
	STATIC_PROTOCOL,
	transitionNote,
	validateHandoffInput,
	type Phase,
} from "./protocol.ts";
import {
	createHandoffRenderers,
	registerTransitionMessageRenderer,
	TRANSITION_RECEIPT_TYPE,
	type HandoffToolDetails,
	type TransitionReceiptDetails,
} from "./ui.ts";

const PROVIDER = "litellm";
const MODEL = "orchestrator";
const MAX_REVIEWS = 2; // One initial review + at most one targeted repair + final verdict.
const MAX_HANDOFFS = 4; // Hard cap on plan/review -> execute transitions per user prompt.
const FAILURE_THRESHOLD = 3;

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
		Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "Verification checks to run (execute)." }),
	),
	replanTriggers: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), { description: "Optional conditions that should trigger replan (execute)." }),
	),
	skipReview: Type.Optional(
		Type.Boolean({ description: "Skip automatic Planner review strictly for trivial mechanical 1–2 line edits (execute)." }),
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
	let turnToolCallCount = 0;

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
		turnToolCallCount = 0;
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
	const handoffRenderers = createHandoffRenderers(pi.events);

	pi.registerTool<typeof HandoffSchema, HandoffToolDetails>({
		name: HANDOFF_TOOL,
		label: "Orchestrator Handoff",
		description:
			"Transition between Orchestrator phases (execute: Planner -> Executor; replan: Executor -> Planner; review: Executor -> Planner review). Must be the sole tool call in its turn.",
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
			if (turnToolCallCount > 1) {
				return rejectedHandoff(payload.action, `${HANDOFF_TOOL} must be the sole tool call in its turn.`);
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
				if (run.reviews >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || (run.reviews > 0 && run.repairs >= 1)) {
					return rejectedHandoff("execute", "Orchestrator handoff budget exhausted; summarize results for the user.");
				}
				if (run.reviews > 0) run.repairs++;
				run.handoffs++;
				run.phase = "execute";
				run.skipReview = Boolean(payload.skipReview);
				run.failures = 0;
				run.recoveredThisTurn = false;
				run.failedCalls.clear();
				run.seenResultIds.clear();
				syncStatus(ctx);
				return {
					content: [{ type: "text", text: transitionNote("execute", { skipReview: payload.skipReview }) }],
					details: {
						action: "execute",
						accepted: true,
						summary: payload.summary,
						steps: payload.steps,
						verification: payload.verification,
						replanTriggers: payload.replanTriggers,
						...(payload.skipReview ? { skipReview: true } : {}),
					},
				};
			}

			if (payload.action === "replan") {
				if (run.phase !== "execute") {
					return rejectedHandoff("replan", 'action "replan" is only valid during Executor phase.');
				}
				run.phase = "plan";
				run.skipReview = false;
				run.failures = 0;
				run.recoveredThisTurn = false;
				run.failedCalls.clear();
				syncStatus(ctx);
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
			run.skipReview = false;
			run.phase = "review";
			run.failures = 0;
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
			run.seenResultIds.clear();
			syncStatus(ctx);
			const finalReview = run.reviews >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || locked;
			return {
				content: [{ type: "text", text: transitionNote("review", { finalReview }) }],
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
		turnToolCallCount = 0;
		syncStatus(ctx);
	});

	pi.on("message_start", (event, ctx) => {
		// Mid-run user steering/follow-ups skip `before_agent_start`; flip back to Planner immediately.
		if (!isActive(ctx) || !run || event.message.role !== "user") return;
		run.phase = "plan";
		run.skipReview = false;
		run.failures = 0;
		run.recoveredThisTurn = false;
		run.failedCalls.clear();
		syncStatus(ctx);
	});

	pi.on("message_end", (event, ctx) => {
		if (!isActive(ctx) || event.message.role !== "assistant") return;
		turnToolCallCount = event.message.content.filter((b) => b.type === "toolCall").length;
	});

	pi.on("tool_call", (event, ctx) => {
		if (!isActive(ctx)) return;
		const phase = run?.phase ?? "plan";
		const locked = isPlanMode(ctx);
		if (phase === "execute" && !locked) return;

		const args = (event.input ?? {}) as Record<string, unknown>;
		if (readOnly(event.toolName, args, lookupAnnotations(event.toolName))) return;

		if (locked) {
			return {
				block: true,
				reason: "Planner (/plan enabled) is read-only. Present your plan directly to the user and wait for `/plan off`.",
			};
		}
		if (phase === "review") {
			return {
				block: true,
				reason: `Planner review is read-only (do not retry mutating tools). Inspect changes read-only, then summarize or call ${HANDOFF_TOOL}(action: "execute").`,
			};
		}
		return {
			block: true,
			reason: `Planner phase is read-only (do not retry mutating tools). Explore read-only first, then call ${HANDOFF_TOOL}(action: "execute") for the Executor.`,
		};
	});

	pi.on("tool_result", (event, ctx) => {
		if (!isActive(ctx) || run?.phase !== "execute") return;
		if (event.toolName === HANDOFF_TOOL) return;
		run.seenResultIds.add(event.toolCallId);

		const args = (event.input ?? {}) as Record<string, unknown>;
		const annotations = lookupAnnotations(event.toolName);
		const mutating = event.toolName !== "codemode" && !readOnly(event.toolName, args, annotations);
		const fileEditOnly = event.toolName === "edit" || event.toolName === "write" || event.toolName === "ast_edit";

		// Multi-step commands can mutate state even when exiting non-zero; review conservatively unless skipReview was chosen.
		if (mutating && !run.skipReview) run.needsReview = true;

		const failure = classifyFailure(event.toolName, args, event.isError, event.structuredContent, event.content);
		if (failure === "real") {
			// Count distinct failing calls without double-counting a codemode wrapper propagating a child error.
			const childAlreadyRecorded = [...run.failedCalls].some((id) => id.startsWith(`${event.toolCallId}/`));
			if (!childAlreadyRecorded) {
				const key = event.parentToolCallId ? `${event.parentToolCallId}/${event.toolCallId}` : event.toolCallId;
				run.failedCalls.add(key);
			}
		} else if (failure === "none" && mutating) {
			run.recoveredThisTurn = true;
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!isActive(ctx) || run?.phase !== "execute") return;
		if (event.toolName === HANDOFF_TOOL) return;
		if (!run.seenResultIds.has(event.toolCallId) && event.isError) {
			run.failedCalls.add(event.toolCallId);
		}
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
		turnToolCallCount = 0;
		if (!isActive(ctx) || !run) return;
		if (event.outcome !== "completed" || event.message.role !== "assistant") {
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
			run.seenResultIds.clear();
			return;
		}

		if (run.phase === "review" && event.context.pendingMessages.length === 0) {
			run.needsReview = false;
		}

		if (run.failedCalls.size > 0) {
			run.failures += run.failedCalls.size;
		} else if (run.recoveredThisTurn) {
			run.failures = 0;
		}
		run.recoveredThisTurn = false;
		run.failedCalls.clear();
		run.seenResultIds.clear();

		const locked = isPlanMode(ctx);
		run.locked = locked;

		if (run.phase === "execute" && run.failures >= FAILURE_THRESHOLD && event.context.pendingMessages.length === 0) {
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
		if (
			!isActive(ctx) ||
			!run?.needsReview ||
			event.outcome !== "completed" ||
			event.context.pendingMessages.length > 0 ||
			run.reviews >= MAX_REVIEWS
		) {
			return;
		}
		run.reviews++;
		run.needsReview = false;
		const finalReview = run.reviews >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || isPlanMode(ctx);
		return fallbackTransition(
			run,
			"review",
			event.entries,
			transitionNote("review", { finalReview, fallbackReview: true }),
			{ kind: "fallback-review", finalReview },
			ctx,
		);
	});

	pi.on("agent_settled", (_e, ctx) => {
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
		reset(ctx);
		syncHandoffTool(ctx);
	});
	pi.on("session_tree", (_e, ctx) => {
		reset(ctx);
		syncHandoffTool(ctx);
	});
	pi.on("session_shutdown", (_e, ctx) => reset(ctx));
	pi.on("model_select", (e, ctx) => {
		if (e.model.provider === PROVIDER && e.model.id === MODEL) {
			if (!ctx.isIdle()) {
				deferred = true;
				if (ctx.hasUI) {
					ctx.ui.notify("Orchestrator will activate on the next prompt.", "info");
				}
				return;
			}
			deferred = false;
			syncHandoffTool(ctx);
			return;
		}
		reset(ctx);
		if (ctx.isIdle()) syncHandoffTool(ctx);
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
