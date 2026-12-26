import assert from "node:assert/strict";
import cp from "node:child_process";
import * as fs from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const modules = process.env.PI_EXTENSION_NODE_MODULES;
if (modules) {
	registerHooks({
		resolve(specifier, context, next) {
			try {
				return next(specifier, context);
			} catch (error) {
				if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":")) {
					throw error;
				}
				if (specifier.includes("/dist/")) {
					return next(pathToFileURL(path.join(modules, specifier)).href, context);
				}
				return next(specifier, {
					...context,
					parentURL: pathToFileURL(path.join(modules, "..", "package.json")).href,
				});
			}
		},
	});
}

const { stripTerminalSequences, visibleWidth } = await import("@earendil-works/pi-tui");
const types = await import("./types.ts");
const profilesMod = await import("./profiles.ts");
const runnerMod = await import("./runner.ts");
const uiMod = await import("./ui.ts");
const extMod = await import("./index.ts");

function makeTheme(): any {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		style: (text: string) => text,
		colors: {},
	};
}

function makeFakeTui(rows = 28): any {
	let renders = 0;
	return {
		terminal: { rows, columns: 100 },
		requestRender() {
			renders++;
		},
		get renders() {
			return renders;
		},
	};
}

function makeLiveRun(overrides: Partial<any> = {}): any {
	return {
		id: 1,
		agent: "scout",
		source: "user",
		task: "Inspect auth module",
		cwd: "/tmp",
		mcp: false,
		status: "running",
		phase: "starting",
		currentAction: "Starting pi…",
		startedAt: 1000,
		exitCode: null,
		usage: types.emptyUsage(),
		toolCount: 0,
		timeline: [],
		activeTools: new Map(),
		finalText: "",
		liveText: "",
		liveThinking: "",
		stderr: "",
		...overrides,
	};
}

test("parseAgentProfile parses scalars, inline tools, yaml list tools, thinking, and mcp", () => {
	const p1 = profilesMod.parseAgentProfile(
		`---\nname: scout\ndescription: Fast recon\ntools: read, code_search, lsp\nmodel: litellm/gemini-4-neon\nthinking: low\nmcp: false\n---\n\nBe concise.\n`,
		"/tmp/scout.md",
		"user",
	);
	assert.ok(p1);
	assert.equal(p1.name, "scout");
	assert.equal(p1.description, "Fast recon");
	assert.deepEqual(p1.tools, ["read", "code_search", "lsp"]);
	assert.equal(p1.model, "litellm/gemini-4-neon");
	assert.equal(p1.thinking, "low");
	assert.equal(p1.mcp, false);
	assert.equal(p1.systemPrompt, "Be concise.");

	const p2 = profilesMod.parseAgentProfile(
		`---\nname: custom\ndescription: "Quoted desc"\ntools:\n  - read\n  - web_fetch\nmcp: true\nthinking: invalid-level\n---\nBody`,
		"/tmp/custom.md",
		"project",
	);
	assert.ok(p2);
	assert.deepEqual(p2.tools, ["read", "web_fetch"]);
	assert.equal(p2.mcp, true);
	assert.equal(p2.thinking, undefined);
});

test("discoverAgentProfiles merges user and project profiles and marks shadowed user profiles", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-profiles-"));
	try {
		const userDir = path.join(root, "user-agents");
		const repoDir = path.join(root, "repo");
		const subDir = path.join(repoDir, "nested", "dir");
		const projAgents = path.join(repoDir, ".pi", "agents");
		fs.mkdirSync(userDir, { recursive: true });
		fs.mkdirSync(projAgents, { recursive: true });
		fs.mkdirSync(subDir, { recursive: true });

		fs.writeFileSync(
			path.join(userDir, "scout.md"),
			"---\nname: scout\ndescription: User scout\ntools: read\n---\nUser prompt",
		);
		fs.writeFileSync(
			path.join(userDir, "worker.md"),
			"---\nname: worker\ndescription: User worker\n---\nWorker prompt",
		);
		fs.writeFileSync(
			path.join(projAgents, "scout.md"),
			"---\nname: scout\ndescription: Project scout\ntools: read, bash\n---\nProject prompt",
		);
		fs.writeFileSync(
			path.join(projAgents, "auditor.md"),
			"---\nname: auditor\ndescription: Project auditor\n---\nAudit",
		);

		const both = profilesMod.discoverAgentProfiles(subDir, "both", userDir);
		assert.equal(both.profiles.length, 3);
		const scout = both.profiles.find((p) => p.name === "scout")!;
		assert.equal(scout.source, "project");
		assert.equal(scout.shadowsUser, true);
		const auditor = both.profiles.find((p) => p.name === "auditor")!;
		assert.equal(auditor.source, "project");
		assert.equal(auditor.shadowsUser, undefined);
		const worker = both.profiles.find((p) => p.name === "worker")!;
		assert.equal(worker.source, "user");

		const userOnly = profilesMod.discoverAgentProfiles(subDir, "user", userDir);
		assert.deepEqual(
			userOnly.profiles.map((p) => p.name),
			["scout", "worker"],
		);
		assert.equal(userOnly.profiles.find((p) => p.name === "scout")!.source, "user");
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("createLfLineParser splits strictly on LF and preserves U+2028/U+2029 inside JSON strings", () => {
	const lines: string[] = [];
	const parser = runnerMod.createLfLineParser((line) => lines.push(line));
	const payload = JSON.stringify({ type: "text", text: "hello\u2028world\u2029ok" });
	parser.push(Buffer.from(payload.slice(0, 15), "utf8"));
	parser.push(Buffer.from(`${payload.slice(15)}\r\n{"type":"done"}\n`, "utf8"));
	parser.flush();

	assert.equal(lines.length, 2);
	assert.deepEqual(JSON.parse(lines[0]!), { type: "text", text: "hello\u2028world\u2029ok" });
	assert.deepEqual(JSON.parse(lines[1]!), { type: "done" });
});

test("buildChildArgs enforces depth/tool exclusions, --no-approve, --no-mcp, mcp+tools, and safe -- Task: prefix", () => {
	const args1 = runnerMod.buildChildArgs(
		{
			task: "@file-like -flag prompt",
			agent: "scout",
			cwd: "/tmp",
			model: "litellm/gemini-4-neon",
			thinking: "medium",
			tools: ["read", "code_search", "subagent", "elevate", "gpg_unlock"],
			mcp: false,
			timeoutSec: 600,
			untrustedCwd: true,
		},
		"/tmp/prompt.md",
	);
	assert.ok(args1.includes("--mode"));
	assert.ok(args1.includes("--print"));
	assert.ok(args1.includes("--no-session"));
	assert.ok(args1.includes("--no-approve"));
	assert.ok(args1.includes("--no-mcp"));
	const toolsIdx = args1.indexOf("--tools");
	assert.equal(args1[toolsIdx + 1], "read,code_search");
	const exclIdx = args1.indexOf("--exclude-tools");
	assert.equal(args1[exclIdx + 1], types.EXCLUDED_CHILD_TOOLS.join(","));
	assert.equal(args1[args1.length - 2], "--");
	assert.equal(args1[args1.length - 1], "Task: @file-like -flag prompt");

	// When mcp: true with explicit tools allowlist, codemode & tool_search are auto-included.
	const args2 = runnerMod.buildChildArgs({
		task: "query vault",
		agent: "researcher",
		cwd: "/tmp",
		model: "litellm/gemini-4-neon:low",
		thinking: "high",
		tools: ["read"],
		mcp: true,
		timeoutSec: 600,
		untrustedCwd: false,
	});
	assert.ok(!args2.includes("--no-mcp"));
	assert.ok(!args2.includes("--no-approve"));
	assert.ok(!args2.includes("--thinking")); // model already has `:low`
	const toolsIdx2 = args2.indexOf("--tools");
	assert.equal(args2[toolsIdx2 + 1], "read,codemode,tool_search");
});

test("resolveModelAndThinking inherits parent thinking only when model is not overridden", () => {
	const inherited = runnerMod.resolveModelAndThinking({
		parentModel: "litellm/gemini-4-neon",
		parentThinking: "high",
	});
	assert.deepEqual(inherited, { model: "litellm/gemini-4-neon", thinking: "high" });

	const overridden = runnerMod.resolveModelAndThinking({
		callModel: "litellm/gemini-3.8-flash",
		parentModel: "litellm/gemini-4-neon",
		parentThinking: "high",
	});
	assert.deepEqual(overridden, { model: "litellm/gemini-3.8-flash", thinking: undefined });

	const explicitBoth = runnerMod.resolveModelAndThinking({
		callModel: "litellm/gemini-4-carbon",
		callThinking: "medium",
		parentModel: "litellm/gemini-4-neon",
		parentThinking: "high",
	});
	assert.deepEqual(explicitBoth, { model: "litellm/gemini-4-carbon", thinking: "medium" });
});

test("resolveParentModelAndThinking unwraps virtual parent models to the latest healthy physical response", () => {
	assert.deepEqual(
		runnerMod.resolveParentModelAndThinking(
			{ api: "openai-completions", provider: "litellm", id: "gemini-4-neon" },
			[],
			"medium",
		),
		{ parentModel: "litellm/gemini-4-neon", parentThinking: "medium" },
	);
	assert.deepEqual(
		runnerMod.resolveParentModelAndThinking(
			{ api: "pi-virtual", provider: "pi", id: "orchestrator" },
			[],
			"high",
		),
		{ parentModel: undefined, parentThinking: undefined },
	);
	const branch = [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: {
				role: "assistant",
				api: "openai-completions",
				provider: "litellm",
				model: "gemini-helium",
				thinkingLevel: "low",
				stopReason: "toolUse",
				content: [],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: 1,
			},
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-01-01T00:00:01.000Z",
			message: {
				role: "assistant",
				api: "openai-completions",
				provider: "litellm",
				model: "gemini-4-neon",
				thinkingLevel: "high",
				stopReason: "error",
				content: [],
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				timestamp: 2,
			},
		},
	] as never;
	assert.deepEqual(
		runnerMod.resolveParentModelAndThinking(
			{ api: "pi-virtual", provider: "pi", id: "orchestrator" },
			branch,
			"high",
		),
		{ parentModel: "litellm/gemini-helium", parentThinking: "low" },
	);
});

test("substitutePrevious preserves $& and $$ sequences verbatim", () => {
	const out = runnerMod.substitutePrevious("Fix: {previous} / again: {previous}", "price $$10 and $& match");
	assert.equal(out, "Fix: price $$10 and $& match / again: price $$10 and $& match");
});

test("applyJsonEvent tracks live thinking, tools, streaming text, usage, and usage-footer:cost:v1", () => {
	const run = makeLiveRun();

	assert.equal(runnerMod.applyJsonEvent(run, { type: "session", id: "abc" }, 1001), false);
	assert.equal(
		runnerMod.applyJsonEvent(
			run,
			{ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } },
			1010,
		),
		true,
	);
	assert.equal(run.phase, "thinking");

	runnerMod.applyJsonEvent(
		run,
		{
			type: "tool_execution_start",
			toolCallId: "tc1",
			toolName: "read",
			args: { path: "home/cli/pi.nix", offset: 1, limit: 40 },
		},
		1050,
	);
	assert.equal(run.phase, "tool");
	assert.equal(run.toolCount, 1);
	assert.match(run.currentAction, /^read home\/cli\/pi\.nix/);

	runnerMod.applyJsonEvent(
		run,
		{
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "read",
			isError: false,
			durationMs: 42,
			result: { content: [{ type: "text", text: "file contents" }] },
		},
		1092,
	);
	assert.equal(run.activeTools.size, 0);
	assert.equal(run.timeline[0]!.status, "done");
	assert.equal(run.timeline[0]!.durationMs, 42);

	runnerMod.applyJsonEvent(
		run,
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Done!" } },
		1100,
	);
	assert.equal(run.phase, "writing");
	assert.equal(run.liveText, "Done!");

	runnerMod.applyJsonEvent(
		run,
		{
			type: "message_end",
			message: {
				role: "assistant",
				provider: "litellm",
				model: "gemini-4-neon",
				stopReason: "stop",
				content: [{ type: "text", text: "Final answer" }],
				usage: { input: 500, output: 120, cacheRead: 200, cacheWrite: 0, totalTokens: 820, cost: { total: 0 } },
			},
		},
		1150,
	);
	assert.equal(run.usage.turns, 1);
	assert.equal(run.usage.input, 500);
	assert.equal(run.usage.contextTokens, 820);
	assert.equal(run.finalText, "Final answer");

	// LiteLLM gateway cost arrives via usage-footer:cost:v1 custom entry.
	runnerMod.applyJsonEvent(
		run,
		{
			type: "entry_appended",
			entry: { type: "custom", customType: types.COST_ENTRY_TYPE, data: { cost: 0.0125 } },
		},
		1160,
	);
	assert.equal(run.usage.cost, 0.0125);

	// Gateway cost override replaces a prior catalog estimate without double-counting.
	runnerMod.applyJsonEvent(
		run,
		{
			type: "entry_appended",
			entry: { type: "custom", customType: types.COST_ENTRY_TYPE, data: { cost: 0.02, replacedCost: 0.0125 } },
		},
		1170,
	);
	assert.ok(Math.abs(run.usage.cost - 0.02) < 1e-9);
});

test("runSubagentProcess streams real child JSONL events, supports per-run cancel, and enforces timeout", async () => {
	const mockScript = `
const mode = process.env.MOCK_MODE || "ok";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
write({ type: "session", version: 3, id: "s1" });
write({ type: "agent_start" });
write({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "echo hi" } });
if (mode === "sleep") {
  setTimeout(() => process.exit(0), 30000);
} else if (mode === "fail") {
  process.stderr.write("boom on stderr\\n");
  process.exit(2);
} else {
  setTimeout(() => {
    write({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false, durationMs: 15, result: { content: [{ type: "text", text: "hi" }] } });
    write({ type: "message_end", message: { role: "assistant", provider: "litellm", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "depth=" + process.env.PI_SUBAGENT_DEPTH }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } } } });
    write({ type: "entry_appended", entry: { type: "custom", customType: "usage-footer:cost:v1", data: { cost: 0.005 } } });
    process.exit(0);
  }, 20);
}
`;
	const runOk = makeLiveRun({ id: 10 });
	await runnerMod.runSubagentProcess(
		runOk,
		{
			task: "hello",
			agent: "scout",
			cwd: process.cwd(),
			mcp: false,
			timeoutSec: 10,
			untrustedCwd: false,
		},
		{
			env: { ...process.env, MOCK_MODE: "ok", PI_SUBAGENT_DEPTH: "0" },
			invocationOverride: () => ({ command: process.execPath, args: ["-e", mockScript] }),
		},
	);
	assert.equal(runOk.status, "done");
	assert.equal(runOk.finalText, "depth=1");
	assert.equal(runOk.usage.cost, 0.005);
	assert.equal(runOk.timeline.length, 1);

	// Per-run cancel via run.cancel()
	const runCancel = makeLiveRun({ id: 11 });
	let cancelTriggered = false;
	await runnerMod.runSubagentProcess(
		runCancel,
		{
			task: "slow task",
			agent: "worker",
			cwd: process.cwd(),
			mcp: false,
			timeoutSec: 30,
			untrustedCwd: false,
		},
		{
			env: { ...process.env, MOCK_MODE: "sleep" },
			invocationOverride: () => ({ command: process.execPath, args: ["-e", mockScript] }),
			killEscalationMs: 200,
			onEvent: () => {
				if (!cancelTriggered && runCancel.phase === "tool" && runCancel.cancel) {
					cancelTriggered = true;
					runCancel.cancel();
				}
			},
		},
	);
	assert.equal(runCancel.status, "aborted");

	// Timeout enforcement
	const runTimeout = makeLiveRun({ id: 12 });
	await runnerMod.runSubagentProcess(
		runTimeout,
		{
			task: "hangs",
			agent: "worker",
			cwd: process.cwd(),
			mcp: false,
			timeoutSec: 0.15,
			untrustedCwd: false,
		},
		{
			env: { ...process.env, MOCK_MODE: "sleep" },
			invocationOverride: () => ({ command: process.execPath, args: ["-e", mockScript] }),
			killEscalationMs: 150,
		},
	);
	assert.equal(runTimeout.status, "timeout");
});

test("createDockWidget renders active runs, overflow indicator, and handles narrow width", () => {
	const tui = makeFakeTui(24);
	const theme = makeTheme();
	const runs = Array.from({ length: 8 }, (_, i) =>
		makeLiveRun({
			id: i + 1,
			agent: i % 2 === 0 ? "scout" : "reviewer",
			task: `Inspect module ${i + 1}`,
			currentAction: `read file${i + 1}.ts`,
			startedAt: 1000,
			toolCount: i,
		}),
	);
	let inspected: number | undefined = -1;
	const dock = uiMod.createDockWidget(tui, theme, () => runs, (id) => {
		inspected = id;
	}, () => 4500);

	const rendered = dock.render(92).map((line) => stripTerminalSequences(line));
	assert.ok(rendered.length >= 6);
	assert.match(rendered[1]!, /Subagents \(8 active\)/);
	assert.match(rendered.join("\n"), /\+2 more active/);
	for (const line of rendered) {
		assert.ok(visibleWidth(line) <= 92);
	}

	// Clicking row index 2 selects run #1
	dock.handleMouse?.({ type: "click", button: "left", x: 5, y: 2 } as any);
	assert.equal(inspected, 1);

	// Narrow fallback
	const narrow = dock.render(22);
	assert.equal(narrow.length, 1);
	dock.handleMouse?.({ type: "click", button: "left", x: 2, y: 0 } as any);
	assert.equal(inspected, undefined);
});

test("SubagentInspectorOverlay navigates runs, switches tabs, cancels active run, and closes cleanly", () => {
	const tui = makeFakeTui(30);
	const theme = makeTheme();
	let cancelledId: number | undefined;
	let closed = false;
	let disposed = false;

	const runs = [
		makeLiveRun({
			id: 1,
			agent: "scout",
			status: "running",
			phase: "tool",
			currentAction: "read pi.nix",
			timeline: [{ id: "t1", name: "read", summary: "read pi.nix", status: "running", startedAt: 1000 }],
			liveText: "Streaming text here",
			stderr: "warn line",
		}),
		makeLiveRun({
			id: 2,
			agent: "reviewer",
			status: "done",
			phase: "done",
			endedAt: 5000,
			finalText: "Looks good",
		}),
	];

	const overlay = new uiMod.SubagentInspectorOverlay({
		tui,
		theme,
		getRuns: () => runs,
		subscribe: () => () => {},
		onCancelRun: (id) => {
			cancelledId = id;
			return true;
		},
		done: () => {
			closed = true;
		},
		onDispose: () => {
			disposed = true;
		},
		nowFn: () => 4000,
	});

	const view1 = overlay.render(84).map((l) => stripTerminalSequences(l)).join("\n");
	assert.match(view1, /Subagent Inspector/);
	assert.match(view1, /#1 scout/);
	assert.match(view1, /read pi\.nix/);

	// Switch to Output tab (`2`)
	overlay.handleInput("2");
	const viewOut = overlay.render(84).map((l) => stripTerminalSequences(l)).join("\n");
	assert.match(viewOut, /Streaming text here/);

	// Cancel active run (`x`)
	overlay.handleInput("x");
	assert.equal(cancelledId, 1);

	// Select next run (`down`)
	overlay.handleInput("\x1b[B");
	const view2 = overlay.render(84).map((l) => stripTerminalSequences(l)).join("\n");
	assert.match(view2, /Looks good/);

	// Close with Alt+A (`\x1ba`)
	overlay.handleInput("\x1ba");
	assert.equal(closed, true);
	assert.equal(disposed, true);
});

test("extension enforces depth-1 skip, parallel partial results, chain fail-fast, cost rollup, and branch restore", async () => {
	// Depth >= 1 registers nothing.
	let registeredTools = 0;
	const childApi: any = {
		registerTool: () => registeredTools++,
		registerCommand: () => {},
		registerShortcut: () => {},
		on: () => {},
		appendEntry: () => {},
		getThinkingLevel: () => "medium",
	};
	extMod.createSubagentExtension({ env: { PI_SUBAGENT_DEPTH: "1" } })(childApi);
	assert.equal(registeredTools, 0);

	// Depth 0 registers tool, command, shortcut, and executes parallel + chain + cost rollup.
	let toolDef: any;
	const appendedEntries: { type: string; data: any }[] = [];
	const handlers = new Map<string, (...args: any[]) => void>();
	const widgets = new Map<string, any>();

	const fakeApi: any = {
		registerTool: (def: any) => {
			toolDef = def;
		},
		registerCommand: () => {},
		registerShortcut: () => {},
		on: (event: string, fn: any) => handlers.set(event, fn),
		appendEntry: (type: string, data: any) => appendedEntries.push({ type, data }),
		getThinkingLevel: () => "medium",
	};

	const fakeCtx: any = {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		model: { provider: "litellm", id: "gemini-4-neon" },
		isProjectTrusted: () => true,
		sessionManager: {
			getBranch: () => [],
		},
		ui: {
			setWidget: (key: string, val: any) => widgets.set(key, val),
			confirm: async () => true,
			notify: () => {},
			custom: async () => {},
		},
	};

	const extension = extMod.createSubagentExtension({
		env: {},
		runProcess: async (run, spec) => {
			run.status = "running";
			if (spec.task.includes("FAIL")) {
				run.status = "failed";
				run.phase = "failed";
				run.errorMessage = "intentional failure";
			} else {
				run.status = "done";
				run.phase = "done";
				run.finalText = `result:${spec.task}`;
				run.usage.turns = 1;
				run.usage.cost = 0.02;
			}
			run.endedAt = run.startedAt + 50;
			return run;
		},
	});
	extension(fakeApi);
	assert.ok(toolDef);
	assert.equal(toolDef.name, "subagent");

	// Parallel with 1 success + 1 failure preserves partial results and sets isError = false
	const parRes = await toolDef.execute(
		"call-1",
		{ tasks: [{ task: "ok-one" }, { task: "FAIL-two" }] },
		undefined,
		undefined,
		fakeCtx,
	);
	assert.equal(parRes.isError, false);
	assert.equal(parRes.details.runs.length, 2);
	assert.match(parRes.content[0].text, /1\/2 succeeded/);
	assert.equal(appendedEntries.length, 1);
	assert.equal(appendedEntries[0]!.type, types.COST_ENTRY_TYPE);
	assert.equal(appendedEntries[0]!.data.cost, 0.02);

	// Chain substitutes {previous} and stops early on failure
	const chainRes = await toolDef.execute(
		"call-2",
		{ chain: [{ task: "step1" }, { task: "FAIL-{previous}" }, { task: "step3-never-runs" }] },
		undefined,
		undefined,
		fakeCtx,
	);
	assert.equal(chainRes.isError, true);
	assert.equal(chainRes.details.runs.length, 2);
	assert.equal(chainRes.details.runs[1].task, "FAIL-result:step1");

	// Dock unmounted once idle
	assert.equal(widgets.get(types.DOCK_WIDGET_KEY), undefined);

	// Branch reconstruction restores historical Subagent Runs from toolResult details
	const store = new extMod.SubagentStore();
	store.reconstructFromBranch([
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "subagent",
				content: [{ type: "text", text: "ok" }],
				details: parRes.details,
				isError: false,
				timestamp: Date.now(),
			},
		} as any,
	]);
	assert.equal(store.getAll().length, 2);
	assert.equal(store.getAll()[0]!.id, parRes.details.runs[0]!.id);
});

test("background mode launches async runs, delivers follow-up messages, and supports status/wait/cancel", async () => {
	let toolDef: any;
	const sentMessages: { message: any; options: any }[] = [];
	const resolvers = new Map<number, () => void>();
	let msgRendererRegistered = false;

	const fakeApi: any = {
		registerTool: (def: any) => {
			toolDef = def;
		},
		registerCommand: () => {},
		registerShortcut: () => {},
		registerMessageRenderer: (type: string) => {
			if (type === types.BG_RESULT_MESSAGE_TYPE) msgRendererRegistered = true;
		},
		on: () => {},
		appendEntry: () => {},
		sendMessage: (message: any, options: any) => sentMessages.push({ message, options }),
		getThinkingLevel: () => "medium",
	};

	const fakeCtx: any = {
		cwd: process.cwd(),
		mode: "tui",
		hasUI: true,
		model: { provider: "litellm", id: "gemini-4-neon" },
		isProjectTrusted: () => true,
		sessionManager: { getBranch: () => [] },
		ui: {
			setWidget: () => {},
			confirm: async () => true,
			notify: () => {},
			custom: async () => {},
		},
	};

	const extension = extMod.createSubagentExtension({
		env: {},
		runProcess: async (run, spec) => {
			run.status = "running";
			run.phase = "thinking";
			let aborted = false;
			await new Promise<void>((resolve) => {
				run.cancel = () => {
					aborted = true;
					resolve();
				};
				resolvers.set(run.id, resolve);
			});
			run.cancel = undefined;
			run.endedAt = Date.now();
			if (aborted) {
				run.status = "aborted";
				run.phase = "aborted";
				run.errorMessage = "Cancelled";
			} else {
				run.status = "done";
				run.phase = "done";
				run.finalText = `bg-done:${spec.task}`;
			}
			return run;
		},
	});
	extension(fakeApi);
	assert.equal(msgRendererRegistered, true);

	// 1. Background run delivers follow-up message automatically when not waited on
	const launch1 = await toolDef.execute(
		"bg-1",
		{ task: "auto-deliver", background: true },
		undefined,
		undefined,
		fakeCtx,
	);
	assert.equal(launch1.isError, undefined);
	const id1 = launch1.details.runs[0].id;
	assert.equal(launch1.details.background, true);

	const status1 = await toolDef.execute("bg-status", { action: "status", runIds: [id1] }, undefined, undefined, fakeCtx);
	assert.match(status1.content[0].text, /\[bg\] \[running\]/);

	resolvers.get(id1)!();
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(sentMessages.length, 1);
	assert.equal(sentMessages[0]!.message.customType, types.BG_RESULT_MESSAGE_TYPE);
	assert.equal(sentMessages[0]!.options.deliverAs, "followUp");
	assert.equal(sentMessages[0]!.options.triggerTurn, true);
	assert.match(sentMessages[0]!.message.content, /bg-done:auto-deliver/);

	// 2. Background run awaited via action="wait" returns directly and suppresses duplicate follow-up
	const launch2 = await toolDef.execute(
		"bg-2",
		{ task: "waited-task", background: true },
		undefined,
		undefined,
		fakeCtx,
	);
	const id2 = launch2.details.runs[0].id;
	const waitPromise = toolDef.execute("bg-wait", { action: "wait", runIds: [id2] }, undefined, undefined, fakeCtx);
	setTimeout(() => resolvers.get(id2)!(), 15);
	const waitRes = await waitPromise;
	assert.equal(waitRes.isError, false);
	assert.match(waitRes.content[0].text, /bg-done:waited-task/);
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(sentMessages.length, 1, "waited background run must not emit duplicate follow-up message");

	// 3. Background run cancelled via action="cancel"
	const launch3 = await toolDef.execute(
		"bg-3",
		{ task: "to-cancel", background: true },
		undefined,
		undefined,
		fakeCtx,
	);
	const id3 = launch3.details.runs[0].id;
	const cancelRes = await toolDef.execute("bg-cancel", { action: "cancel", runIds: [id3] }, undefined, undefined, fakeCtx);
	assert.match(cancelRes.content[0].text, /Cancelled 1 active/);

	// 4. Branch reconstruction deduplicates launch stub against custom_message completion
	const store = new extMod.SubagentStore();
	store.reconstructFromBranch([
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: {
				role: "toolResult",
				toolCallId: "bg-1",
				toolName: "subagent",
				content: [{ type: "text", text: "started" }],
				details: launch1.details,
				isError: false,
				timestamp: Date.now(),
			},
		} as any,
		{
			type: "custom_message",
			id: "m2",
			parentId: "m1",
			timestamp: new Date().toISOString(),
			customType: types.BG_RESULT_MESSAGE_TYPE,
			content: "finished",
			display: true,
			details: sentMessages[0]!.message.details,
		} as any,
	]);
	assert.equal(store.getAll().length, 1);
	assert.equal(store.getAll()[0]!.status, "done");
	assert.equal(store.getAll()[0]!.finalText, "bg-done:auto-deliver");
});

test("real Pi loadExtensions loads subagent directory extension with zero spawns and registers tool/command/shortcut", async (t) => {
	if (!modules) {
		t.skip("PI_EXTENSION_NODE_MODULES not set");
		return;
	}
	const prevDepth = process.env.PI_SUBAGENT_DEPTH;
	process.env.PI_SUBAGENT_DEPTH = "0";
	t.after(() => {
		if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = prevDepth;
	});
	let spawns = 0;
	const originalSpawn = cp.spawn;
	(cp as any).spawn = () => {
		spawns++;
		throw new Error("Factory load must not spawn children");
	};
	syncBuiltinESMExports();
	try {
		const { loadExtensions } = await import(
			pathToFileURL(path.join(modules, "@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")).href
		);
		const entryPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.ts");
		const result = await loadExtensions([entryPath], process.cwd());
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
		const ext = result.extensions[0]!;
		assert.equal(ext.tools.has("subagent"), true);
		assert.equal(ext.commands.has("subagents"), true);
		assert.equal(ext.shortcuts.has("alt+a"), true);
		assert.equal(spawns, 0);
	} finally {
		(cp as any).spawn = originalSpawn;
		syncBuiltinESMExports();
	}
});

test("guardrail: every Pi extension tool using TUI overlays or widgets is listed in EXCLUDED_CHILD_TOOLS", () => {
	const extensionsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	const excluded = new Set<string>(types.EXCLUDED_CHILD_TOOLS);
	const discoveredInteractiveTools: string[] = [];

	const scanDir = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "node_modules" || entry.name === "lib") continue;
				scanDir(full);
				continue;
			}
			if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
			const src = fs.readFileSync(full, "utf8");
			if (!/\bui\.(custom|setWidget)(?:<[^>]*>)?\s*\(/.test(src)) continue;
			for (const match of src.matchAll(/\bregisterTool(?:<[^>]*>)?\s*\(\s*\{[\s\S]{0,240}?\bname\s*:\s*["']([^"']+)["']/g)) {
				const toolName = match[1]!;
				discoveredInteractiveTools.push(toolName);
				assert.ok(
					excluded.has(toolName),
					`Interactive TUI tool "${toolName}" in ${path.relative(extensionsRoot, full)} must be listed in EXCLUDED_CHILD_TOOLS`,
				);
			}
		}
	};

	scanDir(extensionsRoot);
	assert.deepEqual(discoveredInteractiveTools.sort(), [
		"ask_user",
		"elevate",
		"gpg_unlock",
		"session_search",
		"subagent",
		"tyler_vault_action",
		"tyler_vault_status",
		"work_plan",
	]);
});

test("subagent worktree isolation creates isolated worktrees, auto-removes clean runs, keeps dirty runs, and shares chain worktrees", async () => {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-wt-"));
	const gitEnv = {
		...process.env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_AUTHOR_NAME: "Test",
		GIT_AUTHOR_EMAIL: "test@example.com",
		GIT_COMMITTER_NAME: "Test",
		GIT_COMMITTER_EMAIL: "test@example.com",
	};
	cp.execFileSync("git", ["init", "-b", "main"], { cwd: repo, env: gitEnv });
	fs.writeFileSync(path.join(repo, "README.md"), "base\n", "utf8");
	cp.execFileSync("git", ["add", "."], { cwd: repo, env: gitEnv });
	cp.execFileSync("git", ["commit", "-m", "init"], { cwd: repo, env: gitEnv });
	const realRepo = fs.realpathSync(repo);

	let toolDef: any;
	const fakeApi: any = {
		registerTool: (def: any) => { toolDef = def; },
		registerCommand: () => {},
		registerShortcut: () => {},
		registerMessageRenderer: () => {},
		on: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		getThinkingLevel: () => "medium",
	};
	const fakeCtx: any = {
		cwd: realRepo,
		mode: "tui",
		hasUI: true,
		model: { provider: "litellm", id: "gemini-4-neon" },
		isProjectTrusted: () => true,
		sessionManager: { getBranch: () => [] },
		ui: {
			setWidget: () => {},
			confirm: async () => true,
			notify: () => {},
			custom: async () => {},
		},
	};

	const seenCwds: string[] = [];
	const extension = extMod.createSubagentExtension({
		env: {},
		runProcess: async (run, spec) => {
			seenCwds.push(spec.cwd);
			if (spec.task.includes("DIRTY")) {
				fs.writeFileSync(path.join(spec.cwd, "changed.txt"), "hello\n", "utf8");
			}
			if (spec.task.includes("STEP1")) {
				fs.writeFileSync(path.join(spec.cwd, "step1.txt"), "from-step1\n", "utf8");
			}
			if (spec.task.includes("STEP2")) {
				assert.ok(fs.existsSync(path.join(spec.cwd, "step1.txt")), "chain step 2 must see step 1 edits");
			}
			run.status = "done";
			run.phase = "done";
			run.exitCode = 0;
			run.finalText = `ok:${spec.task}`;
			run.endedAt = Date.now();
			return run;
		},
	});
	extension(fakeApi);

	try {
		// 1. Clean single run -> auto-removed
		const cleanRes = await toolDef.execute("wt-1", { task: "clean", worktree: true, label: "check" }, undefined, undefined, fakeCtx);
		assert.equal(cleanRes.isError, false);
		assert.equal(cleanRes.details.runs[0].worktree.kept, false);
		assert.equal(fs.existsSync(cleanRes.details.runs[0].worktree.path), false);
		assert.match(cleanRes.content[0].text, /\[worktree\] clean .* auto-removed/);

		// 2. Dirty single run -> kept
		const dirtyRes = await toolDef.execute("wt-2", { task: "DIRTY", worktree: true, label: "impl" }, undefined, undefined, fakeCtx);
		assert.equal(dirtyRes.isError, false);
		assert.equal(dirtyRes.details.runs[0].worktree.kept, true);
		assert.equal(dirtyRes.details.runs[0].worktree.dirtyCount, 1);
		assert.equal(fs.existsSync(dirtyRes.details.runs[0].worktree.path), true);
		assert.match(dirtyRes.content[0].text, /\[worktree\] kept at/);

		// 3. Parallel tasks with top-level worktree: true -> distinct isolated worktrees
		seenCwds.length = 0;
		const parRes = await toolDef.execute(
			"wt-3",
			{ worktree: true, tasks: [{ task: "p1", label: "a" }, { task: "p2", label: "b" }] },
			undefined,
			undefined,
			fakeCtx,
		);
		assert.equal(parRes.isError, false);
		assert.equal(new Set(seenCwds).size, 2);
		assert.ok(seenCwds.every((c) => c.startsWith(path.join(realRepo, ".worktrees"))));

		// 4. Chain with top-level worktree: true -> shared worktree across steps, kept when dirty
		seenCwds.length = 0;
		const chainRes = await toolDef.execute(
			"wt-4",
			{ worktree: true, chain: [{ task: "STEP1" }, { task: "STEP2" }] },
			undefined,
			undefined,
			fakeCtx,
		);
		assert.equal(chainRes.isError, false);
		assert.equal(seenCwds.length, 2);
		assert.equal(seenCwds[0], seenCwds[1]);
		assert.equal(chainRes.details.runs[1].worktree.kept, true);
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

test("parseAgentProfile parses valid timeoutSec and ignores invalid or out-of-range values", () => {
	const validMin = profilesMod.parseAgentProfile(
		"---\nname: a\ndescription: d\ntimeoutSec: 5\n---\nBody",
		"/tmp/a.md",
		"user",
	);
	assert.equal(validMin?.timeoutSec, 5);

	const validMax = profilesMod.parseAgentProfile(
		"---\nname: b\ndescription: d\ntimeoutSec: 3600\n---\nBody",
		"/tmp/b.md",
		"user",
	);
	assert.equal(validMax?.timeoutSec, 3600);

	for (const bad of ["4", "3601", "0", "-10", "12.5", "120s", "abc", ""]) {
		const p = profilesMod.parseAgentProfile(
			`---\nname: bad\ndescription: d\ntimeoutSec: ${bad}\n---\nBody`,
			"/tmp/bad.md",
			"user",
		);
		assert.equal(p?.timeoutSec, undefined, `expected timeoutSec=${JSON.stringify(bad)} to be ignored`);
	}
});

test("resolveDefaultTimeoutSec follows call > profile > slow-model 1800 > 600 priority", () => {
	// Default non-slow model -> 600
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-neon", undefined, undefined), 600);
	assert.equal(runnerMod.resolveDefaultTimeoutSec(undefined, undefined, undefined), 600);

	// Slow reasoning models -> 1800
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-carbon", undefined, undefined), 1800);
	// Worker profile or worktree isolation -> 1200
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-neon", undefined, undefined, { profileName: "worker" }), 1200);
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-neon", undefined, undefined, { worktree: true }), 1200);
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-carbon:high", undefined, undefined), 1800);
	assert.equal(runnerMod.resolveDefaultTimeoutSec("openai/o1", undefined, undefined), 1800);
	assert.equal(runnerMod.resolveDefaultTimeoutSec("openai/o3", undefined, undefined), 1800);
	assert.equal(runnerMod.resolveDefaultTimeoutSec("openai/gpt-5-pro", undefined, undefined), 1800);

	// Profile overrides slow-model and default
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-neon", 900, undefined), 900);
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-carbon", 450, undefined), 450);

	// Call overrides profile, slow-model, and default
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-carbon", 900, 120), 120);
	assert.equal(runnerMod.resolveDefaultTimeoutSec("litellm/gemini-4-neon", 900, 30), 30);
});

test("runner injects soft time-budget directive into appended system prompt and preserves partial output on timeout", async () => {
	const withoutBase = runnerMod.buildEffectiveSystemPrompt({ timeoutSec: 900 });
	assert.match(withoutBase, /\[Time budget: 900s — wrap up early/);

	const withBase = runnerMod.buildEffectiveSystemPrompt({
		systemPrompt: "Be thorough.",
		timeoutSec: 1800,
	});
	assert.ok(withBase.startsWith("Be thorough.\n\n[Time budget: 1800s"));

	let capturedPromptFileContent = "";
	const mockScript = `
const fs = require("node:fs");
const idx = process.argv.indexOf("--append-system-prompt");
const promptText = idx >= 0 ? fs.readFileSync(process.argv[idx + 1], "utf8") : "";
const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
write({ type: "session", version: 3, id: "s-timeout" });
write({ type: "agent_start" });
write({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Partial findings: " + promptText.split("\\n").pop() } });
setTimeout(() => process.exit(0), 30000);
`;
	const run = makeLiveRun({ id: 99 });
	await runnerMod.runSubagentProcess(
		run,
		{
			task: "inspect",
			agent: "reviewer",
			cwd: process.cwd(),
			mcp: false,
			systemPrompt: "Custom reviewer prompt",
			timeoutSec: 0.15,
			untrustedCwd: false,
		},
		{
			invocationOverride: (piArgs) => {
				const idx = piArgs.indexOf("--append-system-prompt");
				if (idx >= 0 && piArgs[idx + 1]) {
					capturedPromptFileContent = fs.readFileSync(piArgs[idx + 1]!, "utf8");
				}
				return { command: process.execPath, args: ["-e", mockScript, "--", ...piArgs] };
			},
			killEscalationMs: 150,
		},
	);
	assert.match(capturedPromptFileContent, /^Custom reviewer prompt\n\n\[Time budget: 0\.15s/);
	assert.equal(run.status, "timeout");
	assert.match(run.finalText, /Partial findings: \[Time budget: 0\.15s/);
});

test("formatReceiptLine trims #id and $cost when collapsed and preserves them when expanded", async () => {
	const uiMod = await import("./ui.ts");
	const theme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	} as never;
	const run = {
		id: 42,
		agent: "scout",
		source: "user" as const,
		task: "Inspect timeline rendering",
		cwd: "/repo",
		model: "litellm/gemini-helium",
		mcp: false,
		status: "done" as const,
		exitCode: 0,
		startedAt: 1000,
		endedAt: 4200,
		usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.0123, contextTokens: 150, turns: 2 },
		toolCount: 3,
		timeline: [],
		finalText: "ok",
		stderr: "",
	};
	const collapsed = uiMod.formatReceiptLine(run, theme, false);
	assert.doesNotMatch(collapsed, /#42/);
	assert.doesNotMatch(collapsed, /\$0\.012/);
	assert.match(collapsed, /scout/);
	assert.match(collapsed, /3 tools/);

	const expanded = uiMod.formatReceiptLine(run, theme, true);
	assert.match(expanded, /#42/);
	assert.match(expanded, /\$0\.012/);
	assert.match(expanded, /scout \(user\)/);
});
