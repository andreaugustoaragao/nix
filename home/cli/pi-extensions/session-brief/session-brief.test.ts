import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const modules = process.env.PI_EXTENSION_NODE_MODULES;
if (!modules) {
	throw new Error("PI_EXTENSION_NODE_MODULES must point to the pinned Pi node_modules");
}
registerHooks({
	resolve(specifier, context, next) {
		try {
			return next(specifier, context);
		} catch (error) {
			if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":")) throw error;
			return next(specifier, { ...context, parentURL: pathToFileURL(join(modules, "..", "package.json")).href });
		}
	},
});

const tuiMod = await import("@earendil-works/pi-tui");
const briefMod = await import("./index.ts");

function fakeTheme() {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		style: (text: string) => text,
	};
}

test("extractSessionFacts extracts prompts, touched files, git commits, work_plan, and questions", () => {
	const entries = [
		{
			type: "message",
			message: {
				role: "user",
				content: "Implement session brief extension for multi-agent context",
				timestamp: 1_000,
			},
		},
		{
			type: "custom",
			customType: "work-plan:v1",
			data: {
				title: "Session brief",
				groups: [
					{
						name: "Build",
						steps: [
							{ text: "Write model", status: "done" },
							{ text: "Write UI", status: "active" },
							{ text: "Run tests", status: "pending" },
						],
					},
				],
			},
		},
		{
			type: "message",
			message: {
				role: "assistant",
				timestamp: 2_000,
				stopReason: "toolUse",
				content: [
					{ type: "toolCall", id: "t1", name: "write", arguments: { path: "/repo/src/model.ts" } },
					{ type: "toolCall", id: "t2", name: "bash", arguments: { command: 'git commit -m "feat: add model"' } },
					{ type: "toolCall", id: "t3", name: "bash", arguments: { command: 'git commit -m "failed commit"' } },
				],
			},
		},
		{
			type: "message",
			message: { role: "toolResult", toolCallId: "t1", toolName: "write", isError: false, content: [] },
		},
		{
			type: "message",
			message: { role: "toolResult", toolCallId: "t2", toolName: "bash", isError: false, content: [] },
		},
		{
			type: "message",
			message: { role: "toolResult", toolCallId: "t3", toolName: "bash", isError: true, content: [] },
		},
		{
			type: "message",
			message: {
				role: "assistant",
				timestamp: 5_000,
				stopReason: "stop",
				content: [{ type: "text", text: "Model is written. Should I wire it into pi.nix now?" }],
			},
		},
	];

	const facts = briefMod.extractSessionFacts(entries, "/repo");
	assert.equal(facts.userTurns, 1);
	assert.equal(facts.assistantTurns, 2);
	assert.equal(facts.turnCount, 3);
	assert.equal(facts.firstUserPrompt, "Implement session brief extension for multi-agent context");
	assert.deepEqual(facts.touchedFiles, ["src/model.ts"]);
	assert.deepEqual(facts.commits, ["feat: add model"]);
	assert.equal(facts.workPlan?.done, 1);
	assert.equal(facts.workPlan?.total, 3);
	assert.equal(facts.workPlan?.activeStep, "Write UI");
	assert.equal(facts.lastAssistantEndedWithQuestion, true);
	assert.equal(facts.lastActivityAt, 5_000);
});

test("formatAge and inferAttention produce expected cues across all states", () => {
	assert.equal(briefMod.formatAge(10_000), "just now");
	assert.equal(briefMod.formatAge(14 * 60_000), "14m ago");
	assert.equal(briefMod.formatAge(3 * 3_600_000), "3h ago");

	const now = 1_000_000;
	const baseFacts = briefMod.extractSessionFacts(
		[
			{ type: "message", message: { role: "user", content: "Fix bug", timestamp: now - 10 * 60_000 } },
			{
				type: "message",
				message: {
					role: "assistant",
					timestamp: now - 5 * 60_000,
					stopReason: "stop",
					content: [
						{ type: "toolCall", id: "e1", name: "edit", arguments: { path: "a.ts" } },
						{ type: "text", text: "Fixed it." },
					],
				},
			},
			{ type: "message", message: { role: "toolResult", toolCallId: "e1", isError: false, content: [] } },
		],
		"/repo",
	);

	const working = briefMod.inferAttention(baseFacts, undefined, {
		running: true,
		activeTool: "bash",
		activeToolSummary: "npm test",
	}, now);
	assert.equal(working.kind, "working");
	assert.equal(working.label, "Running");
	assert.ok(working.detail?.includes("bash"));

	const review = briefMod.inferAttention(baseFacts, undefined, { running: false }, now);
	assert.equal(review.kind, "awaiting_review");
	assert.equal(review.label, "Done 5m ago");
	assert.equal(review.detail, undefined);

	const waiting = briefMod.inferAttention(
		baseFacts,
		{
			topic: "Auth refactor",
			goal: "Refactor auth",
			completed: [],
			now: "Waiting",
			waitingOn: "Pick JWT vs session cookie",
			updatedAt: now,
			turnCountAtUpdate: 2,
			source: "llm",
		},
		{ running: false },
		now,
	);
	assert.equal(waiting.kind, "waiting_user");
	assert.equal(waiting.label, "Waiting 5m ago");
	assert.equal(waiting.detail, "Pick JWT vs session cookie");
});

test("selectBriefModel defaults to fast model and respects off/session/explicit overrides", () => {
	const available = [
		{ provider: "litellm", id: "gemini-4-neon", reasoning: true },
		{ provider: "litellm", id: "gemini-4-hydrogen", reasoning: true },
		{ provider: "other", id: "claude-haiku-4", reasoning: false },
	] as never[];
	const active = available[0];

	const fast = briefMod.selectBriefModel(available, active);
	assert.equal(fast?.id, "gemini-4-hydrogen");
	assert.equal(briefMod.selectBriefModel(available, active, "session")?.id, "gemini-4-neon");
	assert.equal(briefMod.selectBriefModel(available, active, "off"), undefined);
	assert.equal(briefMod.selectBriefModel(available, active, "other/claude-haiku-4")?.id, "claude-haiku-4");
});

test("parseBriefResponse handles raw JSON, fenced JSON, and malformed input", () => {
	const fenced = [
		"```json",
		'{"topic":"Auth Middleware Cleanup","goal":"Remove legacy session tokens","completed":["Migrated login","Removed dead routes"],"now":"Awaiting review","waitingOn":""}',
		"```",
	].join("\n");
	const parsed = briefMod.parseBriefResponse(fenced);
	if (!parsed) throw new Error("expected parsed brief");
	assert.equal(parsed.topic, "Auth Middleware Cleanup");
	assert.deepEqual(parsed.completed, ["Migrated login", "Removed dead routes"]);
	assert.equal(parsed.waitingOn, undefined);

	assert.equal(briefMod.parseBriefResponse("not json at all"), undefined);
	assert.equal(briefMod.parseBriefResponse('{"goal":"missing topic"}'), undefined);
});

test("renderCompactStrip respects width and BriefOverlayComponent handles scroll/refresh/close", () => {
	const facts = briefMod.extractSessionFacts(
		[
			{ type: "message", message: { role: "user", content: "Build feature X", timestamp: 1000 } },
			{
				type: "message",
				message: {
					role: "assistant",
					stopReason: "stop",
					timestamp: 2000,
					content: [{ type: "text", text: "Done." }],
				},
			},
		],
		"/repo",
	);
	const view: import("./ui.ts").BriefViewData = {
		cwd: "/repo",
		facts,
		brief: {
			topic: "Feature X Implementation",
			goal: "Implement feature X with tests",
			completed: ["Created core module", "Added unit tests"],
			now: "All checks green.",
			updatedAt: 2000,
			turnCountAtUpdate: 2,
			source: "llm",
		},
		runtime: { running: false },
		attention: { kind: "awaiting_review", label: "Done 12m ago", icon: "✓" },
	};

	const lines = briefMod.renderCompactStrip(80, fakeTheme(), view);
	assert.equal(lines.length, 2);
	assert.ok(tuiMod.visibleWidth(lines[0]!) <= 80);
	assert.ok(tuiMod.visibleWidth(lines[1]!) <= 80);
	assert.ok(lines[0]!.includes("Feature X Implementation"));
	assert.ok(lines[0]!.includes("2 done"));
	assert.ok(lines[0]!.includes("Alt+S brief"));
	assert.ok(lines[1]!.includes("All checks green."));

	const narrow = briefMod.renderCompactStrip(32, fakeTheme(), view);
	assert.equal(narrow.length, 2);
	assert.ok(tuiMod.visibleWidth(narrow[0]!) <= 32);
	assert.ok(tuiMod.visibleWidth(narrow[1]!) <= 32);

	const workingLines = briefMod.renderCompactStrip(80, fakeTheme(), {
		...view,
		runtime: { running: true },
		attention: { kind: "working", label: "Working", icon: "●" },
	});
	assert.equal(workingLines.length, 1);
	assert.ok(workingLines[0]!.includes("Feature X Implementation"));

	let refreshed = 0;
	let closed = 0;
	const overlay = new briefMod.BriefOverlayComponent(
		{ requestRender: () => {} } as never,
		fakeTheme() as never,
		() => view,
		() => { refreshed++; },
		() => { closed++; },
	);
	const rendered = overlay.render(76);
	assert.ok(rendered.some((l) => l.includes("Session Brief")));
	assert.ok(rendered.some((l) => l.includes("Created core module")));
	overlay.handleInput("r");
	assert.equal(refreshed, 1);
	overlay.handleInput("q");
	assert.equal(closed, 1);
});

test("extension lifecycle restores persisted brief, preserves manual session name, and handles /brief title", async () => {
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
	const appended: Array<{ type: string; data: unknown }> = [];
	const widgets = new Map<string, unknown>();
	const notifications: string[] = [];
	let sessionName: string | undefined = "User Custom Name";
	let terminalTitle: string | undefined;

	const piStub = {
		on: (event: string, fn: (event: any, ctx: any) => any) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerShortcut: () => {},
		registerCommand: (name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) => {
			commands.set(name, def.handler);
		},
		appendEntry: (type: string, data: unknown) => {
			appended.push({ type, data });
		},
		getSessionName: () => sessionName,
		setSessionName: (name: string) => {
			sessionName = name;
		},
	};

	briefMod.default(piStub as never);

	const branchEntries = [
		{ type: "message", message: { role: "user", content: "First prompt", timestamp: 1000 } },
		{
			type: "custom",
			customType: briefMod.SESSION_BRIEF_ENTRY_KEY,
			data: {
				topic: "Restored Topic",
				goal: "Restored Goal",
				completed: ["Step 1"],
				now: "Idle",
				updatedAt: 2000,
				turnCountAtUpdate: 1,
				source: "llm",
			},
		},
	];

	const ctxStub = {
		cwd: "/repo",
		mode: "tui",
		hasUI: true,
		thinkingLevel: "medium",
		sessionManager: {
			getBranch: () => branchEntries,
			getEntries: () => branchEntries,
			getLeafId: () => "leaf-1",
			getSessionId: () => "sess-1",
		},
		ui: {
			setWidget: (key: string, val: unknown) => {
				if (val === undefined) widgets.delete(key);
				else widgets.set(key, val);
			},
			setTitle: (t: string) => {
				terminalTitle = t;
			},
			notify: (msg: string) => {
				notifications.push(msg);
			},
		},
	};

	for (const fn of handlers.get("session_start") ?? []) {
		await fn({}, ctxStub);
	}

	// Widget mounted, title synced, manual session name NOT overwritten.
	assert.ok(widgets.has("session-brief:strip"));
	assert.ok(terminalTitle?.includes("Restored Topic"));
	assert.equal(sessionName, "User Custom Name");

	// /brief title updates topic and persists manual brief.
	await commands.get("brief")!("title New Manual Topic", ctxStub);
	assert.equal(appended.length, 1);
	assert.equal((appended[0]!.data as { topic: string }).topic, "New Manual Topic");
	assert.ok(notifications.some((n) => n.includes("New Manual Topic")));

	for (const fn of handlers.get("session_shutdown") ?? []) {
		await fn({}, ctxStub);
	}
	assert.equal(widgets.has("session-brief:strip"), false);
});

test("buildHerdrBriefPayload produces compact v1 JSON under 1200 bytes", () => {
	const facts = briefMod.extractSessionFacts(
		[
			{ type: "message", message: { role: "user", content: "Wire OSC 7501 and Herdr mods", timestamp: 1000 } },
			{
				type: "custom",
				customType: "work-plan:v1",
				data: {
					title: "Herdr OSC integration",
					groups: [{ name: "Core", steps: [{ text: "Add osc.ts", status: "done" }, { text: "Wire mods", status: "active" }] }],
				},
			},
		],
		"/repo",
	);
	const payload = briefMod.buildHerdrBriefPayload({
		cwd: "/repo",
		facts,
		brief: {
			topic: "Herdr OSC Integration",
			goal: "Surface session brief and OSC 7501 state in Herdr Desktop",
			completed: ["Added osc.ts", "Updated session-brief"],
			now: "Wiring Herdr mods",
			waitingOn: "Confirm layout",
			updatedAt: 5000,
			turnCountAtUpdate: 2,
			source: "llm",
		},
		attention: { kind: "waiting_user", label: "Waiting 2m ago", detail: "Confirm layout", icon: "◐" },
	});
	assert.equal(payload.v, 1);
	assert.equal(payload.topic, "Herdr OSC Integration");
	assert.equal(payload.state, "waiting_user");
	assert.equal(payload.doneCount, 3);
	assert.equal(payload.workPlan?.done, 1);
	assert.equal(payload.workPlan?.total, 2);
	assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") < 1200);
});

test("extractSessionFacts ignores errored file mutations and selectBriefModel excludes pi-virtual", () => {
	const facts = briefMod.extractSessionFacts(
		[
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc-fail", name: "edit", arguments: { path: "/repo/blocked.ts" } },
						{ type: "toolCall", id: "tc-ok", name: "write", arguments: { path: "/repo/ok.ts" } },
					],
				},
			},
			{ type: "message", message: { role: "toolResult", toolCallId: "tc-fail", isError: true, content: [] } },
			{ type: "message", message: { role: "toolResult", toolCallId: "tc-ok", isError: false, content: [] } },
		],
		"/repo",
	);
	assert.deepEqual(facts.touchedFiles, ["ok.ts"]);

	const virtual = { api: "pi-virtual", provider: "pi", id: "orchestrator" };
	const neon = { api: "pi-messages", provider: "litellm", id: "gemini-4-neon" };
	const resolved = briefMod.selectBriefModel([virtual, neon] as never, virtual as never, "session");
	assert.equal(resolved?.id, "gemini-4-neon");
});

test("session-brief skips registration in headless child subagents (PI_SUBAGENT_DEPTH > 0)", () => {
	const prev = process.env.PI_SUBAGENT_DEPTH;
	process.env.PI_SUBAGENT_DEPTH = "1";
	try {
		let registered = 0;
		const piStub = {
			on: () => { registered++; },
			registerShortcut: () => { registered++; },
			registerCommand: () => { registered++; },
		};
		briefMod.default(piStub as never);
		assert.equal(registered, 0);
	} finally {
		if (prev === undefined) delete process.env.PI_SUBAGENT_DEPTH;
		else process.env.PI_SUBAGENT_DEPTH = prev;
	}
});
