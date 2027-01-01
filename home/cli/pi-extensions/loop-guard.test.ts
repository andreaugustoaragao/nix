import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import "./lib/test-setup.ts";

const {
	default: registerLoopGuard,
	canonicalizeArgs,
	computeCallSignature,
	detectCycle,
	LoopGuardTracker,
	resolveConfig,
	SemanticProgressTracker,
} = await import("./loop-guard.ts");

type Handler = (...args: unknown[]) => unknown;

function createHarness(
	env: Record<string, string | undefined> = {},
	opts?: { hasUI?: boolean; selectChoice?: string; fetchImpl?: typeof fetch },
) {
	const handlers = new Map<string, Handler[]>();
	let commandHandler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	const notifications: Array<{ message: string; level: string }> = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	let aborts = 0;

	const pi = {
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerCommand(name: string, spec: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
			if (name === "loop-guard") {
				commandHandler = spec.handler;
			}
		},
	} as unknown as ExtensionAPI;

	registerLoopGuard(pi, env, { fetchImpl: opts?.fetchImpl });

	const ctx = {
		hasUI: opts?.hasUI ?? true,
		abort() {
			aborts += 1;
		},
		ui: {
			notify(message: string, level = "info") {
				notifications.push({ message, level });
			},
			async select(title: string, options: string[]) {
				selectCalls.push({ title, options });
				return opts?.selectChoice;
			},
		},
	} as unknown as ExtensionContext;

	async function emit(eventName: string, event: Record<string, unknown>) {
		let last: unknown;
		for (const h of handlers.get(eventName) ?? []) {
			last = await h(event, ctx);
		}
		return last;
	}

	async function runCommand(args: string) {
		if (!commandHandler) throw new Error("loop-guard command must be registered");
		await commandHandler(args, ctx as unknown as ExtensionCommandContext);
	}

	return {
		emit,
		runCommand,
		notifications,
		selectCalls,
		get aborts() {
			return aborts;
		},
	};
}

function makeAssistantTurnEnd(costTotal: number, overrides: Record<string, unknown> = {}) {
	return {
		type: "turn_end",
		turnIndex: 0,
		outcome: "completed",
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [],
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
			},
		},
		toolResults: [{ role: "toolResult" }],
		entries: [],
		continue: false,
		...overrides,
	};
}

test("canonicalizeArgs and computeCallSignature are key-order-invariant and handle nested/large values", () => {
	const a = computeCallSignature("read", { offset: 3250, limit: 80, path: "styles.css", meta: { b: 2, a: [1, { y: true, x: null }] } });
	const b = computeCallSignature("read", { path: "styles.css", meta: { a: [1, { x: null, y: true }], b: 2 }, limit: 80, offset: 3250 });
	const c = computeCallSignature("read", { path: "styles.css", limit: 81, offset: 3250 });
	const d = computeCallSignature("edit", { path: "styles.css", limit: 80, offset: 3250 });

	assert.equal(a, b);
	assert.notEqual(a, c);
	assert.notEqual(a, d);
	assert.equal(a.length, 64);

	const huge = "x".repeat(200_000);
	const h1 = computeCallSignature("write", { content: huge, path: "big.txt" });
	const h2 = computeCallSignature("write", { path: "big.txt", content: huge });
	assert.equal(h1, h2);
	assert.equal(h1.length, 64);

	assert.equal(canonicalizeArgs({ b: 1, a: undefined }), '{"b":1}');
});

test("resolveConfig parses valid env overrides and falls back cleanly", () => {
	assert.deepEqual(resolveConfig({}), {
		enabled: true,
		repeatLimit: 4,
		cycleRepeats: 4,
		hardAbortBlocks: 4,
		maxTurns: 150,
		maxCostUsd: 15.0,
	});
	assert.deepEqual(
		resolveConfig({
			PI_LOOP_GUARD_DISABLE: "1",
			PI_LOOP_GUARD_REPEAT_LIMIT: "3",
			PI_LOOP_GUARD_CYCLE_REPEATS: "5",
			PI_LOOP_GUARD_HARD_ABORT_BLOCKS: "2",
			PI_LOOP_GUARD_MAX_TURNS: "0",
			PI_LOOP_GUARD_MAX_COST_USD: "0",
		}),
		{
			enabled: false,
			repeatLimit: 3,
			cycleRepeats: 5,
			hardAbortBlocks: 2,
			maxTurns: 0,
			maxCostUsd: 0,
		},
	);
});

test("consecutive identical tool calls: 1..3 pass, 4..6 soft-block, 7th hard-aborts", async () => {
	const h = createHarness();
	const call = { type: "tool_call", toolCallId: "tc", toolName: "read", input: { path: "styles.css", offset: 3250, limit: 80 } };

	for (let i = 1; i <= 3; i++) {
		const res = await h.emit("tool_call", { ...call, toolCallId: `tc-${i}` });
		assert.equal(res, undefined, `call ${i} should pass`);
	}
	assert.equal(h.aborts, 0);

	for (let i = 4; i <= 6; i++) {
		const res = (await h.emit("tool_call", { ...call, toolCallId: `tc-${i}` })) as { block: boolean; reason: string };
		assert.equal(res?.block, true, `call ${i} should soft-block`);
		assert.match(res.reason, /repeated identical read call/);
	}
	assert.equal(h.aborts, 0);

	const res7 = (await h.emit("tool_call", { ...call, toolCallId: "tc-7" })) as { block: boolean; reason: string };
	assert.equal(res7?.block, true);
	assert.match(res7.reason, /aborted run/i);
	assert.equal(h.aborts, 1);
	assert.equal(h.notifications.at(-1)?.level, "error");
});

test("intervening different tool call resets repeat count and blockedStreak; nested calls are ignored", async () => {
	const h = createHarness();
	const same = { type: "tool_call", toolName: "read", input: { path: "a.ts", offset: 1, limit: 10 } };
	const diff = { type: "tool_call", toolName: "read", input: { path: "a.ts", offset: 11, limit: 10 } };

	for (let i = 0; i < 3; i++) await h.emit("tool_call", { ...same, toolCallId: `s-${i}` });
	const blocked = (await h.emit("tool_call", { ...same, toolCallId: "s-3" })) as { block: boolean };
	assert.equal(blocked.block, true);

	// Nested child calls from codemode/tools must be ignored completely.
	for (let i = 0; i < 6; i++) {
		const nested = await h.emit("tool_call", { ...same, toolCallId: `n-${i}`, parentToolCallId: "parent-1" });
		assert.equal(nested, undefined);
	}
	assert.equal(h.aborts, 0);

	// Different call resets consecutive count and blocked streak.
	assert.equal(await h.emit("tool_call", { ...diff, toolCallId: "d-1" }), undefined);
	for (let i = 0; i < 3; i++) {
		assert.equal(await h.emit("tool_call", { ...same, toolCallId: `s2-${i}` }), undefined);
	}
	const blockedAgain = (await h.emit("tool_call", { ...same, toolCallId: "s2-3" })) as { block: boolean };
	assert.equal(blockedAgain.block, true);
	assert.equal(h.aborts, 0);
});

test("detectCycle catches period-2 and period-3 cycles and ignores degenerate identical runs", () => {
	assert.equal(detectCycle(["a", "b", "a", "b", "a", "b", "a", "b"], 4), 2);
	assert.equal(detectCycle(["a", "b", "a", "b", "a", "b", "a"], 4), undefined);
	assert.equal(detectCycle(["a", "b", "c", "a", "b", "c", "a", "b", "c", "a", "b", "c"], 4), 3);
	assert.equal(detectCycle(["a", "a", "a", "a", "a", "a", "a", "a"], 4), undefined);
});

test("period-2 and period-3 cycles soft-block and escalate to hard-abort", async () => {
	const h2 = createHarness();
	const seq2 = ["A", "B"];
	for (let i = 0; i < 7; i++) {
		const res = await h2.emit("tool_call", { type: "tool_call", toolCallId: `c2-${i}`, toolName: "read", input: { p: seq2[i % 2] } });
		assert.equal(res, undefined);
	}
	for (let i = 7; i < 10; i++) {
		const res = (await h2.emit("tool_call", { type: "tool_call", toolCallId: `c2-${i}`, toolName: "read", input: { p: seq2[i % 2] } })) as { block: boolean; reason: string };
		assert.equal(res.block, true);
		assert.match(res.reason, /period-2/);
	}
	assert.equal(h2.aborts, 0);
	const abort2 = (await h2.emit("tool_call", { type: "tool_call", toolCallId: "c2-10", toolName: "read", input: { p: seq2[10 % 2] } })) as { block: boolean };
	assert.equal(abort2.block, true);
	assert.equal(h2.aborts, 1);

	const h3 = createHarness();
	const seq3 = ["A", "B", "C"];
	for (let i = 0; i < 11; i++) {
		const res = await h3.emit("tool_call", { type: "tool_call", toolCallId: `c3-${i}`, toolName: "read", input: { p: seq3[i % 3] } });
		assert.equal(res, undefined);
	}
	for (let i = 11; i < 14; i++) {
		const res = (await h3.emit("tool_call", { type: "tool_call", toolCallId: `c3-${i}`, toolName: "read", input: { p: seq3[i % 3] } })) as { block: boolean; reason: string };
		assert.equal(res.block, true);
		assert.match(res.reason, /period-3/);
	}
	assert.equal(h3.aborts, 0);
	await h3.emit("tool_call", { type: "tool_call", toolCallId: "c3-14", toolName: "read", input: { p: seq3[14 % 3] } });
	assert.equal(h3.aborts, 1);
});

test("turn and USD cost circuit breakers auto-abort in headless mode", async () => {
	const hTurn = createHarness({ PI_LOOP_GUARD_MAX_TURNS: "3", PI_LOOP_GUARD_MAX_COST_USD: "0" }, { hasUI: false });
	await hTurn.emit("turn_end", makeAssistantTurnEnd(0.1));
	await hTurn.emit("turn_end", makeAssistantTurnEnd(0.1));
	assert.equal(hTurn.aborts, 0);
	await hTurn.emit("turn_end", makeAssistantTurnEnd(0.1));
	assert.equal(hTurn.aborts, 1);

	const hCost = createHarness({ PI_LOOP_GUARD_MAX_TURNS: "0", PI_LOOP_GUARD_MAX_COST_USD: "2.5" }, { hasUI: false });
	await hCost.emit("turn_end", makeAssistantTurnEnd(1.2));
	await hCost.emit("turn_end", makeAssistantTurnEnd(1.2));
	assert.equal(hCost.aborts, 0);
	await hCost.emit("turn_end", makeAssistantTurnEnd(0.2));
	assert.equal(hCost.aborts, 1);

	// Does not abort when the run is already stopping naturally.
	const hDone = createHarness({ PI_LOOP_GUARD_MAX_TURNS: "1", PI_LOOP_GUARD_MAX_COST_USD: "0" }, { hasUI: false });
	await hDone.emit("turn_end", makeAssistantTurnEnd(0.1, {
		message: { role: "assistant", stopReason: "stop", content: [], usage: { cost: { total: 0.1 } } },
		toolResults: [],
		continue: false,
	}));
	assert.equal(hDone.aborts, 0);
});

test("interactive turn/cost breaker prompts via select and extends or aborts", async () => {
	const hCont = createHarness(
		{ PI_LOOP_GUARD_MAX_TURNS: "2", PI_LOOP_GUARD_MAX_COST_USD: "5" },
		{ hasUI: true, selectChoice: "Continue (+2 turns / +$5.00)" },
	);
	await hCont.emit("turn_end", makeAssistantTurnEnd(0.5));
	await hCont.emit("turn_end", makeAssistantTurnEnd(0.5));
	assert.equal(hCont.selectCalls.length, 1);
	assert.equal(hCont.aborts, 0);
	// Extended budget allows another turn before prompting again.
	await hCont.emit("turn_end", makeAssistantTurnEnd(0.5));
	assert.equal(hCont.selectCalls.length, 1);
	await hCont.emit("turn_end", makeAssistantTurnEnd(0.5));
	assert.equal(hCont.selectCalls.length, 2);

	const hStop = createHarness(
		{ PI_LOOP_GUARD_MAX_TURNS: "1", PI_LOOP_GUARD_MAX_COST_USD: "5" },
		{ hasUI: true, selectChoice: "Stop run (recommended)" },
	);
	await hStop.emit("turn_end", makeAssistantTurnEnd(0.5));
	assert.equal(hStop.selectCalls.length, 1);
	assert.equal(hStop.aborts, 1);

	const hCancel = createHarness(
		{ PI_LOOP_GUARD_MAX_TURNS: "1", PI_LOOP_GUARD_MAX_COST_USD: "5" },
		{ hasUI: true, selectChoice: undefined },
	);
	await hCancel.emit("turn_end", makeAssistantTurnEnd(0.5));
	assert.equal(hCancel.selectCalls.length, 1);
	assert.equal(hCancel.aborts, 1);
});

test("state resets on lifecycle boundaries and /loop-guard command controls state", async () => {
	const h = createHarness({ PI_LOOP_GUARD_MAX_TURNS: "2", PI_LOOP_GUARD_MAX_COST_USD: "0" }, { hasUI: true });
	const same = { type: "tool_call", toolName: "read", input: { path: "x.ts" } };

	for (const resetEvent of ["before_agent_start", "agent_settled"] as const) {
		for (let i = 0; i < 3; i++) {
			assert.equal(await h.emit("tool_call", { ...same, toolCallId: `${resetEvent}-${i}` }), undefined);
		}
		await h.emit(resetEvent, {});
	}
	for (let i = 0; i < 3; i++) {
		assert.equal(await h.emit("tool_call", { ...same, toolCallId: `msg-${i}` }), undefined);
	}
	await h.emit("message_start", { message: { role: "user" } });
	assert.equal(await h.emit("tool_call", { ...same, toolCallId: "after-user-msg" }), undefined);

	// /loop-guard off disables blocking and budgets; on re-enables; reset clears counters.
	await h.runCommand("off");
	assert.match(h.notifications.at(-1)?.message ?? "", /loop-guard: off/);
	for (let i = 0; i < 10; i++) {
		assert.equal(await h.emit("tool_call", { ...same, toolCallId: `off-${i}` }), undefined);
	}
	await h.runCommand("on");
	await h.runCommand("reset");
	await h.runCommand("status");
	assert.match(h.notifications.at(-1)?.message ?? "", /loop-guard: on/);
	assert.match(h.notifications.at(-1)?.message ?? "", /run=0\/2 turns/);

	// Pure tracker check for extendBudget.
	const tracker = new LoopGuardTracker(resolveConfig({ PI_LOOP_GUARD_MAX_TURNS: "10", PI_LOOP_GUARD_MAX_COST_USD: "2.5" }));
	tracker.recordAssistantTurn(2.6);
	tracker.extendBudget();
	assert.deepEqual(tracker.getStatus(), {
		turns: 1,
		turnBudget: 20,
		costUsd: 2.6,
		costBudget: 5.1,
		blockedStreak: 0,
		recentCalls: 0,
	});
});

function makeSemanticResponse(choice: string, probability: number) {
	return new Response(
		JSON.stringify({
			answers: {
				loop_progress: {
					type: "choice",
					choice,
					probabilities: { [choice]: probability },
				},
			},
		}),
		{ status: 200 },
	);
}

test("semantic loop guard warns on thrashing and blocked_on_env, honors cooldown, ignores progress/low-conf, and fails open", async () => {
	const env = { LOCAL_DECISION_URL: "http://decision.test/v1/systemone" };

	// 1. Thrashing with p >= 0.85 warns without aborting, and enforces 3-turn cooldown.
	let thrashCalls = 0;
	const hThrash = createHarness(env, {
		hasUI: true,
		fetchImpl: async () => {
			thrashCalls++;
			return makeSemanticResponse("thrashing", 0.9);
		},
	});
	for (let t = 1; t <= 6; t++) {
		await hThrash.emit("tool_call", { type: "tool_call", toolCallId: `e-${t}`, toolName: "edit", input: { path: "foo.ts" } });
		await hThrash.emit("turn_end", makeAssistantTurnEnd(0.01));
	}
	assert.equal(thrashCalls, 2);
	assert.equal(hThrash.aborts, 0);
	assert.equal(hThrash.notifications.length, 2);
	assert.equal(hThrash.notifications[0]?.level, "warning");
	assert.match(hThrash.notifications[0]?.message ?? "", /thrashing/);

	// 2. blocked_on_env triggers warning without aborting.
	const hBlocked = createHarness(env, {
		hasUI: true,
		fetchImpl: async () => makeSemanticResponse("blocked_on_env", 0.88),
	});
	for (let t = 1; t <= 3; t++) {
		await hBlocked.emit("tool_execution_end", { toolName: "bash", isError: true, result: { content: [{ type: "text", text: "command not found: foo" }] } });
		await hBlocked.emit("turn_end", makeAssistantTurnEnd(0.01));
	}
	assert.equal(hBlocked.aborts, 0);
	assert.equal(hBlocked.notifications.length, 1);
	assert.match(hBlocked.notifications[0]?.message ?? "", /blocked_on_env/);

	// 3. making_progress and low-confidence thrashing remain silent.
	const hProgress = createHarness(env, {
		hasUI: true,
		fetchImpl: async () => makeSemanticResponse("making_progress", 0.95),
	});
	const hLow = createHarness(env, {
		hasUI: true,
		fetchImpl: async () => makeSemanticResponse("thrashing", 0.7),
	});
	for (let t = 1; t <= 3; t++) {
		await hProgress.emit("tool_call", { type: "tool_call", toolCallId: `p-${t}`, toolName: "edit", input: { path: "bar.ts" } });
		await hProgress.emit("turn_end", makeAssistantTurnEnd(0.01));
		await hLow.emit("tool_call", { type: "tool_call", toolCallId: `l-${t}`, toolName: "edit", input: { path: "baz.ts" } });
		await hLow.emit("turn_end", makeAssistantTurnEnd(0.01));
	}
	assert.equal(hProgress.notifications.length, 0);
	assert.equal(hLow.notifications.length, 0);

	// 4. Fail-open on backend failure.
	const hFail = createHarness(env, {
		hasUI: true,
		fetchImpl: async () => new Response("boom", { status: 503 }),
	});
	for (let t = 1; t <= 3; t++) {
		await hFail.emit("tool_call", { type: "tool_call", toolCallId: `f-${t}`, toolName: "edit", input: { path: "err.ts" } });
		await hFail.emit("turn_end", makeAssistantTurnEnd(0.01));
	}
	assert.equal(hFail.notifications.length, 0);
	assert.equal(hFail.aborts, 0);

	// 5. Headless mode skips semantic fetch entirely.
	let headlessCalls = 0;
	const hHeadless = createHarness(env, {
		hasUI: false,
		fetchImpl: async () => {
			headlessCalls++;
			return makeSemanticResponse("thrashing", 0.99);
		},
	});
	for (let t = 1; t <= 3; t++) {
		await hHeadless.emit("tool_call", { type: "tool_call", toolCallId: `h-${t}`, toolName: "edit", input: { path: "x.ts" } });
		await hHeadless.emit("turn_end", makeAssistantTurnEnd(0.01));
	}
	assert.equal(headlessCalls, 0);
	assert.equal(hHeadless.aborts, 0);

	// 6. Per-turn digest stays strictly <= 400 chars.
	const tracker = new SemanticProgressTracker();
	tracker.recordToolEnd("bash", true, { content: [{ type: "text", text: "E".repeat(1000) }] });
	const entry = tracker.finishTurn(1, { content: [{ type: "toolCall", name: "edit", arguments: { path: "a".repeat(300) } }] }, []);
	assert.ok(entry.summary.length <= 400, `digest length ${entry.summary.length} exceeded 400`);

	// 7. Deduplicate same error reported in both recordToolEnd and finishTurn (with and without toolCallId).
	const dedupWithId = new SemanticProgressTracker();
	dedupWithId.recordToolEnd("bash", true, { content: [{ type: "text", text: "boom error" }] }, "tc-err-1");
	const dedupEntry1 = dedupWithId.finishTurn(
		1,
		{ content: [] },
		[{ toolCallId: "tc-err-1", toolName: "bash", isError: true, content: [{ type: "text", text: "boom error" }] }],
	);
	assert.equal(dedupEntry1.summary.split("boom error").length - 1, 1);

	const dedupNoId = new SemanticProgressTracker();
	dedupNoId.recordToolEnd("bash", true, { content: [{ type: "text", text: "same failure" }] });
	const dedupEntry2 = dedupNoId.finishTurn(
		1,
		{ content: [] },
		[{ toolName: "bash", isError: true, content: [{ type: "text", text: "same failure" }] }],
	);
	assert.equal(dedupEntry2.summary.split("same failure").length - 1, 1);

	// 8. Stale async turn_end warning is aborted and suppressed on /loop-guard reset (which resets semantic tracker too).
	let capturedSignal: AbortSignal | undefined;
	let resolveFetch: ((res: Response) => void) | undefined;
	let staleFetchCount = 0;
	const hReset = createHarness(env, {
		hasUI: true,
		fetchImpl: async (_url, init) => {
			staleFetchCount++;
			capturedSignal = init?.signal ?? undefined;
			return new Promise<Response>((resolve) => {
				resolveFetch = resolve;
			});
		},
	});
	for (let t = 1; t <= 2; t++) {
		await hReset.emit("tool_call", { type: "tool_call", toolCallId: `r-${t}`, toolName: "edit", input: { path: "s.ts" } });
		await hReset.emit("turn_end", makeAssistantTurnEnd(0.01));
	}
	await hReset.emit("tool_call", { type: "tool_call", toolCallId: "r-3", toolName: "edit", input: { path: "s.ts" } });
	const pendingTurn = hReset.emit("turn_end", makeAssistantTurnEnd(0.01));
	assert.equal(staleFetchCount, 1);
	await hReset.runCommand("reset");
	assert.equal(capturedSignal?.aborted, true);
	resolveFetch?.(makeSemanticResponse("thrashing", 0.99));
	await pendingTurn;
	// Only the info status message from /loop-guard reset should appear — no warning!
	assert.equal(hReset.notifications.some((n) => n.level === "warning"), false);
	// Semantic tracker was reset too, so a single subsequent edit must not trigger a semantic check.
	await hReset.emit("tool_call", { type: "tool_call", toolCallId: "r-after", toolName: "edit", input: { path: "s.ts" } });
	await hReset.emit("turn_end", makeAssistantTurnEnd(0.01));
	assert.equal(staleFetchCount, 1);
});
