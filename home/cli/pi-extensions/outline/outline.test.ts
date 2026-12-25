import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "../lib/test-setup.ts";

const { visibleWidth } = await import("@earendil-works/pi-tui");
const outlineMod = await import("./index.ts");
const {
	OUTLINE_ENTRY_KEY,
	OutlineLiveServer,
	buildHerdrOutlinePayload,
	buildOutlinePrompt,
	countToolErrors,
	detectOutlineHost,
	extractTurns,
	filterOutlineTurns,
	findExistingTernTspBlock,
	flattenToolErrors,
	formatCost,
	formatDuration,
	formatTokens,
	getTernOutlinePanePath,
	parseOutlineResponse,
	removeTernOutlineData,
	renderOutlineHtml,
	resolveOutlineTurns,
	resolveTernTspBin,
	selectOutlineModel,
	sumSessionUsage,
	summarizeTurnDeterministic,
	writeTernOutlineData,
} = outlineMod;
const outlineExtension = outlineMod.default;
type TurnSummary = import("./index.ts").TurnSummary;
const { OutlineOverlayComponent } = await import("./ui.ts");

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as never;

const sampleBranch = [
	{
		type: "message",
		id: "u1",
		message: { role: "user", content: "Has anyone developed a timeline summary overlay for pi yet?", timestamp: 1700000000000 },
	},
	{
		type: "message",
		id: "a1",
		message: {
			role: "assistant",
			content: [
				{ type: "toolCall", name: "web_search", arguments: { query: "pi timeline overlay" } },
				{ type: "text", text: "- Checked local and GitHub packages\n- Closest: session-replay and session-brief" },
			],
		},
	},
	{
		type: "message",
		id: "u2",
		message: { role: "user", content: "Can you build this outline navigator extension?", timestamp: 1700000060000 },
	},
	{
		type: "message",
		id: "a2",
		message: {
			role: "assistant",
			content: [
				{ type: "toolCall", name: "write", arguments: { path: "/repo/home/cli/pi-extensions/outline/model.ts" } },
				{ type: "text", text: "Created the outline extension with TOC, filtering, and tree jump." },
			],
		},
	},
];

test("extractTurns captures toolResult errors separately and exposes them in Outline", () => {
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
				content: [
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "gh pr view 42" } },
				],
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
				content: [{ type: "text", text: "X Pull request Solutions-and-Technology/infinite#42 not found\nTry gh pr list" }],
				timestamp: 1700000002000,
			},
		},
	];

	const turns = extractTurns(branchWithError, "/repo");
	assert.equal(turns.length, 1);
	assert.equal(turns[0]!.hasError, true);
	assert.equal(turns[0]!.toolErrors.length, 1);
	assert.equal(turns[0]!.toolErrors[0]!.tool, "bash");
	assert.equal(turns[0]!.toolErrors[0]!.toolCallId, "call-1");
	assert.match(turns[0]!.toolErrors[0]!.target ?? "", /gh pr view 42/);
	assert.match(turns[0]!.toolErrors[0]!.snippet, /Pull request Solutions-and-Technology/);
	assert.match(turns[0]!.toolErrors[0]!.output, /Try gh pr list/);

	const resolved = resolveOutlineTurns(turns, {});
	assert.equal(countToolErrors(resolved), 1);
	assert.equal(flattenToolErrors(resolved).length, 1);
	assert.equal(filterOutlineTurns(resolved, "infinite#42").length, 1);

	const herdr = buildHerdrOutlinePayload(resolved, 1700000005000);
	assert.equal(herdr.toolErrorCount, 1);
	assert.equal(herdr.turns[0]!.toolErrs, 1);

	const html = renderOutlineHtml(resolved, {
		sessionId: "sess-err",
		cwd: "/repo",
		updatedAt: 1700000005000,
	});
	assert.match(html, /✗1 err/);
	assert.match(html, /id="errors-btn">Errors \(1\)</);
	assert.match(html, /Tool Errors \(1\)/);
	assert.match(html, /Try gh pr list/);

	const testTheme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const overlay = new OutlineOverlayComponent(
		{ requestRender: () => {} } as never,
		testTheme as never,
		() => ({ items: resolved, refreshing: false }),
		{ onRefresh: () => {}, onJump: () => {}, onClose: () => {} },
		{ initialView: "errors" },
	);
	const rendered = overlay.render(120).join("\n");
	assert.match(rendered, /Outline · Errors/);
	assert.match(rendered, /gh pr view 42/);
	assert.match(rendered, /Error Output/);
	assert.match(rendered, /Try gh pr list/);
});

test("extractTurns groups user prompts with assistant text, tools, and touched files", () => {
	const turns = extractTurns(sampleBranch, "/repo");
	assert.equal(turns.length, 2);
	assert.equal(turns[0]!.userEntryId, "u1");
	assert.equal(turns[0]!.tools[0]?.name, "web_search");
	assert.equal(turns[1]!.userEntryId, "u2");
	assert.deepEqual(turns[1]!.touchedFiles, ["home/cli/pi-extensions/outline/model.ts"]);
});

test("summarizeTurnDeterministic extracts topic and bullets", () => {
	const turns = extractTurns(sampleBranch, "/repo");
	const s1 = summarizeTurnDeterministic(turns[0]!);
	assert.equal(s1.source, "deterministic");
	assert.ok(s1.topic.length > 0 && s1.topic.length <= 52);
	assert.ok(s1.bullets.some((b) => b.includes("Checked local")));
	assert.ok(s1.bullets.some((b) => b.includes("session-replay")));
});

test("parseOutlineResponse handles fenced JSON and drops invalid items", () => {
	const parsed = parseOutlineResponse(
		"```json\n" +
			JSON.stringify([
				{ id: "u1", topic: "Timeline overlays for Pi", bullets: ["Checked local + GitHub", "No true TOC yet"] },
				{ id: "", topic: "Missing id" },
			]) +
			"\n```",
	);
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0]!.userEntryId, "u1");
	assert.equal(parsed[0]!.source, "llm");
	assert.deepEqual(parsed[0]!.bullets, ["Checked local + GitHub", "No true TOC yet"]);
});

test("resolveOutlineTurns prefers saved LLM summaries over deterministic fallback", () => {
	const turns = extractTurns(sampleBranch, "/repo");
	const saved: Record<string, TurnSummary> = {
		u1: {
			userEntryId: "u1",
			topic: "Saved LLM topic",
			bullets: ["Bullet one"],
			source: "llm",
			updatedAt: 123,
		},
	};
	const resolved = resolveOutlineTurns(turns, saved);
	assert.equal(resolved[0]!.summary.topic, "Saved LLM topic");
	assert.equal(resolved[1]!.summary.source, "deterministic");
});

test("filterOutlineTurns matches topic, bullets, and tools", () => {
	const items = resolveOutlineTurns(extractTurns(sampleBranch, "/repo"), {});
	assert.equal(filterOutlineTurns(items, "session-replay").length, 1);
	assert.equal(filterOutlineTurns(items, "model.ts").length, 1);
	assert.equal(filterOutlineTurns(items, "nonexistent").length, 0);
});

test("selectOutlineModel prefers fast models and respects off/session overrides", () => {
	const models = [
		{ provider: "anthropic", id: "claude-opus-4-6" },
		{ provider: "google", id: "gemini-2.5-flash-lite" },
	] as never[];
	assert.equal(selectOutlineModel(models, models[0], "off"), undefined);
	assert.equal(selectOutlineModel(models, models[0], "session"), models[0]);
	assert.equal(selectOutlineModel(models, models[0], undefined), models[1]);
});

test("buildOutlinePrompt includes turn ids and text", () => {
	const prompt = buildOutlinePrompt(extractTurns(sampleBranch, "/repo"));
	const text = (prompt.messages[0]!.content as { type: string; text: string }[])[0]!.text;
	assert.ok(text.includes("id=u1"));
	assert.ok(text.includes("id=u2"));
});

test("OutlineOverlayComponent renders within width and handles navigation, filter, jump, compact, refresh", () => {
	const items = resolveOutlineTurns(extractTurns(sampleBranch, "/repo"), {});
	let closed = false;
	let refreshed = false;
	let jumped: string | undefined;
	const tui = { requestRender: () => {} } as never;

	const comp = new OutlineOverlayComponent(
		tui,
		mockTheme,
		() => ({ items, refreshing: false }),
		{
			onRefresh: () => { refreshed = true; },
			onJump: (id) => { jumped = id; },
			onClose: () => { closed = true; },
		},
	);

	for (const w of [80, 130]) {
		const lines = comp.render(w);
		assert.ok(lines.length >= 6);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= w, `line exceeded width ${w}: ${line}`);
		}
	}

	comp.handleInput("c");
	comp.handleInput("r");
	assert.equal(refreshed, true);

	comp.handleInput("/");
	comp.handleInput("r");
	comp.handleInput("e");
	comp.handleInput("p");
	comp.handleInput("l");
	comp.handleInput("a");
	comp.handleInput("y");
	comp.handleInput("\r");
	assert.ok(comp.render(80).some((l) => l.includes("1/2 turns")));

	comp.handleInput("g");
	assert.equal(jumped, "u1");

	comp.handleInput("\x1b"); // clear filter
	comp.handleInput("\x1b"); // close
	assert.equal(closed, true);
});

test("outline extension skips when disabled and registers shortcut/command otherwise", () => {
	const prev = process.env.PI_OUTLINE_DISABLE;
	process.env.PI_OUTLINE_DISABLE = "1";
	try {
		let count = 0;
		outlineExtension({
			on: () => { count++; },
			registerShortcut: () => { count++; },
			registerCommand: () => { count++; },
		} as never);
		assert.equal(count, 0);
	} finally {
		if (prev === undefined) delete process.env.PI_OUTLINE_DISABLE;
		else process.env.PI_OUTLINE_DISABLE = prev;
	}

	const shortcuts: string[] = [];
	const commands: string[] = [];
	const events: string[] = [];
	outlineExtension({
		on: (e: string) => { events.push(e); },
		registerShortcut: (k: string) => { shortcuts.push(k); },
		registerCommand: (c: string) => { commands.push(c); },
		appendEntry: () => {},
	} as never);
	assert.deepEqual(shortcuts, ["alt+o"]);
	assert.deepEqual(commands, ["outline"]);
	assert.ok(events.includes("agent_end"));
	assert.equal(OUTLINE_ENTRY_KEY, "outline:v1");
});

test("detectOutlineHost identifies herdr, tern, rex, and fallback tui", () => {
	assert.equal(detectOutlineHost({ HC_TERMINAL_ID: "t1" }), "herdr");
	assert.equal(detectOutlineHost({ TERN_PANE: "p1" }), "tern");
	assert.equal(detectOutlineHost({ TERN_WINDOW_KEY: "w1" }), "tern");
	assert.equal(detectOutlineHost({ REX_BLOCK: "b1" }), "rex");
	assert.equal(detectOutlineHost({}), "tui");
});

test("buildHerdrOutlinePayload caps payload and keeps turn metadata", () => {
	const items = resolveOutlineTurns(extractTurns(sampleBranch, "/repo"), {});
	const payload = buildHerdrOutlinePayload(items, 12345);
	assert.equal(payload.v, 1);
	assert.equal(payload.count, 2);
	assert.equal(payload.updatedAt, 12345);
	assert.equal(payload.turns[0]!.tools, 1);
	assert.equal(payload.turns[1]!.files, 1);
});

test("renderOutlineHtml renders cards and escapes untrusted HTML", () => {
	const xssBranch = [
		{ type: "message", id: "x1", message: { role: "user", content: "<script>alert(1)</script>" } },
		{ type: "message", id: "x2", message: { role: "assistant", content: "- Safe <b>bullet</b>" } },
	];
	const items = resolveOutlineTurns(extractTurns(xssBranch, "/repo"), {});
	const html = renderOutlineHtml(items, { sessionId: "s1", cwd: "/repo", updatedAt: 1700000000000 });
	assert.ok(html.includes('class="card"'));
	assert.ok(!html.includes("<script>alert(1)</script>"));
	assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});

test("OutlineLiveServer serves HTML and streams SSE updates", async () => {
	const items = resolveOutlineTurns(extractTurns(sampleBranch, "/repo"), {});
	const srv = new OutlineLiveServer();
	try {
		const url = await srv.start(items, { sessionId: "s-live", cwd: "/repo", updatedAt: 1700000000000 });
		assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
		const htmlRes = await fetch(url);
		assert.equal(htmlRes.status, 200);
		const html = await htmlRes.text();
		assert.ok(html.includes('"/events"'));

		const ac = new AbortController();
		const sseRes = await fetch(`${url}events`, { signal: ac.signal });
		assert.equal(sseRes.status, 200);
		const reader = sseRes.body!.getReader();
		const dec = new TextDecoder();
		const first = await reader.read();
		assert.ok(dec.decode(first.value).includes("event: update"));

		srv.push(items.slice(0, 1), { sessionId: "s-live", cwd: "/repo", updatedAt: 1700000001000 });
		const second = await reader.read();
		assert.ok(dec.decode(second.value).includes('"count":1'));
		ac.abort();
	} finally {
		srv.close();
	}
});

test("formatDuration formats sub-second, seconds, minutes, and hours", () => {
	assert.equal(formatDuration(450), "<1s");
	assert.equal(formatDuration(18_400), "18s");
	assert.equal(formatDuration(125_000), "2m 5s");
	assert.equal(formatDuration(120_000), "2m");
	assert.equal(formatDuration(3_900_000), "1h 5m");
});

test("extractTurns computes durationMs and gapMs and renders duration bars and gap dividers", () => {
	const timedBranch = [
		{ type: "message", id: "u1", message: { role: "user", content: "First", timestamp: 1700000000000 } },
		{
			type: "message",
			id: "a1",
			message: {
				role: "assistant",
				content: "Done 1",
				timestamp: 1700000025000,
				usage: { input: 2000, output: 500, cacheRead: 10000, cacheWrite: 0, cost: { total: 0.04 } },
			},
		},
		{ type: "message", id: "u2", message: { role: "user", content: "Second", timestamp: 1700000925000 } },
		{
			type: "message",
			id: "a2",
			message: {
				role: "assistant",
				content: "Done 2",
				timestamp: 1700000935000,
				usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
			},
		},
	];
	const turns = extractTurns(timedBranch, "/repo");
	assert.equal(turns[0]!.durationMs, 25_000);
	assert.equal(turns[0]!.tokens, 12_500);
	assert.equal(turns[0]!.cacheHitPct, 83);
	assert.equal(turns[0]!.costUsd, 0.04);
	assert.equal(turns[1]!.gapMs, 900_000);
	assert.equal(turns[1]!.durationMs, 10_000);
	assert.equal(formatTokens(12_500), "12.5k");
	assert.equal(formatCost(0.04), "$0.04");
	assert.equal(formatCost(0.001), "<$0.01");

	const items = resolveOutlineTurns(turns, {});
	const payload = buildHerdrOutlinePayload(items, 1700000935000);
	assert.equal(payload.turns[0]!.dur, "25s");
	assert.equal(payload.turns[0]!.tok, "12.5k");
	assert.equal(payload.turns[0]!.cache, "83%⚡");
	assert.equal(payload.turns[0]!.cost, "$0.04");
	assert.equal(payload.turns[1]!.gap, "15m");
	assert.equal(payload.turns[1]!.dur, "10s");
	assert.equal(payload.timing, "35s active · 15m 35s span · 13.7k tok · $0.05");

	const html = renderOutlineHtml(items, { sessionId: "t-dur", cwd: "/repo", updatedAt: 1700000935000 });
	assert.ok(html.includes('class="dur-track"'));
	assert.ok(html.includes('class="gap-divider"'));
	assert.ok(html.includes("15m later"));
	assert.ok(html.includes("35s active · 15m 35s span · 13.7k tok · $0.05"));
	assert.ok(html.includes("$0.04"));
	assert.ok(html.includes("83%⚡"));
});

test("sumSessionUsage matches usage-footer accounting across usage, toolResult, compaction, and cost overrides", () => {
	const entries = [
		{ type: "message", message: { role: "assistant", usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } } } },
		{ type: "message", message: { role: "toolResult", usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } } } },
		{ type: "usage", usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } } },
		{ type: "compaction", usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.03 } } },
		{ type: "custom", customType: "usage-footer:cost:v1", data: { cost: 0.25, replacedCost: 0.05 } },
	];
	const totals = sumSessionUsage(entries);
	assert.equal(totals.totalTokens, 2750);
	assert.ok(Math.abs(totals.totalCostUsd - 0.4) < 1e-9);
});

test("extractTurns collects existing image paths and ignores nonexistent ones", () => {
	const imgBranch = [
		{ type: "message", id: "u1", message: { role: "user", content: "Check /tmp/shot.png and /tmp/missing.png" } },
		{ type: "message", id: "a1", message: { role: "assistant", content: "Generated ./out/diagram.svg" } },
	];
	const fakeExists = (p: string) => p !== "/tmp/missing.png";
	const turns = extractTurns(imgBranch, "/repo", fakeExists);
	assert.deepEqual(turns[0]!.images, ["/tmp/shot.png", "/repo/out/diagram.svg"]);
	const items = resolveOutlineTurns(turns, {});
	const payload = buildHerdrOutlinePayload(items, 123);
	assert.deepEqual(payload.turns[0]!.imgs, ["/tmp/shot.png", "/repo/out/diagram.svg"]);
	const html = renderOutlineHtml(items, { sessionId: "s-img", cwd: "/repo", updatedAt: 123 });
	assert.ok(html.includes('<span class="img-chip">🖼 shot.png</span>'));
	assert.ok(html.includes('<span class="img-chip">🖼 diagram.svg</span>'));
	assert.ok(!html.includes('<span class="img-chip">🖼 missing.png</span>'));
});

test("writeTernOutlineData publishes atomic per-pane JSON snapshots and removeTernOutlineData cleans up", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-outline-tern-"));
	const env = { XDG_STATE_HOME: dir };
	try {
		const turns = extractTurns(sampleBranch, "/repo");
		const items = resolveOutlineTurns(turns, {});
		const outPath = writeTernOutlineData("pane:42", "sess-1", "/repo", items, 1700000060000, sampleBranch, env);
		assert.equal(outPath, getTernOutlinePanePath("pane:42", env));
		assert.ok(outPath.endsWith("pane_42.json"));
		assert.ok(existsSync(outPath));
		const parsed = JSON.parse(readFileSync(outPath, "utf8"));
		assert.equal(parsed.v, 1);
		assert.equal(parsed.source, "pi");
		assert.equal(parsed.pane, "pane:42");
		assert.equal(parsed.sessionId, "sess-1");
		assert.equal(parsed.cwd, "/repo");
		assert.equal(parsed.count, 2);
		assert.equal(parsed.turns[0].id, "u1");
		assert.equal(parsed.turns[0].tools, 1);
		assert.equal(parsed.turns[1].files[0], "home/cli/pi-extensions/outline/model.ts");
		removeTernOutlineData("pane:42", env);
		assert.ok(!existsSync(outPath));
		// Removing a missing snapshot must be a no-op.
		removeTernOutlineData("pane:42", env);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveTernTspBin respects opt-outs and PI_OUTLINE_TSP_BIN override", () => {
	assert.equal(resolveTernTspBin({ TERN_TSP: "0" }), undefined);
	assert.equal(resolveTernTspBin({ PI_OUTLINE_TERN_TSP: "0" }), undefined);
	const tmpBin = join(tmpdir(), "pi-outline-tsp-test-bin");
	try {
		writeFileSync(tmpBin, "#!/bin/sh\n", "utf8");
		assert.equal(resolveTernTspBin({ PI_OUTLINE_TSP_BIN: tmpBin }), tmpBin);
	} finally {
		rmSync(tmpBin, { force: true });
	}
});

test("findExistingTernTspBlock finds live pi-outline-tsp blocks for a pane", () => {
	const json = JSON.stringify({
		sessions: [
			{
				tabs: [
					{
						blocks: [
							{ id: 10, live: false, command: "pi-outline-tsp --pane 27" },
							{ id: 42, live: true, command: "/nix/store/x/bin/pi-outline-tsp --pane 27" },
						],
					},
				],
			},
		],
	});
	assert.equal(findExistingTernTspBlock(json, "27"), "42");
	assert.equal(findExistingTernTspBlock(json, "99"), undefined);
});
