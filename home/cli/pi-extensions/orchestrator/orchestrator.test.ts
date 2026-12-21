import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { HandoffToolDetails } from "./ui.ts";

const modules = process.env.PI_EXTENSION_NODE_MODULES;
if (!modules) throw new Error("Set PI_EXTENSION_NODE_MODULES to Pi's pinned node_modules directory.");

const hook = registerHooks({
	resolve(name, context, next) {
		if (name.startsWith("@earendil-works/") || name === "typebox") {
			if (name.includes("/dist/")) return next(pathToFileURL(join(modules, name)).href, context);
			return next(name, { ...context, parentURL: pathToFileURL(join(modules, "..", "package.json")).href });
		}
		return next(name, context);
	},
});
const { fauxAssistantMessage: reply, fauxToolCall, fauxProvider } = await import(
	"@earendil-works/pi-ai/dist/providers/faux.js"
);
const { getCurrentSystemPrompt, getCurrentTools } = await import("@earendil-works/pi-ai");
const {
	createAgentSession,
	createEventBus,
	createExtensionRuntime,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} = await import("@earendil-works/pi-coding-agent");
const { loadExtensionFromFactory } = await import(
	"@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"
);
const { registerOrchestrator } = await import("./index.ts");
const { HANDOFF_TOOL, isReadOnlyBash, readOnly, SAFE_SHELL_COMMANDS, STATIC_PROTOCOL } = await import("./protocol.ts");
const {
	createHandoffRenderers,
	formatCollapsedReceipt,
	formatFallbackReceipt,
	TRANSITION_RECEIPT_TYPE,
} = await import("./ui.ts");
hook.deregister();

const planner = "gemini-4-neon";
const executor = "gemini-helium";
const handoffExecute = (
	summary = "Update note.txt",
	steps = ["update note.txt"],
	verification = ["read it back"],
) => tool(HANDOFF_TOOL, { action: "execute", summary, steps, verification });
const handoffReplan = (reason = "The target is missing") => tool(HANDOFF_TOOL, { action: "replan", reason });
const handoffReview = (summary = "Updated note.txt", checksRun = ["read note.txt"]) =>
	tool(HANDOFF_TOOL, { action: "review", summary, checksRun });
const legacyPlanJson = JSON.stringify({
	orchestrator: "execute",
	steps: ["update note.txt"],
	verification: ["read it back"],
});
const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
	reply(fauxToolCall(name, args), { stopReason: "toolUse" });
const writeNote = (content: string) => tool("write", { path: "note.txt", content });

type Step = AssistantMessage | (() => Promise<AssistantMessage>);

/** Real AgentSession/agent loop, extension runner, tool execution, and projection; only inference is scripted. */
async function fixture(t: TestContext, env: Record<string, string | undefined> = {}, prior?: ExtensionFactory) {
	const cwd = await mkdtemp(join(tmpdir(), "pi-orchestrator-"));
	const sm = SessionManager.inMemory(cwd);
	const runtime = createExtensionRuntime();
	const ext = await loadExtensionFromFactory(
		(pi) => {
			prior?.(pi);
			registerOrchestrator(pi, env);
		},
		cwd,
		createEventBus(),
		runtime,
	);
	const models = await ModelRuntime.create({
		authPath: join(cwd, "auth"),
		modelsPath: null,
		modelsStorePath: join(cwd, "store"),
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "litellm",
		models: [planner, executor, "alternate"].map((id) => ({ id, reasoning: true })),
	});
	models.registerNativeProvider(faux.provider);
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		modelRuntime: models,
		model: faux.getModel(),
		sessionManager: sm,
		settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
		resourceLoader: {
			getExtensions: () => ({ extensions: [ext], errors: [], runtime }),
			getSkills: () => ({ skills: [], diagnostics: [] }),
			getPrompts: () => ({ prompts: [], diagnostics: [] }),
			getThemes: () => ({ themes: [], diagnostics: [] }),
			getAgentsFiles: () => ({ agentsFiles: [] }),
			getSystemPrompt: () => "Test session",
			getSystemPromptSource: () => undefined,
			getAppendSystemPrompt: () => [],
			getAppendSystemPromptSources: () => [],
			reload: async () => {},
			extendResources() {},
		},
	});
	const statuses: (string | undefined)[] = [];
	const notices: string[] = [];
	const errors: string[] = [];
	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			setStatus(key, value) {
				if (key === "orchestrator") statuses.push(value);
			},
			notify(msg) {
				notices.push(msg);
			},
		} as ExtensionUIContext,
		onError(e) {
			errors.push(e.error);
		},
	});
	const virtual = models.getModel("pi", "orchestrator")!;
	await models.refresh({ allowNetwork: false });
	await session.setModel(virtual);
	session.setThinkingLevel("high");

	const requests: { model: string; ctx: TranscriptContext; tools: string[]; status?: string }[] = [];
	const script = (...steps: Step[]) =>
		faux.setResponses(
			steps.map((step) => async (ctx, _opts, _state, model) => {
				requests.push({
					model: model.id,
					ctx,
					tools: getCurrentTools(ctx.messages).map((td) => td.name),
					status: statuses.at(-1),
				});
				return typeof step === "function" ? step() : step;
			}),
		);
	const prompt = async (text: string, ...steps: Step[]) => {
		script(...steps);
		const before = faux.state.callCount;
		await session.prompt(text);
		const last = session.messages.findLast((m) => m.role === "assistant");
		assert.equal(
			last?.role === "assistant" && last.stopReason,
			"stop",
			last?.role === "assistant" ? last.errorMessage : "missing reply",
		);
		assert.equal(faux.state.callCount - before, steps.length, "unexpected number of inference requests");
		assert.deepEqual(errors, []);
	};

	t.after(async () => {
		session.dispose();
		await rm(cwd, { recursive: true, force: true });
	});
	return { session, sm, cwd, models, virtual, requests, statuses, notices, prompt };
}

test("questions settle on Planner; deselected physical models get zero orchestration prompt, HUD noise, or handoff tool", async (t) => {
	const f = await fixture(t);
	assert.equal(f.virtual.name, "Orchestrator");

	await f.prompt("Explain this.", reply("Explanation."));
	assert.equal(f.requests[0]!.model, planner);
	assert.ok(f.requests[0]!.tools.includes(HANDOFF_TOOL));
	assert.deepEqual(f.statuses, ["Planner (neon)", undefined]);

	await f.session.setModel(f.models.getModel("litellm", executor)!);
	await f.prompt("Edit directly", writeNote("direct"), reply("Done"));
	assert.equal(await readFile(join(f.cwd, "note.txt"), "utf8"), "direct");
	assert.equal(f.requests.at(-1)?.model, executor);
	assert.equal(f.requests.at(-1)?.tools.includes(HANDOFF_TOOL), false);
	assert.doesNotMatch(getCurrentSystemPrompt(f.requests.at(-1)!.ctx.messages), /intra-turn Planner \+ Executor/);
	assert.deepEqual(f.statuses, ["Planner (neon)", undefined]);
});

test("legacy JSON-in-prose no longer triggers handoffs", async (t) => {
	const f = await fixture(t);
	await f.prompt("Make a plan", reply(`\`\`\`json\n${legacyPlanJson}\n\`\`\``));
	assert.equal(f.requests.length, 1);
	assert.equal(f.requests[0]!.model, planner);
});

test("prefix-invariant tool schemas across phases; Planner soft-delegates, review blocks writes & bounds repairs", async (t) => {
	const f = await fixture(t, {}, (pi) => {
		pi.on("turn_end", (e) => ({ entries: [...e.entries, { type: "custom", customType: "other.turn", data: 1 }] }));
		pi.on("agent_before_settle", (e) => ({
			entries: [...e.entries, { type: "custom", customType: "other.settle", data: 1 }],
		}));
	});
	await writeFile(join(f.cwd, "note.txt"), "original");

	await f.prompt(
		"Update the note",
		writeNote("direct"),
		async () => {
			assert.equal(await readFile(join(f.cwd, "note.txt"), "utf8"), "direct");
			return handoffExecute();
		},
		writeNote("first"),
		tool("read", { path: "note.txt" }),
		handoffReview("Checked first version"),
		writeNote("forbidden-in-review"),
		async () => {
			assert.equal(await readFile(join(f.cwd, "note.txt"), "utf8"), "first");
			return handoffExecute("Repair note.txt", ["write repaired"], ["read note.txt"]); // Review pass 1 requests one targeted repair
		},
		writeNote("repaired"),
		handoffReview("Repaired"),
		tool("read", { path: "note.txt" }), // Review pass 2 can inspect read-only...
		handoffExecute("Too many repairs"), // ...but cannot reopen a 3rd execution pass!
		reply("Verified repaired note.txt"),
	);

	assert.deepEqual(
		f.requests.map((r) => r.model),
		[planner, planner, executor, executor, executor, planner, planner, executor, executor, planner, planner, planner],
	);
	assert.equal(f.requests[5]!.status, "Planner review (neon)");

	// Provider-visible tool declarations remain 100% invariant across every phase (prefix-cache safe!)
	const baselineTools = f.requests[0]!.tools;
	assert.ok(baselineTools.includes("write"));
	assert.ok(baselineTools.includes(HANDOFF_TOOL));
	for (const req of f.requests) {
		assert.deepEqual(req.tools, baselineTools);
	}

	assert.equal(await readFile(join(f.cwd, "note.txt"), "utf8"), "repaired");
	assert.equal(f.statuses.at(-1), undefined);

	const preserved = (name: string) =>
		f.sm.getBranch().filter((e) => e.type === "custom" && e.customType === name).length;
	assert.equal(preserved("other.turn"), 12);
	assert.equal(preserved("other.settle"), 1);
});

test("sibling tool calls with orchestrator_handoff succeed and defer phase flip to turn_end; duplicate handoff and phase guards reject", async (t) => {
	const f = await fixture(t);
	await f.prompt(
		"Test guards",
		// Sibling read-only tool call + execute handoff in the same turn is allowed and transitions at turn_end
		reply(
			[
				fauxToolCall("read", { path: "missing.txt" }),
				fauxToolCall(HANDOFF_TOOL, {
					action: "execute",
					summary: "Mixed turn",
					steps: ["step"],
					verification: ["check"],
				}),
			],
			{ stopReason: "toolUse" },
		),
		// Executor cannot call execute, and duplicate handoffs in one turn reject the second
		handoffExecute("Nested execute"),
		// Sibling bash + review handoff in one turn is allowed and transitions at turn_end
		reply(
			[
				fauxToolCall("read", { path: "missing.txt" }),
				fauxToolCall(HANDOFF_TOOL, {
					action: "review",
					summary: "Done",
					checksRun: ["checked"],
				}),
			],
			{ stopReason: "toolUse" },
		),
		// Planner review cannot call replan
		handoffReplan("Not in executor"),
		reply("Finished"),
	);

	assert.deepEqual(
		f.requests.map((r) => r.status),
		[
			"Planner (neon)",
			"Executor (helium)",
			"Executor (helium)",
			"Planner review (neon)",
			"Planner review (neon)",
		],
	);
	const toolResults = f.session.messages.filter(
		(m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === HANDOFF_TOOL,
	);
	assert.equal(toolResults.length, 4);
	assert.equal(toolResults[0]!.isError, false);
	assert.equal(toolResults[1]!.isError, true);
	assert.equal(toolResults[2]!.isError, false);
	assert.equal(toolResults[3]!.isError, true);
});

test("failure accounting: ignores exit-1 rg search misses, resets on passing mutation, escalates on 3 real failures, and emits fallback receipts", async (t) => {
	const f = await fixture(t);
	await f.prompt(
		"Check the build",
		handoffExecute(),
		tool("bash", { command: "echo 'error: failed'" }), // exit 0 -> not a failure
		tool("bash", { command: "rg definitely_missing_token ." }), // exit 1 search -> benign, ignored!
		tool("bash", { command: "exit 2" }), // failure 1
		writeNote("reset-streak"), // passing mutation -> resets failure streak to 0!
		tool("bash", { command: "exit 3" }), // failure 1
		tool("bash", { command: "exit 4" }), // failure 2
		tool("bash", { command: "exit 5" }), // failure 3 -> auto-escalates to Planner with receipt!
		reply("Blocked on build"), // Planner stops without handing off; fallback review triggers!
		reply("Reviewed earlier note.txt write despite build failure"),
	);

	assert.deepEqual(
		f.requests.map((r) => r.model),
		[planner, executor, executor, executor, executor, executor, executor, executor, planner, planner],
	);
	assert.equal(f.requests[8]!.status, "Planner (neon)");
	assert.equal(f.requests[9]!.status, "Planner review (neon)");

	const receipts = f.sm
		.getBranch()
		.filter((e) => e.type === "custom_message" && e.customType === TRANSITION_RECEIPT_TYPE);
	assert.equal(receipts.length, 2);
	assert.equal(receipts[0]!.type === "custom_message" && receipts[0]!.display, true);
	assert.equal((receipts[0]!.type === "custom_message" ? (receipts[0]!.details as { kind?: string })?.kind : undefined), "auto-replan");
	assert.equal((receipts[1]!.type === "custom_message" ? (receipts[1]!.details as { kind?: string })?.kind : undefined), "fallback-review");
});

test("explicit replan and mid-run user steering immediately return to Planner while preserving needsReview", async (t) => {
	const f = await fixture(t);
	await f.prompt(
		"Update",
		handoffExecute(),
		handoffReplan("The target is missing"),
		handoffExecute(),
		writeNote("changed"),
		async () => {
			await f.session.steer("Stop making further edits");
			return reply("Checked");
		},
		reply("Acknowledged user steer; no further edits"),
		reply("Reviewed the earlier note.txt edit"),
	);
	assert.deepEqual(
		f.requests.map((r) => r.status),
		[
			"Planner (neon)",
			"Executor (helium)",
			"Planner (neon)",
			"Executor (helium)",
			"Executor (helium)",
			"Planner (neon)",
			"Planner review (neon)",
		],
	);
});

test("/plan is branch-authoritative: blocks execution handoff while enabled and unlocks when disabled", async (t) => {
	const f = await fixture(t);
	f.sm.appendCustomEntry("plan-mode:v1", { enabled: true });
	await f.prompt("Make a plan", handoffExecute(), reply("Here is the plan."));
	assert.equal(f.requests.length, 2);
	assert.equal(f.requests[0]!.model, planner);
	assert.equal(f.requests[1]!.model, planner);

	f.sm.appendCustomEntry("plan-mode:v1", { enabled: false });
	await f.prompt("Now execute", handoffExecute(), reply("Executed read-only check"));
	assert.equal(f.requests.at(-1)?.model, executor);
});

test("env defaults, branch overrides, /orchestrator reset, rejected specs, direct, and side-effect-free retry routing", async (t) => {
	const f = await fixture(t, {
		PI_ORCHESTRATOR_PLANNER: "litellm/alternate:high",
		PI_ORCHESTRATOR_EXECUTOR: "litellm/gemini-helium:low",
	});
	const cmd = (s: string) => f.session.prompt(`/orchestrator ${s}`);
	const route = (reason: "user" | "retry" | "direct", failed?: AssistantMessage) =>
		f.models.resolveModel(f.virtual, [], { thinkingLevel: "medium", reason, failed });

	assert.equal((await route("direct")).thinkingLevel, "low");
	assert.deepEqual(f.statuses, []); // `direct` never touches HUD

	const failedMsg = {
		...reply(""),
		provider: "litellm",
		model: executor,
		stopReason: "error" as const,
		thinkingLevel: "low" as const,
	};
	const retried = await route("retry", failedMsg);
	assert.equal(retried.model.id, executor);
	assert.equal(retried.thinkingLevel, "low");
	assert.deepEqual(f.statuses, []); // `retry` never initializes run or touches HUD

	await cmd("executor litellm/alternate:medium");
	assert.equal((await route("direct")).model.id, "alternate");
	assert.equal((await route("direct")).thinkingLevel, "medium");

	await cmd("status");
	assert.match(f.notices.at(-1)!, /alternate:high/);

	const parent = f.sm.getLeafId()!;
	await cmd("planner litellm/gemini-4-neon:low");
	const overrideLeaf = f.sm.getLeafId()!;
	for (const invalid of ["pi/orchestrator", "litellm/missing", "litellm/alternate:typo"]) {
		await cmd(`planner ${invalid}`);
		assert.equal(f.sm.getLeafId(), overrideLeaf);
	}
	assert.equal((await route("user")).model.id, planner);
	assert.equal((await route("user")).thinkingLevel, "low");

	f.sm.branch(parent);
	assert.equal((await route("user")).model.id, "alternate");

	f.sm.branch(overrideLeaf);
	await cmd("reset");
	assert.equal((await route("user")).model.id, "alternate");
});

test("headless child subagents resolve by PI_SUBAGENT_PROFILE without planner gates, handoffs, or HUD updates", async (t) => {
	const scoutChild = await fixture(t, { PI_SUBAGENT_DEPTH: "1", PI_SUBAGENT_PROFILE: "scout" });
	await scoutChild.prompt("Implement", writeNote("child"), reply("Done"));
	assert.deepEqual(scoutChild.requests.map((r) => r.model), [executor, executor]);
	assert.equal(scoutChild.requests[0]!.tools.includes(HANDOFF_TOOL), false);
	assert.deepEqual(scoutChild.statuses, []);

	const reviewerChild = await fixture(t, { PI_SUBAGENT_DEPTH: "1", PI_SUBAGENT_PROFILE: "reviewer" });
	await reviewerChild.prompt("Review", reply("Looks good"));
	assert.deepEqual(reviewerChild.requests.map((r) => r.model), [planner]);
	assert.deepEqual(reviewerChild.statuses, []);
});

test("readOnly policy: quote-aware bash (rejecting uniq/version/eval holes), default-apply LSP, subagent, codemode, and MCP annotations", async (t) => {
	// Quote-aware read-only shell commands
	assert.equal(isReadOnlyBash("git status --short && git -C /tmp log -n 3 --format='%h -> %s'"), true);
	assert.equal(isReadOnlyBash('rg "foo => bar" src/ 2>&1'), true);
	assert.equal(isReadOnlyBash("grep '$(rm -rf /)' README.md >/dev/null 2>&1"), true);
	assert.equal(isReadOnlyBash("nix build --builders '' --no-link .#checks.x86_64-linux.fast"), true);
	assert.equal(isReadOnlyBash("systemctl --user show-environment"), true);
	assert.equal(isReadOnlyBash("systemctl status"), true);
	assert.equal(isReadOnlyBash("systemctl --no-pager -p MainPID show searx"), true);
	assert.equal(isReadOnlyBash("journalctl -u searx -n 20 --no-pager"), true);

	// Rejects positional output-file traps, arbitrary --version execution, redirects, and substitutions
	assert.equal(isReadOnlyBash("uniq input.txt output.txt"), false);
	assert.equal(isReadOnlyBash("./untrusted.sh --version"), false);
	assert.equal(isReadOnlyBash("sort -o out.txt in.txt"), false);
	assert.equal(isReadOnlyBash("sed -i 's/a/b/' file.ts"), false);
	assert.equal(isReadOnlyBash('echo "$(touch /tmp/pwn)"'), false);
	assert.equal(isReadOnlyBash("echo hi > /tmp/pwn"), false);
	assert.equal(isReadOnlyBash("nix build .#hello"), false);
	assert.equal(isReadOnlyBash("systemctl restart searx"), false);
	assert.equal(isReadOnlyBash("systemctl --user daemon-reload"), false);
	assert.equal(isReadOnlyBash("journalctl --vacuum-time=1d"), false);
	assert.equal(isReadOnlyBash("journalctl --rotate"), false);

	// LSP, ast_edit, subagent, and MCP annotations
	assert.equal(readOnly("ast_edit", { apply: false }), true);
	assert.equal(readOnly("ast_edit", { apply: true }), false);
	assert.equal(readOnly("lsp", { action: "rename" }), false);
	assert.equal(readOnly("lsp", { action: "rename", apply: false }), true);
	assert.equal(readOnly("lsp", { action: "rename_file" }), false);
	assert.equal(readOnly("lsp", { action: "code_actions" }), true);
	assert.equal(readOnly("lsp", { action: "code_actions", apply: true }), false);
	assert.equal(readOnly("lsp", { action: "request" }), false);

	assert.equal(readOnly("subagent", { action: "status" }), true);
	assert.equal(readOnly("subagent", { agent: "scout", task: "recon" }), true);
	assert.equal(readOnly("subagent", { agent: "worker", task: "edit" }), false);
	assert.equal(readOnly("subagent", { agent: "scout", task: "x", mcp: true }), false);
	assert.equal(readOnly("subagent", { agent: "scout", task: "x", agentScope: "project" }), false);
	assert.equal(readOnly("subagent", { agent: "scout", task: "x", tools: ["read", "write"] }), false);

	assert.equal(readOnly("mcp__ro", {}, { readOnlyHint: true, destructiveHint: false }), true);
	assert.equal(readOnly("mcp__rw", {}, { readOnlyHint: false }), false);
	assert.equal(readOnly("mcp__unknown", {}), false);
	assert.equal(readOnly("tyler_vault_status", { kind: "status" }), true);
	assert.equal(readOnly("tyler_vault_action", { action: "unlock" }), false);

	// Nested codemode tool_call enforcement through live ExtensionRunner (when /plan is active)
	const f = await fixture(t);
	f.sm.appendCustomEntry("plan-mode:v1", { enabled: true });
	await f.models.resolveModel(f.virtual, [], { reason: "user", thinkingLevel: "low" });
	const checkNested = async (toolName: string, input: Record<string, unknown>) =>
		(
			await f.session.extensionRunner.emitToolCall({
				type: "tool_call",
				toolName,
				toolCallId: "outer/1",
				parentToolCallId: "outer",
				input,
			})
		)?.block ?? false;

	assert.equal(await checkNested("codemode", { code: "return 1;" }), false);
	assert.equal(await checkNested("write", { path: "x", content: "y" }), true);
	assert.equal(await checkNested("bash", { command: "ls -la" }), false);
	assert.equal(await checkNested("bash", { command: "rm -f x" }), true);
	assert.equal(await checkNested("bash", { command: "systemctl --user show-environment" }), false);
	assert.equal(await checkNested("bash", { command: "systemctl status" }), false);
	assert.equal(await checkNested("bash", { command: "systemctl restart searx" }), true);
	assert.equal(await checkNested("bash", { command: "journalctl -u searx -n 20 --no-pager" }), false);
	assert.equal(await checkNested("bash", { command: "journalctl --vacuum-time=1d" }), true);
});

test("ui receipts: collapsed 1-line rendering, click-to-toggle inline toolFrame, Ctrl+O expansion, and fallback receipts", () => {
	const theme = {
		fg: (_tone: string, text: string) => text,
		bold: (text: string) => text,
		style: (text: string) => text,
	} as unknown as Parameters<typeof formatCollapsedReceipt>[3];

	assert.equal(
		formatCollapsedReceipt(undefined, { action: "execute" }, { isPartial: true, isError: false }, theme),
		"↳ Executor …",
	);
	assert.equal(
		formatCollapsedReceipt(
			{
				action: "execute",
				accepted: true,
				summary: "Add SearXNG and Exa MCP",
				steps: ["Create searx.nix", "Add exa.ts"],
				verification: ["Run tests"],
			},
			{},
			{ isPartial: false, isError: false },
			theme,
		),
		"↳ Executor · Add SearXNG and Exa MCP (2 steps · 1 check)",
	);
	assert.equal(
		formatCollapsedReceipt(
			{ action: "replan", accepted: true, reason: "Missing API key" },
			{},
			{ isPartial: false, isError: false },
			theme,
		),
		"↳ Replan · Missing API key",
	);
	assert.equal(
		formatCollapsedReceipt(
			{ action: "review", accepted: true, summary: "Verified changes", checksRun: ["tsc", "node --test"] },
			{},
			{ isPartial: false, isError: false },
			theme,
		),
		"↳ Review · Verified changes (2 checks)",
	);
	assert.equal(
		formatCollapsedReceipt(
			{ action: "execute", accepted: false, error: "Budget exhausted" },
			{},
			{ isPartial: false, isError: true },
			theme,
		),
		"✗ Handoff rejected · Budget exhausted",
	);
	assert.equal(
		formatFallbackReceipt({ kind: "auto-replan", failures: 3 }, theme),
		"↳ Auto-replan (3 failed tool calls)",
	);
	assert.equal(
		formatFallbackReceipt({ kind: "fallback-review", finalReview: false }, theme),
		"↳ Review",
	);

	// Real ToolExecutionComponent order: renderCall (partial) -> renderCall (settled) + renderResult (collapsed/expanded)
	const bus = createEventBus();
	const renderers = createHandoffRenderers(bus);
	const state: Record<string, unknown> = {};
	const details: HandoffToolDetails = {
		action: "execute",
		accepted: true,
		summary: "Add SearXNG",
		steps: ["Create searx.nix"],
		verification: ["nix eval"],
	};
	const baseCtx = {
		state,
		args: {},
		outputPad: 1,
		expanded: false,
		isPartial: false,
		isError: false,
		invalidate: () => {},
	};

	const streaming = renderers.renderCall(
		{ action: "execute" },
		theme,
		{ ...baseCtx, isPartial: true } as unknown as Parameters<typeof renderers.renderCall>[2],
	);
	assert.deepEqual(streaming.render(90), [" ↳ Executor …"]);

	const settledCall = renderers.renderCall(
		{},
		theme,
		baseCtx as unknown as Parameters<typeof renderers.renderCall>[2],
	);
	assert.deepEqual(settledCall.render(90), []);

	const collapsed = renderers.renderResult(
		{ content: [{ type: "text", text: "ok" }], details },
		{ expanded: false, isPartial: false },
		theme,
		baseCtx as unknown as Parameters<typeof renderers.renderResult>[3],
	);
	assert.deepEqual(collapsed.render(90), [" ↳ Executor · Add SearXNG (1 step · 1 check)"]);

	const rejected = renderers.renderResult(
		{
			content: [{ type: "text", text: "Budget exhausted" }],
			details: { action: "execute", accepted: false, error: "Budget exhausted" },
		},
		{ expanded: false, isPartial: false },
		theme,
		{ ...baseCtx, isError: true } as unknown as Parameters<typeof renderers.renderResult>[3],
	);
	assert.deepEqual(rejected.render(90), [" ✗ Handoff rejected · Budget exhausted"]);

	const expanded = renderers.renderResult(
		{ content: [{ type: "text", text: "ok" }], details },
		{ expanded: true, isPartial: false },
		theme,
		{ ...baseCtx, expanded: true } as unknown as Parameters<typeof renderers.renderResult>[3],
	);
	const lines = expanded.render(80);
	assert.ok(lines.length > 3);
	assert.ok(lines.some((l) => l.includes("Add SearXNG")));
	assert.ok(lines.some((l) => l.includes("Create searx.nix")));
	assert.ok(lines.some((l) => l.includes("nix eval")));
});

test("guardrail: SAFE_SHELL_COMMANDS excludes positional file-writers, flag-gated mutators, and interpreters", () => {
	// Commands that write via positional args, flag modes (`-o`, `-i`, `-exec`), or code evaluation
	// must NEVER sit in SAFE_SHELL_COMMANDS (where all args are accepted blindly).
	const forbiddenBlanketAllow = [
		"uniq",
		"cp",
		"mv",
		"rm",
		"dd",
		"tee",
		"install",
		"ln",
		"split",
		"csplit",
		"touch",
		"mkdir",
		"mktemp",
		"truncate",
		"patch",
		"sed",
		"gsed",
		"awk",
		"gawk",
		"mawk",
		"perl",
		"ruby",
		"python",
		"python3",
		"node",
		"nodejs",
		"deno",
		"bun",
		"sh",
		"bash",
		"zsh",
		"fish",
		"dash",
		"env",
		"xargs",
		"find",
		"sort",
		"git",
		"nix",
		"curl",
		"wget",
		"tar",
		"zip",
		"unzip",
		"rsync",
		"scp",
	];
	for (const cmd of forbiddenBlanketAllow) {
		assert.equal(
			SAFE_SHELL_COMMANDS.has(cmd),
			false,
			`"${cmd}" must not be in SAFE_SHELL_COMMANDS without dedicated flag/positional validation`,
		);
	}
});

test("skipReview: true settles directly after Executor mutations without fallback review, while allowing explicit review/replan", async (t) => {
	const f = await fixture(t);

	// 1. Direct settlement with skipReview: true
	await f.prompt(
		"Tiny 1-line tweak",
		tool(HANDOFF_TOOL, {
			action: "execute",
			summary: "Bump port to 18888",
			steps: ["Edit port in searx.nix"],
			verification: ["read searx.nix"],
			skipReview: true,
		}),
		writeNote("trivial"),
		reply("Updated note.txt to trivial."),
	);
	assert.deepEqual(
		f.requests.map((r) => r.model),
		[planner, executor, executor],
	);
	assert.equal(await readFile(join(f.cwd, "note.txt"), "utf8"), "trivial");
	const receipts = f.sm
		.getBranch()
		.filter((e) => e.type === "custom_message" && e.customType === TRANSITION_RECEIPT_TYPE);
	assert.equal(receipts.length, 0);

	// 2. Explicit review still works as an escape hatch if Executor discovers a bigger issue
	await f.prompt(
		"Another tiny tweak",
		tool(HANDOFF_TOOL, {
			action: "execute",
			summary: "Small edit",
			steps: ["Edit note.txt"],
			verification: ["read note.txt"],
			skipReview: true,
		}),
		writeNote("bigger-than-expected"),
		handoffReview("Actually touched more than expected", ["read note.txt"]),
		reply("Reviewed and confirmed."),
	);
	assert.deepEqual(
		f.requests.slice(-4).map((r) => r.model),
		[planner, executor, executor, planner],
	);
	assert.equal(f.requests.at(-1)?.status, "Planner review (neon)");
});

test("mid-run model_select to Orchestrator defers activation until next prompt without breaking in-flight writes", async (t) => {
	const f = await fixture(t);
	// Switch to physical planner first while idle
	await f.session.setModel(f.models.getModel("litellm", planner)!);

	// Start a prompt on physical model, then switch to Orchestrator mid-run
	await f.prompt(
		"Edit directly then switch",
		async () => {
			await f.session.setModel(f.virtual);
			return writeNote("mid-run-ok");
		},
		reply("Finished mid-run edit without read-only block."),
	);
	assert.equal(await readFile(join(f.cwd, "note.txt"), "utf8"), "mid-run-ok");
	assert.ok(f.notices.includes("Orchestrator will activate on the next prompt."));
	assert.equal(f.requests.at(-1)?.tools.includes(HANDOFF_TOOL), false);

	// Next prompt activates Orchestrator cleanly with STATIC_PROTOCOL and HANDOFF_TOOL
	await f.prompt("Now plan under Orchestrator", reply("Planned."));
	assert.ok(f.requests.at(-1)?.tools.includes(HANDOFF_TOOL));
	assert.match(getCurrentSystemPrompt(f.requests.at(-1)!.ctx.messages), /intra-turn Planner \+ Executor/);
	assert.equal(f.requests.at(-1)?.status, "Planner (neon)");
});

test("ui skipReview receipt formatting and protocol git-status review hygiene", () => {
	const theme = {
		fg: (_tone: string, text: string) => text,
		bold: (text: string) => text,
		style: (text: string) => text,
	} as unknown as Parameters<typeof formatCollapsedReceipt>[3];

	assert.equal(
		formatCollapsedReceipt(
			{
				action: "execute",
				accepted: true,
				summary: "Move port to 18888",
				steps: ["Edit searx.nix"],
				verification: ["curl searx"],
				skipReview: true,
			},
			{},
			{ isPartial: false, isError: false },
			theme,
		),
		"↳ Executor · Move port to 18888 (1 step · 1 check · no review)",
	);
	assert.match(STATIC_PROTOCOL, /git status --short/);
	assert.match(STATIC_PROTOCOL, /Default to `skipReview: true`.*deterministic passing verification checks/);
});

test("orchestrator_handoff accepts 300-char summary (<=600) and rejects >600", async (t) => {
	const f = await fixture(t);
	const longSummary = "a".repeat(601);
	const okSummary = "b".repeat(300);

	await f.prompt(
		"Handoff summary length limits",
		handoffExecute(longSummary),
		handoffExecute(okSummary),
		reply("Done"),
	);

	const toolResults = f.session.messages.filter(
		(m): m is Extract<typeof m, { role: "toolResult" }> => m.role === "toolResult" && m.toolName === HANDOFF_TOOL,
	);
	assert.equal(toolResults.length, 2);
	assert.equal(toolResults[0]!.isError, true);
	assert.equal(toolResults[1]!.isError, false);
	assert.deepEqual(
		f.requests.map((r) => r.model),
		[planner, planner, executor],
	);
});

test("hardened readOnly policy blocks $'...', relative paths, rg --pre, git -c, worktree: true, and allows pi-rs read-only", () => {
	assert.equal(isReadOnlyBash("true $'\\'' ; rm -rf / # '"), false);
	assert.equal(isReadOnlyBash("./test -f foo"), false);
	assert.equal(isReadOnlyBash("rg --pre=sh pat file"), false);
	assert.equal(isReadOnlyBash("git -c core.fsmonitor=evil status"), false);
	assert.equal(isReadOnlyBash("pi-rs git status --short"), true);
	assert.equal(isReadOnlyBash("pi-rs read foo.log"), true);
	assert.equal(isReadOnlyBash("nix --option builders '' build --no-link .#fast"), true);
	assert.equal(isReadOnlyBash("nix eval --write-to /tmp/out .#foo"), false);
	assert.equal(isReadOnlyBash("env | grep FOO"), true);
	assert.equal(isReadOnlyBash("env rm -rf /"), false);
	assert.equal(readOnly("subagent", { agent: "scout", task: "x", worktree: true }), false);
	assert.equal(readOnly("subagent", { agent: "scout", task: "x", confirmProjectAgents: false }), false);
});

test("ui extracts fallback error text when details.error is missing", () => {
	const theme = {
		fg: (_tone: string, text: string) => text,
		bold: (text: string) => text,
	} as never;
	const line = formatCollapsedReceipt(
		undefined,
		{ action: "execute" },
		{ isPartial: false, isError: true, fallbackError: "summary must be <= 600 chars" },
		theme,
	);
	assert.ok(line.includes("Handoff rejected"));
	assert.ok(line.includes("summary must be <= 600 chars"));
});

test("session_shutdown unregisters the orchestrator virtual model", async (t) => {
	const f = await fixture(t);
	assert.ok(f.models.getModel("pi", "orchestrator"));

	await f.session.reload();
	// In the test harness, reload() emits session_shutdown without re-registering extensions.
	// In real Pi, session_shutdown runs before oldRunner.invalidate() so stale virtual models
	// (especially across provider/id renames) are removed before the new runner loads.
	assert.equal(f.models.getModel("pi", "orchestrator"), undefined);
});
