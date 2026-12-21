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

const minimalUi = await import("./minimal-ui.ts");

const plainTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	style: (text: string) => text,
};

test("isHandledTool excludes dedicated UI tools and includes web/code/MCP tools", () => {
	for (const excluded of ["work_plan", "subagent", "elevate", "gpg_unlock", "orchestrator_handoff"]) {
		assert.equal(minimalUi.isHandledTool(excluded), false, excluded);
	}
	for (const included of ["read", "bash", "edit", "web_search", "web_fetch", "code_search", "codemode", "mcp__tyler__call"]) {
		assert.equal(minimalUi.isHandledTool(included), true, included);
	}
});

test("buildActionGroups merges consecutive completed/failed categories and keeps running separate", () => {
	const groups = minimalUi.buildActionGroups([
		{ tool: "read", category: "explore", target: "Cargo.toml", status: "done" },
		{ tool: "read", category: "explore", target: "flake.nix", status: "done" },
		{ tool: "bash", category: "command", target: "rg foo", status: "done" },
		{ tool: "bash", category: "command", target: "rg foo", status: "done" },
		{ tool: "bash", category: "command", target: "git status", status: "done" },
		{ tool: "web_search", category: "search", target: "q1", status: "error", errorSnippet: "fetch failed" },
		{ tool: "web_search", category: "search", target: "q2", status: "error", errorSnippet: "fetch failed" },
		{ tool: "bash", category: "command", target: "nix build", status: "running" },
	]);

	assert.equal(groups.length, 4);

	const explore = minimalUi.formatGroupPlain(groups[0]!);
	assert.equal(explore.verb, "Explored");
	assert.equal(explore.countText, "2 files");
	assert.equal(explore.detailText, "(Cargo.toml, flake.nix)");

	const ran = minimalUi.formatGroupPlain(groups[1]!);
	assert.equal(ran.verb, "Ran");
	assert.equal(ran.countText, "3 commands");
	assert.equal(ran.detailText, "(rg foo ×2 · git status)");

	const failed = minimalUi.formatGroupPlain(groups[2]!);
	assert.equal(failed.verb, "Failed");
	assert.equal(failed.countText, "2 web searches");
	assert.equal(failed.detailText, "(fetch failed ×2)");
	assert.equal(failed.hintText, "");

	const running = minimalUi.formatGroupPlain(groups[3]!);
	assert.equal(running.verb, "Running");
	assert.equal(running.detailText, "(nix build)");
	assert.equal(running.hintText, "");
});

test("renderActionLines elides middle groups and surfaces failure counts on long runs", () => {
	const groups = minimalUi.buildActionGroups([
		{ tool: "read", category: "explore", target: "a.ts", status: "done" },
		{ tool: "bash", category: "command", target: "cmd1", status: "done" },
		{ tool: "edit", category: "edit", target: "b.ts", status: "done" },
		{ tool: "web_search", category: "search", target: "q1", status: "error", errorSnippet: "fetch failed" },
		{ tool: "web_fetch", category: "fetch", target: "pi.dev", status: "done" },
		{ tool: "edit", category: "edit", target: "c.ts", status: "done" },
		{ tool: "bash", category: "command", target: "npm test", status: "running" },
	]);

	assert.equal(groups.length, 7);
	const lines = minimalUi.renderActionLines(groups, 120, 0, plainTheme as never);
	assert.equal(lines.length, 5);
	assert.match(lines[0]!.text, /Explored 1 file \(a\.ts\)/);
	assert.match(lines[1]!.text, /Ran 1 command \(cmd1\)/);
	assert.match(lines[2]!.text, /… 3 more actions \(1 search, 1 fetch, 1 edit: 1 failed\) …/);
	assert.match(lines[3]!.text, /Edited 1 file \(c\.ts\)/);
	assert.match(lines[4]!.text, /Running \(npm test\)$/);
});

test("summarizeTarget formats URLs, files, and queries cleanly", () => {
	assert.equal(
		minimalUi.summarizeTarget("web_fetch", { url: "https://www.pi.dev/packages" }, "/tmp"),
		"pi.dev/packages",
	);
	assert.equal(
		minimalUi.summarizeTarget("web_search", { query: "pi coding agent" }, "/tmp"),
		"pi coding agent",
	);
	assert.equal(
		minimalUi.summarizeTarget("read", { path: "/repo/home/cli/pi.nix", offset: 10, limit: 20 }, "/repo"),
		"pi.nix:10-29",
	);
});

test("minimal-ui pins run tasks aboveEditor while suppressing inline thinking-stream bullets until agent_end", () => {
	const handlers = new Map<string, (...args: any[]) => unknown>();
	const widgets = new Map<string, unknown>();
	let toolRendererFactory: ((tool: string, next: () => any) => any) | undefined;
	let renders = 0;

	const fakePi = {
		on: (event: string, fn: (...args: any[]) => unknown) => { handlers.set(event, fn); },
		registerToolRenderer: (fn: (tool: string, next: () => any) => any) => { toolRendererFactory = fn; },
		events: { on: () => {}, emit: () => {} },
	};
	minimalUi.default(fakePi as never);

	const fakeCtx = {
		mode: "tui",
		hasUI: true,
		cwd: "/repo",
		sessionManager: { getBranch: () => [] },
		ui: {
			setWidget: (key: string, factory: unknown) => {
				if (factory === undefined) widgets.delete(key);
				else widgets.set(key, factory);
			},
		},
	};

	handlers.get("session_start")!({}, fakeCtx);
	handlers.get("agent_start")!({}, fakeCtx);

	// Register the assistant toolCall slot so inline rendering can track it.
	handlers.get("message_update")!(
		{
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "/repo/a.ts" } }],
			},
			assistantMessageEvent: { type: "toolcall_end" },
		},
		fakeCtx,
	);

	const renderer = toolRendererFactory!("read", () => undefined);
	let invalidated = 0;
	const callState: Record<string, unknown> = {};
	const inlineComp = renderer.renderCall(
		{ path: "/repo/a.ts" },
		plainTheme,
		{
			toolCallId: "t1",
			cwd: "/repo",
			outputPad: 0,
			expanded: false,
			isPartial: true,
			executionStarted: true,
			argsComplete: false,
			isError: false,
			state: callState,
			invalidate: () => { invalidated++; },
		},
	);

	handlers.get("tool_execution_start")!({ toolCallId: "t1", toolName: "read", args: { path: "/repo/a.ts" } }, fakeCtx);
	assert.ok(widgets.has("minimal-ui:activity"));

	const factory = widgets.get("minimal-ui:activity") as (tui: any, theme: any) => { render(w: number): string[] };
	const dockComp = factory({ requestRender: () => { renders++; } }, plainTheme);
	// In-flight running tools are not duplicated in minimal-ui:activity (work-plan owns the live spinner).
	assert.deepEqual(dockComp.render(100), []);
	// Inline transcript bullet is suppressed while the run is active (zero duplication).
	assert.deepEqual(inlineComp.render(100), []);

	// Completing t1 updates the bottom dock to "Explored 1 file" while still keeping inline suppressed.
	handlers.get("tool_execution_end")!({ toolCallId: "t1", toolName: "read", isError: false }, fakeCtx);
	assert.equal(renders, 1);
	assert.match(dockComp.render(100)[0]!, /Explored 1 file \(a\.ts\)/);
	assert.deepEqual(inlineComp.render(100), []);

	// On agent_end, the bottom dock unmounts and the inline summary settles once in the transcript.
	handlers.get("agent_end")!({}, fakeCtx);
	assert.equal(widgets.has("minimal-ui:activity"), false);
	assert.ok(invalidated >= 1);
	assert.equal(inlineComp.render(100).length, 1);
});

test("settled compaction folds routine explore/search/fetch steps and preserves edit/command outcomes", () => {
	const groups = minimalUi.buildActionGroups(
		[
			{ tool: "read", category: "explore", target: "a.ts", status: "done" },
			{ tool: "bash", category: "command", target: "npm test", status: "done", durationMs: 2400 },
			{ tool: "web_search", category: "search", target: "pi docs", status: "done" },
			{ tool: "edit", category: "edit", target: "a.ts", status: "done", outcome: "+12 -4" },
		],
		{ settled: true },
	);
	assert.equal(groups.length, 3);
	const routine = minimalUi.formatGroupPlain(groups[0]!);
	assert.equal(routine.verb, "Explored");
	assert.equal(routine.countText, "1 file, 1 search");
	const cmd = minimalUi.formatGroupPlain(groups[1]!);
	assert.equal(cmd.detailText, "(npm test (2.4s))");
	const edited = minimalUi.formatGroupPlain(groups[2]!);
	assert.equal(edited.detailText, "(a.ts (+12 -4))");
});
