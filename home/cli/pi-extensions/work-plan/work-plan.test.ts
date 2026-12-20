import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

const nodeModulesDir = process.env.PI_EXTENSION_NODE_MODULES;
if (!nodeModulesDir) {
	throw new Error("PI_EXTENSION_NODE_MODULES must point to the pinned Pi node_modules");
}
const requireFromPi = createRequire(`${nodeModulesDir}/package.json`);
const tuiMod = await import(pathToFileURL(requireFromPi.resolve("@earendil-works/pi-tui")).href);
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
	const plan = {
		title: "Release",
		groups: [
			{
				name: "I. Prepare",
				steps: [
					{ text: "Step A", status: "pending" as const },
					{ text: "Step B", status: "pending" as const },
				],
			},
			{
				name: "II. Build",
				steps: [
					{ text: "Step C", status: "pending" as const },
					{ text: "Step D", status: "pending" as const },
					{ text: "Step E", status: "pending" as const },
				],
			},
			{
				name: "III. Ship",
				steps: [
					{ text: "Step F", status: "pending" as const },
					{ text: "Step G", status: "pending" as const },
					{ text: "Step H", status: "pending" as const },
					{ text: "Step I", status: "pending" as const },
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
