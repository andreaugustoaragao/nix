/**
 * Pi extension: hybrid session-brief context cues for multi-agent workflows.
 *
 * - Always-visible dimmed 2-line cue strip above the editor: status/idle-age,
 *   short session topic, completed milestone count, `Alt+S brief` hint, and
 *   a second dimmed summary line (`now` / `goal` / `waitingOn`).
 * - Expandable overlay (`/brief` or `Alt+S`): goal, current state / waiting-on,
 *   completed milestones (LLM + work_plan + git commits), and touched files.
 * - Background fast-LLM summarizer on `agent_end`, persisted per branch.
 * - Syncs terminal title, Pi session name (OSC 7501), and optional `hc label`
 *   (`pi.topic`, `pi.state`) without clobbering manual names or `herdr.name`.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { emitOsc26, emitOsc7501, type Osc26Status } from "../lib/osc.ts";
import {
	extractChoiceResult,
	queryDecision,
	resolveDecisionUrl,
	type FetchLike,
} from "../lib/decision.ts";
import {
	BRIEF_DECISION_CONFIDENCE,
	BRIEF_DECISION_QUESTIONS,
	BRIEF_MAX_TOKENS,
	SESSION_BRIEF_ENTRY_KEY,
	buildBriefContext,
	buildBriefDecisionState,
	buildHerdrBriefPayload,
	cleanText,
	extractSessionFacts,
	fallbackTopic,
	formatTerminalTitle,
	inferAttention,
	mergeCompletedMilestones,
	parseBriefResponse,
	prepareKeptBrief,
	resolveBriefReasoning,
	selectBriefModel,
	shouldSkipBriefRefresh,
	truncateText,
	type AttentionKind,
	type BriefRuntimeState,
	type DecisionAttentionKind,
	type PersistedBrief,
	type SessionFacts,
} from "./model.ts";
import { BriefOverlayComponent, renderCompactStrip, type BriefViewData } from "./ui.ts";

export * from "./model.ts";
export * from "./ui.ts";

const WIDGET_KEY = "session-brief:strip";
const AGE_TICK_MS = 30_000;
const DEFAULT_BRIEF_TIMEOUT_MS = 12_000;

function extractReplyText(reply: AssistantMessage): string {
	const parts: string[] = [];
	for (const item of reply.content) {
		if (item.type === "text" && item.text.trim()) {
			parts.push(item.text);
		}
	}
	return parts.join("\n").trim();
}

function summarizeToolArgs(toolName: string, rawArgs: unknown): string {
	const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
	if (toolName === "bash" && typeof args.command === "string") {
		return cleanText(args.command.split(/\r?\n/, 1)[0] ?? "");
	}
	if ((toolName === "read" || toolName === "edit" || toolName === "write" || toolName === "ast_edit") && typeof args.path === "string") {
		return cleanText(args.path);
	}
	if (toolName === "code_search" && typeof args.pattern === "string") {
		return cleanText(`/${args.pattern}/`);
	}
	if (toolName === "subagent") {
		if (typeof args.label === "string") return cleanText(args.label);
		if (Array.isArray(args.tasks)) return `${args.tasks.length} parallel`;
	}
	return "";
}

function readSavedBrief(ctx: ExtensionContext): PersistedBrief | undefined {
	const entries = ctx.sessionManager.getBranch();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!entry || entry.type !== "custom" || entry.customType !== SESSION_BRIEF_ENTRY_KEY) continue;
		const data = entry.data as Partial<PersistedBrief> | undefined;
		if (!data || typeof data !== "object" || typeof data.topic !== "string" || !data.topic.trim()) {
			return undefined;
		}
		return {
			topic: truncateText(data.topic, 48),
			goal: typeof data.goal === "string" ? truncateText(data.goal, 220) : data.topic,
			completed: Array.isArray(data.completed)
				? data.completed.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
				: [],
			now: typeof data.now === "string" ? truncateText(data.now, 220) : "",
			waitingOn: typeof data.waitingOn === "string" && data.waitingOn.trim() ? data.waitingOn : undefined,
			updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : Date.now(),
			turnCountAtUpdate: typeof data.turnCountAtUpdate === "number" ? data.turnCountAtUpdate : 0,
			source: data.source === "manual" || data.source === "deterministic" ? data.source : "llm",
			modelLabel: typeof data.modelLabel === "string" ? data.modelLabel : undefined,
		};
	}
	return undefined;
}

function latestConversationalEntryId(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { id?: string; type?: string };
		if (entry.type === "message" || entry.type === "compaction" || entry.type === "branch_summary") {
			return entry.id;
		}
	}
	return undefined;
}

export interface SessionBriefOptions {
	env?: Record<string, string | undefined>;
	fetchImpl?: FetchLike;
	decisionQuery?: typeof queryDecision;
}

function isDecisionAttentionKind(value: string): value is DecisionAttentionKind {
	return (
		value === "waiting_user" ||
		value === "done" ||
		value === "error" ||
		value === "awaiting_review"
	);
}

export default function (pi: ExtensionAPI, options: SessionBriefOptions = {}) {
	const env = options.env ?? process.env;
	const decisionQuery = options.decisionQuery ?? queryDecision;
	const subagentDepth = Number(env.PI_SUBAGENT_DEPTH ?? process.env.PI_SUBAGENT_DEPTH ?? "0");
	if (Number.isFinite(subagentDepth) && subagentDepth > 0) return;

	let brief: PersistedBrief | undefined;
	let facts: SessionFacts = extractSessionFacts([]);
	let runtime: BriefRuntimeState = { running: false };
	let modelOverride = process.env.PI_SESSION_BRIEF_MODEL?.trim() || undefined;
	let lastStatus = "ready";
	let lastAutoSessionName: string | undefined;
	let lastTitleSynced: string | undefined;
	let lastHerdrKey: string | undefined;
	let lastOscBriefKey: string | undefined;
	let lastOsc26Key: string | undefined;
	let lastAttentionKind: AttentionKind | undefined;

	const mapOsc26Status = (kind: AttentionKind): Osc26Status => {
		switch (kind) {
			case "working":
				return "running";
			case "waiting_user":
				return "awaiting-input";
			case "error":
				return "error";
			case "awaiting_review":
			case "done":
				return "finished";
			default:
				return "idle";
		}
	};

	let mounted = false;
	let redraw: (() => void) | undefined;
	let ageTimer: ReturnType<typeof setInterval> | undefined;
	let inFlight: AbortController | undefined;
	let overlayOpen = false;

	const cancelInFlight = () => {
		if (inFlight) {
			inFlight.abort();
			inFlight = undefined;
		}
		runtime.refreshing = false;
	};

	const stopAgeTimer = () => {
		if (ageTimer) {
			clearInterval(ageTimer);
			ageTimer = undefined;
		}
	};

	const syncFacts = (ctx: ExtensionContext) => {
		facts = extractSessionFacts(ctx.sessionManager.getBranch(), ctx.cwd);
	};

	const buildViewData = (ctx: ExtensionContext): BriefViewData => ({
		cwd: ctx.cwd,
		facts,
		brief,
		runtime,
		attention: inferAttention(facts, brief, runtime),
		modelLabel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
	});

	const syncTitleAndHerdr = (ctx: ExtensionContext) => {
		const view = buildViewData(ctx);
		const topic = view.brief?.topic || fallbackTopic(view.facts, view.cwd);
		const title = formatTerminalTitle(topic, view.attention, view.cwd);

		if (ctx.hasUI && title !== lastTitleSynced) {
			lastTitleSynced = title;
			ctx.ui.setTitle(title);
		}

		// Feed OSC 7501 session name only if user has not set a custom /name.
		if (view.facts.turnCount > 0 || view.brief) {
			const currentName = pi.getSessionName?.();
			if (!currentName || currentName === lastAutoSessionName) {
				if (currentName !== topic) {
					lastAutoSessionName = topic;
					pi.setSessionName(topic);
				}
			}
		}

		const termId = process.env.HC_TERMINAL_ID?.trim();
		if (termId && process.env.PI_SESSION_BRIEF_HERDR !== "0") {
			const payload = buildHerdrBriefPayload({
				cwd: ctx.cwd,
				facts: view.facts,
				brief: view.brief,
				attention: view.attention,
			});
			const briefJson = JSON.stringify(payload);
			const herdrKey = `${termId}|${topic}|${view.attention.kind}|${briefJson}`;
			if (herdrKey !== lastHerdrKey) {
				lastHerdrKey = herdrKey;
				execFile(
					"hc",
					[
						"label",
						termId,
						`pi.topic=${topic}`,
						`pi.state=${view.attention.kind}`,
						`pi.brief=${briefJson}`,
					],
					{ timeout: 2000 },
					() => {
						// Best-effort label sync; ignore missing socket or transient errors.
					},
				);
			}
		}

		// Richer OSC 7501 (works in Rex, Herdr Core, Otty, etc.):
		// emit id=brief child record with topic + milestone/waiting summary when settled/blocked.
		const completed = mergeCompletedMilestones(view.brief, view.facts);
		let nextOscBriefKey = "clear";
		let oscBriefReport: Parameters<typeof emitOsc7501>[0] | undefined;
		if (view.attention.kind === "waiting_user") {
			const msg = view.attention.detail ?? "Needs your reply";
			nextOscBriefKey = `blocked:${topic}:${msg}`;
			oscBriefReport = {
				state: "blocked",
				id: "brief",
				kind: "question",
				app: "pi",
				title: topic,
				msg,
			};
		} else if (view.attention.kind === "error") {
			const msg = view.attention.detail ?? view.facts.lastAssistantError ?? "Last turn failed";
			nextOscBriefKey = `error:${topic}:${msg}`;
			oscBriefReport = {
				state: "error",
				id: "brief",
				app: "pi",
				title: topic,
				msg,
			};
		} else if (
			(view.attention.kind === "done" || view.attention.kind === "awaiting_review") &&
			(completed.length > 0 || Boolean(view.brief?.now))
		) {
			const latestDone = completed.length > 0 ? completed[completed.length - 1] : "";
			const msg =
				completed.length > 0 && latestDone
					? `${completed.length} done · ${latestDone}`
					: view.brief?.now || "Done";
			nextOscBriefKey = `done:${topic}:${msg}`;
			oscBriefReport = {
				state: "done",
				id: "brief",
				app: "pi",
				title: topic,
				msg,
			};
		}

		if (nextOscBriefKey !== lastOscBriefKey) {
			if (nextOscBriefKey === "clear") {
				if (lastOscBriefKey !== undefined) {
					emitOsc7501({ state: "clear", id: "brief" });
				}
			} else if (oscBriefReport) {
				emitOsc7501(oscBriefReport);
			}
			lastOscBriefKey = nextOscBriefKey;
		}

		// Opt-in OSC 26 (TAP) emission for TAP-aware terminals/multiplexers.
		const osc26Status = mapOsc26Status(view.attention.kind);
		const osc26Detail = view.attention.detail || view.brief?.now || "";
		const taskProgress = view.facts.workPlan
			? `${view.facts.workPlan.done}/${view.facts.workPlan.total}`
			: undefined;
		const osc26Key = `${topic}|${osc26Status}|${osc26Detail}|${taskProgress ?? ""}|${completed.join("|")}`;
		if (osc26Key !== lastOsc26Key) {
			lastOsc26Key = osc26Key;
			emitOsc26({
				codeAgent: "pi",
				sessionId: ctx.sessionManager.getSessionId(),
				sessionTitle: topic,
				projectFolder: ctx.cwd,
				mode: view.modelLabel,
				status: osc26Status,
				detail: osc26Detail || undefined,
				taskProgress,
				taskList: completed.length > 0 ? completed : undefined,
			});
		}
	};

	const refreshWidget = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		const shouldShow =
			!runtime.hidden && (facts.turnCount > 0 || Boolean(brief) || runtime.running);

		if (!shouldShow) {
			stopAgeTimer();
			if (mounted) {
				ctx.ui.setWidget(WIDGET_KEY, undefined);
				mounted = false;
				redraw = undefined;
			}
			return;
		}

		if (!mounted) {
			mounted = true;
			ctx.ui.setWidget(
				WIDGET_KEY,
				(tui, theme) => {
					redraw = () => tui.requestRender();
					return {
						invalidate() {},
						render: (width) => renderCompactStrip(width, theme, buildViewData(ctx)),
					};
				},
				{ placement: "aboveEditor" },
			);
		}

		if (!ageTimer) {
			ageTimer = setInterval(() => redraw?.(), AGE_TICK_MS);
			if (typeof ageTimer === "object" && ageTimer && "unref" in ageTimer) {
				(ageTimer as { unref: () => void }).unref();
			}
		}
		redraw?.();
	};

	const persistBrief = (next: PersistedBrief) => {
		brief = next;
		try {
			pi.appendEntry(SESSION_BRIEF_ENTRY_KEY, structuredClone(next));
		} catch {
			// Ignore persistence errors in read-only or ephemeral sessions.
		}
	};

	const refreshBrief = async (ctx: ExtensionContext, force = false) => {
		cancelInFlight();
		syncFacts(ctx);
		if (facts.turnCount === 0 && !force) return;

		if (force) {
			runtime.decisionAttention = undefined;
		}

		const anchorSessionId = ctx.sessionManager.getSessionId();
		const anchorConvId = latestConversationalEntryId(ctx);
		const controller = new AbortController();
		inFlight = controller;
		runtime.refreshing = true;
		redraw?.();

		const startedAt = Date.now();
		try {
			if (!force) {
				const decisionUrl = resolveDecisionUrl(env);
				if (decisionUrl) {
					const decisionRes = await decisionQuery(
						{
							state: buildBriefDecisionState(facts, brief),
							questions: BRIEF_DECISION_QUESTIONS,
						},
						{
							url: decisionUrl,
							signal: controller.signal,
							fetchImpl: options.fetchImpl,
						},
					);
					if (inFlight !== controller || controller.signal.aborted) return;
					if (
						ctx.sessionManager.getSessionId() !== anchorSessionId ||
						latestConversationalEntryId(ctx) !== anchorConvId
					) {
						lastStatus = `stale branch (${Date.now() - startedAt}ms)`;
						return;
					}
					if (decisionRes) {
						const deterministicAttention = inferAttention(facts, brief, runtime).kind;
						const prevAttention = lastAttentionKind ?? deterministicAttention;
						const attentionChoice = extractChoiceResult(decisionRes.answers.attention);
						const changeChoice = extractChoiceResult(decisionRes.answers.change);
						if (
							attentionChoice &&
							attentionChoice.probability >= BRIEF_DECISION_CONFIDENCE &&
							isDecisionAttentionKind(attentionChoice.choice)
						) {
							runtime.decisionAttention = attentionChoice.choice;
							syncTitleAndHerdr(ctx);
							refreshWidget(ctx);
						}
						const nextAttention = inferAttention(facts, brief, runtime).kind;
						const hasPriorLlmBrief = Boolean(
							brief && (brief.source === "llm" || Boolean(brief.modelLabel)),
						);
						if (
							brief &&
							shouldSkipBriefRefresh({
								prevAttention,
								deterministicAttention,
								nextAttention,
								hasPriorLlmBrief,
								hasPriorWaitingOn: Boolean(brief.waitingOn),
								changeChoice,
							})
						) {
							persistBrief(prepareKeptBrief(brief, nextAttention, facts.turnCount));
							lastAttentionKind = nextAttention;
							lastStatus = `kept via local decision (same_topic_no_milestone, ${Math.round(changeChoice!.probability * 100)}%)`;
							syncTitleAndHerdr(ctx);
							refreshWidget(ctx);
							return;
						}
					}
				}
			}

			const available = ctx.modelRegistry?.getAvailable?.() ?? [];
			const model = selectBriefModel(available, ctx.model, modelOverride);
			if (!model || !ctx.modelRegistry?.streamSimple) {
				lastStatus =
					modelOverride?.toLowerCase() === "off" || modelOverride?.toLowerCase() === "none"
						? "disabled"
						: "skipped (no model)";
				return;
			}

			const sessionContext = buildSessionContext(
				ctx.sessionManager.getEntries(),
				ctx.sessionManager.getLeafId(),
			);
			const llmMessages = convertToLlm(sessionContext.messages);
			if (llmMessages.length === 0) return;

			const briefContext = buildBriefContext(facts, brief, llmMessages);
			const reasoning = resolveBriefReasoning(model, ctx.thinkingLevel);
			const signal = AbortSignal.any([
				controller.signal,
				AbortSignal.timeout(DEFAULT_BRIEF_TIMEOUT_MS),
			]);
			const stream = ctx.modelRegistry.streamSimple(model, briefContext, {
				signal,
				maxTokens: BRIEF_MAX_TOKENS,
				toolChoice: "none",
				disableContinuation: true,
				cacheRetention: "none",
				...(reasoning ? { reasoning } : {}),
			});
			const reply = await stream.result();
			const elapsed = Date.now() - startedAt;

			if (inFlight !== controller || controller.signal.aborted) return;
			if (
				ctx.sessionManager.getSessionId() !== anchorSessionId ||
				latestConversationalEntryId(ctx) !== anchorConvId
			) {
				lastStatus = `stale branch (${elapsed}ms)`;
				return;
			}

			if (reply.usage) {
				try {
					pi.appendUsage?.({
						kind: "session-brief",
						provider: reply.provider ?? model.provider,
						model: reply.model ?? model.id,
						usage: reply.usage,
					});
				} catch {
					// Ignore usage logging errors in read-only/ephemeral sessions.
				}
			}

			if (reply.stopReason !== "stop") {
				lastStatus = `stopReason=${reply.stopReason} (${elapsed}ms)`;
				return;
			}

			const parsed = parseBriefResponse(extractReplyText(reply));
			if (!parsed) {
				lastStatus = `unparsed reply (${elapsed}ms)`;
				return;
			}

			const nextBrief: PersistedBrief = {
				topic: brief?.source === "manual" ? brief.topic : parsed.topic,
				goal: parsed.goal,
				completed: parsed.completed,
				now: parsed.now,
				waitingOn: parsed.waitingOn,
				updatedAt: Date.now(),
				turnCountAtUpdate: facts.turnCount,
				source: brief?.source === "manual" ? "manual" : "llm",
				modelLabel: `${model.provider}/${model.id}`,
			};
			persistBrief(nextBrief);
			lastAttentionKind = inferAttention(facts, nextBrief, runtime).kind;
			lastStatus = `updated via ${model.provider}/${model.id} (${elapsed}ms)`;
			syncTitleAndHerdr(ctx);
			refreshWidget(ctx);
		} catch (err) {
			const elapsed = Date.now() - startedAt;
			lastStatus = `error (${elapsed}ms): ${err instanceof Error ? err.message : String(err)}`;
		} finally {
			if (inFlight === controller) inFlight = undefined;
			runtime.refreshing = false;
			redraw?.();
		}
	};

	const openOverlay = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI || ctx.mode !== "tui" || overlayOpen) return;
		overlayOpen = true;
		try {
			syncFacts(ctx);
			await ctx.ui.custom<void>(
				(tui, theme, _kb, done) =>
					new BriefOverlayComponent(
						tui,
						theme,
						() => buildViewData(ctx),
						() => {
							void refreshBrief(ctx, true);
						},
						() => done(),
					),
				{
					overlay: true,
					overlayOptions: {
						width: "82%",
						maxHeight: "80%",
						anchor: "center",
					},
				},
			);
		} finally {
			overlayOpen = false;
		}
	};

	const restoreFromBranch = (ctx: ExtensionContext) => {
		cancelInFlight();
		runtime = { running: false, hidden: runtime.hidden, decisionAttention: undefined };
		brief = readSavedBrief(ctx);
		syncFacts(ctx);
		lastAttentionKind = inferAttention(facts, brief, runtime).kind;
		syncTitleAndHerdr(ctx);
		refreshWidget(ctx);
	};

	pi.on("session_start", (_, ctx) => {
		lastAutoSessionName = undefined;
		lastTitleSynced = undefined;
		lastHerdrKey = undefined;
		lastOscBriefKey = undefined;
		lastOsc26Key = undefined;
		restoreFromBranch(ctx);
	});

	pi.on("session_tree", (_, ctx) => {
		restoreFromBranch(ctx);
	});

	pi.on("session_shutdown", (_, ctx) => {
		cancelInFlight();
		stopAgeTimer();
		if (lastOscBriefKey && lastOscBriefKey !== "clear") {
			emitOsc7501({ state: "clear", id: "brief" });
		}
		if (lastOsc26Key !== undefined) {
			emitOsc26({ codeAgent: "pi", status: "finished" });
		}
		if (ctx.mode === "tui" && ctx.hasUI && mounted) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
		}
		mounted = false;
		redraw = undefined;
	});

	pi.on("agent_start", (_, ctx) => {
		cancelInFlight();
		runtime.running = true;
		runtime.phase = "Working";
		runtime.activeTool = undefined;
		runtime.activeToolSummary = undefined;
		runtime.decisionAttention = undefined;
		syncFacts(ctx);
		syncTitleAndHerdr(ctx);
		refreshWidget(ctx);
	});

	pi.on("message_update", (event) => {
		if (!runtime.running) return;
		const e = event.assistantMessageEvent;
		if (e.type === "thinking_start") runtime.phase = "Thinking";
		else if (e.type === "thinking_end" || e.type === "text_start") runtime.phase = "Working";
		redraw?.();
	});

	pi.on("tool_execution_start", (e) => {
		if (!runtime.running) return;
		runtime.activeTool = e.toolName;
		runtime.activeToolSummary = summarizeToolArgs(e.toolName, e.args);
		redraw?.();
	});

	pi.on("tool_execution_end", () => {
		if (!runtime.running) return;
		runtime.activeTool = undefined;
		runtime.activeToolSummary = undefined;
		redraw?.();
	});

	pi.on("agent_end", (_, ctx) => {
		if (!runtime.running) return;
		syncFacts(ctx);
		redraw?.();
	});

	pi.on("agent_settled", (event, ctx) => {
		runtime.running = false;
		runtime.phase = undefined;
		runtime.activeTool = undefined;
		runtime.activeToolSummary = undefined;
		syncFacts(ctx);
		syncTitleAndHerdr(ctx);
		refreshWidget(ctx);
		if (!event.aborted) {
			void refreshBrief(ctx);
		}
	});

	pi.registerShortcut("alt+s", {
		description: "Open Session Brief overlay",
		handler: async (ctx) => {
			await openOverlay(ctx);
		},
	});

	pi.registerCommand("brief", {
		description: "Session brief: [refresh|show|hide|title <text>|model <spec>|status]",
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const [sub = "", ...rest] = trimmed.split(/\s+/);
			const cmd = sub.toLowerCase();

			if (!cmd) {
				if (ctx.hasUI && ctx.mode === "tui") {
					await openOverlay(ctx);
				} else {
					syncFacts(ctx);
					const topic = brief?.topic || fallbackTopic(facts, ctx.cwd);
					ctx.ui.notify(`Session brief: ${topic} (${facts.userTurns} turns)`, "info");
				}
				return;
			}

			if (cmd === "refresh") {
				await refreshBrief(ctx, true);
				ctx.ui.notify(`Session brief: ${lastStatus}`, "info");
				return;
			}

			if (cmd === "show") {
				runtime.hidden = false;
				refreshWidget(ctx);
				return;
			}

			if (cmd === "hide") {
				runtime.hidden = true;
				refreshWidget(ctx);
				return;
			}

			if (cmd === "title") {
				const nextTopic = truncateText(rest.join(" "), 48);
				if (!nextTopic) {
					ctx.ui.notify("Usage: /brief title <short topic>", "warning");
					return;
				}
				syncFacts(ctx);
				persistBrief({
					topic: nextTopic,
					goal: brief?.goal || facts.firstUserPrompt || nextTopic,
					completed: brief?.completed ?? [],
					now: brief?.now || "Ready for next instruction.",
					waitingOn: brief?.waitingOn,
					updatedAt: Date.now(),
					turnCountAtUpdate: facts.turnCount,
					source: "manual",
					modelLabel: brief?.modelLabel,
				});
				syncTitleAndHerdr(ctx);
				refreshWidget(ctx);
				ctx.ui.notify(`Session topic set to "${nextTopic}"`, "info");
				return;
			}

			if (cmd === "model") {
				const spec = rest.join(" ").trim();
				if (!spec) {
					ctx.ui.notify(`Session brief model: ${modelOverride ?? "auto (fast)"}`, "info");
					return;
				}
				modelOverride = spec === "auto" ? undefined : spec;
				ctx.ui.notify(`Session brief model set to ${modelOverride ?? "auto (fast)"}`, "info");
				return;
			}

			if (cmd === "status") {
				syncFacts(ctx);
				const topic = brief?.topic || fallbackTopic(facts, ctx.cwd);
				ctx.ui.notify(`Brief "${topic}" · ${lastStatus}`, "info");
				return;
			}

			ctx.ui.notify("Usage: /brief [refresh|show|hide|title <text>|model <spec>|status]", "info");
		},
	});
}
