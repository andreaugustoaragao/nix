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
const { AUDIT, Evidence, shadow, validCheck } = await import("./evidence.ts");
const { HANDOFF_TOOL, isReadOnlyBash, readOnly, SAFE_SHELL_COMMANDS, STATIC_PROTOCOL } = await import("./protocol.ts");
const {
	buildVerificationLines,
	createHandoffRenderers,
	formatCollapsedReceipt,
	formatCollapsedVerification,
	formatFallbackReceipt,
	registerVerificationEntryRenderer,
	TRANSITION_RECEIPT_TYPE,
	VERIFICATION_ENTRY_TYPE,
} = await import("./ui.ts");
hook.deregister();

const planner = "gemini-4-neon";
const executor = "gemini-helium";
const handoffExecute = (
	summary = "Update note.txt",
	steps = ["update note.txt"],
	verification = ["read note.txt"],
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
	const audits = () => sm.getBranch().flatMap(e => e.type === "custom" && e.customType === AUDIT ? [e.data as Record<string, unknown>] : []);
	return { session, sm, cwd, models, virtual, requests, statuses, notices, prompt, audits };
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
		tool("read", { path: "note.txt" }),
		async () => {
			assert.equal(await readFile(join(f.cwd, "note.txt"), "utf8"), "first");
			return handoffExecute("Repair note.txt", ["write repaired"], ["read note.txt"]); // Review pass 1 requests one targeted repair
		},
		writeNote("repaired"),
		tool("read", { path: "note.txt" }),
		handoffReview("Repaired"),
		tool("read", { path: "note.txt" }), // Review pass 2 can inspect read-only and request a 2nd repair...
		handoffExecute("Repair pass 2", ["write repaired-2"], ["read note.txt"]),
		writeNote("repaired-2"),
		tool("read", { path: "note.txt" }),
		handoffReview("Repaired 2"),
		tool("read", { path: "note.txt" }), // Review pass 3 can request a 3rd repair...
		handoffExecute("Repair pass 3", ["write repaired-3"], ["read note.txt"]),
		writeNote("repaired-3"),
		tool("read", { path: "note.txt" }),
		handoffReview("Repaired 3"),
		tool("read", { path: "note.txt" }), // Review pass 4 (final) cannot reopen a 4th repair pass!
		handoffExecute("Too many repairs"),
		reply("Verified repaired-3 note.txt"),
	);

	assert.deepEqual(
		f.requests.map((r) => r.model),
		[
			planner, planner,
			executor, executor, executor,
			planner, planner, planner,
			executor, executor, executor,
			planner, planner,
			executor, executor, executor,
			planner, planner,
			executor, executor, executor,
			planner, planner, planner,
		],
	);
	assert.equal(f.requests[5]!.status, "Planner review (neon)");

	// Provider-visible tool declarations remain 100% invariant across every phase (prefix-cache safe!)
	const baselineTools = f.requests[0]!.tools;
	assert.ok(baselineTools.includes("write"));
	assert.ok(baselineTools.includes(HANDOFF_TOOL));
	for (const req of f.requests) {
		assert.deepEqual(req.tools, baselineTools);
	}

	assert.equal(await readFile(join(f.cwd, "note.txt"), "utf8"), "repaired-3");
	assert.equal(f.statuses.at(-1), undefined);

	const preserved = (name: string) =>
		f.sm.getBranch().filter((e) => e.type === "custom" && e.customType === name).length;
	assert.equal(preserved("other.turn"), 24);
	assert.equal(preserved("other.settle"), 1);
	assert.equal(f.audits().filter(e => e.kind === "review" && e.repair).length, 1);
	const rejected = f.session.messages.find(m => m.role === "toolResult" && m.toolName === HANDOFF_TOOL && m.isError);
	assert.ok(rejected);
	assert.match(JSON.stringify(rejected), /cycle limit reached/i);
});

test("evidence: non-Nix Linux activation and standalone tsc --noEmit satisfy Pi extension gate", () => {
	const e = new Evidence("/project");
	e.add({ action: "execute", summary: "Test", steps: ["edit"], verification: ["bash: nix run .#check -- pi-ext home/cli/pi-extensions/test.test.ts"] });
	e.observe("write", { path: "home/cli/pi-extensions/test.ts", content: "export {};" }, true, true, false, "");
	e.observe("bash", { command: "nix run .#check -- pi-ext home/cli/pi-extensions/test.test.ts" }, true, true, false, "");
	const restart = { command: "systemctl restart my-agent.service" };
	assert.match(e.guard("bash", restart)!, /TypeScript/);
	// Even with mutating=true (real bash runtime), standalone tsc --noEmit must not invalidate sibling checks.
	e.observe("bash", { command: "tsc --noEmit -p home/cli/tsconfig.json" }, true, true, false, "");
	assert.equal(e.guard("bash", restart), undefined);
	assert.equal(e.status, "passed");

	for (const cmd of [
		"/nix/store/aaaa-typescript/bin/tsc --noEmit -p home/cli/tsconfig.json",
		"nix develop .#pi-extensions -c tsc --noEmit -p home/cli/tsconfig.json",
		"nix shell nixpkgs#typescript -c tsc --noEmit",
		"nix run nixpkgs#typescript -- --noEmit -p home/cli/tsconfig.json",
		"nix run .#check -- pi-ext",
	]) {
		const ev = new Evidence("/project");
		ev.observe("write", { path: "home/cli/pi-extensions/test.ts", content: "export {};" }, true, true, false, "");
		assert.equal(ev.status, "missing", cmd);
		ev.observe("bash", { command: cmd }, true, true, false, "");
		assert.equal(ev.status, "passed", cmd);
	}

	// Emitting tsc (no --noEmit) and single-file pi-ext test runs must NOT satisfy the TypeScript gate.
	for (const cmd of [
		"tsc -p home/cli/tsconfig.json",
		"nix develop .#pi-extensions -c tsc -p home/cli/tsconfig.json",
		"nix run .#check -- pi-ext home/cli/pi-extensions/test.test.ts",
	]) {
		const ev = new Evidence("/project");
		ev.observe("write", { path: "home/cli/pi-extensions/test.ts", content: "export {};" }, true, true, false, "");
		ev.observe("bash", { command: cmd }, true, true, false, "");
		assert.equal(ev.status, "missing", cmd);
	}

	assert.equal(validCheck("bash: node --test home/cli/pi-extensions/orchestrator/orchestrator.test.ts"), true);
	assert.equal(validCheck("bash: node --experimental-strip-types --test home/cli/pi-extensions/orchestrator/orchestrator.test.ts"), true);
	assert.equal(validCheck("bash: nix run .#check -- pi-ext home/cli/pi-extensions/orchestrator/orchestrator.test.ts"), true);
	assert.equal(validCheck("bash: node --experimental-strip-types --test src/app.test.ts"), true);
	assert.equal(validCheck("bash: nix develop /home/aragao/projects/personal/tyler -c cargo test -p tyler-vault"), true);
	assert.equal(validCheck("bash: nix run .#nix-flake-check"), true);
	assert.equal(validCheck("bash: /abs/path/script --flag"), true);
	assert.equal(validCheck(`runtime: python3 -c 'import urllib.request; print("PY_HTTPS_" + str(urllib.request.urlopen("https://google.com").status))' => PY_HTTPS_200`), true);
});

test("evidence: indexed validation errors, 2>&1 argv matching, and ranged review reads", async (t) => {
	const f = await fixture(t);
	await f.prompt(
		"Indexed rejection check",
		tool(HANDOFF_TOOL, {
			action: "execute",
			summary: "Check error detail",
			steps: ["edit"],
			verification: ["bash: go test ./...", "bash: echo pass", "just prose"],
		}),
		reply("Done"),
	);
	const rejected = f.session.messages.find((m) => m.role === "toolResult" && m.toolName === HANDOFF_TOOL && m.isError);
	assert.ok(rejected);
	const text = JSON.stringify(rejected);
	assert.match(text, /verification\[1\]/);
	assert.match(text, /no-op command/);
	assert.match(text, /verification\[2\]/);
	assert.match(text, /missing 'bash:', 'read:', or 'runtime:' prefix/);

	const e = new Evidence("/repo");
	e.add({ action: "execute", summary: "Verify", steps: ["edit"], verification: ["bash: go test ./..."] });
	e.observe("write", { path: "app.go" }, true, true, false, "");
	e.observe("bash", { command: "go test ./... 2>&1" }, true, false, false, "ok");
	assert.equal(e.status, "passed");
	e.observe("read", { path: "app.go", offset: 1, limit: 20 }, true, false, true, "package main");
	assert.equal(e.reviewed, true);
});

test("sibling tool calls with orchestrator_handoff succeed and defer phase flip to turn_end; duplicate handoff and phase guards reject", async (t) => {
	const f = await fixture(t);
	await writeFile(join(f.cwd, "note.txt"), "note");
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
					verification: ["read note.txt"],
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
		tool("read", { path: "note.txt" }),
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
		reply([{ type: "toolCall", id: "pf1", name: "bash", arguments: { command: "exit 3" } }, { type: "toolCall", id: "pf2", name: "bash", arguments: { command: "exit 4" } }, { type: "toolCall", id: "pf3", name: "bash", arguments: { command: "exit 5" } }]), // parallel batch of 3 failures counts as 1 failing turn
		tool("bash", { command: "true" }), // passing non-invalidating check -> resets failure streak to 0!
		tool("bash", { command: "exit 2" }), // failure 1
		tool("bash", { command: "exit 3" }), // failure 2
		tool("bash", { command: "exit 4" }), // failure 3
		tool("bash", { command: "exit 5" }), // failure 4
		tool("bash", { command: "exit 6" }), // failure 5 -> auto-escalates to Planner with receipt!
		reply("Blocked on build"), // Planner stops without handing off; fallback review triggers!
		tool("read", { path: "note.txt" }),
		reply("Reviewed earlier note.txt write despite build failure"),
	);

	assert.deepEqual(
		f.requests.map((r) => r.model),
		[planner, executor, executor, executor, executor, executor, executor, executor, executor, executor, executor, executor, planner, planner, planner],
	);
	assert.equal(f.requests[12]!.status, "Planner (neon)");
	assert.equal(f.requests[13]!.status, "Planner review (neon)");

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
		tool("read", { path: "note.txt" }),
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
	await f.prompt("Now execute", handoffExecute(), writeNote("done"), tool("read", { path: "note.txt" }), handoffReview(), tool("read", { path: "note.txt" }), reply("Verified"));
	assert.equal(f.requests.at(-3)?.model, executor);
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
			verification: ["read note.txt"],
			skipReview: true,
		}),
		writeNote("trivial"),
		tool("read", { path: "note.txt" }),
		reply("Updated note.txt to trivial."),
	);
	assert.deepEqual(
		f.requests.map((r) => r.model),
		[planner, executor, executor, executor],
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
		tool("read", { path: "note.txt" }),
		reply("Reviewed and confirmed."),
	);
	assert.deepEqual(
		f.requests.slice(-5).map((r) => r.model),
		[planner, executor, executor, planner, planner],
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
		tool(HANDOFF_TOOL, { action: "execute", summary: okSummary, steps: ["check"], verification: ["bash: test -d ."], skipReview: true }),
		tool("bash", { command: "test -d ." }),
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
		[planner, planner, executor, executor],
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

test("evidence: a renderer startup line is not a frame; failed or stale checks block replacement", () => {
	const e = new Evidence("/project");
	const brief = { action: "execute" as const, summary: "Test candidate", steps: ["update renderer"],
		verification: ["bash: cargo test", "runtime: ./isolated-render => FRAME_OK"] };
	e.add(brief);
	const replace = { command: "set -e\ncp -a target/release/tern ~/.local/share/tern/build/tern.new\nmv -f ~/.local/share/tern/build/tern.new ~/.local/share/tern/build/tern" };
	const run = (command: string, ok: boolean, text = "") => e.observe("bash", { command }, ok, true, false, text);
	assert.equal(e.status, "missing");
	e.blocked("bash", { command: "cargo test" });
	assert.equal(e.status, "blocked");
	run("cargo test", false);
	run("./isolated-render", true, "rendering gpu=virgl");
	assert.deepEqual(e.audit(false).checks, ["failed", "failed"]);
	assert.match(e.guard("bash", replace)!, /blocked deployment/);
	run("cargo test", true);
	run("./isolated-render", true, "rendering gpu=virgl\nFRAME_OK\n");
	assert.equal(e.guard("bash", replace), undefined);
	run(replace.command, true);
	assert.equal(e.status, "passed");
	e.observe("edit", { path: "renderer.rs" }, true, true, false, "");
	e.add({ ...brief, verification: ["read: renderer.rs"] });
	assert.deepEqual(e.audit(true).checks, ["missing", "missing", "missing"]);
	assert.match(e.guard("bash", replace)!, /blocked/);
	for (const bad of ["tests passed", "bash: go test || true", "bash: echo pass", "runtime: ./launch", "bash: git status --short"]) assert.equal(validCheck(bad), false, bad);
});

test("inline images: Pi edits require the TS build before activation, even on direct Planner", async t => {
	const f = await fixture(t);
	await f.prompt("Add extension", tool("write", { path: "home/cli/pi-extensions/test.ts", content: "export {};" }),
		tool("bash", { command: "echo nixos-rebuild switch" }), reply("Verified!"),
		tool("read", { path: "home/cli/pi-extensions/test.ts" }), reply("Verified!"));
	const last = f.session.messages.at(-1)!;
	assert.ok(last.role === "assistant");
	assert.doesNotMatch(JSON.stringify(last.content), /Orchestrator: not verified/);
	const vEntries = f.session.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === VERIFICATION_ENTRY_TYPE);
	assert.equal(vEntries.length, 1);
	assert.match(JSON.stringify(vEntries[0]), /TypeScript/);
	assert.ok(f.session.messages.some(m => m.role === "toolResult" && m.toolName === "bash" && m.isError));
	assert.ok(f.audits().some(e => e.final && e.status !== "passed"));
	const e = new Evidence(f.cwd);
	e.observe("write", { path: "home/cli/pi-extensions/test.ts" }, true, true, false, "");
	const activate = { argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch"] };
	assert.match(e.guard("elevate", activate)!, /TypeScript/);
	const build = "nix build --builders '' --no-link .#checks.aarch64-linux.pi-extensions";
	e.observe("bash", { command: build + " || true" }, true, false, false, "");
	assert.match(e.guard("elevate", activate)!, /TypeScript/);
	e.add({ action: "execute", summary: "Check TS", steps: ["check"], verification: [`bash: ${build}`, "bash: go test ./..."] });
	e.observe("bash", { command: "pi-rs nix build --builders '' --no-link '.#checks.aarch64-linux.pi-extensions'" }, true, false, false, "");
	e.observe("bash", { command: "pi-rs go test ./..." }, true, true, false, "");
	assert.equal(e.guard("elevate", activate), undefined);
});

test("skipReview cannot settle a stale check or accept checksRun claims", async t => {
	const f = await fixture(t);
	await f.prompt("Edit and check", tool(HANDOFF_TOOL, { action: "execute", summary: "update", steps: ["edit"], verification: ["bash: test -f note.txt"], skipReview: true }),
		writeNote("v1"), tool("bash", { command: "test -f note.txt" }), writeNote("v2"), reply("All passed!"),
		tool("read", { path: "note.txt" }), reply("All passed!"));
	assert.equal(f.requests.at(-1)?.status, "Planner review (neon)");
	assert.doesNotMatch(JSON.stringify(f.session.messages.at(-1)), /Orchestrator: not verified/);
	const vEntries = f.session.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === VERIFICATION_ENTRY_TYPE);
	assert.equal(vEntries.length, 1);
	assert.match(JSON.stringify(vEntries[0]), /test -f note\.txt \(stale\)/);
	assert.ok(f.audits().some(e => e.kind === "verification" && e.final && e.status === "missing"));
	assert.ok(f.audits().some(e => e.kind === "routing" && e.actual === "executor" && e.recommendation === "planner"));
});

test("status-only Fulcrum review gets one bounded retry, never a verified result", async t => {
	const f = await fixture(t);
	await f.prompt("Check patch", handoffExecute(), writeNote("v1"), tool("read", { path: "note.txt" }), handoffReview(),
		tool("bash", { command: "git status --short" }), tool("bash", { command: "git diff --stat" }), reply("Verified"), reply("Verified"));
	assert.doesNotMatch(JSON.stringify(f.session.messages.at(-1)), /Orchestrator: not verified/);
	const vEntries = f.session.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === VERIFICATION_ENTRY_TYPE);
	assert.equal(vEntries.length, 1);
	assert.match(JSON.stringify(vEntries[0]), /no substantive review/);
	assert.ok(f.audits().some(e => e.kind === "review" && e.status === "insufficient"));
	const e = new Evidence(f.cwd);
	for (const command of ["git status --short", "git diff --stat"]) e.observe("bash", { command }, true, false, true, "file | 1 +");
	assert.equal(e.reviewed, false);
	e.observe("bash", { command: "git diff" }, true, false, true, "diff --git a/file b/file\n@@ -1 +1 @@\n-old\n+new");
	assert.equal(e.reviewed, true);
});

test("evidence rejects concurrent, truncated, and unrelated inspection results", () => {
	const e = new Evidence("/repo");
	e.add({ action: "execute", summary: "update", steps: ["edit"], verification: ["read: note.txt"] });
	const start = e.revision;
	e.observe("write", { path: "note.txt" }, true, true, false, "");
	e.observe("read", { path: "note.txt" }, true, false, true, "old", start);
	e.observe("read", { path: "note.txt" }, true, false, true, "partial", e.revision, true);
	e.observe("bash", { command: "git diff -- other" }, true, false, true, "--- a/other\n+++ b/other\n@@ -1 +1 @@\n-x\n+y");
	assert.equal(e.status, "missing");
	assert.equal(e.reviewed, false);
	assert.equal(validCheck("bash: git diff --stat"), false);
});

test("replan with skipReview cannot erase an outstanding review", async t => {
	const f = await fixture(t);
	await f.prompt("Update", handoffExecute(), writeNote("v1"), handoffReplan(),
		tool(HANDOFF_TOOL, { action: "execute", summary: "resume", steps: ["check"], verification: ["read note.txt"], skipReview: true }),
		tool("read", { path: "note.txt" }), reply("Done"), tool("read", { path: "note.txt" }), reply("Confirmed"));
	assert.equal(f.requests.at(-1)?.status, "Planner review (neon)");
	assert.ok(f.audits().some(e => e.kind === "review" && e.status === "substantive" && !e.repair));
});

test("deployment must not share a batch with mutation", async t => {
	const f = await fixture(t);
	await f.prompt("Batch", reply([fauxToolCall("write", { path: "note.txt", content: "new" }),
		fauxToolCall("bash", { command: "echo nixos-rebuild switch" })], { stopReason: "toolUse" }),
		reply("Done"), reply("No proof"), reply("No proof"));
	assert.ok(f.session.messages.some(m => m.role === "toolResult" && m.isError && JSON.stringify(m.content).includes("Run deployment alone")));
});

test("shadow recommendations use context, workload and cache without changing the actual target", () => {
	const brief = { action: "execute" as const, summary: "test", steps: ["update A", "edit B", "add C"], verification: ["bash: go test"] };
	assert.equal(shadow(250_000, null, brief).recommendation, "isolated");
	assert.equal(shadow(250_000, 90, brief).recommendation, "executor");
	assert.equal(shadow(250_000, 0, { ...brief, steps: ["edit"] }).recommendation, "planner");
	assert.equal(shadow(250_000, 0, brief).actual, "executor");
	assert.equal(shadow(10_000, null).actual, "planner");
});

test("evidence preserves passed checks across safe nix-apply closure builds and invalidates unsafe ones", () => {
	const activate = { argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch", "--store-path", "/nix/store/aaaa-nixos-system-prl-dev-vm", "--no-reexec"] };
	const setup = () => {
		const e = new Evidence("/repo");
		e.observe("edit", { path: "home/cli/pi-extensions/orchestrator/evidence.ts" }, true, true, false, "");
		const tsCheck = "nix build --builders '' --no-link .#checks.aarch64-linux.pi-extensions";
		e.add({ action: "execute", summary: "Verify", steps: ["test"], verification: [`bash: ${tsCheck}`] });
		e.observe("bash", { command: tsCheck }, true, false, false, "");
		assert.equal(e.guard("elevate", activate), undefined);
		return e;
	};

	const safe = setup();
	const preflight = [
		'mkdir -p "$HOME/.local/state/pi-nix-apply"',
		'nix build --json --no-write-lock-file --print-build-logs --out-link "$HOME/.local/state/pi-nix-apply/result" .#nixosConfigurations.prl-dev-vm.config.system.build.toplevel | jq -r ".[0].outputs.out"',
	].join(" && ");
	safe.observe("bash", { command: preflight }, true, true, false, "/nix/store/aaaa-nixos-system-prl-dev-vm");
	safe.observe("bash", { command: "git add home/cli/pi-extensions/orchestrator/evidence.ts && git status --short" }, true, true, false, "");
	safe.observe("bash", { command: "git restore --staged home/cli/pi-extensions/loop-guard.ts && git -C /repo restore -S home/cli/pi-extensions/loop-guard.test.ts" }, true, true, false, "");
	assert.equal(safe.guard("elevate", activate), undefined);

	// Staged-only git restore on a pi-extensions path must not trigger extensionCheck on a fresh Evidence.
	const fresh = new Evidence("/repo");
	fresh.observe("bash", { command: "git restore --staged home/cli/pi-extensions/loop-guard.ts && git add -N home/cli/pi-extensions/loop-guard.ts" }, true, true, false, "");
	assert.equal(fresh.status, "passed");
	assert.equal(fresh.gaps, "");

	// Standalone nix build with an absolute flake path also satisfies extensionCheck.
	const abs = new Evidence("/home/user");
	abs.observe("edit", { path: "/repo/home/cli/pi-extensions/orchestrator/evidence.ts" }, true, true, false, "");
	assert.equal(abs.status, "missing");
	abs.observe("bash", { command: "nix build --builders '' --no-link /repo#checks.aarch64-linux.pi-extensions" }, true, false, false, "");
	assert.equal(abs.status, "passed");

	for (const unsafe of [
		"nix build --out-link home/foo.nix .#foo",
		'nix build --out-link "$HOME/.local/state/../../../etc/evil" .#foo',
		"nix build --update-input nixpkgs .#checks.aarch64-linux.fast",
		"mkdir -p ./home/newdir",
		"sed -i 's/a/b/' x.ts && nix build --no-link .#checks.aarch64-linux.fast",
		"nix build --no-link .#checks.aarch64-linux.fast && echo bad > file.ts",
		"git restore home/cli/pi-extensions/loop-guard.ts",
		"git restore --staged --worktree home/cli/pi-extensions/loop-guard.ts",
		"git restore -SW home/cli/pi-extensions/loop-guard.ts",
		"git -c core.fsmonitor=evil restore --staged home/cli/pi-extensions/loop-guard.ts",
	]) {
		const e = setup();
		e.observe("bash", { command: unsafe }, true, true, false, "");
		assert.match(e.guard("elevate", activate)!, /blocked deployment/, unsafe);
	}
});

test("evidence: failed deployment recovers via alternate elevate without clearing checks, but blocked deployment stays blocked", () => {
	const e = new Evidence("/repo");
	e.add({ action: "execute", summary: "Verify", steps: ["build"], verification: ["bash: go test ./..."] });
	e.observe("bash", { command: "go test ./..." }, true, true, false, "");

	// Failed activation sets deployStatus = failed.
	const first = { argv: ["nixos-rebuild", "switch"] };
	assert.equal(e.guard("elevate", first), undefined);
	e.observe("elevate", first, false, true, false, "root ssh alias missing");
	assert.equal(e.status, "failed");
	assert.equal(e.gaps, "deployment failed");

	// Alternate privileged recovery (not matching activation() regex) clears deployStatus without invalidating checks.
	e.observe("elevate", { argv: ["bash", "-lc", "custom-activate /nix/store/abc"] }, true, true, false, "ok");
	assert.equal(e.status, "passed");
	assert.equal(e.gaps, "");

	// switch-to-configuration switch is also guarded as an activation command.
	const e2 = new Evidence("/repo");
	e2.add({ action: "execute", summary: "Verify", steps: ["build"], verification: ["bash: go test ./..."] });
	const stc = { argv: ["bash", "-lc", "/nix/store/abc/bin/switch-to-configuration switch"] };
	assert.match(e2.guard("elevate", stc)!, /blocked deployment/);
	// An arbitrary elevate must NOT clear a blocked deployment while pre-deploy checks are still missing.
	e2.observe("elevate", { argv: ["bash", "-lc", "custom-activate /nix/store/abc"] }, true, true, false, "ok");
	assert.equal(e2.status, "blocked");
});

test("evidence: replan replaces broken checks and clears blocked deployStatus while preserving passed checks, runtime/TS gates, and failed deployStatus", () => {
	const activate = { argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch", "--store-path", "/nix/store/aaa", "--no-reexec"] };

	// 1. Replan replaces a broken/missing check and unblocks deployment once revised checks pass.
	const e = new Evidence("/repo");
	e.add({ action: "execute", summary: "v1", steps: ["test"], verification: ["bash: python3 -m unittest a/b.test.py", "bash: nix run .#check -- cross-eval"] });
	e.observe("bash", { command: "python3 -m unittest a/b.test.py" }, false, false, false, "AttributeError");
	e.observe("bash", { command: "nix run .#check -- cross-eval" }, true, false, false, "ok");
	assert.match(e.guard("elevate", activate)!, /blocked deployment/);
	assert.equal(e.status, "failed");

	e.add({ action: "execute", summary: "v2", steps: ["test"], verification: ["bash: python3 a/b.test.py", "bash: nix run .#check -- cross-eval"] }, { replan: true });
	assert.equal(e.checks.length, 2);
	assert.equal(e.checks[0]!.status, "missing");
	assert.equal(e.checks[1]!.status, "passed");
	assert.equal(e.status, "missing");
	e.observe("bash", { command: "python3 a/b.test.py" }, true, false, false, "OK");
	assert.equal(e.status, "passed");
	assert.equal(e.guard("elevate", activate), undefined);

	// 2. Replan preserves runtimeRequired, extensionCheck, and failed deployStatus.
	const e2 = new Evidence("/repo");
	e2.observe("edit", { path: "home/cli/pi-extensions/orchestrator/evidence.ts" }, true, true, false, "");
	e2.add({ action: "execute", summary: "v1", steps: ["test"], verification: ["bash: go test ./...", "runtime: ./probe => OK"] });
	e2.observe("bash", { command: "go test ./..." }, true, false, false, "ok");
	e2.observe("bash", { command: "./probe" }, true, false, false, "OK");
	e2.observe("bash", { command: "nix build --builders '' --no-link .#checks.x86_64-linux.pi-extensions" }, true, false, false, "");
	e2.observe("elevate", activate, false, true, false, "switch failed");
	assert.equal(e2.status, "failed");

	e2.add({ action: "execute", summary: "v2", steps: ["test"], verification: ["bash: go test ./..."] }, { replan: true });
	assert.equal(e2.status, "failed");
	assert.match(e2.gaps, /deployment failed/);
	assert.match(e2.gaps, /runtime acceptance command required/);

	// 3. Review/repair (without replan: true) still accumulates checks.
	const e3 = new Evidence("/repo");
	e3.add({ action: "execute", summary: "v1", steps: ["test"], verification: ["bash: go test ./..."] });
	e3.add({ action: "execute", summary: "repair", steps: ["test"], verification: ["bash: vet ./..."] });
	assert.equal(e3.checks.length, 2);
});

test("orchestrator replan flow replaces unpassed checks from superseded brief", async (t) => {
	const f = await fixture(t);
	await f.prompt(
		"Apply",
		handoffExecute("v1", ["run check"], ["bash: python3 -m unittest a/b.test.py"]),
		writeNote("ok"),
		handoffReplan("unittest rejects dotted filename"),
		tool(HANDOFF_TOOL, {
			action: "execute",
			summary: "v2",
			steps: ["run corrected check"],
			verification: ["read: note.txt"],
			skipReview: true,
		}),
		tool("read", { path: "note.txt" }),
		reply("Done"),
		tool("read", { path: "note.txt" }),
		reply("Done"),
	);
	const verifs = f.audits().filter((a) => a.kind === "verification");
	const last = verifs.at(-1);
	assert.equal(last?.status, "passed", JSON.stringify(f.audits()));
	assert.deepEqual(last?.checks, ["passed"]);
});

test("direct Planner deployment failure preserves explanation and skips unreachable read-only review loop", async (t) => {
	const f = await fixture(t);
	await f.prompt(
		"Deploy",
		tool("bash", { command: "nixos-rebuild switch --flake .#missing && false" }),
		reply("Activation failed because the target flake output does not exist."),
	);
	assert.equal(f.requests.length, 2);
	assert.equal(f.requests.at(-1)?.status, "Planner (neon)");
	const last = f.session.messages.at(-1)!;
	assert.ok(last.role === "assistant");
	const text = JSON.stringify(last.content);
	assert.doesNotMatch(text, /Orchestrator: not verified/);
	assert.match(text, /Activation failed because the target flake output does not exist\./);
	const vEntries = f.session.sessionManager.getBranch().filter(e => e.type === "custom" && e.customType === VERIFICATION_ENTRY_TYPE);
	assert.equal(vEntries.length, 1);
	assert.match(JSON.stringify(vEntries[0]), /deployment failed/);
	assert.ok(f.audits().some((e) => e.kind === "verification" && e.final && e.status === "failed"));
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

test("TUI keeps intermediate and final assistant text unmutated and emits one verification entry", async (t) => {
	const f = await fixture(t);
	await f.prompt(
		"Run checks",
		tool(HANDOFF_TOOL, {
			action: "execute",
			summary: "edit note",
			steps: ["edit"],
			verification: ["bash: go test ./...", "read: note.txt"],
		}),
		writeNote("v1"),
		reply("Intermediate status before review"),
		tool("read", { path: "note.txt" }),
		reply("Summary after inspection"),
	);
	const assistantTexts = f.session.messages
		.filter((m): m is AssistantMessage => m.role === "assistant")
		.flatMap((m) => m.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text));
	assert.ok(assistantTexts.every((text) => !text.includes("Orchestrator: not verified")));
	const vEntries = f.session.sessionManager
		.getBranch()
		.filter((e) => e.type === "custom" && e.customType === VERIFICATION_ENTRY_TYPE);
	assert.equal(vEntries.length, 1);
	const data = (vEntries[0] as { type: "custom"; data: { reason: string; checks: { label: string; status: string }[] } }).data;
	assert.match(data.reason, /go test \.\//);
	assert.doesNotMatch(data.reason, /#1/);
	assert.equal(data.checks.find((c) => c.label === "go test ./...")?.status, "missing");
	assert.equal(data.checks.find((c) => c.label === "read note.txt")?.status, "passed");
});

test("TUI stays silent with zero verification entries when all checks pass", async (t) => {
	const f = await fixture(t);
	await f.prompt(
		"Edit note",
		tool(HANDOFF_TOOL, {
			action: "execute",
			summary: "edit",
			steps: ["write"],
			verification: ["read: note.txt"],
			skipReview: true,
		}),
		writeNote("ok"),
		tool("read", { path: "note.txt" }),
		reply("Done"),
	);
	const vEntries = f.session.sessionManager
		.getBranch()
		.filter((e) => e.type === "custom" && e.customType === VERIFICATION_ENTRY_TYPE);
	assert.equal(vEntries.length, 0);
});

test("headless !hasUI prepends a single deduplicated readable banner", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-orchestrator-headless-"));
	const sm = SessionManager.inMemory(cwd);
	const runtime = createExtensionRuntime();
	const ext = await loadExtensionFromFactory((pi) => registerOrchestrator(pi, {}), cwd, createEventBus(), runtime);
	const models = await ModelRuntime.create({
		authPath: join(cwd, "auth"),
		modelsPath: null,
		modelsStorePath: join(cwd, "store"),
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "litellm",
		models: [planner, executor].map((id) => ({ id, reasoning: true })),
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
	t.after(async () => {
		session.dispose();
		await rm(cwd, { recursive: true, force: true });
	});
	await session.bindExtensions({ mode: "print" });
	await models.refresh({ allowNetwork: false });
	await session.setModel(models.getModel("pi", "orchestrator")!);
	session.setThinkingLevel("high");
	faux.setResponses([
		() => Promise.resolve(tool(HANDOFF_TOOL, { action: "execute", summary: "edit", steps: ["write"], verification: ["bash: go test ./..."], skipReview: true })),
		() => Promise.resolve(writeNote("v1")),
		() => Promise.resolve(reply("   ")), // empty text must not get a ghost banner
		() => Promise.resolve(tool("read", { path: "note.txt" })),
		() => Promise.resolve(reply("Orchestrator: not verified — old banner\n\nAlready noted.")),
	]);
	await session.prompt("Test headless");
	const assistants = session.messages.filter((m): m is AssistantMessage => m.role === "assistant");
	const emptyReply = assistants.find((m) => m.content.every((b) => b.type === "text" && b.text.trim() === ""));
	assert.ok(emptyReply, "empty reply stays empty without ghost banner");
	const lastText = assistants.at(-1)!.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n");
	assert.equal((lastText.match(/Orchestrator: not verified/g) ?? []).length, 1);
	const vEntries = session.sessionManager.getBranch().filter((e) => e.type === "custom" && e.customType === VERIFICATION_ENTRY_TYPE);
	assert.equal(vEntries.length, 0);
});

test("verification entry renderer formats collapsed line and expanded checklist cleanly", () => {
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as never;
	const data = {
		status: "failed" as const,
		reason: "go test ./... (failed), read note.txt (missing)",
		checks: [
			{ kind: "bash" as const, label: "go test ./...", target: "go test ./...", status: "failed" as const },
			{ kind: "read" as const, label: "read note.txt", target: "/repo/note.txt", status: "missing" as const },
			{ kind: "bash" as const, label: "cargo check", target: "cargo check", status: "passed" as const },
		],
		extensionCheck: true,
		extensionStatus: "missing" as const,
		limit: { reviews: 4, maxReviews: 4, repairs: 3, maxRepairs: 3, handoffs: 6, maxHandoffs: 6 },
	};
	const collapsed = formatCollapsedVerification(data, theme, "ctrl+o");
	assert.match(collapsed, /Verification failed/);
	assert.match(collapsed, /go test \.\/\.\.\./);
	assert.match(collapsed, /TS build missing/);
	assert.match(collapsed, /cycle limit/);
	assert.match(collapsed, /ctrl\+o/);

	const expanded = buildVerificationLines(data, 80, theme).join("\n");
	assert.match(expanded, /Checks \(3\)/);
	assert.match(expanded, /✗ go test \.\/\.\.\./);
	assert.match(expanded, /○ read note\.txt/);
	assert.match(expanded, /✓ cargo check/);
	assert.match(expanded, /Gates \(1\)/);
	assert.match(expanded, /pi-extensions TypeScript build/);
	assert.match(expanded, /Cycle Limit/);

	let entryRenderer: ((entry: { data?: unknown }, opts: { expanded: boolean; keyText?: (k: string) => string }, theme: unknown) => { render(w: number): string[] } | undefined) | undefined;
	registerVerificationEntryRenderer({
		events: createEventBus(),
		registerEntryRenderer: (type: string, fn: typeof entryRenderer) => {
			if (type === VERIFICATION_ENTRY_TYPE) entryRenderer = fn;
		},
	} as never);
	assert.ok(entryRenderer);
	const renderedExpanded = entryRenderer({ data }, { expanded: true, keyText: () => "ctrl+o" }, theme)?.render(80).join("\n") ?? "";
	assert.match(renderedExpanded, /ctrl\+o to collapse/);
	assert.doesNotMatch(renderedExpanded, /click or /);
});

test("verification UI distinguishes stale checks from failures and sorts failed checks first", () => {
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as never;

	// Stale-only checks render amber "Verification stale (re-run after edit)" with ↻ glyph.
	const staleOnly = {
		status: "missing" as const,
		reason: "go test ./... (stale)",
		checks: [
			{ kind: "bash" as const, label: "go test ./...", target: "go test ./...", status: "missing" as const, stale: true },
		],
		extensionCheck: false,
	};
	const collapsedStale = formatCollapsedVerification(staleOnly, theme, "ctrl+o");
	assert.match(collapsedStale, /Verification stale \(re-run after edit\)/);
	assert.doesNotMatch(collapsedStale, /Verification failed/);
	const expandedStale = buildVerificationLines(staleOnly, 80, theme).join("\n");
	assert.match(expandedStale, /↻ go test \.\/\.\.\./);
	assert.match(expandedStale, /stale \(re-run after edit\)/);

	// Mixed stale + failed renders "Verification failed" and lists the failed check first.
	const mixed = {
		status: "failed" as const,
		reason: "go test ./... (stale), fast (failed)",
		checks: [
			{ kind: "bash" as const, label: "go test ./...", target: "go test ./...", status: "missing" as const, stale: true },
			{ kind: "bash" as const, label: "nix build .#fast", target: "nix build .#fast", status: "failed" as const },
		],
		extensionCheck: false,
	};
	const collapsedMixed = formatCollapsedVerification(mixed, theme, "ctrl+o");
	assert.match(collapsedMixed, /Verification failed/);
	assert.ok(
		collapsedMixed.indexOf("nix build .#fast") < collapsedMixed.indexOf("go test ./..."),
		`expected failed check before stale check in: ${collapsedMixed}`,
	);
});

test("readable gaps, monotonic sameCommand matching, and non-invalidating inspection commands", () => {
	const cwd = "/repo";
	const e = new Evidence(cwd);
	e.add({
		action: "execute",
		summary: "verify",
		steps: ["test"],
		verification: [
			"bash: go test ./...",
			"bash: nix build .#checks.aarch64-linux.fast",
			"read: /repo/home/cli/pi.nix",
		],
	});
	assert.equal(
		e.gaps,
		"go test ./... (missing), nix build .#checks.aarch64-linux.fast (missing), read home/cli/pi.nix (missing)",
	);

	// Monotonic variants pass: leading cd to cwd, go test -v -count=1 -race, nix build with --builders '' --no-link and abs flake ref.
	e.observe("bash", { command: "cd /repo && go test -v -count=1 -race ./..." }, true, true, false, "");
	e.observe("bash", { command: "nix build --builders '' --no-link -L /repo#checks.aarch64-linux.fast" }, true, false, false, "");
	e.observe("read", { path: "/repo/home/cli/pi.nix" }, true, false, false, "contents");
	assert.equal(e.status, "passed");

	// Read-only inspection and validation commands (including leading cd to cwd) must NOT wipe passed checks.
	for (const cmd of [
		"cd /repo && go vet ./...",
		"free -h",
		"uptime",
		"nproc",
		"nvidia-smi",
		"rocm-smi",
		"lsblk",
		"lsof -i :8080",
		"ss -tlnp",
		"pi mcp list",
		"pi list",
		"pi --version",
		"go vet ./...",
		"cargo check",
		"cargo clippy",
		"python3 -m unittest discover",
		"pytest -q",
		"nix run .#nix-flake-check",
	]) {
		e.observe("bash", { command: cmd }, true, true, false, "");
		assert.equal(e.status, "passed", `expected non-invalidating: ${cmd}`);
	}

	// Narrowing/mutating/unsafe variants must NOT satisfy checks.
	const e2 = new Evidence(cwd);
	e2.add({
		action: "execute",
		summary: "verify",
		steps: ["test"],
		verification: ["bash: go test ./...", "bash: nix build --no-link .#checks.aarch64-linux.fast"],
	});
	e2.observe("bash", { command: "go test -run TestOne ./..." }, true, true, false, "");
	e2.observe("bash", { command: "go test -short ./..." }, true, true, false, "");
	e2.observe("bash", { command: "cd /other && go test ./..." }, true, true, false, "");
	e2.observe("bash", { command: "go test ./... || true" }, true, true, false, "");
	e2.observe("bash", { command: "nix build --dry-run .#checks.aarch64-linux.fast" }, true, false, false, "");
	e2.observe("bash", { command: "nix build .#checks.aarch64-linux.fast" }, true, false, false, "");
	assert.equal(e2.status, "missing");

	// Dropping required -race or -count=1 must NOT satisfy stricter declared go test checks.
	const e3 = new Evidence(cwd);
	e3.add({
		action: "execute",
		summary: "verify",
		steps: ["test"],
		verification: ["bash: go test -race ./...", "bash: go test -count=1 ./..."],
	});
	e3.observe("bash", { command: "go test ./..." }, true, true, false, "");
	assert.equal(e3.checks[0]!.status, "missing");
	assert.equal(e3.checks[1]!.status, "missing");
	e3.observe("bash", { command: "go test -race -count=1 -v ./..." }, true, true, false, "");
	assert.equal(e3.status, "passed");

	// ss -K is mutating, not read-only.
	assert.equal(isReadOnlyBash("ss -K dst 1.2.3.4"), false);
	assert.equal(isReadOnlyBash("ss -tlnp"), true);
	assert.equal(isReadOnlyBash("pi mcp list"), true);
	assert.equal(isReadOnlyBash("pi mcp remove foo"), false);
});

test("post-review user follow-up clears stale evidence without dropping unreviewed steering debt", async (t) => {
	const f = await fixture(t);
	// Case 1: followUp arriving after substantive review (reviewed=true) skips before_agent_start
	// and hits message_start directly — stale evidence from the first task must clear.
	await f.prompt(
		"First task",
		tool(HANDOFF_TOOL, { action: "execute", summary: "edit", steps: ["write"], verification: ["bash: go test ./..."] }),
		writeNote("v1"),
		handoffReview(),
		tool("read", { path: "note.txt" }),
		async () => {
			await f.session.followUp("Pure question?");
			return reply("Reviewed first task");
		},
		reply("Simple answer"),
	);
	const vEntriesAfterFollowUp = f.session.sessionManager
		.getBranch()
		.filter((e) => e.type === "custom" && e.customType === VERIFICATION_ENTRY_TYPE);
	assert.equal(vEntriesAfterFollowUp.length, 0);

	// Case 2: steer arriving during review BEFORE inspection (reviewed=false) keeps needsReview=true.
	const f2 = await fixture(t);
	await f2.prompt(
		"Second task",
		handoffExecute(),
		writeNote("v1"),
		handoffReview(),
		async () => {
			await f2.session.steer("Wait, also answer this");
			return reply("Paused before review");
		},
		reply("Answered side question"),
		tool("read", { path: "note.txt" }),
		reply("Reviewed note.txt"),
	);
	assert.equal(f2.requests.at(-1)?.status, "Planner review (neon)");
});

test("evidence: safe &&-only chains satisfy bash checks and pi-extensions build, while unsafe chains and runtime chains do not", () => {
	const cwd = "/repo";
	const tsBuild = "nix build --builders '' --no-link .#checks.aarch64-linux.pi-extensions";

	// 1. &&-chained pi-extensions build + git status --short satisfies extensionCheck (including in review mode).
	const e1 = new Evidence(cwd);
	e1.observe("edit", { path: "home/cli/pi-extensions/usage-footer/index.ts" }, true, true, false, "");
	assert.equal(e1.status, "missing");
	e1.observe("bash", { command: `${tsBuild} && git status --short` }, true, true, true, "");
	assert.equal(e1.status, "passed");
	assert.equal(e1.reviewed, true);

	// 2. Multi-check && chain with leading cd <cwd> and trailing read-only probe satisfies both bash checks.
	const e2 = new Evidence(cwd);
	e2.add({
		action: "execute",
		summary: "verify",
		steps: ["test"],
		verification: [
			"bash: go test ./...",
			"bash: nix build .#checks.aarch64-linux.fast",
		],
	});
	e2.observe("bash", { command: "cd /repo && go test -v ./... && nix build --builders '' --no-link .#checks.aarch64-linux.fast && git status --short" }, true, true, false, "");
	assert.equal(e2.status, "passed");

	// 3. Negative security cases must NOT satisfy checks or extensionCheck.
	const unsafeChains = [
		`${tsBuild} || true`,
		`${tsBuild}; git status --short`,
		`${tsBuild} | cat`,
		`! ${tsBuild}`,
		`${tsBuild} && rm -rf /tmp/foo`,
		`cd /other && ${tsBuild} && git status --short`,
		`${tsBuild} && systemctl restart my-agent.service`,
	];
	for (const cmd of unsafeChains) {
		const ev = new Evidence(cwd);
		ev.observe("edit", { path: "home/cli/pi-extensions/usage-footer/index.ts" }, true, true, false, "");
		ev.observe("bash", { command: cmd }, true, true, false, "");
		assert.notEqual(ev.status, "passed", `expected unsafe chain to be rejected: ${cmd}`);
	}

	// 4. Runtime checks must remain strictly standalone (chaining cannot forge expected output).
	const e3 = new Evidence(cwd);
	e3.add({
		action: "execute",
		summary: "probe",
		steps: ["build"],
		verification: ["runtime: ./isolated-test => FRAME_OK"],
	});
	e3.observe("bash", { command: "./isolated-test && echo FRAME_OK" }, true, true, false, "FRAME_OK\n");
	assert.equal(e3.status, "missing");
	e3.observe("bash", { command: "./isolated-test" }, true, true, false, "FRAME_OK\n");
	assert.equal(e3.status, "passed");
});

test("Path B thinking parity, loopback GET-only curl, and matchesDeclaredBash", async () => {
	const { target } = await import("./pair.ts");
	// EXECUTOR_LEVEL parity: medium -> medium, high -> high, xhigh/max -> high
	const mockCtx = {
		modelRegistry: {
			find: (provider: string, id: string) => ({ provider, id, api: "openai-completions" }),
		},
	} as unknown as Parameters<typeof target>[0];
	assert.equal(target(mockCtx, "executor", "litellm/gemini-helium", "medium").thinkingLevel, "medium");
	assert.equal(target(mockCtx, "executor", "litellm/gemini-helium", "high").thinkingLevel, "high");
	assert.equal(target(mockCtx, "executor", "litellm/gemini-helium", "xhigh").thinkingLevel, "high");
	assert.equal(target(mockCtx, "executor", "litellm/gemini-helium", "max").thinkingLevel, "high");

	// Loopback GET-only curl probes are read-only
	assert.equal(isReadOnlyBash("curl -fsS http://127.0.0.1:8080/props"), true);
	assert.equal(isReadOnlyBash("curl -fsS http://localhost:3000/health"), true);
	assert.equal(isReadOnlyBash("curl -fsS -X GET http://[::1]:8080/metrics"), true);
	assert.equal(isReadOnlyBash("curl -fsS http://127.0.0.1:8080/props | jq '.model_alias'"), true);

	// Mutating or non-loopback curl calls remain blocked
	assert.equal(isReadOnlyBash("curl -fsS https://example.com/"), false);
	assert.equal(isReadOnlyBash("curl -fsS -X POST http://127.0.0.1:8080/reset"), false);
	assert.equal(isReadOnlyBash("curl -fsS -d '{}' http://127.0.0.1:8080/api"), false);
	assert.equal(isReadOnlyBash("curl -fsS -o /tmp/out http://127.0.0.1:8080/props"), false);

	// matchesDeclaredBash matches declared bash/runtime checks and rejects unrelated commands
	const ev = new Evidence("/repo");
	ev.add({
		action: "execute",
		summary: "verify",
		steps: ["test"],
		verification: [
			"bash: go test -C pkgs/flake-bump ./...",
			"runtime: ./target/release/tool --help => Usage:",
		],
	});
	assert.equal(ev.matchesDeclaredBash("go test -C pkgs/flake-bump ./..."), true);
	assert.equal(ev.matchesDeclaredBash("./target/release/tool --help"), true);
	assert.equal(ev.matchesDeclaredBash("rm -rf /tmp/foo"), false);
	assert.equal(ev.matchesDeclaredBash("./target/release/tool --help && rm -rf /tmp/foo"), false);
});
