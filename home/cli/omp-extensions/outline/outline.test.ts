import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOutlineOverlayController, formatTurnMetaLine } from "./controller.ts";
import {
	OutlineLiveServer,
	buildHerdrOutlinePayload,
	detectOutlineHost,
	findExistingTernTspBlock,
	getTernOutlinePanePath,
	removeTernOutlineDataIfOwned,
	renderOutlineHtml,
	resolveTernTspBin,
	writeTernOutlineData,
} from "../../outline-ext/host.ts";
import {
	OUTLINE_ENTRY_KEY,
	buildOutlinePrompt,
	countToolErrors,
	extractHashlinePaths,
	extractTurns,
	filterOutlineTurns,
	flattenToolErrors,
	formatCost,
	formatDuration,
	formatTokens,
	parseOutlineResponse,
	resolveOutlineReasoning,
	resolveOutlineTurns,
	isLocalOutlineModel,
	selectOutlineModel,
	selectOutlineModels,
	stripPathSelector,
	stripTerminalSequences,
	sumSessionUsage,
	summarizeSessionTiming,
	summarizeTurnDeterministic,
} from "../../outline-ext/model.ts";
import { createOutlineExtension, isMainAgentContext } from "./runtime.ts";

const sampleBranch = [
	{
		type: "message",
		id: "u1",
		message: {
			role: "user",
			content: "Can you port the outline plugin from Pi to OMP?",
			timestamp: 1700000000000,
		},
	},
	{
		type: "message",
		id: "a1",
		message: {
			role: "assistant",
			timestamp: 1700000008000,
			content: [
				{ type: "toolCall", id: "c1", name: "read", arguments: { path: "home/cli/omp.nix:335-405" } },
				{ type: "toolCall", id: "c2", name: "grep", arguments: { pattern: "omp-extensions" } },
				{
					type: "text",
					text: "- Inspected OMP extension API\n- Verified modelRegistry auth and JSX overlay",
				},
			],
			usage: {
				input: 1000,
				output: 250,
				cacheRead: 4000,
				cacheWrite: 0,
				cost: { total: 0.014 },
			},
		},
	},
	{
		type: "message",
		id: "u2",
		message: {
			role: "user",
			content: "Now wire it into omp.nix and add tests.",
			timestamp: 1700000200000,
		},
	},
	{
		type: "message",
		id: "a2",
		message: {
			role: "assistant",
			timestamp: 1700000212000,
			content: [
				{
					type: "toolCall",
					id: "c3",
					name: "edit",
					arguments: {
						input:
							"[home/cli/omp.nix#DCE6]\nPUT >357:\n+      \".omp/agent/extensions/outline\".source = ./omp-extensions/outline;\n[flake.nix#2F2B]\nPUT >1429:\n+          omp-outline = ...;",
					},
				},
				{
					type: "toolCall",
					id: "c4",
					name: "write",
					arguments: { path: "/repo/home/cli/omp-extensions/outline/model.ts" },
				},
				{ type: "text", text: "Wired outline extension into omp.nix and flake.nix checks." },
			],
		},
	},
];

test("extractHashlinePaths and stripPathSelector handle OMP hashline edits and read selectors", () => {
	assert.deepEqual(
		extractHashlinePaths(
			"[src/a.ts#A1B2]\nPUT 1.=2:\n+hello\n[src/b.ts#FF00]\nMV \"src/c name.ts\"\n",
		),
		["src/a.ts", "src/b.ts", "src/c name.ts"],
	);
	assert.equal(stripPathSelector("home/cli/omp.nix:335-405"), "home/cli/omp.nix");
	assert.equal(stripPathSelector("notes.txt:raw:2-4"), "notes.txt");
	assert.equal(stripPathSelector("notes.txt:5-16,960-973"), "notes.txt");
	assert.equal(stripPathSelector("https://example.com:8443/foo"), "https://example.com:8443/foo");
	assert.equal(stripTerminalSequences("\x1b[31merr\x1b[0m \x1b]7501;state=clear\x1b\\ok"), "err ok");
});

test("extractTurns parses OMP hashline edits, read selectors, cache hits, timing, and gaps", () => {
	const turns = extractTurns(sampleBranch, "/repo");
	assert.equal(turns.length, 2);
	assert.equal(turns[0]!.userEntryId, "u1");
	assert.equal(turns[0]!.tools[0]?.detail, "home/cli/omp.nix");
	assert.equal(turns[0]!.tools[1]?.detail, "/omp-extensions/");
	assert.equal(turns[0]!.durationMs, 8000);
	assert.equal(turns[0]!.tokens, 5250);
	assert.equal(turns[0]!.cacheHitPct, 80);
	assert.equal(turns[0]!.costUsd, 0.014);

	assert.equal(turns[1]!.userEntryId, "u2");
	assert.equal(turns[1]!.gapMs, 192000);
	assert.equal(turns[1]!.tools[0]?.detail, "home/cli/omp.nix (+1)");
	assert.deepEqual(turns[1]!.touchedFiles, [
		"home/cli/omp.nix",
		"flake.nix",
		"home/cli/omp-extensions/outline/model.ts",
	]);
});

test("extractTurns captures toolResult errors and renders them across Herdr and HTML payloads", () => {
	const branchWithError = [
		{
			type: "message",
			id: "u1",
			message: { role: "user", content: "Check the PR status", timestamp: 1700000000000 },
		},
		{
			type: "message",
			id: "a1",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "gh pr view 42" } }],
			},
		},
		{
			type: "message",
			id: "tr1",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: "\x1b[31mPull request #42 not found\x1b[0m\nTry gh pr list" }],
				timestamp: 1700000002000,
			},
		},
	];

	const turns = extractTurns(branchWithError, "/repo");
	assert.equal(turns.length, 1);
	assert.equal(turns[0]!.hasError, true);
	assert.equal(turns[0]!.toolErrors.length, 1);
	assert.equal(turns[0]!.toolErrors[0]!.tool, "bash");
	assert.equal(turns[0]!.toolErrors[0]!.target, "gh pr view 42");
	assert.match(turns[0]!.toolErrors[0]!.snippet, /Pull request #42 not found/);
	assert.match(turns[0]!.toolErrors[0]!.output, /Try gh pr list/);

	const resolved = resolveOutlineTurns(turns, {});
	assert.equal(countToolErrors(resolved), 1);
	assert.equal(flattenToolErrors(resolved).length, 1);
	assert.equal(filterOutlineTurns(resolved, "#42").length, 1);

	const herdr = buildHerdrOutlinePayload(resolved, 1700000005000);
	assert.equal(herdr.toolErrorCount, 1);
	assert.equal(herdr.turns[0]!.toolErrs, 1);

	const html = renderOutlineHtml(resolved, {
		sessionId: "sess-err",
		cwd: "/repo",
		updatedAt: 1700000005000,
		source: "omp",
	});
	assert.match(html, /OMP Outline/);
	assert.match(html, /✗1 err/);
	assert.match(html, /id="errors-btn">Errors \(1\)</);
	assert.match(html, /Tool Errors \(1\)/);
	assert.match(html, /Try gh pr list/);
});

test("summarizeSessionTiming respects OMP usageStats including subagentCost", () => {
	const turns = extractTurns(sampleBranch, "/repo");
	const resolved = resolveOutlineTurns(turns, {});
	const timing = summarizeSessionTiming(resolved, sampleBranch, {
		input: 50_000,
		output: 10_000,
		cacheRead: 200_000,
		cacheWrite: 0,
		cost: 0.45,
		subagentCost: 0.15,
	});
	assert.equal(timing.totalTokens, 260_000);
	assert.ok(Math.abs(timing.totalCostUsd - 0.6) < 1e-9);
	assert.match(timing.label, /260k tok/);
	assert.match(timing.label, /\$0\.60/);
	assert.equal(formatTokens(1_250_000), "1.25M");
	assert.equal(formatCost(0.002), "<$0.01");
	assert.equal(formatDuration(95_000), "1m 35s");
	assert.equal(sumSessionUsage([{ type: "model_usage", usage: { input: 100, output: 50 } }]).totalTokens, 150);
});

test("deterministic summary, prompt builder, LLM response parser, and model selection", () => {
	const turns = extractTurns(sampleBranch, "/repo");
	const det = summarizeTurnDeterministic(turns[0]!);
	assert.equal(det.source, "deterministic");
	assert.ok(det.bullets.some((b) => b.includes("Inspected OMP extension API")));

	const prompt = buildOutlinePrompt(turns);
	assert.match(prompt.messages[0]!.content[0]!.text, /id=u1/);
	assert.match(prompt.messages[0]!.content[0]!.text, /home\/cli\/omp\.nix/);

	const parsed = parseOutlineResponse(
		"```json\n" +
			JSON.stringify([
				{ id: "u1", topic: "Port outline to OMP", bullets: ["Checked OMP API", "Planned JSX overlay"] },
				{ id: "", topic: "Invalid" },
			]) +
			"\n```",
	);
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0]!.userEntryId, "u1");
	assert.equal(parsed[0]!.source, "llm");

	const models = [
		{ provider: "cursor", id: "gemini-4-neon", reasoning: true },
		{ provider: "litellm", id: "gemini-3.5-flash-lite", reasoning: false },
		{ provider: "litellm", id: "gemini-helium", reasoning: true },
		{ provider: "cursor", id: "gemini-helium", reasoning: true },
		{ provider: "llama-cpp", id: "local-default", reasoning: true, cost: { input: 0, output: 0 } },
		{ provider: "cursor", id: "gpt-6-luna", reasoning: true },
	];
	assert.equal(isLocalOutlineModel(models[4]!), true);
	assert.equal(isLocalOutlineModel(models[3]!), false);
	// Default auto chain prefers local LLM ($0) → Cursor Helium → LiteLLM Helium → other fast models.
	assert.deepEqual(
		selectOutlineModels(models, models[0], undefined).slice(0, 4).map((m) => `${m.provider}/${m.id}`),
		[
			"llama-cpp/local-default",
			"cursor/gemini-helium",
			"litellm/gemini-helium",
			"litellm/gemini-3.5-flash-lite",
		],
	);
	assert.equal(selectOutlineModel(models, models[0], undefined)?.id, "local-default");
	assert.equal(selectOutlineModel(models, models[0], "helium")?.provider, "cursor");
	assert.equal(selectOutlineModel(models, models[0], "off"), undefined);
	assert.equal(selectOutlineModel(models, models[0], "session")?.id, "gemini-4-neon");
	assert.equal(
		selectOutlineModel(models, models[0], "@tiny", (s) => (s === "@tiny" ? models[5] : undefined))?.id,
		"gpt-6-luna",
	);
	assert.deepEqual(
		selectOutlineModels(models, models[0], "local,litellm/gemini-helium").map((m) => `${m.provider}/${m.id}`),
		["llama-cpp/local-default", "litellm/gemini-helium"],
	);
	assert.equal(resolveOutlineReasoning(models[0]!), "minimal");
	assert.equal(resolveOutlineReasoning(models[1]!), undefined);
});

test("Tern snapshot publishes source='omp' with PID-guarded removal and TSP block detection", () => {
	const dir = mkdtempSync(join(tmpdir(), "omp-outline-tern-"));
	try {
		const env = { XDG_STATE_HOME: dir };
		const resolved = resolveOutlineTurns(extractTurns(sampleBranch, "/repo"), {});
		const path = writeTernOutlineData("99", "sess-omp", "/repo", resolved, 1700000300000, sampleBranch, env, undefined, "omp", 4242);
		assert.equal(path, getTernOutlinePanePath("99", env));
		assert.equal(existsSync(path), true);

		const snap = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(snap.v, 1);
		assert.equal(snap.source, "omp");
		assert.equal(snap.pid, 4242);
		assert.equal(snap.count, 2);

		// Another PID must not remove this session's snapshot.
		assert.equal(removeTernOutlineDataIfOwned("99", 9999, env), false);
		assert.equal(existsSync(path), true);

		// Owning PID removes cleanly.
		assert.equal(removeTernOutlineDataIfOwned("99", 4242, env), true);
		assert.equal(existsSync(path), false);

		const fakeBin = join(dir, "pi-outline-tsp");
		writeFileSync(fakeBin, "#!/bin/sh\n");
		assert.equal(resolveTernTspBin({ OMP_OUTLINE_TSP_BIN: fakeBin }), fakeBin);
		assert.equal(resolveTernTspBin({ OMP_OUTLINE_TERN_TSP: "0", OMP_OUTLINE_TSP_BIN: fakeBin }), undefined);

		const inspectJson = JSON.stringify({
			blocks: [
				{ id: 10, live: false, command: "pi-outline-tsp --pane 99" },
				{ id: 11, live: true, command: "/nix/store/xxx/bin/pi-outline-tsp --pane 99" },
			],
		});
		assert.equal(findExistingTernTspBlock(inspectJson, "99"), "11");
		assert.equal(detectOutlineHost({ TERN_PANE: "99" }), "tern");
		assert.equal(detectOutlineHost({ HC_TERMINAL_ID: "h1", TERN_PANE: "99" }), "herdr");
		assert.equal(detectOutlineHost({ REX_BLOCK: "b1" }), "rex");
		assert.equal(detectOutlineHost({}), "tui");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("OutlineLiveServer serves HTML and pushes SSE updates", async () => {
	const resolved = resolveOutlineTurns(extractTurns(sampleBranch, "/repo"), {});
	const server = new OutlineLiveServer();
	try {
		const url = await server.start(resolved, {
			sessionId: "sess-sse",
			cwd: "/repo",
			updatedAt: 1700000300000,
			source: "omp",
		});
		assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
		const res = await fetch(url);
		assert.equal(res.status, 200);
		const html = await res.text();
		assert.match(html, /OMP Outline/);
		assert.match(html, /EventSource/);
	} finally {
		server.close();
	}
});

test("overlay controller handles navigation, filtering, compact, errors view, refresh, and jump", () => {
	const turns = extractTurns(sampleBranch, "/repo");
	const resolved = resolveOutlineTurns(turns, {});
	let changes = 0;
	let refreshed = 0;
	let jumped = "";
	let closed = 0;

	const ctrl = createOutlineOverlayController(
		() => ({ items: resolved, allEntries: sampleBranch, refreshing: false, status: "idle" }),
		{
			onRefresh: () => {
				refreshed++;
			},
			onJump: (id) => {
				jumped = id;
			},
			onClose: () => {
				closed++;
			},
		},
		() => {
			changes++;
		},
	);

	// Starts on newest turn (index 1).
	assert.equal(ctrl.getSnapshot().selectedIndex, 1);
	assert.match(formatTurnMetaLine(resolved[0]!), /80% cache/);

	// Navigate up, jump to u1.
	ctrl.handleKey({ id: "k" });
	assert.equal(ctrl.getSnapshot().selectedIndex, 0);
	ctrl.handleKey({ id: "g" });
	assert.equal(jumped, "u1");

	// Toggle compact and detail mode.
	ctrl.handleKey({ id: "c" });
	assert.equal(ctrl.getSnapshot().compact, true);
	ctrl.handleKey({ id: "enter" });
	assert.equal(ctrl.getSnapshot().detailMode, true);
	ctrl.handleKey({ id: "escape" });
	assert.equal(ctrl.getSnapshot().detailMode, false);

	// Filter mode.
	ctrl.handleKey({ id: "/" });
	assert.equal(ctrl.getSnapshot().filterMode, true);
	ctrl.handleFilterEdit({ from: 0, to: 0, text: "flake" });
	assert.equal(ctrl.getSnapshot().filteredTurns.length, 1);
	assert.equal(ctrl.getSnapshot().selectedTurn?.turn.userEntryId, "u2");
	ctrl.handleKey({ id: "enter" });
	assert.equal(ctrl.getSnapshot().filterMode, false);
	ctrl.handleKey({ id: "escape" });
	assert.equal(ctrl.getSnapshot().filterQuery, "");

	// Errors view, refresh, close.
	ctrl.handleKey({ id: "e" });
	assert.equal(ctrl.getSnapshot().errorsView, true);
	ctrl.handleKey({ id: "r" });
	assert.equal(refreshed, 1);
	ctrl.handleKey({ id: "q" });
	assert.equal(closed, 1);
	assert.ok(changes > 0);
});

test("extension isolates subagents, runs LLM summarization on agent_end, and registers /outline + alt+shift+o", async () => {
	const dir = mkdtempSync(join(tmpdir(), "omp-outline-ext-"));
	try {
		const env = {
			XDG_STATE_HOME: dir,
			TERN_PANE: "77",
			OMP_OUTLINE_AUTO_OPEN: "0",
		};
		const events = new Map<string, (ev: Record<string, unknown>, ctx: unknown) => Promise<void> | void>();
		const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
		const shortcuts = new Map<string, { handler: (ctx: unknown) => Promise<void> }>();
		const appended: Array<{ type: string; data: unknown }> = [];
		const notifications: string[] = [];
		const attemptedModels: string[] = [];
		let completeCalls = 0;

		const ext = createOutlineExtension({
			env,
			pid: 5150,
			complete: async (model) => {
				completeCalls++;
				attemptedModels.push(`${model.provider}/${model.id}`);
				// Simulate local llama-cpp server being offline → must automatically fall back to Helium.
				if (model.provider === "llama-cpp") {
					throw new Error("connect ECONNREFUSED 127.0.0.1:8080");
				}
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify([
								{ id: "u1", topic: "Port outline plugin", bullets: ["Audited OMP API"] },
								{ id: "u2", topic: "Wire Nix & tests", bullets: ["Added omp.nix + flake check"] },
							]),
						},
					],
				};
			},
		});

		const mockPi = {
			on: (name: string, handler: (ev: Record<string, unknown>, ctx: unknown) => Promise<void> | void) => {
				events.set(name, handler);
			},
			registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				commands.set(name, spec);
			},
			registerShortcut: (chord: string, spec: { handler: (ctx: unknown) => Promise<void> }) => {
				shortcuts.set(chord, spec);
			},
			appendEntry: (type: string, data: unknown) => {
				appended.push({ type, data });
			},
		};
		ext(mockPi as never);

		assert.equal(commands.has("outline"), true);
		assert.equal(shortcuts.has("alt+shift+o"), true);
		assert.equal(isMainAgentContext({ agent: { kind: "main" } }), true);
		assert.equal(isMainAgentContext({ agent: { kind: "sub" } }), false);

		const makeCtx = (kind: "main" | "sub") => ({
			cwd: "/repo",
			mode: "tui",
			hasUI: true,
			agent: { kind, id: kind === "main" ? "Main" : "sub-1", name: kind, depth: kind === "main" ? 0 : 1 },
			sessionManager: {
				getBranch: () => sampleBranch,
				getEntries: () => sampleBranch,
				getSessionId: () => "sess-1",
				getUsageStatistics: () => ({ input: 1000, output: 200, cacheRead: 4000, cost: 0.02 }),
			},
			models: {
				list: () => [
					{ provider: "llama-cpp", id: "local-default", reasoning: true, cost: { input: 0, output: 0 } },
					{ provider: "cursor", id: "gemini-helium", reasoning: true },
					{ provider: "litellm", id: "gemini-helium", reasoning: true },
				],
				current: () => ({ provider: "cursor", id: "gemini-4-neon", reasoning: true }),
				resolve: () => undefined,
			},
			modelRegistry: {
				getAvailable: () => [
					{ provider: "llama-cpp", id: "local-default", reasoning: true, cost: { input: 0, output: 0 } },
					{ provider: "cursor", id: "gemini-helium", reasoning: true },
				],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
			},
			ui: {
				notify: (msg: string) => notifications.push(msg),
				custom: async () => {},
			},
			isIdle: () => true,
		});

		const snapPath = getTernOutlinePanePath("77", env);

		// Subagent session_start / agent_end / session_shutdown must NOT touch snapshot or call LLM.
		await events.get("session_start")?.({}, makeCtx("sub"));
		assert.equal(existsSync(snapPath), false);
		await events.get("agent_end")?.({}, makeCtx("sub"));
		assert.equal(completeCalls, 0);

		// Main agent session_start writes snapshot, agent_end runs LLM summary and persists it.
		await events.get("session_start")?.({}, makeCtx("main"));
		assert.equal(existsSync(snapPath), true);
		await events.get("agent_end")?.({}, makeCtx("main"));
		assert.deepEqual(attemptedModels, ["llama-cpp/local-default", "cursor/gemini-helium"]);
		assert.equal(completeCalls, 2);
		assert.equal(appended.length, 1);
		assert.equal(appended[0]!.type, OUTLINE_ENTRY_KEY);
		const updatedSnap = JSON.parse(readFileSync(snapPath, "utf8"));
		assert.equal(updatedSnap.source, "omp");
		assert.equal(updatedSnap.turns[0].topic, "Port outline plugin");

		// Cooldown prevents re-probing offline local LLM on immediate /outline refresh.
		await commands.get("outline")?.handler("refresh", makeCtx("main"));
		assert.deepEqual(attemptedModels, ["llama-cpp/local-default", "cursor/gemini-helium", "cursor/gemini-helium"]);

		// Subagent shutdown must NOT delete main agent's snapshot!
		await events.get("session_shutdown")?.({}, makeCtx("sub"));
		assert.equal(existsSync(snapPath), true);

		// /outline status reports LLM summary count.
		await commands.get("outline")?.handler("status", makeCtx("main"));
		assert.ok(notifications.some((n) => n.includes("2 turns (2 LLM-summarized)") && n.includes("host=tern")));

		// Main agent shutdown cleans up its own snapshot.
		await events.get("session_shutdown")?.({}, makeCtx("main"));
		assert.equal(existsSync(snapPath), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("extension skips registration when OMP_OUTLINE_DISABLE=1", () => {
	let registered = false;
	const ext = createOutlineExtension({ env: { OMP_OUTLINE_DISABLE: "1" } });
	ext({
		on: () => {
			registered = true;
		},
		registerCommand: () => {
			registered = true;
		},
		registerShortcut: () => {
			registered = true;
		},
	} as never);
	assert.equal(registered, false);
});
