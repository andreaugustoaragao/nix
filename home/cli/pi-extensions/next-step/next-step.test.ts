import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "../lib/test-setup.ts";

const tuiMod = await import("@earendil-works/pi-tui");
const piMod = await import("@earendil-works/pi-coding-agent");
const { loadExtensionFromFactory } = await import("../lib/test-harness.ts");
const piAiMod = await import("@earendil-works/pi-ai");
const nextStepMod = await import("./index.ts");
const { registerOrchestrator } = await import("../orchestrator/index.ts");

test("injectGhostLine preserves CURSOR_MARKER, reverse cursor, and exact terminal width", () => {
	const hwLine = `${tuiMod.CURSOR_MARKER}${" ".repeat(60)}`;
	const renderedHw = nextStepMod.injectGhostLine(hwLine, 60, "yes, go ahead");
	assert.ok(renderedHw.startsWith(tuiMod.CURSOR_MARKER));
	assert.ok(renderedHw.includes("\x1b[2myes, go ahead\x1b[22m"));
	assert.ok(renderedHw.includes("Tab ⇥"));
	assert.equal(tuiMod.visibleWidth(renderedHw), 60);

	const swLine = `${tuiMod.CURSOR_MARKER}\x1b[7m \x1b[0m${" ".repeat(59)}`;
	const renderedSw = nextStepMod.injectGhostLine(swLine, 60, "commit and push");
	assert.ok(renderedSw.includes("\x1b[7mc\x1b[0m"));
	assert.ok(renderedSw.includes("\x1b[2mommit and push\x1b[22m"));
	assert.equal(tuiMod.visibleWidth(renderedSw), 60);

	// Pi 1.10 focused fake-cursor APC marker (`\x1b_pi:fc\x07 ... \x1b_pi:/fc\x07`).
	const fcLine = `${tuiMod.CURSOR_MARKER}\x1b_pi:fc\x07 \x1b_pi:/fc\x07${" ".repeat(59)}`;
	const renderedFc = nextStepMod.injectGhostLine(fcLine, 60, "run tests");
	assert.ok(renderedFc.includes("\x1b_pi:fc\x07r\x1b_pi:/fc\x07"));
	assert.ok(renderedFc.includes("\x1b[2mun tests\x1b[22m"));
	assert.equal(tuiMod.visibleWidth(renderedFc), 60);
});

test("wrapEditorWithGhostText accepts on Tab/Right and hides non-destructively while typing", () => {
	let text = "";
	let renders = 0;
	let suggestion: string | undefined = "yes, run the checks";
	const fakeInner = {
		getText: () => text,
		setText: (next: string) => {
			text = next;
		},
		handleInput: (data: string) => {
			if (data === "\x7f") text = text.slice(0, -1);
			else text += data;
		},
		render: (width: number) => [
			"─".repeat(width),
			`${text}${tuiMod.CURSOR_MARKER}${" ".repeat(Math.max(0, width - text.length))}`,
			"─".repeat(width),
		],
		invalidate: () => {},
	};
	const fakeTui = { requestRender: () => { renders++; } };

	const wrapped = nextStepMod.wrapEditorWithGhostText(
		fakeInner as never,
		fakeTui as never,
		() => suggestion,
		() => { suggestion = undefined; },
	);

	// Empty editor shows ghost text on line 1.
	const lines = wrapped.render(50);
	assert.ok(lines[1]!.includes("yes, run the checks"));

	// Tab accepts the suggestion into the editor buffer.
	wrapped.handleInput("\t");
	assert.equal(text, "yes, run the checks");
	assert.equal(suggestion, undefined);
	assert.equal(renders, 1);

	// Right arrow also accepts when empty.
	text = "";
	suggestion = "/reload";
	wrapped.handleInput("\x1b[C");
	assert.equal(text, "/reload");
	assert.equal(suggestion, undefined);

	// Typing a non-matching character hides ghost text without destroying the suggestion,
	// so backspacing back to empty reveals it again (OMP behavior).
	text = "";
	suggestion = "yes, go ahead";
	wrapped.handleInput("n");
	assert.equal(text, "n");
	assert.equal(suggestion, "yes, go ahead");
	assert.ok(!wrapped.render(50)[1]!.includes("yes, go ahead"));
	wrapped.handleInput("\x7f");
	assert.equal(text, "");
	assert.ok(wrapped.render(50)[1]!.includes("yes, go ahead"));
});

test("parseComposerPredictions strips list markers, quotes, preamble, duplicates, respects NO_PREDICTION, and avoids mid-text truncation", () => {
	assert.equal(nextStepMod.parseComposerPredictions("NO_PREDICTION"), undefined);
	assert.equal(nextStepMod.parseComposerPredictions("1. NO_PREDICTION\n2. commit it"), undefined);

	const longValid = "please run the full nix flake check across all hosts and then apply the changes on workstation once everything is green and verified";
	assert.ok(longValid.length > 120);
	assert.equal(nextStepMod.parseComposerPrediction(longValid), longValid);
	assert.equal(nextStepMod.parseComposerPrediction("x".repeat(501)), undefined);

	const parsed = nextStepMod.parseComposerPredictions(
		[
			"Here are some options:",
			'1. "yes, run the checks"',
			"- Yes, run the checks!",
			"2. `commit and push`",
			"• skip the retro",
			"4. try option 2 instead",
			"5. fifth should be dropped",
		].join("\n"),
	);
	assert.deepEqual(parsed, [
		"yes, run the checks",
		"commit and push",
		"skip the retro",
		"try option 2 instead",
	]);

	// Models sometimes echo `<composer-prediction>` or wrap output in code fences.
	assert.deepEqual(
		nextStepMod.parseComposerPredictions(
			[
				"<composer-prediction>",
				"implement the orchestrator extension",
				"compare with subagent approach",
				"</composer-prediction>",
			].join("\n"),
		),
		["implement the orchestrator extension", "compare with subagent approach"],
	);
	assert.deepEqual(
		nextStepMod.parseComposerPredictions("```\nrun tests\ncommit it\n```"),
		["run tests", "commit it"],
	);
	assert.equal(nextStepMod.parseComposerPrediction("<composer-prediction>"), undefined);
});

test("selectPredictionModel defaults to active session model and honors fast/explicit/off overrides", () => {
	const available = [
		{ provider: "litellm", id: "gemini-4-neon", reasoning: true },
		{ provider: "litellm", id: "gemini-3.8-flash", reasoning: true },
		{ provider: "litellm", id: "gemini-3.5-flash-lite", reasoning: false },
		{ provider: "anthropic", id: "claude-haiku-4-5", reasoning: false },
	];
	const active = available[0]!;

	// Default uses the active session model (OMP parity: smart + prompt-cache hit).
	assert.equal(
		nextStepMod.selectPredictionModel(available as never, active as never)?.id,
		"gemini-4-neon",
	);
	assert.equal(
		nextStepMod.selectPredictionModel(available as never, active as never, "session")?.id,
		"gemini-4-neon",
	);
	// Explicit "fast" opts into the small/fast model heuristic.
	assert.equal(
		nextStepMod.selectPredictionModel(available as never, active as never, "fast")?.id,
		"gemini-3.5-flash-lite",
	);
	// Explicit provider/id override.
	assert.equal(
		nextStepMod.selectPredictionModel(available as never, active as never, "anthropic/claude-haiku-4-5")?.id,
		"claude-haiku-4-5",
	);
	// Disabled.
	assert.equal(
		nextStepMod.selectPredictionModel(available as never, active as never, "off"),
		undefined,
	);
});

test("resolvePredictionReasoning minimizes effort without disabling thinking when session reasoning is active", () => {
	assert.equal(nextStepMod.resolvePredictionReasoning({ reasoning: false } as never, "high"), undefined);
	assert.equal(nextStepMod.resolvePredictionReasoning({ reasoning: true } as never, "off"), undefined);
	assert.equal(nextStepMod.resolvePredictionReasoning({ reasoning: true } as never, "high"), "minimal");
	assert.equal(nextStepMod.resolvePredictionReasoning({ reasoning: true } as never, undefined), "minimal");
});

test("buildSessionPredictionContext preserves full cache-warm session context and rejects incomplete turns", () => {
	const userMsg = { role: "user", content: "fix the build", timestamp: 1 };
	const assistantStop = {
		role: "assistant",
		content: [{ type: "text", text: "Fixed it. Tests pass." }],
		stopReason: "stop",
		timestamp: 2,
	};
	const assistantAborted = {
		role: "assistant",
		content: [{ type: "text", text: "Working..." }],
		stopReason: "aborted",
		timestamp: 2,
	};
	const tools = [{ name: "bash", description: "Run shell", parameters: { type: "object" } }];

	// Rejects user-ending or aborted transcripts.
	assert.equal(nextStepMod.buildSessionPredictionContext("sys", [userMsg] as never, tools as never), undefined);
	assert.equal(
		nextStepMod.buildSessionPredictionContext("sys", [userMsg, assistantAborted] as never, tools as never),
		undefined,
	);

	// Preserves exact systemPrompt, tools, full transcript, and appends <composer-prediction>.
	const ctx = nextStepMod.buildSessionPredictionContext(
		"exact system prompt",
		[userMsg, assistantStop] as never,
		tools as never,
	);
	assert.ok(ctx);
	assert.equal(ctx.systemPrompt, "exact system prompt");
	assert.equal(ctx.tools?.length, 1);
	assert.equal(ctx.messages.length, 3);
	assert.equal(ctx.messages[0], userMsg);
	assert.equal(ctx.messages[1], assistantStop);
	assert.equal(ctx.messages[2]!.role, "user");
	assert.ok(String(ctx.messages[2]!.content).includes("<composer-prediction>"));
});

test("wrapEditorWithGhostText supports prefix-matching, Tab cycling, and non-destructive hiding", () => {
	let text = "";
	const choices: string[] = ["yes, apply it", "run tests first", "skip that"];
	const fakeInner = {
		getText: () => text,
		setText: (next: string) => { text = next; },
		getCursor: () => ({ line: 0, col: text.length }),
		handleInput: (data: string) => {
			if (data === "\x7f") text = text.slice(0, -1);
			else text += data;
		},
		render: (width: number) => [
			"─".repeat(width),
			`${text}${tuiMod.CURSOR_MARKER}${" ".repeat(Math.max(0, width - text.length))}`,
			"─".repeat(width),
		],
		invalidate: () => {},
	};
	const fakeTui = { requestRender: () => {} };

	const wrapped = nextStepMod.wrapEditorWithGhostText(
		fakeInner as never,
		fakeTui as never,
		() => choices,
	);

	// Empty editor shows first choice with (1/3) badge.
	const emptyRender = wrapped.render(60);
	assert.ok(emptyRender[1]!.includes("yes, apply it"));
	assert.ok(emptyRender[1]!.includes("1/3"));
	assert.equal(tuiMod.visibleWidth(emptyRender[1]!), 60);

	// Typing "run" matches the second choice and shows only its remaining suffix.
	wrapped.handleInput("run");
	const prefixRender = wrapped.render(60);
	assert.ok(prefixRender[1]!.includes("run"));
	assert.ok(prefixRender[1]!.includes("\x1b[2m tests first\x1b[22m"));
	assert.equal(tuiMod.visibleWidth(prefixRender[1]!), 60);

	// Tab completes the matched choice without clearing alternatives.
	wrapped.handleInput("\t");
	assert.equal(text, "run tests first");

	// Pressing Tab again cycles to the next alternative.
	wrapped.handleInput("\t");
	assert.equal(text, "skip that");
	wrapped.handleInput("\t");
	assert.equal(text, "yes, apply it");

	// Typing something that breaks all prefixes hides ghost text without clearing choices.
	text = "";
	wrapped.handleInput("z");
	assert.ok(!wrapped.render(60)[1]!.includes("yes, apply it"));
	wrapped.handleInput("\x7f");
	assert.ok(wrapped.render(60)[1]!.includes("yes, apply it"));
});

function predictionHarness(
	env: Record<string, string | undefined> = {},
	deps?: { fetchImpl?: typeof fetch },
) {
	const handlers = new Map<string, (...args: any[]) => unknown>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const streamCalls: Array<{ model: any; context: any; options: any }> = [];
	const usageEntries: any[] = [];
	const notices: string[] = [];
	const response = {
		text: "commit and push\nrun nix flake check",
		usage: { input: 0, cacheRead: 12000, cacheWrite: 0, output: 50, cost: { total: 0.05 } },
		delay: undefined as Promise<void> | undefined,
	};

	const activeModel = { provider: "litellm", id: "gemini-4-neon", reasoning: true };
	const altModel = { provider: "anthropic", id: "claude-haiku-4-5", reasoning: false };

	const fakePi = {
		on: (event: string, fn: (...args: any[]) => unknown) => { handlers.set(event, fn); },
		events: { on: () => {}, emit: () => {} },
		registerCommand: (name: string, cmd: any) => handlers.set(name, cmd.handler),
		appendUsage: (entry: any) => usageEntries.push({ type: "usage", ...entry }),
		appendEntry: (type: string, data: unknown) => { appended.push({ type, data }); },
		getActiveTools: () => ["read", "bash"],
		getAllTools: () => [
			{ name: "read", description: "Read file", parameters: { type: "object" } },
			{ name: "bash", description: "Run command", parameters: { type: "object" } },
			{ name: "unused", description: "Inactive", parameters: { type: "object" } },
		],
	};

	nextStepMod.default(fakePi as never, env, deps);

	let text = "";
	const inner = {
		getText: () => text,
		setText: (next: string) => { text = next; },
		handleInput: (key: string) => { if (key !== "\t") text += key; },
		render: (width: number) => ["", `${text}${tuiMod.CURSOR_MARKER}${" ".repeat(Math.max(0, width - text.length))}`, ""],
	};
	let editor: ReturnType<typeof nextStepMod.wrapEditorWithGhostText>;
	let editorFactory: any = () => inner;
	const entries = [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			message: { role: "user", content: "check the build", timestamp: 1 },
		},
		{
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-01-01T00:00:01.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Build is green." }],
				stopReason: "stop",
				timestamp: 2,
			},
		},
	];

	const fakeCtx = {
		mode: "tui",
		model: activeModel,
		thinkingLevel: "medium",
		isIdle: () => true,
		hasPendingMessages: () => false,
		getSystemPrompt: () => "session system prompt",
		sessionManager: {
			getSessionId: () => "sess-123",
			getLeafId: () => "m2",
			getEntries: () => [...entries, ...usageEntries],
			getBranch: () => [
				...entries,
				...appended.map(e => ({ type: "custom", customType: e.type, data: e.data })),
			],
		},
		modelRegistry: {
			getAvailable: () => [activeModel, altModel],
			streamSimple: (model: any, context: any, options: any) => {
				streamCalls.push({ model, context, options });
				return {
					result: async () => {
						if (response.delay) await response.delay;
						return {
							role: "assistant",
							stopReason: "stop",
							content: [{ type: "text", text: response.text }],
							usage: { ...response.usage },
						};
					},
				};
			},
		},
		ui: {
			getEditorComponent: () => editorFactory,
			setEditorComponent: (factory: any) => {
				editorFactory = factory;
				editor = factory({ requestRender() {} });
			},
			notify: (message: string) => notices.push(message),
		},
	};

	const event = async (key: string, data: unknown = {}) => {
		await handlers.get(key)!(data, fakeCtx);
	};
	return {
		event, inner, notices, streamCalls, appended, usageEntries, response,
		get editor() { return editor; },
		get audit() {
			return appended.filter(e => e.type === "next-step.audit.v1")
				.map(e => e.data as { predictionId: string; status: string });
		},
		command: (args: string) => event("suggest", args),
		submit: (text: string) => event("input", { text, source: "interactive" }),
		settle: () => event("agent_settled", { aborted: false }),
	};
}

test("next-step extension runs cache-warm side turn with active model, tools, and safe options on agent_settled", async () => {
	const { event, settle, streamCalls, appended } = predictionHarness();
	await event("agent_end");
	await settle();

	assert.equal(streamCalls.length, 1);
	const call = streamCalls[0]!;
	assert.equal(call.model.id, "gemini-4-neon");
	assert.equal(call.context.systemPrompt, "session system prompt");
	assert.deepEqual(
		call.context.tools.map((t: any) => t.name),
		["read", "bash"],
	);
	assert.equal(call.context.messages.length, 3);
	assert.equal(call.options.sessionId, "sess-123");
	assert.equal(call.options.cacheRetention, undefined);
	assert.equal(call.options.toolChoice, "none");
	assert.equal(call.options.disableContinuation, true);
	assert.equal(call.options.maxTokens, nextStepMod.COMPOSER_PREDICTION_MAX_TOKENS);
	assert.equal(call.options.reasoning, "minimal");

	assert.equal(appended.length, 1);
	assert.deepEqual(appended[0]!.data, { choices: ["commit and push", "run nix flake check"] });

	// Aborted settlement does not trigger a prediction.
	await event("agent_settled", { aborted: true });
	assert.equal(streamCalls.length, 1);
});

test("manual requests once, auto remains the default, and mode/model off block even explicit requests", async () => {
	const h = predictionHarness({ PI_NEXT_STEP_MODE: "on-demand" });
	await h.settle();
	assert.equal(h.streamCalls.length, 0);
	await h.command("refresh");
	await h.settle();
	assert.equal(h.streamCalls.length, 1);
	assert.match(h.editor.render(60)[1]!, /commit and push/);
	await h.command("mode off");
	assert.doesNotMatch(h.editor.render(60)[1]!, /commit and push/);
	await h.settle();
	await h.command("run");
	assert.equal(h.streamCalls.length, 1);
	await h.command("mode auto");
	await h.settle();
	assert.equal(h.streamCalls.length, 2);
	await h.command("mode manual");
	await h.command("mode invalid");
	await h.settle();
	await h.command("status");
	assert.match(h.notices.at(-1)!, /mode=manual/);
	await h.command("model off");
	await h.command("refresh");
	assert.equal(h.streamCalls.length, 2);
	await h.command("model session");
	await h.command("run");
	assert.equal(h.streamCalls.length, 3);
});

test("cold next-step cache gates only that model's auto requests; a manual probe can resume them", async () => {
	const h = predictionHarness({ PI_NEXT_STEP_MIN_CACHE_HIT_PCT: "75" });
	h.response.text = "NO_PREDICTION";
	h.response.usage = { input: 10, cacheRead: 60, cacheWrite: 30, output: 500, cost: { total: 0.1 } };
	await h.settle(); // Unknown cache: allow first observation.
	await h.settle();
	assert.equal(h.streamCalls.length, 1);
	await h.command("status");
	assert.match(h.notices.at(-1)!, /cache=60.0%/);
	await h.command("model anthropic/claude-haiku-4-5");
	await h.settle();
	assert.equal(h.streamCalls.length, 2);
	await h.command("model session");
	await h.settle();
	assert.equal(h.streamCalls.length, 2);
	h.response.usage.cacheRead = 120;
	await h.command("refresh");
	await h.settle(); // 120 / (120 + 10 + 30) = 75%; output does not count.
	assert.equal(h.streamCalls.length, 4);
	assert.equal(h.usageEntries.length, 4);
	assert.deepEqual(h.appended, []);
});

test("explicit zero cache from previous usage gates auto; unrelated or missing measurements don't", async () => {
	const h = predictionHarness({ PI_NEXT_STEP_MIN_CACHE_HIT_PCT: "1" });
	const last = { type: "usage", kind: "next-step", provider: "litellm", model: "gemini-4-neon" };
	h.usageEntries.push(
		{ ...last, usage: { input: 100, cacheRead: 0 } },
		{ ...last, usage: { input: 10 } },
		{ ...last, kind: "outline", usage: { cacheRead: 100 } },
	);
	await h.settle();
	assert.equal(h.streamCalls.length, 0);
	await h.command("refresh");
	assert.equal(h.streamCalls.length, 1);
});

test("session budgets count only next-step usage, including declined and previously recorded calls", async () => {
	for (const env of [{ PI_NEXT_STEP_MAX_CALLS: "2" }, { PI_NEXT_STEP_MAX_COST_USD: "0.1" }]) {
		const h = predictionHarness(env);
		h.usageEntries.push({ type: "usage", kind: "outline", usage: { cost: { total: 12 } } });
		h.usageEntries.push({ type: "usage", kind: "next-step", usage: { cost: { total: 0.05 } } });
		h.response.text = "NO_PREDICTION";
		await h.settle();
		await h.settle();
		await h.command("refresh");
		assert.equal(h.streamCalls.length, 1);
		assert.match(h.notices.at(-1)!, /session (call|spend) limit/);
		await h.event("session_tree");
		await h.command("run");
		assert.equal(h.streamCalls.length, 1);
		await h.event("session_shutdown");
		h.usageEntries.length = 0;
		await h.event("session_start");
		await h.settle();
		assert.equal(h.streamCalls.length, 2);
		await h.event("session_shutdown");
	}
});

test("one privacy-safe lifecycle per generated set; partial acceptance, cycling and repeated rendering", async () => {
	const h = predictionHarness();
	await h.settle();
	h.editor.render(4); // Not enough space to offer anything.
	h.editor.setText("unrelated");
	h.editor.render(60);
	assert.equal(h.audit.length, 0);
	h.editor.setText("run nix");
	h.editor.render(60);
	h.editor.render(80);
	assert.deepEqual(h.audit.map(e => e.status), ["shown"]);
	h.editor.handleInput("\x1b[C");
	assert.equal(h.editor.getText(), "run nix flake check");
	h.editor.handleInput("\t");
	assert.equal(h.editor.getText(), "commit and push");
	h.editor.render(60);
	await h.event("input", { source: "extension", text: "not me" });
	assert.deepEqual(h.audit.map(e => e.status), ["shown", "accepted"]);
	await h.submit("please commit and push after tests");
	await h.event("agent_start");
	const predictionId = h.audit[0]!.predictionId;
	assert.match(predictionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
	assert.deepEqual(h.audit, ["shown", "accepted", "retained"].map(status => ({ predictionId, status })));

	h.editor.setText("");
	await h.settle(); // Identical predictions get distinct opaque ids.
	h.editor.render(60);
	h.editor.handleInput("\t");
	h.editor.handleInput("\t");
	await h.submit("commit and push"); // Not the last inserted choice.
	assert.notEqual(h.audit[3]!.predictionId, predictionId);
	assert.deepEqual(h.audit.slice(3).map(e => e.status), ["shown", "accepted", "discarded"]);
});

test("acceptance requires actual insertion, not typing the same text, a keypress or a local override", async () => {
	const h = predictionHarness();
	await h.settle();
	h.editor.render(60);
	h.editor.setText("commit and push");
	h.editor.handleInput("\t");
	assert.equal(h.editor.getText(), "commit and push");
	await h.submit("commit and push");
	assert.deepEqual(h.audit.map(e => e.status), ["shown", "discarded"]);
	h.editor.setText("");
	await h.command("local override");
	h.editor.render(60);
	h.editor.handleInput("\t");
	await h.submit("local override");
	h.editor.setText("");
	await h.settle();
	h.editor.render(60);
	h.inner.setText = () => {}; // Read-only editor rejected the insertion.
	h.editor.handleInput("\t");
	await h.command("clear");
	assert.deepEqual(h.audit.map(e => e.status), ["shown", "discarded", "shown", "discarded"]);
});

test("single-choice suffix acceptance doesn't credit an unchanged prefix or leak across sessions", async () => {
	const h = predictionHarness();
	h.response.text = "run tests";
	await h.settle();
	h.editor.setText("run test");
	h.editor.handleInput("\t"); // Input before the first render.
	await h.submit("run test coverage instead");
	assert.deepEqual(h.audit.map(e => e.status), ["shown", "accepted", "discarded"]);
	h.editor.setText("");
	await h.settle();
	h.editor.render(60);
	h.editor.handleInput("\t");
	await h.event("session_shutdown");
	await h.event("session_start");
	await h.submit("run tests");
	await h.event("session_shutdown");
	assert.deepEqual(h.audit.slice(3).map(e => e.status), ["shown", "accepted", "discarded"]);
});

test("a short accepted choice must survive as a whole word, not inside an unrelated word", async () => {
	const h = predictionHarness();
	h.response.text = "no";
	for (const [input, outcome] of [["another idea", "discarded"], ["another idea: no, thanks", "retained"]] as const) {
		h.inner.setText("");
		await h.settle();
		h.editor.render(60);
		h.editor.handleInput("\t");
		await h.submit(input);
		assert.equal(h.audit.at(-1)!.status, outcome);
	}
});

test("partial acceptance survives a racing refresh; restored suggestions do not create duplicate lifecycles", async () => {
	const h = predictionHarness();
	await h.settle();
	h.editor.render(60);
	let release!: () => void;
	h.response.delay = new Promise<void>(resolve => { release = resolve; });
	await h.command("refresh");
	h.editor.setText("run nix");
	h.editor.handleInput("\t");
	release();
	await new Promise(resolve => setTimeout(resolve, 0));
	assert.equal(h.streamCalls[1]!.options.signal.aborted, true);
	await h.submit("run nix flake check and report back");
	h.editor.setText("");
	await h.event("session_tree");
	await new Promise(resolve => setTimeout(resolve, 0));
	assert.match(h.editor.render(60)[1]!, /commit and push/);
	h.editor.handleInput("\t");
	await h.submit("commit and push");
	assert.deepEqual(h.audit.map(e => e.status), ["shown", "accepted", "retained"]);
});

test("concurrent refresh coalesces, disabling aborts in-flight work, and stale replies cannot appear", async () => {
	const h = predictionHarness({ PI_NEXT_STEP_MAX_CALLS: "1" });
	let release!: () => void;
	h.response.delay = new Promise<void>(resolve => { release = resolve; });
	await h.settle();
	await h.command("refresh");
	assert.equal(h.streamCalls.length, 1);
	await h.command("mode off");
	assert.equal(h.streamCalls[0]!.options.signal.aborted, true);
	release();
	await new Promise(resolve => setTimeout(resolve, 0));
	h.editor.render(60);
	assert.equal(h.usageEntries.length, 1);
	assert.deepEqual(h.appended, []);
	await h.command("mode auto");
	await h.settle();
	assert.equal(h.streamCalls.length, 1);
});

test("selectPredictionModel unwraps virtual orchestrator model to latest physical assistant model on branch", () => {
	const virtualModel = { api: "pi-virtual", provider: "pi", id: "orchestrator", reasoning: true };
	const neon = { api: "pi-messages", provider: "litellm", id: "gemini-4-neon", reasoning: true };
	const hydrogen = { api: "pi-messages", provider: "litellm", id: "gemini-helium", reasoning: true };
	const branch = [
		{ type: "message", message: { role: "user", content: "hi" } },
		{ type: "message", message: { role: "assistant", api: "pi-messages", provider: "litellm", model: "gemini-helium", stopReason: "stop" } },
		{ type: "message", message: { role: "assistant", api: "pi-messages", provider: "litellm", model: "gemini-4-neon", stopReason: "stop" } },
	];
	const resolved = nextStepMod.selectPredictionModel([neon, hydrogen] as never, virtualModel as never, undefined, branch);
	assert.equal(resolved?.id, "gemini-4-neon");
});

test("next-step + orchestrator real AgentSession integration: agent_settled timing, no system prompt duplication, and custom-entry resilience", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "pi-next-step-int-"));
	t.after(async () => {
		const { rm } = await import("node:fs/promises");
		await rm(cwd, { recursive: true, force: true });
	});

	const sm = piMod.SessionManager.inMemory(cwd);
	const runtime = piMod.createExtensionRuntime();
	const ext = await loadExtensionFromFactory(
		(pi: any) => {
			registerOrchestrator(pi, {});
			nextStepMod.default(pi, {});
		},
		cwd,
		piMod.createEventBus(),
		runtime,
	);
	const models = await piMod.ModelRuntime.create({
		authPath: join(cwd, "auth"),
		modelsPath: null,
		modelsStorePath: join(cwd, "store"),
		refreshOnCreate: false,
	});
	const faux = piAiMod.fauxProvider({
		provider: "litellm",
		models: ["gemini-4-neon", "gemini-helium"].map((id) => ({ id, reasoning: true })),
	});
	models.registerNativeProvider(faux.provider);

	const { session } = await piMod.createAgentSession({
		cwd,
		agentDir: cwd,
		modelRuntime: models,
		model: faux.getModel(),
		sessionManager: sm,
		settingsManager: piMod.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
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
	t.after(() => session.dispose());
	let text = "";
	let editorFactory: any = () => ({
		getText: () => text,
		setText: (value: string) => { text = value; },
		render: () => ["", tuiMod.CURSOR_MARKER, ""],
	});
	let editor!: ReturnType<typeof nextStepMod.wrapEditorWithGhostText>;
	await session.bindExtensions({
		mode: "tui",
		uiContext: {
			setStatus: () => {},
			notify: () => {},
			getEditorComponent: () => editorFactory,
			setEditorComponent: (f: any) => {
				editorFactory = f;
				editor = f({ requestRender() {} });
			},
		} as any,
		onError: (e) => {
			throw new Error(e.error);
		},
	});
	const virtual = models.getModel("pi", "orchestrator")!;
	await models.refresh({ allowNetwork: false });
	await session.setModel(virtual);

	const seenRequests: Array<{ model: string; systemCount: number; systemText: string }> = [];
	faux.setResponses([
		async (ctx, _opts, _state, model) => {
			const sysMsgs = ctx.messages.filter((m: any) => m.role === "system");
			seenRequests.push({
				model: model.id,
				systemCount: sysMsgs.length,
				systemText: sysMsgs.map((m: any) => JSON.stringify(m)).join("\n"),
			});
			return piAiMod.fauxAssistantMessage("Here is the answer.");
		},
		async (ctx, _opts, _state, model) => {
			const sysMsgs = ctx.messages.filter((m: any) => m.role === "system");
			seenRequests.push({
				model: model.id,
				systemCount: sysMsgs.length,
				systemText: sysMsgs.map((m: any) => JSON.stringify(m)).join("\n"),
			});
			// Simulate a concurrent session-brief custom entry append while prediction is in flight.
			sm.appendCustomEntry("session-brief:v1", { topic: "Concurrent brief", updatedAt: Date.now() });
			return piAiMod.fauxAssistantMessage("next step one\nnext step two");
		},
	]);

	await session.prompt("Explain orchestrator");
	// Wait for agent_settled + prediction stream completion.
	for (let i = 0; i < 30 && seenRequests.length < 2; i++) {
		await new Promise((r) => setTimeout(r, 15));
	}
	await new Promise((r) => setTimeout(r, 20));

	assert.equal(seenRequests.length, 2);
	assert.equal(seenRequests[0]!.model, "gemini-4-neon");
	assert.equal(seenRequests[1]!.model, "gemini-4-neon");
	assert.equal(seenRequests[0]!.systemCount, 1);
	assert.equal(seenRequests[1]!.systemCount, 1);
	assert.equal(seenRequests[1]!.systemText, seenRequests[0]!.systemText);

	const branch = sm.getBranch();
	const predEntry = branch.findLast((e) => e.type === "custom" && e.customType === "next-step:v1");
	assert.ok(predEntry, "prediction should persist even when session-brief appends concurrently");

	// Real command dispatch bypasses input; an ordinary prompt runs input before agent_start.
	await session.prompt("/suggest mode manual");
	faux.setResponses([piAiMod.fauxAssistantMessage("manual prediction"), piAiMod.fauxAssistantMessage("Done.")]);
	await session.prompt("/suggest refresh");
	for (let i = 0; i < 30 && !editor.render(60)[1]!.includes("manual prediction"); i++) {
		await new Promise(r => setTimeout(r, 10));
	}
	editor.handleInput("\t");
	assert.equal(text, "manual prediction");
	await session.prompt(text);
	const statuses = sm.getBranch().flatMap(e => e.type === "custom" && e.customType === "next-step.audit.v1"
		? [(e.data as { status: string }).status] : []);
	assert.deepEqual(statuses, ["shown", "accepted", "retained"]);
	assert.equal(sm.getEntries().filter(e => e.type === "usage" && e.kind === "next-step").length, 2);
});

test("resolveMaxContextTokens and latestContextTokens helpers", async () => {
	const { DEFAULT_MAX_PREDICTION_CONTEXT_TOKENS, latestContextTokens, resolveMaxContextTokens } = await import("./index.ts");
	assert.equal(DEFAULT_MAX_PREDICTION_CONTEXT_TOKENS, 100_000);
	assert.equal(resolveMaxContextTokens(undefined), 100_000);
	assert.equal(resolveMaxContextTokens(""), 100_000);
	assert.equal(resolveMaxContextTokens("0"), 0);
	assert.equal(resolveMaxContextTokens("-1"), -1);
	assert.equal(resolveMaxContextTokens("50000"), 50_000);
	assert.equal(resolveMaxContextTokens("invalid"), 100_000);

	assert.equal(latestContextTokens([]), 0);
	assert.equal(
		latestContextTokens([
			{ type: "message", message: { role: "assistant", usage: { input: 40_000, cacheRead: 80_000, cacheWrite: 0, output: 1_000 } } },
			{ type: "message", message: { role: "user" } },
		]),
		121_000,
	);
});

test("local decision gate skips auto prediction on skip_error_or_closed, bypasses manual refresh, and fails open", async () => {
	const env = { LOCAL_DECISION_URL: "http://decision.test/v1/systemone" };
	let sentModel = "";
	let gateCalls = 0;

	// 1. Auto trigger skipped when d1-2b returns skip_error_or_closed with p >= 0.85.
	const hSkip = predictionHarness(env, {
		fetchImpl: async (_url, init) => {
			gateCalls++;
			const body = JSON.parse(String(init?.body)) as { model?: string };
			sentModel = body.model ?? "";
			return new Response(
				JSON.stringify({
					answers: {
						next_step_gate: {
							type: "choice",
							choice: "skip_error_or_closed",
							probabilities: { skip_error_or_closed: 0.91, suggest_helpful: 0.09 },
						},
					},
				}),
				{ status: 200 },
			);
		},
	});
	await hSkip.settle();
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(gateCalls, 1);
	assert.equal(sentModel, "d1-2b");
	assert.equal(hSkip.streamCalls.length, 0);
	assert.equal(hSkip.usageEntries.length, 0);
	await hSkip.command("status");
	assert.match(hSkip.notices.at(-1)!, /skipped by local decision \(skip_error_or_closed, 91%\)/);

	// 2. Manual /suggest refresh always bypasses local decision gate.
	gateCalls = 0;
	await hSkip.command("refresh");
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(gateCalls, 0);
	assert.equal(hSkip.streamCalls.length, 1);

	// 3. suggest_helpful or low-confidence skip_error_or_closed proceeds to streamSimple.
	const hHelpful = predictionHarness(env, {
		fetchImpl: async () =>
			new Response(
				JSON.stringify({
					answers: {
						next_step_gate: {
							type: "choice",
							choice: "suggest_helpful",
							probabilities: { suggest_helpful: 0.92 },
						},
					},
				}),
				{ status: 200 },
			),
	});
	await hHelpful.settle();
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(hHelpful.streamCalls.length, 1);

	const hLow = predictionHarness(env, {
		fetchImpl: async () =>
			new Response(
				JSON.stringify({
					answers: {
						next_step_gate: {
							type: "choice",
							choice: "skip_error_or_closed",
							probabilities: { skip_error_or_closed: 0.7 },
						},
					},
				}),
				{ status: 200 },
			),
	});
	await hLow.settle();
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(hLow.streamCalls.length, 1);

	// 4. Fail-open on network error / 503.
	const hFail = predictionHarness(env, {
		fetchImpl: async () => new Response("down", { status: 503 }),
	});
	await hFail.settle();
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(hFail.streamCalls.length, 1);
});
