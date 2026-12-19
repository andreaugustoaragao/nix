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
	discoverAgentProfiles,
	formatProfileList,
	isPathInside,
} from "./profiles.ts";
import {
	mapWithConcurrency,
	resolveModelAndThinking,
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

	getAll(): readonly LiveSubagentRun[] {
		return this.runs;
	}

	getActive(): readonly LiveSubagentRun[] {
		return this.runs.filter((r) => !isTerminalStatus(r.status));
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
		const restored: LiveSubagentRun[] = [];
		let maxId = 0;

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			const msg = entry.message as { role?: string; toolName?: string; details?: unknown };
			if (msg.role !== "toolResult" || msg.toolName !== "subagent") continue;
			const details = msg.details as Partial<SubagentDetails> | undefined;
			if (!details || !Array.isArray(details.runs)) continue;
			for (const raw of details.runs) {
				if (!raw || typeof raw !== "object" || typeof raw.id !== "number") continue;
				const summary = raw as SubagentRunSummary;
				restored.push(summaryToLiveRun(summary));
				if (summary.id > maxId) maxId = summary.id;
			}
		}

		for (const run of active) {
			if (run.id > maxId) maxId = run.id;
		}

		this.runs = [...restored, ...active];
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

function formatRunOutputForParent(run: LiveSubagentRun, header?: string): string {
	const text = run.finalText.trim();
	const capped = truncateUtf8Bytes(text, PER_TASK_OUTPUT_CAP);
	const body = capped.text || (run.errorMessage ? `Error: ${run.errorMessage}` : "(no output)");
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

		store.subscribe(() => syncDock());

		pi.on("session_start", (_event, ctx) => {
			latestCtx = ctx;
			store.reconstructFromBranch(ctx.sessionManager.getBranch());
			syncDock(ctx);
		});

		pi.on("session_tree", (_event, ctx) => {
			latestCtx = ctx;
			store.reconstructFromBranch(ctx.sessionManager.getBranch());
			syncDock(ctx);
		});

		pi.on("session_shutdown", (_event, ctx) => {
			stopDockTick();
			closeInspector?.();
			store.cancelAll();
			if (ctx.mode === "tui" && dockMounted) {
				ctx.ui.setWidget(DOCK_WIDGET_KEY, undefined);
			}
			dockMounted = false;
			dockRedraw = undefined;
			latestCtx = undefined;
		});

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
			const prepared: PreparedTask[] = [];

			for (const item of items) {
				const effectiveCwd = path.resolve(ctx.cwd, item.cwd ?? ".");
				const insideSession = isPathInside(effectiveCwd, ctx.cwd);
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
		): { run: LiveSubagentRun; spec: ResolvedRunSpec } => {
			const { item, effectiveCwd, profile, untrustedCwd } = prepared;
			const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
			const parentThinking = pi.getThinkingLevel() as ThinkingLevel | undefined;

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
			const timeoutSec = item.timeoutSec ?? DEFAULT_TIMEOUT_SEC;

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

		pi.registerTool<typeof SubagentParamsSchema, SubagentDetails>({
			name: "subagent",
			label: "Subagent",
			description:
				"Delegate work to isolated Pi subagents (separate context windows) with live progress visualization. " +
				"Supports three mutually exclusive modes: single (`task`), parallel fan-out (`tasks`, up to 8 tasks / 4 concurrent), " +
				"and sequential chain (`chain`, replacing `{previous}` with the prior step's output). " +
				"Target a named Agent Profile (`scout`, `reviewer`, `researcher`, `worker`, or project `.pi/agents/*.md`) " +
				"or omit `agent` for an ad-hoc Subagent Run with optional `model`, `thinking`, `tools`, `systemPrompt`, `cwd`, `mcp`, and `timeoutSec` overrides.",
			promptSnippet:
				"Delegate tasks to isolated subagents (single, parallel fan-out, or chain) with live progress dock & inspector (Alt+A)",
			promptGuidelines: [
				"Use `subagent` instead of shelling out to `pi -p` via `bash`. Use `scout` for codebase recon, `reviewer` for diffs/reviews, `researcher` for web/docs/NixOS lookups, `worker` for isolated implementation, or omit `agent` for ad-hoc tasks.",
				"Batch independent read-only investigations with `tasks` (parallel mode) to save wall-clock time.",
			],
			parameters: SubagentParamsSchema,
			async execute(_toolCallId, params, signal, onUpdate, ctx) {
				latestCtx = ctx;

				const hasSingle = typeof params.task === "string" && params.task.trim().length > 0;
				const hasParallel = Array.isArray(params.tasks) && params.tasks.length > 0;
				const hasChain = Array.isArray(params.chain) && params.chain.length > 0;
				const modeCount = Number(hasSingle) + Number(hasParallel) + Number(hasChain);

				if (modeCount !== 1) {
					return {
						content: [
							{
								type: "text",
								text: "Invalid subagent call: provide exactly one of `task` (single), `tasks` (parallel), or `chain` (sequential).",
							},
						],
						details: { mode: "single", runs: [] },
						isError: true,
					};
				}

				const mode: RunMode = hasSingle ? "single" : hasParallel ? "parallel" : "chain";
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
								mcp: params.mcp,
								timeoutSec: params.timeoutSec,
							},
						]
					: hasParallel
						? params.tasks!
						: params.chain!;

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

				if (mode === "single") {
					const { run, spec } = buildRunAndSpec(prepared[0]!, prepared[0]!.item.task, ctx);
					store.add(run);
					await executeChild(run, spec, {
						signal,
						env: options.env,
						onEvent: () => emitPartial([run]),
					});
					recordRunCost(run);
					store.notify();
					return {
						content: [{ type: "text", text: formatRunOutputForParent(run) }],
						details: { mode, runs: [toRunSummary(run)] },
						isError: run.status !== "done",
					};
				}

				if (mode === "parallel") {
					const entries = prepared.map((p) => buildRunAndSpec(p, p.item.task, ctx));
					const runs = entries.map((e) => e.run);
					for (const run of runs) store.add(run);
					emitPartial(runs);

					await mapWithConcurrency(entries, MAX_CONCURRENCY, async ({ run, spec }) => {
						await executeChild(run, spec, {
							signal,
							env: options.env,
							onEvent: () => emitPartial(runs),
						});
						recordRunCost(run);
						store.notify();
						return run;
					});

					const doneCount = runs.filter((r) => r.status === "done").length;
					const summaryHeader = `Parallel subagents finished: ${doneCount}/${runs.length} succeeded.`;
					const sections = runs.map((run, idx) =>
						formatRunOutputForParent(
							run,
							`=== [${idx + 1}/${runs.length}] #${run.id} ${run.agent}${run.label ? ` (${run.label})` : ""} [${run.status}] ===`,
						),
					);
					return {
						content: [{ type: "text", text: `${summaryHeader}\n\n${sections.join("\n\n")}` }],
						details: { mode, runs: runs.map((r) => toRunSummary(r)) },
						// Preserve partial parallel results without failing the whole tool call unless ALL runs failed.
						isError: doneCount === 0,
					};
				}

				// Chain mode (sequential, fail-fast on first non-done step)
				const completedRuns: LiveSubagentRun[] = [];
				let previousOutput = "";
				let chainFailed = false;

				for (let i = 0; i < prepared.length; i++) {
					const p = prepared[i]!;
					const stepTask = substitutePrevious(p.item.task, previousOutput);
					const { run, spec } = buildRunAndSpec(p, stepTask, ctx, i + 1);
					completedRuns.push(run);
					store.add(run);
					emitPartial(completedRuns);

					await executeChild(run, spec, {
						signal,
						env: options.env,
						onEvent: () => emitPartial(completedRuns),
					});
					recordRunCost(run);
					store.notify();

					if (run.status !== "done") {
						chainFailed = true;
						break;
					}
					previousOutput = run.finalText.trim();
				}

				const lastRun = completedRuns[completedRuns.length - 1]!;
				const text = chainFailed
					? `Chain stopped at step ${completedRuns.length}/${prepared.length} (#${lastRun.id} ${lastRun.agent}): ${lastRun.errorMessage ?? lastRun.status}\n\n${formatRunOutputForParent(lastRun)}`
					: formatRunOutputForParent(lastRun);

				return {
					content: [{ type: "text", text }],
					details: { mode, runs: completedRuns.map((r) => toRunSummary(r)) },
					isError: chainFailed,
				};
			},
			renderShell: "self",
			renderCall(args, theme, ctx) {
				// While the live dock is mounted above the editor, keep the transcript quiet.
				if (dockMounted && !ctx.expanded) return { render: () => [], invalidate() {} };
				const label = Array.isArray(args.tasks)
					? `Subagent · parallel (${args.tasks.length})`
					: Array.isArray(args.chain)
						? `Subagent · chain (${args.chain.length})`
						: `Subagent · ${args.agent ?? "adhoc"}`;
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
