import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { HANDOFF_TOOL, STATIC_PROTOCOL } from "../../pi-extensions/orchestrator/protocol.ts";
import { ompReadOnly, registerOmpOrchestrator } from "./index.ts";
import { TRANSITION_RECEIPT_TYPE, VERIFICATION_ENTRY_TYPE } from "./ui.ts";

interface ModelStub {
	provider: string;
	id: string;
}

const PLANNER_MODEL: ModelStub = { provider: "cursor", id: "gemini-4-neon" };
const EXECUTOR_MODEL: ModelStub = { provider: "cursor", id: "gemini-helium" };

function createHarness(opts?: {
	subagent?: { name: string };
	planMode?: boolean;
	env?: Record<string, string | undefined>;
}) {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const branch: Array<Record<string, unknown>> = [];
	const sentMessages: Array<{ payload: Record<string, unknown>; options?: Record<string, unknown> }> = [];
	const notifications: Array<{ text: string; tone: string }> = [];
	const statuses = new Map<string, string | undefined>();
	let activeTools = ["read", "grep", "glob", "edit", "write", "bash", "eval"];
	let currentModel: ModelStub = PLANNER_MODEL;
	let currentThinking: string | undefined = "high";
	const modelSwitches: Array<{ model: ModelStub; thinking?: string }> = [];
	let idle = true;
	let planActive = Boolean(opts?.planMode);

	const pi = {
		on(event: string, fn: (...args: unknown[]) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerTool(def: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
			tools.set(def.name, def);
		},
		registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, def);
		},
		registerMessageRenderer() {},
		appendEntry(customType: string, data: unknown) {
			branch.push({ type: "custom", customType, data });
		},
		sendMessage(payload: Record<string, unknown>, options?: Record<string, unknown>) {
			sentMessages.push({ payload, options });
		},
		getActiveTools() {
			return [...activeTools];
		},
		async setActiveTools(next: string[]) {
			activeTools = [...next];
		},
		async setModel(m: ModelStub) {
			currentModel = m;
			modelSwitches.push({ model: m, thinking: currentThinking });
		},
		getThinkingLevel() {
			return currentThinking;
		},
		setThinkingLevel(level: string) {
			currentThinking = level;
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		cwd: "/tmp/orch-test",
		mode: "tui",
		hasUI: true,
		get model() {
			return currentModel;
		},
		agent: opts?.subagent
			? { kind: "sub", id: "sub-1", name: opts.subagent.name, depth: 1 }
			: { kind: "main", id: "main", name: "main", depth: 0 },
		sessionModes: {
			getState: () => ({ plan: planActive ? "active" : "inactive" }),
		},
		models: {
			resolve(spec: string) {
				if (spec === "@plan" || spec === "@default" || spec === "cursor/gemini-4-neon") return PLANNER_MODEL;
				if (spec === "@smol" || spec === "@task" || spec === "cursor/gemini-helium") return EXECUTOR_MODEL;
				return undefined;
			},
			current: () => currentModel,
		},
		modelRegistry: {
			find(provider: string, id: string) {
				if (provider === "cursor" && id === "gemini-4-neon") return PLANNER_MODEL;
				if (provider === "cursor" && id === "gemini-helium") return EXECUTOR_MODEL;
				return undefined;
			},
		},
		sessionManager: {
			getBranch: () => branch,
		},
		ui: {
			notify(text: string, tone = "info") {
				notifications.push({ text, tone });
			},
			setStatus(key: string, value: string | undefined) {
				statuses.set(key, value);
			},
		},
		isIdle: () => idle,
		hasPendingMessages: () => false,
	} as unknown as ExtensionContext;

	registerOmpOrchestrator(pi, opts?.env ?? {});

	async function emit(event: string, payload: Record<string, unknown> = {}) {
		let last: unknown;
		for (const fn of handlers.get(event) ?? []) {
			last = await fn(payload, ctx);
		}
		return last;
	}

	async function command(args: string) {
		await commands.get("orchestrator")!.handler(args, ctx);
	}

	async function handoff(input: Record<string, unknown>) {
		return (await tools.get(HANDOFF_TOOL)!.execute("tc-handoff", input, undefined, undefined, ctx)) as {
			isError?: boolean;
			details?: Record<string, unknown>;
			content: Array<{ text: string }>;
		};
	}

	return {
		ctx,
		branch,
		sentMessages,
		notifications,
		statuses,
		modelSwitches,
		get activeTools() {
			return activeTools;
		},
		get currentModel() {
			return currentModel;
		},
		setIdle(v: boolean) {
			idle = v;
		},
		setPlanActive(v: boolean) {
			planActive = v;
		},
		emit,
		command,
		handoff,
	};
}

test("ompReadOnly allows read-only OMP tools and blocks eval and mutating tasks", () => {
	assert.equal(ompReadOnly("glob", { path: "*.ts" }), true);
	assert.equal(ompReadOnly("ask", { html: "<form></form>" }), true);
	assert.equal(ompReadOnly("todo", { op: "view" }), true);
	assert.equal(ompReadOnly("task", { tasks: [{ agent: "scout", task: "find foo" }] }), true);
	assert.equal(ompReadOnly("task", { tasks: [{ agent: "scout", isolated: true, task: "x" }] }), false);
	assert.equal(ompReadOnly("task", { tasks: [{ agent: "task", task: "edit foo" }] }), false);
	assert.equal(ompReadOnly("eval", { language: "py", code: "print(1)" }), false);
	assert.equal(ompReadOnly("elevate", { argv: ["id"], reason: "test" }), false);
});

test("/orchestrator on|off toggles handoff tool, status, and restores model", async () => {
	const h = createHarness();
	await h.emit("session_start");
	assert.equal(h.activeTools.includes(HANDOFF_TOOL), false);
	assert.equal(await h.emit("before_agent_start", { reason: "prompt", systemPrompt: ["BASE"] }), undefined);

	await h.command("on");
	assert.equal(h.activeTools.includes(HANDOFF_TOOL), true);
	assert.match(h.statuses.get("orchestrator") ?? "", /Orch/);

	await h.command("off");
	assert.equal(h.activeTools.includes(HANDOFF_TOOL), false);
	assert.equal(h.statuses.get("orchestrator"), undefined);
});

test("deferred handoff preserves NoMidTurnPhaseFlip and switches model on turn_end", async () => {
	const h = createHarness({ env: { OMP_ORCHESTRATOR_ENABLED: "1" } });
	await h.emit("session_start");
	const systemPrompt = ["BASE", "Earlier extension instructions"];
	const start = await h.emit("before_agent_start", { reason: "prompt", systemPrompt });
	assert.deepEqual(start, { systemPrompt: [...systemPrompt, STATIC_PROTOCOL] });
	assert.equal(await h.emit("before_agent_start", { reason: "prompt", systemPrompt: [...systemPrompt, STATIC_PROTOCOL] }), undefined);
	assert.equal(h.currentModel.id, "gemini-4-neon");

	const res = await h.handoff({
		action: "execute",
		summary: "Patch parser",
		steps: ["Edit parser.ts"],
		verification: [{ kind: "bash", command: "npm test" }],
		skipReview: false,
	});
	assert.equal(res.isError, undefined);
	assert.equal(res.details?.accepted, true);
	// Model switches eagerly on handoff acceptance so OMP's next prepareProviderCall
	// cannot race an unawaited turn_end handler; phase/status remain Planner until turn_end.
	assert.equal(h.currentModel.id, "gemini-helium");
	assert.doesNotMatch(h.statuses.get("orchestrator") ?? "", /Executor/);

	await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.equal(h.currentModel.id, "gemini-helium");
	assert.match(h.statuses.get("orchestrator") ?? "", /Executor/);

	// Aborted/errored turn_end rolls the eager model switch back to the uncommitted phase's role.
	const rev = await h.handoff({
		action: "review",
		summary: "Done",
		checksRun: ["npm test"],
	});
	assert.equal(rev.isError, undefined);
	assert.equal(h.currentModel.id, "gemini-4-neon");
	assert.match(h.statuses.get("orchestrator") ?? "", /Executor/);
	await h.emit("turn_end", { message: { role: "assistant", stopReason: "error" } });
	assert.equal(h.currentModel.id, "gemini-helium");
	assert.match(h.statuses.get("orchestrator") ?? "", /Executor/);
});

test("review -> execute switches model eagerly while keeping sibling mutating tool_call blocked until turn_end", async () => {
	const h = createHarness({ env: { OMP_ORCHESTRATOR_ENABLED: "1" } });
	await h.emit("session_start");
	await h.emit("before_agent_start", { reason: "prompt", systemPrompt: ["BASE"] });
	await h.handoff({
		action: "execute",
		summary: "Initial",
		steps: ["Edit foo.ts"],
		verification: [{ kind: "bash", command: "npm test" }],
		skipReview: false,
	});
	await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	await h.emit("tool_call", { toolCallId: "tc-e", toolName: "edit", input: { path: "foo.ts" } });
	await h.emit("tool_result", {
		toolCallId: "tc-e",
		toolName: "edit",
		input: { path: "foo.ts" },
		isError: false,
		content: [{ type: "text", text: "edited" }],
	});
	await h.handoff({ action: "review", summary: "Ready", checksRun: ["npm test"] });
	await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.equal(h.currentModel.id, "gemini-4-neon");
	assert.match(h.statuses.get("orchestrator") ?? "", /Planner review/);

	// Substantive inspection so repair handoff is allowed.
	await h.emit("tool_call", { toolCallId: "tc-r", toolName: "read", input: { path: "foo.ts" } });
	await h.emit("tool_result", {
		toolCallId: "tc-r",
		toolName: "read",
		input: { path: "foo.ts" },
		isError: false,
		content: [{ type: "text", text: "export const x = 1;" }],
	});

	const repair = await h.handoff({
		action: "execute",
		summary: "Repair foo.ts",
		steps: ["Fix bug"],
		verification: [{ kind: "bash", command: "npm test" }],
	});
	assert.equal(repair.isError, undefined);
	assert.equal(h.currentModel.id, "gemini-helium");
	// Phase is still review until turn_end, so sibling mutating tool_call stays blocked.
	const sibling = (await h.emit("tool_call", {
		toolCallId: "tc-sib",
		toolName: "write",
		input: { path: "foo.ts", content: "x" },
	})) as { block?: boolean } | undefined;
	assert.equal(sibling?.block, true);
	await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.match(h.statuses.get("orchestrator") ?? "", /Executor/);
});

test("evidence gate blocks deployment until checks pass and session_stop enforces review", async () => {
	const h = createHarness({ env: { OMP_ORCHESTRATOR_ENABLED: "1" } });
	await h.emit("session_start");
	await h.emit("before_agent_start", { reason: "prompt", systemPrompt: ["BASE"] });
	await h.handoff({
		action: "execute",
		summary: "Update Nix config and apply",
		steps: ["Edit home/desktop/tern.nix"],
		verification: [{ kind: "bash", command: "nix build .#checks.x86_64-linux.fast" }],
		skipReview: false,
	});
	await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });

	// Edit a file so Evidence tracks it as a changed path.
	assert.equal(
		await h.emit("tool_call", {
			toolCallId: "tc-edit-1",
			toolName: "edit",
			input: { path: "home/desktop/tern.nix" },
		}),
		undefined,
	);
	await h.emit("tool_result", {
		toolCallId: "tc-edit-1",
		toolName: "edit",
		input: { path: "home/desktop/tern.nix" },
		isError: false,
		content: [{ type: "text", text: "edited" }],
	});

	// Attempt deployment before declared check ran -> blocked by Evidence.guard.
	const blockedDeploy = (await h.emit("tool_call", {
		toolCallId: "tc-dep-1",
		toolName: "elevate",
		input: { argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch"], reason: "apply" },
	})) as { block?: boolean; reason?: string };
	assert.equal(blockedDeploy?.block, true);

	// Run declared check and pass it.
	assert.equal(
		await h.emit("tool_call", {
			toolCallId: "tc-chk-1",
			toolName: "bash",
			input: { command: "nix build .#checks.x86_64-linux.fast" },
		}),
		undefined,
	);
	await h.emit("tool_result", {
		toolCallId: "tc-chk-1",
		toolName: "bash",
		input: { command: "nix build .#checks.x86_64-linux.fast" },
		isError: false,
		content: [{ type: "text", text: "ok" }],
	});

	// Now deployment is allowed and succeeds.
	assert.equal(
		await h.emit("tool_call", {
			toolCallId: "tc-dep-2",
			toolName: "elevate",
			input: { argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch"], reason: "apply" },
		}),
		undefined,
	);
	await h.emit("tool_result", {
		toolCallId: "tc-dep-2",
		toolName: "elevate",
		input: { argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch"], reason: "apply" },
		isError: false,
		content: [{ type: "text", text: "switched" }],
	});

	// Executor stops without calling handoff(review) -> session_stop forces Planner review & switches model back!
	const stop1 = (await h.emit("session_stop")) as { continue?: boolean; additionalContext?: string };
	assert.equal(stop1?.continue, true);
	assert.match(stop1.additionalContext ?? "", /Planner review/);
	assert.equal(h.currentModel.id, "gemini-4-neon");
	assert.ok(h.sentMessages.some((m) => m.payload.customType === TRANSITION_RECEIPT_TYPE && m.payload.excludeFromContext === true));

	// In review phase, mutating eval is blocked while read is allowed.
	const blockedEval = (await h.emit("tool_call", {
		toolCallId: "tc-eval",
		toolName: "eval",
		input: { language: "py", code: "print(1)" },
	})) as { block?: boolean };
	assert.equal(blockedEval?.block, true);

	assert.equal(
		await h.emit("tool_call", {
			toolCallId: "tc-read",
			toolName: "read",
			input: { path: "home/desktop/tern.nix" },
		}),
		undefined,
	);
	await h.emit("tool_result", {
		toolCallId: "tc-read",
		toolName: "read",
		input: { path: "home/desktop/tern.nix" },
		isError: false,
		content: [{ type: "text", text: "content" }],
	});

	// Now review is substantive -> session_stop settles cleanly with no unverified card.
	const stop2 = await h.emit("session_stop");
	assert.equal(stop2, undefined);
	assert.equal(
		h.sentMessages.some((m) => m.payload.customType === VERIFICATION_ENTRY_TYPE),
		false,
	);
});

test("terminal Executor request errors stop without consuming a Planner review", async () => {
	const h = createHarness({ env: { OMP_ORCHESTRATOR_ENABLED: "1" } });
	await h.emit("session_start");
	await h.emit("before_agent_start", { reason: "prompt", systemPrompt: ["BASE"] });
	await h.handoff({ action: "execute", summary: "Repair", steps: ["Update source"], verification: ["bash: go test ./..."] });
	await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	const failed = { role: "assistant", stopReason: "error", provider: "litellm", model: "gemini-helium", errorStatus: 400, errorMessage: "raw request path\nstack trace" };
	await h.emit("turn_end", { message: failed });
	assert.equal(await h.emit("session_stop", { last_assistant_message: failed }), undefined);
	const receipt = h.sentMessages.find((m) => m.payload.customType === VERIFICATION_ENTRY_TYPE);
	assert.match(String(receipt?.payload.content), /Executor model request failed: litellm\/gemini-helium \(HTTP 400\)/);
	assert.doesNotMatch(JSON.stringify(receipt), /stack trace|raw request path/);
	assert.equal(h.sentMessages.some((m) => m.payload.customType === TRANSITION_RECEIPT_TYPE), false);
	assert.equal(h.currentModel.id, PLANNER_MODEL.id);
});

test("deployment requires a completed check in the session checkout", async () => {
	const h = createHarness({ env: { OMP_ORCHESTRATOR_ENABLED: "1" } });
	await h.emit("session_start");
	await h.emit("before_agent_start", { reason: "prompt", systemPrompt: ["BASE"] });
	await h.handoff({ action: "execute", summary: "Repair", steps: ["Update source"], verification: ["bash: go test ./..."] });
	await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	const deploy = (id: string) => h.emit("tool_call", {
		toolCallId: id, toolName: "elevate", input: { argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch"] },
	}) as Promise<{ block?: boolean } | undefined>;
	const check = async (id: string, details: unknown) => {
		const call = { toolCallId: id, toolName: "bash", input: { command: "go test ./..." } };
		await h.emit("tool_call", call);
		await h.emit("tool_result", { ...call, isError: false, content: [], details });
	};
	await check("background", { async: { state: "running", jobId: "job-1" } });
	assert.equal((await deploy("first"))?.block, true);
	await check("foreign", { cwd: "/tmp/old-checkout" });
	assert.equal((await deploy("second"))?.block, true);
	await check("foreground", {});
	assert.equal(await deploy("third"), undefined);
});

test("auto-replan triggers after 5 consecutive Executor failures", async () => {
	const h = createHarness({ env: { OMP_ORCHESTRATOR_ENABLED: "1" } });
	await h.emit("session_start");
	await h.emit("before_agent_start", { reason: "prompt", systemPrompt: ["BASE"] });
	await h.handoff({
		action: "execute",
		summary: "Fix test",
		steps: ["Run test"],
		verification: [{ kind: "bash", command: "npm test" }],
		skipReview: true,
	});
	await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	assert.equal(h.currentModel.id, "gemini-helium");

	for (let i = 1; i <= 5; i++) {
		await h.emit("tool_call", { toolCallId: `f-${i}`, toolName: "bash", input: { command: "npm test" } });
		await h.emit("tool_result", {
			toolCallId: `f-${i}`,
			toolName: "bash",
			input: { command: "npm test" },
			isError: true,
			content: [{ type: "text", text: "FAIL" }],
		});
		await h.emit("turn_end", { message: { role: "assistant", stopReason: "toolUse" } });
	}

	assert.equal(h.currentModel.id, "gemini-4-neon");
	const autoReplan = h.sentMessages.find(
		(m) => m.payload.customType === TRANSITION_RECEIPT_TYPE && m.options?.triggerTurn === true,
	);
	assert.ok(autoReplan, "expected auto-replan continuation message");
});

test("read-only subagents block mutating tools and never activate handoff tool", async () => {
	const h = createHarness({ subagent: { name: "scout" }, env: { OMP_ORCHESTRATOR_ENABLED: "1" } });
	await h.emit("session_start");
	assert.equal(h.activeTools.includes(HANDOFF_TOOL), false);
	const blocked = (await h.emit("tool_call", {
		toolCallId: "s-1",
		toolName: "write",
		input: { path: "foo.txt", content: "hi" },
	})) as { block?: boolean };
	assert.equal(blocked?.block, true);
	const allowed = await h.emit("tool_call", {
		toolCallId: "s-2",
		toolName: "glob",
		input: { path: "*.ts" },
	});
	assert.equal(allowed, undefined);
});

test("cache_warming_decision stops warming when idle after non-planner model", async () => {
	const h = createHarness({ env: { OMP_ORCHESTRATOR_ENABLED: "1" } });
	await h.emit("session_start");
	h.branch.push({
		type: "message",
		message: { role: "assistant", provider: "cursor", model: "gemini-helium", stopReason: "stop" },
	});
	const decision = (await h.emit("cache_warming_decision")) as { action?: string };
	assert.equal(decision?.action, "stop");
});
