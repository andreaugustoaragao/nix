import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { filePath } from "../../pi-extensions/orchestrator/check-read.ts";
import {
	AUDIT,
	deployment,
	Evidence,
	nonInvalidatingBash,
	operation,
	shadow,
	validateCheck,
} from "../../pi-extensions/orchestrator/evidence.ts";
import {
	ACCEPTANCE_ENTRY,
	ROUTE_ENTRY,
	canonicalRetryKey,
	category,
	classifyNestedErrorKind,
	chooseRoute,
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
} from "../../pi-extensions/orchestrator/policy.ts";
import {
	classifyFailure,
	HANDOFF_TOOL,
	readOnly,
	STATIC_PROTOCOL,
	transitionNote,
	validateHandoffInput,
	type HandoffPayload,
	type Phase,
} from "../../pi-extensions/orchestrator/protocol.ts";
import {
	branchData,
	defaults,
	ENABLED_ENTRY,
	isOrchestratorEnabled,
	overrides,
	PAIR_ENTRY,
	shortModelLabel,
	target,
	type Role,
	type ThinkingLevel,
} from "./pair.ts";
import {
	createHandoffRenderers,
	NESTED_RECEIPT_TYPE,
	registerOrchestratorRenderers,
	TRANSITION_RECEIPT_TYPE,
	VERIFICATION_ENTRY_TYPE,
	type HandoffToolDetails,
	type NestedReceiptDetails,
	type TransitionReceiptDetails,
	type VerificationEntryData,
} from "./ui.ts";

const STATUS_KEY = "orchestrator";
const MAX_REVIEWS = 4;
const MAX_REPAIRS = 3;
const MAX_HANDOFFS = 6;
const FAILURE_THRESHOLD = 5;

const PHASE_LABELS: Record<Phase, string> = {
	plan: "Planner",
	execute: "Executor",
	review: "Planner review",
};

const OMP_READ_ONLY_TOOLS = new Set(["glob", "ask", "wait", "todo"]);
const OMP_READ_ONLY_AGENTS = new Set(["scout", "reviewer", "security-reviewer", "researcher"]);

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
	inFlight: Map<string, { name: string; args: Record<string, unknown>; revision: number }>;
	nestedCalls: Map<string, ObservedNestedCall[]>;
	nestedSeq: number;
	pendingNestedReceipts: NestedReceiptDetails[];
	batchSize: number;
	contextTokens: number;
	entryPending: boolean;
	directEdits: number;
	reviewRetried: boolean;
	repair?: { cycle: number; edited: boolean };
	evidence?: Evidence;
	pendingTransition?: {
		phase: Phase;
		skipReview: boolean;
		route?: Route;
		hit?: number | null;
		brief?: Extract<HandoffPayload, { action: "execute" }>;
	};
}

function createRun(locked: boolean): Run {
	return {
		taskId: randomUUID(),
		route: "delegated",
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
		inFlight: new Map(),
		nestedCalls: new Map(),
		nestedSeq: 0,
		pendingNestedReceipts: [],
		batchSize: 0,
		contextTokens: 0,
		entryPending: false,
		directEdits: 0,
		reviewRetried: false,
	};
}

function isReadOnlyTaskCall(args: Record<string, unknown>): boolean {
	const tasks = Array.isArray(args.tasks) ? args.tasks : undefined;
	if (!tasks || tasks.length === 0) return false;
	for (const item of tasks) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return false;
		const rec = item as Record<string, unknown>;
		if (rec.isolated === true) return false;
		const agent = typeof rec.agent === "string" ? rec.agent.trim().toLowerCase() : "";
		if (!OMP_READ_ONLY_AGENTS.has(agent)) return false;
	}
	return true;
}

export function ompReadOnly(name: string, args: Record<string, unknown>): boolean {
	// `eval` can execute arbitrary Python/JS `sh(...)` and `write(...)` outside `tool_call` interception.
	if (name === "eval" || name === "elevate" || name === "gpg_unlock" || name === "tyler_vault_action") {
		return false;
	}
	if (OMP_READ_ONLY_TOOLS.has(name)) return true;
	if (name === "task") return isReadOnlyTaskCall(args);
	return readOnly(name, args);
}

function isOmpPlanMode(ctx: ExtensionContext): boolean {
	const modes = (ctx as unknown as { sessionModes?: { getState?: () => { plan?: string } } }).sessionModes;
	return modes?.getState?.()?.plan === "active";
}

function isSubagent(ctx: ExtensionContext): { sub: boolean; name: string } {
	const agent = (ctx as unknown as { agent?: { kind?: string; name?: string } }).agent;
	return {
		sub: agent?.kind === "sub",
		name: (agent?.name ?? "").trim().toLowerCase(),
	};
}

const HANDOFF_SCHEMA = {
	type: "object",
	properties: {
		action: { type: "string", enum: ["execute", "replan", "review"] },
		summary: { type: "string", minLength: 1, maxLength: 600 },
		steps: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
		verification: {
			type: "array",
			minItems: 1,
			description: "Standalone pre-deployment checks. Runtime probes require an exact success line. Legacy check labels are accepted.",
			items: {
				anyOf: [
					{
						type: "object",
						properties: { kind: { type: "string", enum: ["read"] }, path: { type: "string", minLength: 1 } },
						required: ["kind", "path"],
					},
					{
						type: "object",
						properties: { kind: { type: "string", enum: ["bash"] }, command: { type: "string", minLength: 1 } },
						required: ["kind", "command"],
					},
					{
						type: "object",
						properties: {
							kind: { type: "string", enum: ["runtime"] },
							command: { type: "string", minLength: 1 },
							expected: { type: "string", minLength: 1 },
						},
						required: ["kind", "command", "expected"],
					},
					{ type: "string", minLength: 1 },
				],
			},
		},
		selfContained: { type: "boolean", description: "The current request and brief suffice without earlier context." },
		replanTriggers: { type: "array", items: { type: "string", minLength: 1 } },
		skipReview: { type: "boolean", description: "Skip review for a mechanical change or deterministic passing checks; mandatory review still applies." },
		reason: { type: "string", minLength: 1 },
		checksRun: { type: "array", items: { type: "string", minLength: 1 } },
	},
	required: ["action"],
} as const;

function rejectedHandoff(action: HandoffToolDetails["action"], error: string) {
	return {
		content: [{ type: "text" as const, text: error }],
		isError: true,
		details: { action, accepted: false, error } satisfies HandoffToolDetails,
	};
}

export function registerOmpOrchestrator(
	pi: ExtensionAPI,
	env: Record<string, string | undefined> = process.env,
): void {
	const base = defaults(env);
	let run: Run | undefined;
	let enabledCache = false;
	let lastHud: string | undefined;
	let plannerGap = 0;
	let lastEntry: { model: string; hit: number; timestamp: number } | undefined;
	let previousModel: { model: unknown; thinkingLevel?: ThinkingLevel } | undefined;
	let steers = 0;
	let followUps = 0;

	const audit = (r: Run, data: Record<string, unknown>) => {
		pi.appendEntry(AUDIT, { ...data, taskId: r.taskId });
	};

	const mode = (ctx: ExtensionContext) => policy(branchData(ctx, ROUTE_ENTRY).mode);
	const recentHit = (ctx: ExtensionContext): number | null => {
		const execSpec = overrides(ctx).executor ?? base.executor;
		if (!lastEntry || lastEntry.model !== execSpec) return null;
		return Date.now() - lastEntry.timestamp <= 300_000 ? lastEntry.hit : null;
	};

	const finishRepair = (r: Run, interrupted = false) => {
		if (!r.repair) return;
		audit(r, { kind: "repair", ...r.repair, status: interrupted ? "interrupted" : "completed" });
		r.repair = undefined;
	};

	const finish = (r: Run, status: "settled" | "blocked" | "interrupted", verification?: string) => {
		if (r.closed) return;
		r.closed = true;
		audit(r, { kind: "task", status, ...(verification ? { verification } : {}) });
	};

	const interrupt = (r: Run, aborted = false) => {
		if (r.closed) return;
		finishRepair(r, true);
		if (r.evidence) audit(r, r.evidence.audit(false));
		if (r.phase === "execute" || aborted) audit(r, { kind: "interrupted", ...(aborted ? { aborted: true } : {}) });
		finish(r, "interrupted");
	};

	const toolAttempt = (r: Run, disposition: ToolCategory, nested: boolean) => {
		audit(r, { kind: "tool_attempt", phase: r.phase, attempt: ++r.attempt, category: disposition, nested });
	};

	const verificationReason = (r: Run, e: Evidence): string =>
		e.gaps ||
		(r.operatorBlocked ? "operator action required" : "") ||
		(r.phase === "review" && !e.reviewed
			? "no substantive review evidence"
			: r.phase !== "review" && (r.needsReview || e.requiresReview)
				? "Planner review pending"
				: "");

	const verificationEntry = (r: Run, e: Evidence, reason: string): VerificationEntryData => {
		const snap = e.snapshot();
		const limitReached = r.reviews >= MAX_REVIEWS || r.repairs >= MAX_REPAIRS || r.handoffs >= MAX_HANDOFFS;
		return {
			status: snap.status,
			reason,
			checks: snap.checks,
			...(snap.deployStatus ? { deployStatus: snap.deployStatus } : {}),
			reviewRequired: r.phase === "review" || r.needsReview || e.requiresReview,
			reviewed: e.reviewed,
			operatorBlocked: r.operatorBlocked,
			...(limitReached
				? {
						cycleLimit: {
							reviews: r.reviews,
							maxReviews: MAX_REVIEWS,
							repairs: r.repairs,
							maxRepairs: MAX_REPAIRS,
							handoffs: r.handoffs,
							maxHandoffs: MAX_HANDOFFS,
						},
					}
				: {}),
		};
	};

	const setHud = (ctx: ExtensionContext, next: string | undefined) => {
		if (!ctx.hasUI || next === lastHud) return;
		lastHud = next;
		ctx.ui.setStatus(STATUS_KEY, next);
	};

	const formatStatus = (phase: Phase, pair: { planner: string; executor: string }): string => {
		const plannerLabel = shortModelLabel(pair.planner);
		const executorLabel = shortModelLabel(pair.executor);
		const active = phase === "execute" ? executorLabel : plannerLabel;
		return `Orch · ${PHASE_LABELS[phase]} (${active})`;
	};

	const syncStatus = (ctx: ExtensionContext) => {
		if (!enabledCache) {
			setHud(ctx, undefined);
			return;
		}
		const pair = { ...base, ...overrides(ctx) };
		setHud(ctx, run ? formatStatus(run.phase, pair) : `Orch · idle (${shortModelLabel(pair.planner)}→${shortModelLabel(pair.executor)})`);
	};

	const syncHandoffTool = async (ctx: ExtensionContext) => {
		if (isSubagent(ctx).sub) return;
		if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
		try {
			const active = pi.getActiveTools();
			const has = active.includes(HANDOFF_TOOL);
			if (enabledCache && !has) {
				await pi.setActiveTools([...active, HANDOFF_TOOL]);
			} else if (!enabledCache && has) {
				await pi.setActiveTools(active.filter((name) => name !== HANDOFF_TOOL));
			}
		} catch {
			// Ignore during initialization before tool registry is ready.
		}
	};

	const applyRoleModel = async (ctx: ExtensionContext, role: Role) => {
		const pair = { ...base, ...overrides(ctx) };
		const rawThinking = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined;
		const currentLevel =
			typeof rawThinking === "string" && ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(rawThinking)
				? (rawThinking as ThinkingLevel)
				: undefined;
		let resolved;
		try {
			resolved = target(ctx, role, pair[role], currentLevel);
		} catch {
			try {
				resolved = target(ctx, role, base[role], currentLevel);
			} catch {
				return;
			}
		}
		const cur = ctx.model as { provider?: string; id?: string } | undefined;
		if (cur?.provider !== resolved.model.provider || cur?.id !== resolved.model.id) {
			if (typeof pi.setModel === "function") {
				await pi.setModel(resolved.model as Parameters<ExtensionAPI["setModel"]>[0]);
			}
		}
		if (resolved.thinkingLevel && typeof pi.setThinkingLevel === "function") {
			pi.setThinkingLevel(resolved.thinkingLevel as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
		}
	};

	const applyPhaseModel = async (ctx: ExtensionContext, current: Run) => {
		const role: Role = current.phase === "execute" && current.route !== "direct" ? "executor" : "planner";
		await applyRoleModel(ctx, role);
	};

	const isActive = (ctx: ExtensionContext) => enabledCache && !isSubagent(ctx).sub;

	const startRun = (ctx: ExtensionContext) => {
		const next = createRun(isOmpPlanMode(ctx));
		audit(next, { kind: "task", status: "started", route: mode(ctx) });
		return next;
	};

	const resetRun = (ctx: ExtensionContext) => {
		run = undefined;
		steers = followUps = 0;
		syncStatus(ctx);
	};

	registerOrchestratorRenderers(pi);
	const handoffRenderers = createHandoffRenderers();

	pi.registerTool({
		name: HANDOFF_TOOL,
		label: "Orchestrator Handoff",
		description:
			"Transition between Orchestrator phases (execute: Planner -> Executor; replan: Executor -> Planner; review: Executor -> Planner review). At most one call per turn; takes effect after any sibling tool calls in the turn finish.",
		parameters: HANDOFF_SCHEMA,
		defaultInactive: true,
		...handoffRenderers,
		async execute(_toolCallId, rawArgs, _signal, _onUpdate, ctx) {
			const argsObj = (rawArgs ?? {}) as Record<string, unknown>;
			const rawAction = argsObj.action === "replan" || argsObj.action === "review" ? argsObj.action : "execute";
			const parsed = validateHandoffInput(rawArgs);
			if (!parsed.ok) return rejectedHandoff(rawAction, parsed.error);
			const payload = parsed.payload;

			if (!isActive(ctx) || !run) {
				return rejectedHandoff(payload.action, `${HANDOFF_TOOL} is only available when /orchestrator is enabled.`);
			}
			if (run.pendingTransition) {
				return rejectedHandoff(payload.action, `Only one ${HANDOFF_TOOL} call is allowed per turn.`);
			}

			const locked = isOmpPlanMode(ctx);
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
				if (
					run.reviews >= MAX_REVIEWS ||
					run.handoffs >= MAX_HANDOFFS ||
					(run.phase === "review" && run.repairs >= MAX_REPAIRS)
				) {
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
					return rejectedHandoff(
						"execute",
						"Inspect a changed file, patch hunks, or independently run a declared check before requesting repair. Status/stat alone is not review.",
					);
				}
				const runtime = payload.verification.some((check) => /^runtime[:\s]/.test(check));
				const forced = runtime || run.evidence?.requiresReview || run.mandatory || run.needsReview;
				const skipReview = !forced && Boolean(payload.skipReview);
				const hit = recentHit(ctx);
				const nextRoute = chooseRoute(mode(ctx), {
					contextTokens: run.contextTokens,
					hit,
					plannerGap,
					selfContained: payload.selfContained === true,
					steps: payload.steps.length,
					checks: payload.verification.length,
					initial: !run.handoffs && !run.steering && !run.directEdits,
					mandatory: Boolean(run.mandatory || run.evidence?.requiresReview || !skipReview),
				});
				run.pendingTransition = { phase: "execute", skipReview, route: nextRoute, hit, brief: payload };
				// OMP's agent-loop pushes turn_end without awaiting extension handlers before
				// prepareProviderCall reads config.getModel() for the next turn. Switch the
				// model eagerly while keeping run.phase/status deferred until turn_end.
				await applyRoleModel(ctx, nextRoute === "direct" ? "planner" : "executor");
				return {
					content: [
						{
							type: "text" as const,
							text:
								transitionNote("execute", { skipReview }) +
								(forced ? " Independent review is mandatory for this revision." : "") +
								" Run declared shell checks separately in the session checkout; use foreground results as evidence.",
						},
					],
					details: {
						action: "execute",
						accepted: true,
						summary: payload.summary,
						steps: payload.steps,
						verification: payload.verification,
						replanTriggers: payload.replanTriggers,
						skipReview,
						mandatory: Boolean(forced),
					} satisfies HandoffToolDetails,
				};
			}

			if (payload.action === "replan") {
				if (run.phase !== "execute") {
					return rejectedHandoff("replan", 'action "replan" is only valid during Executor phase.');
				}
				run.pendingTransition = { phase: "plan", skipReview: false };
				await applyRoleModel(ctx, "planner");
				return {
					content: [{ type: "text" as const, text: transitionNote("plan", { planOnly: locked }) }],
					details: {
						action: "replan",
						accepted: true,
						reason: payload.reason,
					} satisfies HandoffToolDetails,
				};
			}

			if (run.phase !== "execute") {
				return rejectedHandoff("review", 'action "review" is only valid during Executor phase.');
			}
			if (run.reviews >= MAX_REVIEWS) {
				return rejectedHandoff("review", "Review budget exhausted.");
			}
			run.pendingTransition = { phase: "review", skipReview: false };
			await applyRoleModel(ctx, "planner");
			const finalReview =
				run.reviews + 1 >= MAX_REVIEWS || run.handoffs >= MAX_HANDOFFS || run.repairs >= MAX_REPAIRS || locked;
			return {
				content: [
					{
						type: "text" as const,
						text:
							transitionNote("review", { finalReview }) +
							(run.evidence?.gaps ? ` Outstanding: ${run.evidence.gaps}.` : ""),
					},
				],
				details: {
					action: "review",
					accepted: true,
					summary: payload.summary,
					checksRun: payload.checksRun,
				} satisfies HandoffToolDetails,
			};
		},
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (isSubagent(ctx).sub) return;
		if (event.reason === "revive") return;
		enabledCache = isOrchestratorEnabled(ctx, env);
		if (!enabledCache) {
			syncStatus(ctx);
			return;
		}
		if (!run || run.closed) {
			run = startRun(ctx);
			steers = followUps = 0;
		} else {
			run.locked = isOmpPlanMode(ctx);
			run.phase = "plan";
			run.skipReview = false;
			run.failures = 0;
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
		}
		await applyPhaseModel(ctx, run);
		syncStatus(ctx);
		if (!event.systemPrompt.includes(STATIC_PROTOCOL)) {
			return { systemPrompt: [...event.systemPrompt, STATIC_PROTOCOL] };
		}
	});

	pi.on("input", (event, ctx) => {
		if (!isActive(ctx) || !run) return;
		const behavior = (event as { streamingBehavior?: string }).streamingBehavior;
		if (behavior === "steer") steers++;
		if (behavior === "followUp") followUps++;
	});

	pi.on("message_start", async (event, ctx) => {
		if (!isActive(ctx) || !run || event.message.role !== "user") return;
		if (!run.userSeen) {
			run.userSeen = true;
			return;
		}
		if (steers === 0 && followUps > 0) {
			followUps--;
			interrupt(run);
			run = startRun(ctx);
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
		await applyPhaseModel(ctx, run);
		syncStatus(ctx);
	});

	pi.on("context", (event, ctx) => {
		if (!isActive(ctx) || run?.phase !== "execute" || run.route !== "isolated" || run.steering) return;
		const msgs = event.messages;
		let start = -1;
		for (let i = msgs.length - 1; i >= 0; i--) {
			if (msgs[i]?.role === "user") {
				start = i;
				break;
			}
		}
		if (start > 0) return { messages: msgs.slice(start) };
	});

	pi.on("tool_call", (event, ctx) => {
		const sub = isSubagent(ctx);
		if (sub.sub) {
			if (OMP_READ_ONLY_AGENTS.has(sub.name)) {
				const args = (event.input ?? {}) as Record<string, unknown>;
				if (!ompReadOnly(event.toolName, args)) {
					return {
						block: true,
						reason: `Subagent "${sub.name}" is read-only. Mutating tool "${event.toolName}" is blocked.`,
					};
				}
			}
			return;
		}
		if (!isActive(ctx)) return;
		const phase = run?.phase ?? "plan";
		const locked = isOmpPlanMode(ctx);
		const args = (event.input ?? {}) as Record<string, unknown>;
		const parentToolCallId = (event as { parentToolCallId?: string }).parentToolCallId;
		const deploying = deployment(event.toolName, args);

		if (run?.rechecking && event.toolName !== HANDOFF_TOOL) {
			const declared =
				event.toolName === "bash" && typeof args.command === "string" && run.evidence?.matchesDeclaredBash(args.command);
			if (deploying || (!declared && !ompReadOnly(event.toolName, args))) {
				return {
					block: true,
					reason: "Rechecking evidence only. Do not repeat deployment or edits. Request replan for changes.",
				};
			}
		}
		if (run && !locked && phase !== "review" && deploying) {
			run.evidence ??= new Evidence(ctx.cwd);
			if (run.deployments.has(operation(event.toolName, args))) {
				return {
					block: true,
					reason: "This deployment already succeeded on this revision. Inspect current state instead of replaying it.",
				};
			}
			if (event.toolName === "elevate" && (ctx.mode === "print" || ctx.mode === "json")) {
				run.operatorBlocked = true;
				run.evidence.blocked(event.toolName, args);
				return {
					block: true,
					reason: "Deployment requires an interactive approval channel. Preserve verification and report this blocker.",
				};
			}
			if (run.operatorBlocked) {
				run.evidence.blocked(event.toolName, args);
				return {
					block: true,
					reason: "Operator action required. Do not repeat deployment; reconcile current state and request a new prompt.",
				};
			}
			if (run.batchSize > 1 || parentToolCallId) {
				run.evidence.blocked(event.toolName, args);
				return {
					block: true,
					reason: "Run deployment alone, outside eval/codemode, after verification completes.",
				};
			}
		}
		if (run && event.toolName !== HANDOFF_TOOL) {
			const writes = (name: string) => name === "edit" || name === "write" || name === "ast_edit";
			if (writes(event.toolName) && typeof args.path === "string") {
				const targetPath = filePath(ctx.cwd, args.path);
				for (const active of run.inFlight.values()) {
					if (writes(active.name) && typeof active.args.path === "string" && filePath(ctx.cwd, active.args.path) === targetPath) {
						return {
							block: true,
							reason: "Write already in flight for this file. Wait for it, refresh the affected range and batch the remaining changes.",
						};
					}
				}
			}
			run.inFlight.set(event.toolCallId, { name: event.toolName, args, revision: run.evidence?.revision ?? 0 });
			const reason = !locked && phase !== "review" && run.evidence?.guard(event.toolName, args);
			if (reason) return { block: true, reason };
		}
		if (!locked && phase !== "review") return;

		if (ompReadOnly(event.toolName, args)) return;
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
				reason: "Planner (/plan enabled) is read-only. Present your plan directly to the user and wait for `/plan` exit.",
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
		const parentToolCallId = (event as { parentToolCallId?: string }).parentToolCallId;
		const structuredContent = (event as { structuredContent?: unknown }).structuredContent;
		const mutating = !ompReadOnly(event.toolName, args);
		const bashDetails = event.toolName === "bash" ? event.details as {
			async?: { state?: string };
			backgroundJobs?: readonly unknown[];
			outputIncomplete?: boolean;
			cwd?: string;
		} | undefined : undefined;
		const pendingBash = bashDetails?.async?.state === "running" || Boolean(bashDetails?.backgroundJobs?.length);
		const bashCwd = bashDetails?.cwd ?? (typeof args.cwd === "string" ? args.cwd : undefined);
		const foreignCwd = event.toolName === "bash" && bashCwd !== undefined && resolve(ctx.cwd, bashCwd) !== resolve(ctx.cwd);
		const failure = classifyFailure(event.toolName, args, event.isError, structuredContent, event.content);
		const disposition = pendingBash ? "benign" : category(failure, event.details);
		toolAttempt(run, disposition, Boolean(parentToolCallId));
		// A job id is not a successful exit. OMP's follow-up job notification
		// does not go through this hook as a result of the original command.
		if (pendingBash && run.evidence?.matchesDeclaredBash(String(args.command ?? ""))) {
			run.seenResultIds.add(event.toolCallId);
			return;
		}

		if (parentToolCallId) {
			const children = run.nestedCalls.get(parentToolCallId) ?? [];
			const detailsObj = event.details as { status?: unknown; errorKind?: unknown; code?: unknown; error?: unknown } | null;
			const rawStatus = detailsObj?.status;
			const status = typeof rawStatus === "string" ? rawStatus : disposition === "passed" ? "ok" : disposition;
			const needsErrorKind = disposition === "failed" || disposition === "blocked" || disposition === "cancelled";
			const rawErrText = needsErrorKind
				? typeof detailsObj?.error === "string" && detailsObj.error.trim()
					? detailsObj.error
					: event.content.map((b: { type?: string; text?: string }) => (b.type === "text" ? b.text ?? "" : "")).join(" ")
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
			run.nestedCalls.set(parentToolCallId, children);
		}

		if (event.toolName === "eval" || event.toolName === "codemode") {
			const observedChildren = run.nestedCalls.get(event.toolCallId);
			run.nestedCalls.delete(event.toolCallId);
			const summary: NestedCallSummary | undefined = summarizeNestedCalls(event.isError, event.details, observedChildren);
			if (summary && hasNestedIssues(summary)) {
				audit(run, { kind: "nested", phase: run.phase, toolCallId: event.toolCallId, ...summary });
				const message = formatNestedSummary(summary);
				run.pendingNestedReceipts.push({ kind: "nested-summary", message, summary });
				if (run.phase === "execute" && !event.isError) {
					if (summary.unresolved > 0 || summary.blocked > 0 || summary.cancelled > 0) {
						const childAlreadyRecorded = [...run.failedCalls].some((id) => id.startsWith(`${event.toolCallId}/`));
						if (!childAlreadyRecorded) run.failedCalls.add(`${event.toolCallId}/nested`);
					} else {
						for (const id of [...run.failedCalls]) {
							if (id.startsWith(`${event.toolCallId}/`)) run.failedCalls.delete(id);
						}
					}
				}
			}
		}

		const deploy = deployment(event.toolName, args);
		if (deploy && disposition === "passed") run.deployments.add(operation(event.toolName, args));
		if (disposition === "cancelled" || disposition === "blocked") run.operatorBlocked = true;
		if (run.phase === "plan" && !event.isError && ["write", "edit", "ast_edit"].includes(event.toolName)) {
			run.directEdits++;
		}
		const nonInvalidating = event.toolName === "bash" && nonInvalidatingBash(String(args.command ?? ""), ctx.cwd);
		if (
			mutating &&
			["edit", "write", "ast_edit"].includes(event.toolName) &&
			/home\/cli\/(?:pi-extensions\/|omp-extensions\/|[^/]*extension\.ts)/.test(String(args.path ?? ""))
		) {
			run.evidence ??= new Evidence(ctx.cwd);
		}
		const output = run.evidence ? event.content.map((b: { type?: string; text?: string }) => (b.type === "text" ? b.text ?? "" : "")).join("\n") : "";
		const truncated = Boolean((event.details as { truncation?: unknown } | undefined)?.truncation);
		if ((disposition === "cancelled" || disposition === "blocked") && deploy) {
			run.evidence?.blocked(event.toolName, args);
		} else {
			const edited = run.evidence?.observe(
				event.toolName,
				// An exact command in a different checkout is not evidence for this task.
				foreignCwd ? { ...args, command: undefined } : args,
				failure === "none",
				mutating,
				run.phase === "review" && !bashDetails?.outputIncomplete,
				output,
				started,
				truncated || bashDetails?.outputIncomplete === true,
				event.details,
			);
			if (edited) {
				if (!deploy) run.deployments.clear();
				if (run.repair) run.repair.edited = true;
			}
		}
		run.seenResultIds.add(event.toolCallId);
		if (run.phase !== "execute") return;

		if (mutating && !run.skipReview) run.needsReview = true;
		if (failure === "real") {
			const childAlreadyRecorded = [...run.failedCalls].some((id) => id.startsWith(`${event.toolCallId}/`));
			if (!childAlreadyRecorded) {
				const key = parentToolCallId ? `${parentToolCallId}/${event.toolCallId}` : event.toolCallId;
				run.failedCalls.add(key);
			}
		} else if (failure === "none" && (mutating || nonInvalidating) && event.toolName !== "eval" && event.toolName !== "codemode") {
			run.recoveredThisTurn = true;
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!isActive(ctx) || !run || event.toolName === HANDOFF_TOOL) return;
		const pending = run.inFlight.get(event.toolCallId);
		if (pending && event.isError) run.evidence?.blocked(pending.name, pending.args);
		run.inFlight.delete(event.toolCallId);
		const parentToolCallId = (event as { parentToolCallId?: string }).parentToolCallId;
		if (!run.seenResultIds.has(event.toolCallId) && event.isError) {
			toolAttempt(run, "blocked", Boolean(parentToolCallId));
			if (parentToolCallId) {
				const children = run.nestedCalls.get(parentToolCallId) ?? [];
				children.push({
					id: event.toolCallId,
					toolName: event.toolName,
					category: "blocked",
					status: "blocked",
					errorKind: "policy_denied",
					seq: ++run.nestedSeq,
				});
				run.nestedCalls.set(parentToolCallId, children);
			}
			if (run.phase === "execute") {
				const key = parentToolCallId ? `${parentToolCallId}/${event.toolCallId}` : event.toolCallId;
				run.failedCalls.add(key);
			}
		}
	});

	pi.on("message_end", (event, ctx) => {
		const msg = event.message as {
			role?: string;
			content?: Array<{ type: string; text?: string }>;
			usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
			stopReason?: string;
		};
		if (!isActive(ctx) || !run || msg.role !== "assistant") return;
		run.batchSize = (msg.content ?? []).filter((b) => b.type === "toolCall").length;
		const usage = msg.usage ?? {};
		const tokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
		run.contextTokens = tokens + (usage.output ?? 0);
		if (run.phase === "execute" && run.route !== "direct") plannerGap = 0;
		else plannerGap++;
		if (run.entryPending && tokens > 0 && msg.stopReason !== "error") {
			lastEntry = {
				model: overrides(ctx).executor ?? base.executor,
				hit: (100 * (usage.cacheRead ?? 0)) / tokens,
				timestamp: Date.now(),
			};
			run.entryPending = false;
		}
	});

	const emitReceipt = (customType: string, content: string, details: unknown, excludeFromContext = true) => {
		if (typeof pi.sendMessage !== "function") return;
		pi.sendMessage({
			customType,
			content,
			display: true,
			details,
			...(excludeFromContext ? { excludeFromContext: true } : {}),
		} as Parameters<ExtensionAPI["sendMessage"]>[0]);
	};

	pi.on("turn_end", async (event, ctx) => {
		if (!isActive(ctx) || !run) return;
		const msg = (event as { message?: { role?: string; stopReason?: string } }).message;
		if (msg?.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") {
			const hadPending = Boolean(run.pendingTransition);
			run.pendingTransition = undefined;
			run.pendingNestedReceipts.length = 0;
			run.nestedCalls.clear();
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
			run.seenResultIds.clear();
			if (hadPending) {
				await applyPhaseModel(ctx, run);
			}
			return;
		}

		for (const receipt of run.pendingNestedReceipts.splice(0)) {
			emitReceipt(NESTED_RECEIPT_TYPE, receipt.message, receipt, true);
		}

		if (run.pendingTransition) {
			const { brief, phase, route: precomputedRoute, hit: precomputedHit } = run.pendingTransition;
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
				const hit = precomputedHit !== undefined ? precomputedHit : recentHit(ctx);
				run.route =
					precomputedRoute ??
					chooseRoute(mode(ctx), {
						contextTokens: run.contextTokens,
						hit,
						plannerGap,
						selfContained: brief.selfContained === true,
						steps: brief.steps.length,
						checks: brief.verification.length,
						initial: !run.handoffs && !run.steering && !run.directEdits,
						mandatory: run.mandatory,
					});
				run.handoffs++;
				run.entryPending = run.route !== "direct";
				audit(run, {
					...shadow(run.contextTokens, hit, brief),
					actual: run.route === "direct" ? "planner" : "executor",
					route: run.route,
				});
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
			await applyPhaseModel(ctx, run);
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

		const locked = isOmpPlanMode(ctx);
		run.locked = locked;
		if (run.phase === "execute" && run.failures >= FAILURE_THRESHOLD && !ctx.hasPendingMessages()) {
			finishRepair(run, true);
			if (run.evidence) audit(run, run.evidence.audit(false));
			run.rechecking = false;
			run.replan = true;
			const failures = run.failures;
			run.phase = "plan";
			run.failures = 0;
			await applyPhaseModel(ctx, run);
			syncStatus(ctx);
			const note = transitionNote("plan", { planOnly: locked, autoReplan: true });
			const details: TransitionReceiptDetails = { kind: "auto-replan", failures };
			pi.sendMessage(
				{
					customType: TRANSITION_RECEIPT_TYPE,
					content: note,
					display: true,
					details,
				},
				{ deliverAs: "nextTurn", triggerTurn: true },
			);
		}
	});

	pi.on("session_stop", async (event, ctx) => {
		if (!isActive(ctx) || !run || ctx.hasPendingMessages()) return;
		const e = run.evidence;
		const last = event.last_assistant_message;
		if (last?.role === "assistant" && last.stopReason === "error") {
			// OMP has already tried its transport recovery before this hook.
			// Don't turn a terminal request error into a review of nonexistent work.
			const model = last.provider && last.model ? `: ${last.provider}/${last.model}` : "";
			const status = last.errorStatus ? ` (HTTP ${last.errorStatus})` : "";
			const reason = `${PHASE_LABELS[run.phase]} model request failed${model}${status}`;
			finishRepair(run, true);
			if (e) audit(run, { ...e.audit(true), status: "failed" });
			const data: VerificationEntryData = e
				? { ...verificationEntry(run, e, reason), status: "failed" }
				: { status: "failed", reason, checks: [], reviewRequired: false, reviewed: false, operatorBlocked: run.operatorBlocked };
			emitReceipt(VERIFICATION_ENTRY_TYPE, `Orchestrator: not verified — ${reason}.`, data);
			finish(run, "blocked", "failed");
			resetRun(ctx);
			await applyRoleModel(ctx, "planner");
			return;
		}
		if (!run.handoffs && !run.reviews) {
			audit(run, shadow(run.contextTokens, recentHit(ctx), undefined, run.directEdits));
		}
		if (!e) {
			finish(run, run.operatorBlocked ? "blocked" : "settled");
			resetRun(ctx);
			await applyRoleModel(ctx, "planner");
			return;
		}
		const reviewing = run.phase === "review";
		const snap = e.snapshot();
		const decision = recover({
			phase: run.phase,
			status: e.status,
			hasWork: e.hasWork || run.directEdits > 0,
			reviewable: e.reviewable,
			needsReview: run.needsReview || (!reviewing && (e.requiresReview || (e.status === "blocked" && snap.extensionCheck))),
			reviewed: e.reviewed,
			reviewRetried: run.reviewRetried,
			canReview: run.reviews < MAX_REVIEWS,
			operatorBlocked: run.operatorBlocked,
			staleOnly: e.staleOnly,
			canRecheck: !run.recheckUsed && !isOmpPlanMode(ctx),
			canRepair: !run.fixUsed && !isOmpPlanMode(ctx) && !snap.deployStatus && snap.checks.some((c) => c.status === "failed"),
		});

		if (decision === "recheck" || decision === "repair") {
			const recheck = decision === "recheck";
			if (recheck) run.recheckUsed = true;
			else run.fixUsed = true;
			run.rechecking = recheck;
			audit(run, e.audit(false));
			audit(run, { kind: "recovery", status: decision });
			run.phase = "execute";
			run.failures = 0;
			run.recoveredThisTurn = false;
			run.failedCalls.clear();
			await applyPhaseModel(ctx, run);
			syncStatus(ctx);
			const note = recheck
				? "Only stale evidence remains. Recheck these previously authorized observations, not deployment: " +
					e.recheck.join(", ")
				: "A declared assertion failed. Diagnose and repair its cause within the approved scope, then verify. Do not repeat the same failure unchanged. " +
					e.gaps;
			const fullNote = `[Orchestrator → Executor] ${note}. If unsafe or unavailable, report the blocker. Never repeat side effects.`;
			emitReceipt(TRANSITION_RECEIPT_TYPE, fullNote, { kind: decision } satisfies TransitionReceiptDetails, true);
			return { continue: true, additionalContext: fullNote };
		}

		const again = decision === "review";
		const retry = reviewing && again;
		if (again || decision === "pause") audit(run, { kind: "recovery", status: decision });
		finishRepair(run);
		if (reviewing && !again) {
			audit(run, { kind: "review", status: e.reviewed ? "substantive" : "insufficient", repair: false });
		}
		const outcome = e.audit(!again);
		if (decision === "pause" && outcome.status !== "failed") outcome.status = "blocked";
		if (outcome.status === "passed" && run.operatorBlocked) outcome.status = "blocked";
		if (outcome.status === "passed" && (reviewing ? !e.reviewed : run.needsReview || e.requiresReview)) {
			outcome.status = "missing";
		}
		audit(run, outcome);

		if (!again) {
			const reason = verificationReason(run, e) || (outcome.status !== "passed" ? "verification incomplete" : "");
			if (reason) {
				const data: VerificationEntryData = { ...verificationEntry(run, e, reason), status: outcome.status };
				emitReceipt(VERIFICATION_ENTRY_TYPE, `Orchestrator: not verified — ${reason}.`, data, true);
			}
			finish(run, outcome.status === "blocked" ? "blocked" : "settled", outcome.status);
			resetRun(ctx);
			await applyRoleModel(ctx, "planner");
			return;
		}

		if (retry) run.reviewRetried = true;
		e.reviewed = false;
		run.reviews++;
		run.needsReview = false;
		const finalReview =
			run.reviews >= MAX_REVIEWS ||
			run.handoffs >= MAX_HANDOFFS ||
			run.repairs >= MAX_REPAIRS ||
			isOmpPlanMode(ctx);
		const directPlan = run.phase === "plan" && !run.handoffs;
		run.phase = "review";
		run.failures = 0;
		run.recoveredThisTurn = false;
		run.failedCalls.clear();
		await applyPhaseModel(ctx, run);
		syncStatus(ctx);
		const note =
			transitionNote("review", { finalReview, fallbackReview: true, directPlan }) +
			(e.gaps ? ` Outstanding checks: ${e.gaps}.` : "") +
			(retry ? " Status alone is insufficient. Inspect changed code or independently verify a check now." : "");
		emitReceipt(
			TRANSITION_RECEIPT_TYPE,
			note,
			{ kind: "fallback-review", finalReview } satisfies TransitionReceiptDetails,
			true,
		);
		return { continue: true, additionalContext: note };
	});

	pi.on("agent_end", (_event, ctx) => {
		if (!isActive(ctx)) return;
		if (run && !run.closed && ctx.isIdle() && !ctx.hasPendingMessages()) {
			// If aborted before session_stop ran, record interruption cleanly.
			interrupt(run, true);
			resetRun(ctx);
		}
	});

	pi.on("cache_warming_decision", (_event, ctx) => {
		if (!isActive(ctx) || run) return;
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
			const msg = entry.message as { role?: string; provider?: string; model?: string; stopReason?: string };
			if (msg.role === "assistant" && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
				if (msg.provider !== plannerModel.provider || msg.model !== plannerModel.id) {
					return { action: "stop" as const };
				}
				return;
			}
		}
	});

	const syncFromBranch = async (ctx: ExtensionContext) => {
		if (isSubagent(ctx).sub) return;
		lastEntry = undefined;
		enabledCache = isOrchestratorEnabled(ctx, env);
		resetRun(ctx);
		await syncHandoffTool(ctx);
	};

	pi.on("session_start", async (_e, ctx) => {
		await syncFromBranch(ctx);
	});
	pi.on("session_switch", async (_e, ctx) => {
		await syncFromBranch(ctx);
	});
	pi.on("session_tree", async (_e, ctx) => {
		await syncFromBranch(ctx);
	});
	pi.on("session_clear", async (_e, ctx) => {
		await syncFromBranch(ctx);
	});
	pi.on("session_shutdown", (_e, ctx) => {
		if (run && run.userSeen) interrupt(run);
		resetRun(ctx);
	});

	pi.registerCommand("orchestrator", {
		description:
			"/orchestrator [on | off | status | planner <spec> | executor <spec> | routing <policy> | accept | reject | reopen | reset]",
		getArgumentCompletions: (prefix: string) =>
			[
				"on",
				"off",
				"status",
				"planner ",
				"executor ",
				"accept",
				"reject",
				"reopen",
				...policies.map((p) => `routing ${p}`),
				"reset",
			]
				.filter((c) => c.startsWith(prefix))
				.map((c) => ({ value: c, label: c.trim() })),
		async handler(args: string, ctx: ExtensionContext) {
			const [cmd = "status", spec, ...extra] = args.trim().split(/\s+/).filter(Boolean);
			const saved = overrides(ctx);
			const pair = { ...base, ...saved };

			if (cmd === "status" && !spec) {
				const stateLabel = enabledCache
					? run
						? formatStatus(run.phase, pair)
						: "enabled (idle)"
					: "disabled";
				ctx.ui.notify(
					`Orchestrator: ${stateLabel}\nPlanner:  ${pair.planner}\nExecutor: ${pair.executor}\nRouting:  ${mode(ctx)}`,
					"info",
				);
				return;
			}
			if (!ctx.isIdle()) {
				ctx.ui.notify("Wait for the current response to settle before changing Orchestrator settings.", "warning");
				return;
			}
			if (cmd === "on" && !spec) {
				if (!enabledCache) {
					previousModel = {
						model: ctx.model,
						thinkingLevel:
							typeof pi.getThinkingLevel === "function" ? (pi.getThinkingLevel() as ThinkingLevel | undefined) : undefined,
					};
				}
				enabledCache = true;
				pi.appendEntry(ENABLED_ENTRY, { enabled: true });
				await syncHandoffTool(ctx);
				await applyRoleModel(ctx, "planner");
				syncStatus(ctx);
				ctx.ui.notify(`Orchestrator enabled (Planner=${pair.planner}, Executor=${pair.executor}).`, "info");
				return;
			}
			if (cmd === "off" && !spec) {
				enabledCache = false;
				pi.appendEntry(ENABLED_ENTRY, { enabled: false });
				resetRun(ctx);
				await syncHandoffTool(ctx);
				if (previousModel?.model && typeof pi.setModel === "function") {
					await pi.setModel(previousModel.model as Parameters<ExtensionAPI["setModel"]>[0]);
					if (previousModel.thinkingLevel && typeof pi.setThinkingLevel === "function") {
						pi.setThinkingLevel(previousModel.thinkingLevel as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
					}
					previousModel = undefined;
				}
				ctx.ui.notify("Orchestrator disabled for this branch.", "info");
				return;
			}
			if (cmd === "routing" && spec && !extra.length && policies.some((p) => p === spec)) {
				pi.appendEntry(ROUTE_ENTRY, { mode: spec });
				ctx.ui.notify(`Orchestrator routing: ${spec}`, "info");
				return;
			}
			if ((cmd === "accept" || cmd === "reject" || cmd === "reopen") && !spec) {
				const branch = ctx.sessionManager.getBranch();
				let last: { taskId?: string; status?: string } | undefined;
				for (let i = branch.length - 1; i >= 0; i--) {
					const e = branch[i];
					if (e?.type === "custom" && e.customType === AUDIT && (e.data as { kind?: string } | undefined)?.kind === "task") {
						last = e.data as { taskId?: string; status?: string };
						break;
					}
				}
				if (!last?.taskId || !["settled", "blocked"].includes(last.status ?? "")) {
					ctx.ui.notify("No finished Orchestrator task on this branch to grade.", "warning");
					return;
				}
				const status = { accept: "accepted", reject: "rejected", reopen: "reopened" }[cmd];
				pi.appendEntry(ACCEPTANCE_ENTRY, { taskId: last.taskId, status });
				ctx.ui.notify(`Task ${last.taskId.slice(0, 8)}: ${status} (operator grade only).`, "info");
				return;
			}
			if (cmd === "reset" && !spec) {
				pi.appendEntry(ROUTE_ENTRY, {});
				pi.appendEntry(PAIR_ENTRY, {});
				syncStatus(ctx);
				ctx.ui.notify(`Restored default Orchestrator pair (planner=${base.planner}, executor=${base.executor}).`, "info");
				return;
			}
			if ((cmd === "planner" || cmd === "executor") && spec && extra.length === 0) {
				try {
					target(ctx, cmd, spec, "medium");
				} catch (error) {
					ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					return;
				}
				pi.appendEntry(PAIR_ENTRY, { ...saved, [cmd]: spec });
				if (enabledCache && cmd === "planner") {
					await applyRoleModel(ctx, "planner");
				}
				syncStatus(ctx);
				ctx.ui.notify(`Orchestrator ${cmd} set to ${spec} for this branch.`, "info");
				return;
			}
			ctx.ui.notify(
				"Usage: /orchestrator [on | off | status | planner <spec> | executor <spec> | routing standard|direct|adaptive|isolated | accept | reject | reopen | reset]",
				"warning",
			);
		},
	});
}

export default function orchestrator(pi: ExtensionAPI): void {
	registerOmpOrchestrator(pi);
}
