/**
 * Pi Subagents extension:
 * - `subagent` tool (single, parallel fan-out, sequential chain; named Agent Profiles + ad-hoc)
 * - Live `aboveEditor` dock widget showing active runs and current actions
 * - Interactive floating inspector overlay (`Alt+A` / `/subagents`) with per-run cancel (`x`)
 * - Depth-1 guard (`PI_SUBAGENT_DEPTH`) so child Pi processes incur zero overhead
 */

import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import {
	WORKTREES_DIR_NAME,
	createSubagentWorktree,
	detectWorktreeTopologySync,
	isPathWithin,
	pruneOrphanSubagentWorktrees,
	summarizeAndCleanupWorktree,
	type CreatedSubagentWorktree,
} from "../lib/worktree.ts";
import { emitOsc7501 } from "../lib/osc.ts";
import {
	discoverAgentProfiles,
	formatProfileList,
	isPathInside,
} from "./profiles.ts";
import {
	mapWithConcurrency,
	resolveDefaultTimeoutSec,
	resolveModelAndThinking,
	resolveParentModelAndThinking,
	runSubagentProcess,
	substitutePrevious,
	type ResolvedRunSpec,
	type RunProcessOptions,
} from "./runner.ts";
import {
	SubagentInspectorOverlay,
	createDockWidget,
	renderSubagentResult,
	startDemoBatch,
} from "./ui.ts";
import {
	BG_RESULT_MESSAGE_TYPE,
	COST_ENTRY_TYPE,
	DEFAULT_TIMEOUT_SEC,
	DOCK_WIDGET_KEY,
	MAX_CONCURRENCY,
	MAX_PARALLEL_TASKS,
	MAX_TIMEOUT_SEC,
	MIN_TIMEOUT_SEC,
	PER_TASK_OUTPUT_CAP,
	VALID_THINKING_LEVELS,
	emptyUsage,
	getCurrentDepth,
	isTerminalStatus,
	summaryToLiveRun,
	toRunSummary,
	truncateUtf8Bytes,
	type AgentProfile,
	type AgentScope,
	type LiveSubagentRun,
	type RunMode,
	type SubagentDetails,
	type SubagentRunSummary,
} from "./types.ts";

const ThinkingSchema = StringEnum(VALID_THINKING_LEVELS, {
	description: "Optional thinking level override (off, minimal, low, medium, high, xhigh, max).",
});

const RunOverridesFields = {
	agent: Type.Optional(
		Type.String({
			description: "Agent Profile name (e.g. scout, reviewer, researcher, worker). Omit for an ad-hoc Subagent Run.",
		}),
	),
	label: Type.Optional(
		Type.String({
			description: "Optional short display label shown in the live dock and inspector.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional model override (provider/id or alias, with optional :thinking suffix). Defaults to profile or parent model.",
		}),
	),
	thinking: Type.Optional(ThinkingSchema),
	tools: Type.Optional(
		Type.Array(Type.String({ minLength: 1 }), {
			description: "Optional tool allowlist override (e.g. ['read', 'code_search', 'lsp']).",
		}),
	),
	systemPrompt: Type.Optional(
		Type.String({
			description: "Optional additional system instructions appended for this run.",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Optional working directory (relative to session cwd or absolute).",
		}),
	),
	worktree: Type.Optional(
		Type.Boolean({
			description:
				"Run inside an isolated git worktree under <repo>/.worktrees/ on branch wt/subagent-...; auto-removed if clean, kept with diff summary if dirty or committed.",
		}),
	),
	worktreeBaseRef: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 120,
			description: "Optional git ref/commit to branch the subagent worktree from (default HEAD).",
		}),
	),
	mcp: Type.Optional(
		Type.Boolean({
			description: "Enable MCP servers inside the subagent (default false / --no-mcp for fast startup).",
		}),
	),
	timeoutSec: Type.Optional(
		Type.Integer({
			minimum: MIN_TIMEOUT_SEC,
			maximum: MAX_TIMEOUT_SEC,
			description: `Per-run timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}).`,
		}),
	),
};

const TaskItemSchema = Type.Object({
	task: Type.String({ minLength: 1, description: "Task prompt for this Subagent Run." }),
	...RunOverridesFields,
});

const SubagentParamsSchema = Type.Object({
	task: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Single mode: task prompt to delegate to one Subagent Run.",
		}),
	),
	...RunOverridesFields,
	tasks: Type.Optional(
		Type.Array(TaskItemSchema, {
			minItems: 1,
			maxItems: MAX_PARALLEL_TASKS,
			description: `Parallel mode: run up to ${MAX_PARALLEL_TASKS} Subagent Runs concurrently (max ${MAX_CONCURRENCY} in flight).`,
		}),
	),
	chain: Type.Optional(
		Type.Array(TaskItemSchema, {
			minItems: 1,
			maxItems: MAX_PARALLEL_TASKS,
			description: "Chain mode: run steps sequentially; `{previous}` in a step's task is replaced with the prior step's output.",
		}),
	),
	background: Type.Optional(
		Type.Boolean({
			description:
				"Run asynchronously in the background and return run ID(s) immediately; completion results are delivered automatically as a follow-up message (or wait explicitly via `action: 'wait'`).",
		}),
	),
	action: Type.Optional(
		StringEnum(["status", "wait", "cancel"] as const, {
			description:
				"Manage background Subagent Runs: 'status' lists runs, 'wait' blocks until target runIds (or all active background runs) finish, 'cancel' aborts target runIds (or all active runs).",
		}),
	),
	runIds: Type.Optional(
		Type.Array(Type.Integer({ minimum: 1 }), {
			description: "Run IDs to target with `action` ('status' | 'wait' | 'cancel'). Omit to target all active background runs.",
		}),
	),
	agentScope: Type.Optional(
		StringEnum(["both", "user", "project"] as const, {
			description: "Where to discover Agent Profiles: 'both' (default, user + trusted project), 'user', or 'project'.",
		}),
	),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({
			description: "Prompt before running shadowing/MCP/untrusted project-local .pi/agents profiles (default true).",
		}),
	),
});

export type SubagentParams = Static<typeof SubagentParamsSchema>;
type TaskItem = Static<typeof TaskItemSchema>;

export interface SubagentExtensionOptions {
	userAgentsDir?: string;
	runProcess?: (
		run: LiveSubagentRun,
		spec: ResolvedRunSpec,
		options?: RunProcessOptions,
	) => Promise<LiveSubagentRun>;
	env?: NodeJS.ProcessEnv;
}

export class SubagentStore {
	private runs: LiveSubagentRun[] = [];
	private nextId = 1;
	private readonly listeners = new Set<() => void>();
	private readonly backgroundPromises = new Map<number, Promise<void>>();
	private readonly collectedRunIds = new Set<number>();
	private stopDemo: (() => void) | undefined;

	allocateId(): number {
		return this.nextId++;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	notify(): void {
		for (const listener of this.listeners) listener();
	}

	add(run: LiveSubagentRun): void {
		this.runs.push(run);
		if (run.id >= this.nextId) this.nextId = run.id + 1;
		this.notify();
	}

	trackBackground(ids: readonly number[], promise: Promise<void>): void {
		const tracked = promise.finally(() => {
			for (const id of ids) this.backgroundPromises.delete(id);
		});
		for (const id of ids) {
			this.backgroundPromises.set(id, tracked);
		}
	}

	getBackgroundPromise(id: number): Promise<void> | undefined {
		return this.backgroundPromises.get(id);
	}

	markCollected(ids: readonly number[]): void {
		for (const id of ids) this.collectedRunIds.add(id);
	}

	unmarkCollected(ids: readonly number[]): void {
		for (const id of ids) this.collectedRunIds.delete(id);
	}

	isCollected(id: number): boolean {
		return this.collectedRunIds.has(id);
	}

	getById(id: number): LiveSubagentRun | undefined {
		return this.runs.find((r) => r.id === id);
	}

	getAll(): readonly LiveSubagentRun[] {
		return this.runs;
	}

	getActive(): readonly LiveSubagentRun[] {
		return this.runs.filter((r) => !isTerminalStatus(r.status));
	}

	getActiveBackground(): readonly LiveSubagentRun[] {
		return this.runs.filter((r) => r.background && !isTerminalStatus(r.status));
	}

	cancelRun(id: number): boolean {
		const target = this.runs.find((r) => r.id === id);
		if (!target || isTerminalStatus(target.status) || !target.cancel) return false;
		target.cancel();
		this.notify();
		return true;
	}

	cancelAll(): number {
		let cancelled = 0;
		for (const run of this.runs) {
			if (!isTerminalStatus(run.status) && run.cancel) {
				run.cancel();
				cancelled++;
			}
		}
		if (this.stopDemo) {
			this.stopDemo();
			this.stopDemo = undefined;
		}
		if (cancelled > 0) this.notify();
		return cancelled;
	}

	toggleDemo(): boolean {
		if (this.stopDemo) {
			this.stopDemo();
			this.stopDemo = undefined;
			this.runs = this.runs.filter((r) => !r.demo);
			this.notify();
			return false;
		}
		const demo = startDemoBatch(
			() => this.allocateId(),
			() => this.notify(),
			() => {
				this.stopDemo = undefined;
				this.notify();
			},
		);
		this.stopDemo = demo.stop;
		this.runs.push(...demo.runs);
		this.notify();
		return true;
	}

	reconstructFromBranch(entries: readonly SessionEntry[]): void {
		// Preserve any currently active live runs; replace settled history with branch entries.
		const active = this.runs.filter((r) => !isTerminalStatus(r.status) && !r.demo);
		const byId = new Map<number, LiveSubagentRun>();
		let maxId = 0;

		const ingestDetails = (rawDetails: unknown) => {
			const details = rawDetails as Partial<SubagentDetails> | undefined;
			if (!details || !Array.isArray(details.runs)) return;
			for (const raw of details.runs) {
				if (!raw || typeof raw !== "object" || typeof raw.id !== "number") continue;
				const summary = raw as SubagentRunSummary;
				// Later entries (e.g. background completion message) supersede earlier launch stubs.
				byId.set(summary.id, summaryToLiveRun(summary));
				if (summary.id > maxId) maxId = summary.id;
			}
		};

		for (const entry of entries) {
			if (entry.type === "message") {
				const msg = entry.message as { role?: string; toolName?: string; details?: unknown };
				if (msg.role === "toolResult" && msg.toolName === "subagent") {
					ingestDetails(msg.details);
				}
			} else if (entry.type === "custom_message") {
				const custom = entry as { customType?: string; details?: unknown };
				if (custom.customType === BG_RESULT_MESSAGE_TYPE) {
					ingestDetails(custom.details);
				}
			}
		}

		for (const run of active) {
			byId.set(run.id, run);
			if (run.id > maxId) maxId = run.id;
		}

		this.runs = Array.from(byId.values()).sort((a, b) => a.id - b.id);
		this.nextId = Math.max(this.nextId, maxId + 1);
		this.notify();
	}

	clearAll(): void {
		this.cancelAll();
		this.runs = [];
		this.nextId = 1;
		this.notify();
	}
}

interface PreparedTask {
	item: TaskItem;
	effectiveCwd: string;
	profile?: AgentProfile;
	untrustedCwd: boolean;
	needsConfirmReason?: string;
}

function formatWorktreeNote(run: LiveSubagentRun): string {
	const wt = run.worktree;
	if (!wt) return "";
	if (!wt.kept) {
		return `\n\n[worktree] clean (0 commits, 0 dirty files) — auto-removed (${wt.branch})`;
	}
	const parts: string[] = [
		`[worktree] kept at ${wt.path} (branch: ${wt.branch}, commits: ${wt.commitCount}, dirty: ${wt.dirtyCount})`,
	];
	if (wt.warning) parts.push(`warning: ${wt.warning}`);
	if (wt.commitSummary) parts.push(`commits:\n${wt.commitSummary}`);
	if (wt.diffStat) parts.push(`diff --stat:\n${wt.diffStat}`);
	return `\n\n${parts.join("\n")}`;
}

function formatRunOutputForParent(run: LiveSubagentRun, header?: string): string {
	const text = run.finalText.trim();
	const capped = truncateUtf8Bytes(text, PER_TASK_OUTPUT_CAP);
	const body = (capped.text || (run.errorMessage ? `Error: ${run.errorMessage}` : "(no output)")) + formatWorktreeNote(run);
	const prefix = header ? `${header}\n` : "";
	if (run.status === "done") return `${prefix}${body}`;
	const note = run.errorMessage ? `[${run.status}: ${run.errorMessage}]` : `[${run.status}]`;
	return `${prefix}${note}\n${body}`.trim();
}

function splitModelProvider(model: string | undefined): { provider?: string; model?: string } {
	if (!model) return {};
	const slash = model.indexOf("/");
	if (slash <= 0) return { model };
	return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

function createSubagentExtension(options: SubagentExtensionOptions = {}) {
	return function subagentExtension(pi: ExtensionAPI): void {
		// Depth-1 recursion guard: child Pi subprocesses skip registering subagent entirely.
		if (getCurrentDepth(options.env ?? process.env) >= 1) {
			return;
		}

		const store = new SubagentStore();
		const executeChild = options.runProcess ?? runSubagentProcess;

		let dockMounted = false;
		let dockRedraw: (() => void) | undefined;
		let dockTick: ReturnType<typeof setInterval> | undefined;
		let inspectorOpen = false;
		let closeInspector: (() => void) | undefined;
		let latestCtx: ExtensionContext | undefined;
		let shuttingDown = false;

		const stopDockTick = () => {
			if (dockTick) {
				clearInterval(dockTick);
				dockTick = undefined;
			}
		};

		const openInspector = async (ctx: ExtensionContext, initialRunId?: number) => {
			if (ctx.mode !== "tui" || inspectorOpen) return;
			inspectorOpen = true;
			try {
				await ctx.ui.custom<void>(
					(tui, theme, _kb, done) => {
						const overlay = new SubagentInspectorOverlay({
							tui,
							theme,
							getRuns: () => store.getAll(),
							subscribe: (fn) => store.subscribe(fn),
							onCancelRun: (id) => store.cancelRun(id),
							done: () => done(),
							onDispose: () => {
								inspectorOpen = false;
								closeInspector = undefined;
							},
							initialRunId,
						});
						closeInspector = () => {
							overlay.dispose();
							done();
						};
						return overlay;
					},
					{
						overlay: true,
						overlayOptions: {
							anchor: "center",
							width: "86%",
							minWidth: 50,
							maxHeight: 34,
						},
					},
				);
			} finally {
				inspectorOpen = false;
				closeInspector = undefined;
			}
		};

		const syncDock = (ctx?: ExtensionContext) => {
			const targetCtx = ctx ?? latestCtx;
			if (!targetCtx || targetCtx.mode !== "tui") return;
			const active = store.getActive();
			if (active.length === 0) {
				stopDockTick();
				if (dockMounted) {
					targetCtx.ui.setWidget(DOCK_WIDGET_KEY, undefined);
					dockMounted = false;
					dockRedraw = undefined;
				}
				return;
			}
			if (!dockMounted) {
				dockMounted = true;
				targetCtx.ui.setWidget(
					DOCK_WIDGET_KEY,
					(tui, theme) => {
						dockRedraw = () => tui.requestRender();
						return createDockWidget(
							tui,
							theme,
							() => store.getActive(),
							(runId) => {
								if (latestCtx) void openInspector(latestCtx, runId);
							},
						);
					},
					{ placement: "aboveEditor" },
				);
			}
			if (!dockTick) {
				dockTick = setInterval(() => dockRedraw?.(), 100);
				dockTick.unref();
			}
			dockRedraw?.();
		};

		const emittedOscRuns = new Map<number, string>();
		const syncOscSubagents = () => {
			if (shuttingDown) return;
			const active = store.getActive();
			const activeIds = new Set<number>();
			for (const run of active) {
				activeIds.add(run.id);
				const title = run.label || run.agent || `sub-${run.id}`;
				const firstTool = run.activeTools.values().next().value as { name?: string } | undefined;
				const msg = firstTool?.name ? `${firstTool.name}` : (run.currentAction || run.phase);
				const key = `working|${title}|${msg}`;
				if (emittedOscRuns.get(run.id) !== key) {
					emittedOscRuns.set(run.id, key);
					emitOsc7501({
						state: "working",
						id: `sub/${run.id}`,
						app: "pi",
						title,
						msg,
					});
				}
			}
			for (const id of [...emittedOscRuns.keys()]) {
				if (activeIds.has(id)) continue;
				emittedOscRuns.delete(id);
				emitOsc7501({ state: "clear", id: `sub/${id}` });
			}
		};

		store.subscribe(() => {
			syncDock();
			syncOscSubagents();
		});

		pi.on("session_start", (_event, ctx) => {
			shuttingDown = false;
			latestCtx = ctx;
			store.reconstructFromBranch(ctx.sessionManager.getBranch());
			syncDock(ctx);
			queueMicrotask(() => {
				void pruneOrphanSubagentWorktrees(ctx.cwd).catch(() => {});
			});
		});

		pi.on("session_tree", (_event, ctx) => {
			latestCtx = ctx;
			store.reconstructFromBranch(ctx.sessionManager.getBranch());
			syncDock(ctx);
		});

		pi.on("session_shutdown", (_event, ctx) => {
			shuttingDown = true;
			stopDockTick();
			closeInspector?.();
			for (const id of emittedOscRuns.keys()) {
				emitOsc7501({ state: "clear", id: `sub/${id}` });
			}
			emittedOscRuns.clear();
			store.cancelAll();
			if (ctx.mode === "tui" && dockMounted) {
				ctx.ui.setWidget(DOCK_WIDGET_KEY, undefined);
			}
			dockMounted = false;
			dockRedraw = undefined;
			latestCtx = undefined;
		});

		if (typeof pi.registerMessageRenderer === "function") {
			pi.registerMessageRenderer<SubagentDetails>(BG_RESULT_MESSAGE_TYPE, (message, { expanded }, theme) => {
				const fallback = typeof message.content === "string" ? message.content : "Background subagent finished";
				const runs = message.details?.runs ?? [];
				const isError = runs.length > 0 && runs.every((r) => r.status !== "done");
				return renderSubagentResult(message.details, fallback, expanded, isError, theme, 1);
			});
		}

		pi.registerShortcut("alt+a", {
			description: "Open Subagent Inspector overlay",
			handler: (ctx) => {
				latestCtx = ctx;
				void openInspector(ctx);
			},
		});

		pi.registerCommand("subagents", {
			description: "Subagents: inspect (default), profiles, demo, cancel [id|all]",
			handler: async (args, ctx) => {
				latestCtx = ctx;
				const parts = args.trim().split(/\s+/).filter(Boolean);
				const sub = (parts[0] ?? "").toLowerCase();

				if (!sub || sub === "inspect" || sub === "open") {
					if (ctx.mode !== "tui") {
						ctx.ui.notify("Subagent inspector requires TUI mode.", "info");
						return;
					}
					await openInspector(ctx);
					return;
				}

				if (sub === "profiles" || sub === "list") {
					const discovered = discoverAgentProfiles(ctx.cwd, "both", options.userAgentsDir);
					ctx.ui.notify(formatProfileList(discovered.profiles), "info");
					return;
				}

				if (sub === "demo") {
					const started = store.toggleDemo();
					syncDock(ctx);
					ctx.ui.notify(
						started ? "Subagents demo started (press Alt+A to open inspector)." : "Subagents demo stopped.",
						"info",
					);
					return;
				}

				if (sub === "cancel" || sub === "stop") {
					const target = (parts[1] ?? "all").toLowerCase();
					if (target === "all") {
						const count = store.cancelAll();
						ctx.ui.notify(
							count > 0 ? `Cancelled ${count} active subagent run${count === 1 ? "" : "s"}.` : "No active subagent runs.",
							"info",
						);
						return;
					}
					const id = Number.parseInt(target.replace(/^#/, ""), 10);
					if (!Number.isFinite(id)) {
						ctx.ui.notify("Usage: /subagents cancel [id|all]", "warning");
						return;
					}
					const ok = store.cancelRun(id);
					ctx.ui.notify(ok ? `Cancelled subagent #${id}.` : `No active subagent with id #${id}.`, ok ? "info" : "warning");
					return;
				}

				ctx.ui.notify("Usage: /subagents [profiles | demo | cancel [id|all]]", "info");
			},
		});

		const prepareTasks = (
			items: readonly TaskItem[],
			scope: AgentScope,
			ctx: ExtensionContext,
		): { prepared: PreparedTask[]; error?: string } => {
			const sessionTrusted = ctx.isProjectTrusted();
			const sessionTopo = detectWorktreeTopologySync(ctx.cwd);
			const sessionWorktreesDir = sessionTopo?.mainRepoRoot
				? path.join(sessionTopo.mainRepoRoot, WORKTREES_DIR_NAME)
				: null;
			const prepared: PreparedTask[] = [];

			for (const item of items) {
				const effectiveCwd = path.resolve(ctx.cwd, item.cwd ?? ".");
				const insideSession =
					isPathInside(effectiveCwd, ctx.cwd) ||
					(sessionWorktreesDir !== null && isPathWithin(effectiveCwd, sessionWorktreesDir));
				const untrustedCwd = !sessionTrusted || !insideSession;

				let profile: AgentProfile | undefined;
				if (item.agent) {
					const discovered = discoverAgentProfiles(effectiveCwd, scope, options.userAgentsDir);
					profile = discovered.profiles.find((p) => p.name === item.agent);
					if (!profile) {
						const available = discovered.profiles.map((p) => p.name).join(", ") || "none";
						return {
							prepared: [],
							error: `Unknown Agent Profile "${item.agent}" (scope=${scope}). Available: ${available}. Omit \`agent\` for an ad-hoc Subagent Run.`,
						};
					}
				}

				let needsConfirmReason: string | undefined;
				if (profile?.source === "project") {
					const reasons: string[] = [];
					if (profile.shadowsUser) reasons.push(`shadows user profile "${profile.name}"`);
					if (profile.mcp) reasons.push("enables MCP");
					if (!sessionTrusted) reasons.push("project is untrusted");
					if (!insideSession) reasons.push(`targets external cwd ${effectiveCwd}`);
					if (reasons.length > 0) {
						needsConfirmReason = `${profile.name} (${profile.filePath}): ${reasons.join(", ")}`;
					}
				}

				prepared.push({ item, effectiveCwd, profile, untrustedCwd, needsConfirmReason });
			}

			return { prepared };
		};

		const buildRunAndSpec = (
			prepared: PreparedTask,
			taskText: string,
			ctx: ExtensionContext,
			step?: number,
			background = false,
		): { run: LiveSubagentRun; spec: ResolvedRunSpec } => {
			const { item, effectiveCwd, profile, untrustedCwd } = prepared;
			const { parentModel, parentThinking } = resolveParentModelAndThinking(
				ctx.model,
				ctx.sessionManager?.getBranch?.(),
				pi.getThinkingLevel() as ThinkingLevel | undefined,
			);

			const { model, thinking } = resolveModelAndThinking({
				callModel: item.model,
				profileModel: profile?.model,
				parentModel,
				callThinking: item.thinking as ThinkingLevel | undefined,
				profileThinking: profile?.thinking,
				parentThinking,
			});

			const mcp = item.mcp ?? profile?.mcp ?? false;
			const tools = item.tools && item.tools.length > 0 ? item.tools : profile?.tools;
			const promptParts = [profile?.systemPrompt?.trim(), item.systemPrompt?.trim()].filter(
				(part): part is string => Boolean(part),
			);
			const systemPrompt = promptParts.length > 0 ? promptParts.join("\n\n") : undefined;
			const timeoutSec = resolveDefaultTimeoutSec(model, profile?.timeoutSec, item.timeoutSec, {
				worktree: item.worktree,
				profileName: profile?.name,
			});

			const run: LiveSubagentRun = {
				id: store.allocateId(),
				agent: profile?.name ?? item.agent ?? "adhoc",
				label: item.label?.trim() || undefined,
				source: profile ? profile.source : "adhoc",
				task: taskText,
				cwd: effectiveCwd,
				model,
				thinking,
				mcp,
				background: background || undefined,
				step,
				status: "queued",
				phase: "queued",
				currentAction: "Queued",
				startedAt: Date.now(),
				exitCode: null,
				usage: emptyUsage(),
				toolCount: 0,
				timeline: [],
				activeTools: new Map(),
				finalText: "",
				liveText: "",
				liveThinking: "",
				stderr: "",
			};

			const spec: ResolvedRunSpec = {
				task: taskText,
				agent: run.agent,
				label: run.label,
				cwd: effectiveCwd,
				model,
				thinking,
				tools,
				mcp,
				systemPrompt,
				timeoutSec,
				untrustedCwd,
			};

			return { run, spec };
		};

		const recordRunCost = (run: LiveSubagentRun) => {
			if (run.usage.cost > 0) {
				const { provider, model } = splitModelProvider(run.model);
				pi.appendEntry(COST_ENTRY_TYPE, {
					cost: run.usage.cost,
					provider,
					model,
					subagentId: run.id,
					subagent: run.agent,
				});
			}
		};

		const deliverBackgroundResult = (mode: RunMode, runs: readonly LiveSubagentRun[], text: string) => {
			if (shuttingDown) return;
			// Skip follow-up delivery if the parent already awaited/collected these runs via `action: "wait"`.
			const allCollected =
				mode === "chain"
					? runs.some((r) => store.isCollected(r.id))
					: runs.every((r) => store.isCollected(r.id));
			if (allCollected) return;
			pi.sendMessage(
				{
					customType: BG_RESULT_MESSAGE_TYPE,
					content: text,
					display: true,
					details: { mode, runs: runs.map((r) => toRunSummary(r)), background: true } satisfies SubagentDetails,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		};

		const formatBatchResult = (mode: RunMode, runs: readonly LiveSubagentRun[], totalExpected = runs.length): {
			text: string;
			isError: boolean;
		} => {
			if (mode === "single") {
				const run = runs[0]!;
				return { text: formatRunOutputForParent(run), isError: run.status !== "done" };
			}
			if (mode === "parallel") {
				const doneCount = runs.filter((r) => r.status === "done").length;
				const summaryHeader = `Parallel subagents finished: ${doneCount}/${runs.length} succeeded.`;
				const sections = runs.map((run, idx) =>
					formatRunOutputForParent(
						run,
						`=== [${idx + 1}/${runs.length}] #${run.id} ${run.agent}${run.label ? ` (${run.label})` : ""} [${run.status}] ===`,
					),
				);
				return {
					text: `${summaryHeader}\n\n${sections.join("\n\n")}`,
					isError: doneCount === 0,
				};
			}
			const lastRun = runs[runs.length - 1]!;
			const failed = lastRun.status !== "done" || runs.length < totalExpected;
			return {
				text: failed
					? `Chain stopped at step ${runs.length}/${totalExpected} (#${lastRun.id} ${lastRun.agent}): ${lastRun.errorMessage ?? lastRun.status}\n\n${formatRunOutputForParent(lastRun)}`
					: formatRunOutputForParent(lastRun),
				isError: failed,
			};
		};

		pi.registerTool<typeof SubagentParamsSchema, SubagentDetails>({
			name: "subagent",
			label: "Subagent",
			description:
				"Delegate work to isolated Pi subagents (separate context windows) with live progress visualization. " +
				"Supports three mutually exclusive modes: single (`task`), parallel fan-out (`tasks`, up to 8 tasks / 4 concurrent), " +
				"and sequential chain (`chain`, replacing `{previous}` with the prior step's output), plus optional `background: true` " +
				"(returns run IDs immediately and delivers results automatically as a follow-up message) and management via `action` ('status' | 'wait' | 'cancel'). " +
				"Target a named Agent Profile (`scout`, `reviewer`, `researcher`, `worker`, or project `.pi/agents/*.md`) " +
				"or omit `agent` for an ad-hoc Subagent Run with optional `model`, `thinking`, `tools`, `systemPrompt`, `cwd`, `mcp`, and `timeoutSec` overrides.",
			promptSnippet:
				"Delegate tasks to isolated subagents (single, parallel, chain; sync or background) with live progress dock & inspector (Alt+A)",
			promptGuidelines: [
				"Use `subagent` instead of shelling out to `pi -p` via `bash`. Use `scout` for codebase recon, `reviewer` for diffs/reviews, `researcher` for web/docs/NixOS lookups, `worker` for isolated implementation, or omit `agent` for ad-hoc tasks.",
				"Batch independent read-only investigations with `tasks` (parallel mode) to save wall-clock time. Use `background: true` when you want to continue other work while long reviews or research run, and `action: 'status' | 'wait' | 'cancel'` to manage them.",
			],
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: true,
			},
			parameters: SubagentParamsSchema,
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				latestCtx = ctx;

				const hasAction = typeof params.action === "string" && params.action.length > 0;
				const hasSingle = typeof params.task === "string" && params.task.trim().length > 0;
				const hasParallel = Array.isArray(params.tasks) && params.tasks.length > 0;
				const hasChain = Array.isArray(params.chain) && params.chain.length > 0;
				const modeCount = Number(hasAction) + Number(hasSingle) + Number(hasParallel) + Number(hasChain);

				if (modeCount !== 1) {
					return {
						content: [
							{
								type: "text",
								text: "Invalid subagent call: provide exactly one of `task` (single), `tasks` (parallel), `chain` (sequential), or `action` ('status' | 'wait' | 'cancel').",
							},
						],
						details: { mode: "single", runs: [] },
						isError: true,
					};
				}

				// Background management actions: status | wait | cancel
				if (hasAction) {
					const action = params.action as "status" | "wait" | "cancel";
					const ids = params.runIds;
					const resolveTargets = (): LiveSubagentRun[] => {
						if (ids && ids.length > 0) {
							return ids
								.map((id) => store.getById(id))
								.filter((r): r is LiveSubagentRun => Boolean(r));
						}
						return action === "status" ? [...store.getAll()] : [...store.getActiveBackground()];
					};

					if (action === "status") {
						const targets = resolveTargets();
						if (targets.length === 0) {
							return {
								content: [{ type: "text", text: "No matching Subagent Runs." }],
								details: { mode: "parallel", runs: [], action },
							};
						}
						const lines = targets.map(
							(r) =>
								`#${r.id} ${r.agent}${r.label ? `:${r.label}` : ""}${r.background ? " [bg]" : ""} [${r.status}] — ${r.currentAction} (${r.usage.turns}t, ${r.toolCount} tools)`,
						);
						return {
							content: [{ type: "text", text: lines.join("\n") }],
							details: { mode: targets.length === 1 ? "single" : "parallel", runs: targets.map((r) => toRunSummary(r)), action },
						};
					}

					if (action === "cancel") {
						const targets = ids && ids.length > 0 ? resolveTargets() : [...store.getActive()];
						let cancelled = 0;
						for (const run of targets) {
							if (store.cancelRun(run.id)) cancelled++;
						}
						return {
							content: [
								{
									type: "text",
									text:
										cancelled > 0
											? `Cancelled ${cancelled} active subagent run${cancelled === 1 ? "" : "s"}.`
											: "No matching active subagent runs to cancel.",
								},
							],
							details: { mode: targets.length === 1 ? "single" : "parallel", runs: targets.map((r) => toRunSummary(r)), action },
						};
					}

					// action === "wait"
					const targets = resolveTargets();
					if (targets.length === 0) {
						return {
							content: [{ type: "text", text: "No matching background subagent runs to wait for." }],
							details: { mode: "parallel", runs: [], action },
						};
					}
					const targetIds = targets.map((r) => r.id);
					const pending = Array.from(
						new Set(
							targets
								.map((r) => store.getBackgroundPromise(r.id))
								.filter((p): p is Promise<void> => Boolean(p)),
						),
					);
					// Claim collection BEFORE awaiting so completion callbacks don't fire a duplicate follow-up message.
					store.markCollected(targetIds);
					if (pending.length > 0) {
						const waitAll = Promise.all(pending);
						if (signal) {
							if (signal.aborted) {
								store.unmarkCollected(targets.filter((r) => !isTerminalStatus(r.status)).map((r) => r.id));
								return {
									content: [{ type: "text", text: "Wait interrupted (background runs continue running)." }],
									details: { mode: targets.length === 1 ? "single" : "parallel", runs: targets.map((r) => toRunSummary(r)), action },
								};
							}
							await new Promise<void>((resolve) => {
								const onAbort = () => resolve();
								signal.addEventListener("abort", onAbort, { once: true });
								void waitAll.finally(() => {
									signal.removeEventListener("abort", onAbort);
									resolve();
								});
							});
							if (signal.aborted) {
								store.unmarkCollected(targets.filter((r) => !isTerminalStatus(r.status)).map((r) => r.id));
								return {
									content: [{ type: "text", text: "Wait interrupted (background runs continue running)." }],
									details: { mode: targets.length === 1 ? "single" : "parallel", runs: targets.map((r) => toRunSummary(r)), action },
								};
							}
						} else {
							await waitAll;
						}
					}

					const waitMode: RunMode = targets.length === 1 ? "single" : "parallel";
					const formatted = formatBatchResult(waitMode, targets);
					return {
						content: [{ type: "text", text: formatted.text }],
						details: { mode: waitMode, runs: targets.map((r) => toRunSummary(r)), background: true, action },
						isError: formatted.isError,
					};
				}

				const mode: RunMode = hasSingle ? "single" : hasParallel ? "parallel" : "chain";
				const isBackground = params.background === true;
				const rawItems: TaskItem[] = hasSingle
					? [
							{
								task: params.task!,
								agent: params.agent,
								label: params.label,
								model: params.model,
								thinking: params.thinking,
								tools: params.tools,
								systemPrompt: params.systemPrompt,
								cwd: params.cwd,
								worktree: params.worktree,
								worktreeBaseRef: params.worktreeBaseRef,
								mcp: params.mcp,
								timeoutSec: params.timeoutSec,
							},
						]
					: hasParallel
						? params.tasks!.map((item) => ({
								...item,
								worktree: item.worktree ?? params.worktree,
								worktreeBaseRef: item.worktreeBaseRef ?? params.worktreeBaseRef,
							}))
						: params.chain!.map((item) => ({
								...item,
								worktreeBaseRef: item.worktreeBaseRef ?? params.worktreeBaseRef,
							}));

				const scope: AgentScope = (params.agentScope as AgentScope | undefined) ?? "both";
				const { prepared, error: prepError } = prepareTasks(rawItems, scope, ctx);
				if (prepError) {
					return {
						content: [{ type: "text", text: prepError }],
						details: { mode, runs: [] },
						isError: true,
					};
				}

				// Confirm sensitive project-local profiles UP FRONT before spawning any subprocess.
				const confirmList = prepared.filter((p) => p.needsConfirmReason);
				if (confirmList.length > 0 && params.confirmProjectAgents !== false) {
					if (!ctx.hasUI) {
						return {
							content: [
								{
									type: "text",
									text:
										"Refused to run project-local Agent Profile(s) without interactive confirmation:\n" +
										confirmList.map((p) => `- ${p.needsConfirmReason}`).join("\n"),
								},
							],
							details: { mode, runs: [] },
							isError: true,
						};
					}
					if (inspectorOpen) closeInspector?.();
					const ok = await ctx.ui.confirm(
						"Run project-local Agent Profile(s)?",
						confirmList.map((p) => `• ${p.needsConfirmReason}`).join("\n"),
					);
					if (!ok) {
						return {
							content: [{ type: "text", text: "Cancelled: project-local Agent Profile execution denied by user." }],
							details: { mode, runs: [] },
							isError: true,
						};
					}
				}

				const emitPartial = (runs: readonly LiveSubagentRun[]) => {
					store.notify();
					if (isBackground) return;
					onUpdate?.({
						content: [
							{
								type: "text",
								text: runs
									.map((r) => `#${r.id} ${r.agent}: ${r.currentAction}`)
									.join("\n"),
							},
						],
						details: { mode, runs: runs.map((r) => toRunSummary(r)) },
					});
				};

				const runWithWorktree = async (
					run: LiveSubagentRun,
					spec: ResolvedRunSpec,
					item: TaskItem,
					execOpts: RunProcessOptions,
					sharedWorktree?: CreatedSubagentWorktree,
				): Promise<void> => {
					let ownWorktree: CreatedSubagentWorktree | undefined;
					if (sharedWorktree && item.worktree !== false) {
						run.cwd = sharedWorktree.effectiveCwd;
						spec.cwd = sharedWorktree.effectiveCwd;
						run.worktree = {
							path: sharedWorktree.worktreePath,
							branch: sharedWorktree.branch,
							kept: true,
							commitCount: 0,
							dirtyCount: 0,
						};
					} else if (item.worktree === true) {
						try {
							ownWorktree = await createSubagentWorktree({
								baseCwd: spec.cwd,
								runId: run.id,
								label: run.label ?? run.agent,
								baseRef: item.worktreeBaseRef,
							});
							run.cwd = ownWorktree.effectiveCwd;
							spec.cwd = ownWorktree.effectiveCwd;
							run.worktree = {
								path: ownWorktree.worktreePath,
								branch: ownWorktree.branch,
								kept: true,
								commitCount: 0,
								dirtyCount: 0,
							};
						} catch (err) {
							run.status = "failed";
							run.phase = "failed";
							run.endedAt = Date.now();
							run.errorMessage = err instanceof Error ? err.message : String(err);
							run.currentAction = "Worktree setup failed";
							store.notify();
							return;
						}
					}

					const pairEntry = ctx.sessionManager
						?.getBranch?.()
						?.findLast((e: any) => e?.type === "custom" && e?.customType === "orchestrator.pair.v1");
					const pairData = pairEntry && typeof (pairEntry as any).data === "object" ? ((pairEntry as any).data as Record<string, unknown>) : undefined;
					if (pairData) {
						const envOverrides: Record<string, string> = {};
						if (typeof pairData.planner === "string" && pairData.planner.trim()) {
							envOverrides.PI_ORCHESTRATOR_PLANNER = pairData.planner.trim();
						}
						if (typeof pairData.executor === "string" && pairData.executor.trim()) {
							envOverrides.PI_ORCHESTRATOR_EXECUTOR = pairData.executor.trim();
						}
						if (Object.keys(envOverrides).length > 0) {
							execOpts.env = { ...execOpts.env, ...envOverrides };
						}
					}

					try {
						await executeChild(run, spec, execOpts);
					} finally {
						if (ownWorktree) {
							const outcome = await summarizeAndCleanupWorktree(ownWorktree);
							run.worktree = {
								path: outcome.worktreePath,
								branch: outcome.branch,
								kept: outcome.kept,
								commitCount: outcome.commitCount,
								dirtyCount: outcome.dirtyCount,
								diffStat: outcome.diffStat,
								commitSummary: outcome.commitSummary,
								warning: outcome.warning,
							};
						}
					}
				};

				if (mode === "single") {
					const { run, spec } = buildRunAndSpec(prepared[0]!, prepared[0]!.item.task, ctx, undefined, isBackground);
					store.add(run);

					const runJob = async () => {
						await runWithWorktree(run, spec, prepared[0]!.item, {
							signal: isBackground ? undefined : signal,
							env: options.env,
							onEvent: () => emitPartial([run]),
						});
						recordRunCost(run);
						store.notify();
						if (isBackground) {
							const formatted = formatBatchResult("single", [run]);
							deliverBackgroundResult(
								"single",
								[run],
								`Background subagent #${run.id} (${run.agent}) finished [${run.status}]:\n\n${formatted.text}`,
							);
						}
					};

					if (isBackground) {
						const promise = runJob();
						store.trackBackground([run.id], promise);
						return {
							content: [
								{
									type: "text",
									text: `Started background subagent #${run.id} (${run.agent}${run.label ? `:${run.label}` : ""}). Watch live in the dock / Alt+A; results will arrive automatically on completion (or call subagent with action='wait', runIds=[${run.id}]).`,
								},
							],
							details: { mode, runs: [toRunSummary(run)], background: true },
						};
					}

					await runJob();
					const formatted = formatBatchResult("single", [run]);
					return {
						content: [{ type: "text", text: formatted.text }],
						details: { mode, runs: [toRunSummary(run)] },
						isError: formatted.isError,
					};
				}

				if (mode === "parallel") {
					const entries = prepared.map((p) => ({
						prepared: p,
						...buildRunAndSpec(p, p.item.task, ctx, undefined, isBackground),
					}));
					const runs = entries.map((e) => e.run);
					for (const run of runs) store.add(run);
					emitPartial(runs);

					const runJob = async () => {
						await mapWithConcurrency(entries, MAX_CONCURRENCY, async ({ prepared: p, run, spec }) => {
							await runWithWorktree(run, spec, p.item, {
								signal: isBackground ? undefined : signal,
								env: options.env,
								onEvent: () => emitPartial(runs),
							});
							recordRunCost(run);
							store.notify();
							return run;
						});
						if (isBackground) {
							const formatted = formatBatchResult("parallel", runs);
							deliverBackgroundResult("parallel", runs, formatted.text);
						}
					};

					if (isBackground) {
						const ids = runs.map((r) => r.id);
						const promise = runJob();
						store.trackBackground(ids, promise);
						return {
							content: [
								{
									type: "text",
									text: `Started ${runs.length} background subagents (${runs.map((r) => `#${r.id} ${r.agent}`).join(", ")}). Watch live in the dock / Alt+A; results will arrive automatically on completion (or call subagent with action='wait', runIds=[${ids.join(", ")}]).`,
								},
							],
							details: { mode, runs: runs.map((r) => toRunSummary(r)), background: true },
						};
					}

					await runJob();
					const formatted = formatBatchResult("parallel", runs);
					return {
						content: [{ type: "text", text: formatted.text }],
						details: { mode, runs: runs.map((r) => toRunSummary(r)) },
						isError: formatted.isError,
					};
				}

				// Chain mode (sequential, fail-fast on first non-done step)
				const finalizeSharedChainWorktree = async (
					sharedWt: CreatedSubagentWorktree | undefined,
					runsList: readonly LiveSubagentRun[],
				) => {
					if (!sharedWt) return;
					const outcome = await summarizeAndCleanupWorktree(sharedWt);
					const last = runsList[runsList.length - 1];
					if (last) {
						last.worktree = {
							path: outcome.worktreePath,
							branch: outcome.branch,
							kept: outcome.kept,
							commitCount: outcome.commitCount,
							dirtyCount: outcome.dirtyCount,
							diffStat: outcome.diffStat,
							commitSummary: outcome.commitSummary,
							warning: outcome.warning,
						};
					}
				};

				if (isBackground) {
					// Pre-allocate step 1 run immediately so the dock & return payload have a concrete handle.
					const first = buildRunAndSpec(prepared[0]!, prepared[0]!.item.task, ctx, 1, true);
					const completedRuns: LiveSubagentRun[] = [first.run];
					store.add(first.run);

					const runChainBg = async () => {
						let sharedChainWt: CreatedSubagentWorktree | undefined;
						if (params.worktree === true) {
							try {
								sharedChainWt = await createSubagentWorktree({
									baseCwd: prepared[0]!.effectiveCwd,
									runId: first.run.id,
									label: params.label ?? "chain",
									baseRef: params.worktreeBaseRef,
								});
							} catch (err) {
								first.run.status = "failed";
								first.run.phase = "failed";
								first.run.endedAt = Date.now();
								first.run.errorMessage = err instanceof Error ? err.message : String(err);
								store.notify();
								const formatted = formatBatchResult("chain", completedRuns, prepared.length);
								deliverBackgroundResult("chain", completedRuns, formatted.text);
								return;
							}
						}
						try {
							let previousOutput = "";
							for (let i = 0; i < prepared.length; i++) {
								const current =
									i === 0
										? first
										: buildRunAndSpec(
												prepared[i]!,
												substitutePrevious(prepared[i]!.item.task, previousOutput),
												ctx,
												i + 1,
												true,
											);
								if (i > 0) {
									completedRuns.push(current.run);
									store.add(current.run);
								}
								await runWithWorktree(
									current.run,
									current.spec,
									prepared[i]!.item,
									{
										env: options.env,
										onEvent: () => store.notify(),
									},
									sharedChainWt,
								);
								recordRunCost(current.run);
								store.notify();
								if (current.run.status !== "done") break;
								previousOutput = current.run.finalText.trim();
							}
						} finally {
							await finalizeSharedChainWorktree(sharedChainWt, completedRuns);
							store.notify();
						}
						const formatted = formatBatchResult("chain", completedRuns, prepared.length);
						deliverBackgroundResult("chain", completedRuns, formatted.text);
					};

					const promise = runChainBg();
					store.trackBackground([first.run.id], promise);
					return {
						content: [
							{
								type: "text",
								text: `Started background subagent chain (${prepared.length} steps, starting at #${first.run.id} ${first.run.agent}). Watch live in the dock / Alt+A; results will arrive automatically on completion (or call subagent with action='wait', runIds=[${first.run.id}]).`,
							},
						],
						details: { mode, runs: [toRunSummary(first.run)], background: true },
					};
				}

				const completedRuns: LiveSubagentRun[] = [];
				let previousOutput = "";
				let sharedChainWt: CreatedSubagentWorktree | undefined;
				if (params.worktree === true) {
					try {
						sharedChainWt = await createSubagentWorktree({
							baseCwd: prepared[0]!.effectiveCwd,
							runId: store.allocateId(),
							label: params.label ?? "chain",
							baseRef: params.worktreeBaseRef,
						});
					} catch (err) {
						return {
							content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
							details: { mode, runs: [] },
							isError: true,
						};
					}
				}

				try {
					for (let i = 0; i < prepared.length; i++) {
						const p = prepared[i]!;
						const stepTask = substitutePrevious(p.item.task, previousOutput);
						const { run, spec } = buildRunAndSpec(p, stepTask, ctx, i + 1, false);
						completedRuns.push(run);
						store.add(run);
						emitPartial(completedRuns);

						await runWithWorktree(
							run,
							spec,
							p.item,
							{
								signal,
								env: options.env,
								onEvent: () => emitPartial(completedRuns),
							},
							sharedChainWt,
						);
						recordRunCost(run);
						store.notify();

						if (run.status !== "done") {
							break;
						}
						previousOutput = run.finalText.trim();
					}
				} finally {
					await finalizeSharedChainWorktree(sharedChainWt, completedRuns);
					store.notify();
				}

				const formatted = formatBatchResult("chain", completedRuns, prepared.length);
				return {
					content: [{ type: "text", text: formatted.text }],
					details: { mode, runs: completedRuns.map((r) => toRunSummary(r)) },
					isError: formatted.isError,
				};
			},
			renderShell: "self",
			renderCall(args, theme, ctx) {
				// While the live dock is mounted above the editor, keep the transcript quiet.
				if (dockMounted && !ctx.expanded) return { render: () => [], invalidate() {} };
				const label = args.action
					? `Subagent · ${args.action}`
					: Array.isArray(args.tasks)
						? `Subagent · parallel (${args.tasks.length})${args.background ? " [bg]" : ""}`
						: Array.isArray(args.chain)
							? `Subagent · chain (${args.chain.length})${args.background ? " [bg]" : ""}`
							: `Subagent · ${args.agent ?? "adhoc"}${args.background ? " [bg]" : ""}`;
				return new Text(theme.fg("muted", label), ctx.outputPad, 0);
			},
			renderResult(result, options, theme, ctx) {
				const fallback = result.content.find((item) => item.type === "text")?.text ?? "";
				return renderSubagentResult(
					result.details,
					fallback,
					options.expanded,
					ctx.isError,
					theme,
					ctx.outputPad,
				);
			},
		});
	};
}

export { createSubagentExtension };
export default createSubagentExtension();
