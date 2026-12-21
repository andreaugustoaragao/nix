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
const aiMod = await import("@earendil-works/pi-ai");
const indexMod = await import("./index.ts");
const panelMod = await import("./panel.ts");
const frameMod = await import("../lib/tool-frame.ts");

function fakeTheme() {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		style: (text: string) => text,
		colors: { accent: "#fabd2f", text: "#ebdbb2" },
	};
}

test("selectExpandedGroups shows full plan before progress, then collapses completed groups", () => {
	const plan: import("./panel.ts").Plan = {
		title: "Release",
		groups: [
			{
				name: "I. Prepare",
				steps: [
					{ text: "Step A", status: "pending" },
					{ text: "Step B", status: "pending" },
				],
			},
			{
				name: "II. Build",
				steps: [
					{ text: "Step C", status: "pending" },
					{ text: "Step D", status: "pending" },
					{ text: "Step E", status: "pending" },
				],
			},
			{
				name: "III. Ship",
				steps: [
					{ text: "Step F", status: "pending" },
					{ text: "Step G", status: "pending" },
					{ text: "Step H", status: "pending" },
					{ text: "Step I", status: "pending" },
				],
			},
		],
	};

	// 0 done -> all groups expanded so user can review the full plan.
	assert.deepEqual([...panelMod.selectExpandedGroups(plan, false)], [0, 1, 2]);

	// Mark Group I complete and Group II active -> Group I collapses, Group II stays expanded.
	plan.groups[0]!.steps[0]!.status = "done";
	plan.groups[0]!.steps[1]!.status = "done";
	plan.groups[1]!.steps[0]!.status = "active";
	const afterProgress = panelMod.selectExpandedGroups(plan, false, 8);
	assert.equal(afterProgress.has(0), false);
	assert.equal(afterProgress.has(1), true);
	assert.equal(afterProgress.has(2), false);

	// expandAll overrides progressive collapse.
	assert.deepEqual([...panelMod.selectExpandedGroups(plan, true, 8)], [0, 1, 2]);
});

test("panel renders 2-line live waiting dock when a tool is running", () => {
	const comp = panelMod.panel(
		{ terminal: { rows: 40 } } as never,
		fakeTheme() as never,
		() => ({
			demo: false,
			folded: false,
			running: true,
			elapsed: 42_000,
			calls: 3,
			phase: "Using tools",
			activeTools: [{ name: "bash", summary: "$ nix build .#checks.aarch64-linux.fast", startedAt: 1000 }],
			nowMs: 43_000,
		}),
		() => {},
		() => {},
		() => false,
		() => {},
	);
	const lines = comp.render(80);
	assert.equal(lines.length, 2);
	assert.match(tuiMod.stripTerminalSequences(lines[0]!), /Waiting for bash.*0:42.*ESC stop/);
	assert.match(tuiMod.stripTerminalSequences(lines[1]!), /└─ ▸ \$ nix build .*42s/);
});

test("toolFrame embeds title in top border, metadata in bottom border, and calloutBox renders left accent", () => {
	const theme = fakeTheme();
	const vp = new frameMod.FrameViewport();
	let clickedTitle = false;
	const comp = frameMod.toolFrame({
		events: { emit: () => {} } as never,
		theme: theme as never,
		viewport: vp,
		redraw: () => {},
		padding: 0,
		rows: 6,
		title: "bash · done",
		footer: "1.4s",
		body: (width) => ["$ echo hi", frameMod.sectionRule("Output", width, theme as never), "hi"],
		onTitleClick: () => { clickedTitle = true; },
	});
	const lines = comp.render(60);
	assert.match(lines[0]!, /^╭─ bash · done ─+╮$/);
	assert.match(lines[2]!, /─ Output ─+/);
	assert.match(lines[lines.length - 1]!, /^╰─ 1\.4s ─+╯$/);
	assert.equal(lines.length, 5); // 2 borders + 3 body lines (saved 2 title-row lines)

	// Clicking top border (y=0) triggers onTitleClick.
	comp.handleMouse?.({ type: "click", button: "left", x: 5, y: 0 } as never);
	assert.equal(clickedTitle, true);

	const callout = frameMod.calloutBox(theme as never, {
		title: "Advisor",
		summary: "1 blocker",
		tone: "error",
		lines: ["Hold release until receipt check passes."],
		width: 60,
	});
	assert.equal(callout[0], "✗ Advisor · 1 blocker");
	assert.equal(callout[1], "│ Hold release until receipt check passes.");
});

test("renderKeyHints renders right-aligned keybindings without duplicating footer status", () => {
	const theme = fakeTheme();
	const keys: Record<string, string> = {
		"app.message.followUp": "alt+enter",
		"tui.input.submit": "enter",
		"app.interrupt": "escape",
	};
	const busy = indexMod.renderKeyHints(80, theme as never, true, (id) => keys[id] ?? "");
	assert.equal(busy.length, 1);
	assert.match(busy[0]!, /^\s+Queue alt\+enter\s+Steer enter\s+Stop escape$/);
	assert.doesNotMatch(busy[0]!, /Main|medium|◇/);
	assert.ok(tuiMod.visibleWidth(busy[0]!) <= 80);

	const idle = indexMod.renderKeyHints(80, theme as never, false, (id) => keys[id] ?? "");
	assert.equal(idle.length, 1);
	assert.match(idle[0]!, /^\s+Send enter$/);
	assert.ok(tuiMod.visibleWidth(idle[0]!) <= 80);

	const narrow = indexMod.renderKeyHints(16, theme as never, true, (id) => keys[id] ?? "");
	assert.equal(narrow.length, 1);
	assert.ok(tuiMod.visibleWidth(narrow[0]!) <= 16);
});

test("work_plan accepts 250-char step (<=360) and 200-char title (<=240)", async () => {
	let registeredTool: { parameters: unknown; execute: (...args: unknown[]) => Promise<unknown> } | undefined;
	const fakePi = {
		on: () => {},
		registerTool: (tool: typeof registeredTool) => {
			registeredTool = tool;
		},
		registerCommand: () => {},
		appendEntry: () => {},
		getSettings: () => ({}),
	};
	indexMod.default(fakePi as never);
	if (!registeredTool) throw new Error("work_plan tool should be registered");
	const tool = registeredTool;

	const title200 = "T".repeat(200);
	const step250 = "S".repeat(250);
	const validArgs = {
		action: "create",
		title: title200,
		groups: [{ name: "Phase 1", steps: [step250] }],
	};
	const validated = aiMod.validateToolArguments(
		{ name: "work_plan", parameters: tool.parameters } as never,
		{ type: "toolCall", id: "1", name: "work_plan", arguments: validArgs },
	);
	assert.equal(validated.title, title200);
	assert.equal(validated.groups[0].steps[0], step250);

	const res = (await tool.execute("1", validated, undefined, undefined, { mode: "rpc" })) as {
		details: { summary: string };
	};
	assert.equal(res.details.summary, `0/1 · ${title200}`);

	assert.throws(() =>
		aiMod.validateToolArguments(
			{ name: "work_plan", parameters: tool.parameters } as never,
			{
				type: "toolCall",
				id: "2",
				name: "work_plan",
				arguments: { action: "create", title: "T".repeat(241), groups: [{ name: "G", steps: ["ok"] }] },
			},
		),
	);
	assert.throws(() =>
		aiMod.validateToolArguments(
			{ name: "work_plan", parameters: tool.parameters } as never,
			{
				type: "toolCall",
				id: "3",
				name: "work_plan",
				arguments: { action: "create", title: "Ok", groups: [{ name: "G", steps: ["S".repeat(361)] }] },
			},
		),
	);
});

test("work_plan update results remain silent when collapsed even without a mounted dock", async () => {
	let registeredTool:
		| {
				execute: (...args: unknown[]) => Promise<{ content: { type: string; text: string }[]; details: Record<string, unknown> }>;
				renderResult: (result: any, options: any, theme: any, ctx: any) => { render(w: number): string[] };
		  }
		| undefined;
	const fakePi = {
		on: () => {},
		registerTool: (tool: typeof registeredTool) => {
			registeredTool = tool;
		},
		registerCommand: () => {},
		appendEntry: () => {},
		getSettings: () => ({}),
	};
	indexMod.default(fakePi as never);
	if (!registeredTool) throw new Error("work_plan tool should be registered");

	const created = await registeredTool.execute(
		"1",
		{ action: "create", title: "Timeline cleanup", groups: [{ name: "Phase 1", steps: ["Trim noise"] }] },
		undefined,
		undefined,
		{ mode: "rpc" },
	);
	const updated = await registeredTool.execute(
		"2",
		{ action: "update", step: 1, status: "done" },
		undefined,
		undefined,
		{ mode: "rpc" },
	);

	const theme = fakeTheme();
	const collapsedUpdate = registeredTool.renderResult(updated, { expanded: false }, theme, { isError: false, outputPad: 0 });
	assert.deepEqual(collapsedUpdate.render(80), []);

	const expandedUpdate = registeredTool.renderResult(updated, { expanded: true }, theme, { isError: false, outputPad: 0 });
	assert.match(expandedUpdate.render(80)[0]!, /Plan · 1\/1 · Timeline cleanup/);

	const collapsedCreate = registeredTool.renderResult(created, { expanded: false }, theme, { isError: false, outputPad: 0 });
	assert.match(collapsedCreate.render(80)[0]!, /Plan · 0\/1 · Timeline cleanup/);
});
