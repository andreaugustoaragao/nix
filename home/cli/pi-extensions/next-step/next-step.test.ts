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
const nextStepMod = await import("./index.ts");

test("deriveNextStep extracts slash commands, retro proposals, closing offers, and active work_plan steps", () => {
	assert.equal(
		nextStepMod.deriveNextStep("Applied the config. Run `/reload` to pick up the new footer."),
		"/reload",
	);

	assert.equal(
		nextStepMod.deriveNextStep(
			"Done.\n\n**Suggested follow-ups (not executed)**\n- **[Other] Guardrail — retire `.hm-backup` files:** Want me to add that?\n- **[Other] Determinism — add a Nix check:** Want me to add one?",
		),
		"yes to both",
	);

	assert.equal(
		nextStepMod.deriveNextStep(
			"Done.\n\n**Suggested follow-ups (not executed)**\n- **[Other] Guardrail — retire stale backups:** details\n- **[Other] Determinism:** None.",
		),
		"yes, retire stale backups",
	);

	assert.equal(
		nextStepMod.deriveNextStep("All tests pass. Want me to commit and push these changes?"),
		"yes, commit and push these changes",
	);

	assert.equal(
		nextStepMod.deriveNextStep("All done. Should I apply that?"),
		"yes, go ahead",
	);

	assert.equal(
		nextStepMod.deriveNextStep("Finished step 1.", {
			title: "Demo",
			groups: [
				{
					name: "Build",
					steps: [
						{ text: "Read files", status: "done" },
						{ text: "Wire up ghost text", status: "pending" },
					],
				},
			],
		}),
		"continue step 2: Wire up ghost text",
	);

	assert.equal(nextStepMod.deriveNextStep("Plain statement without follow-up."), undefined);
});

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
});

test("wrapEditorWithGhostText accepts suggestion on Tab or Right arrow and clears when typing", () => {
	let text = "";
	let renders = 0;
	let suggestion: string | undefined = "yes, run the checks";
	const fakeInner = {
		getText: () => text,
		setText: (next: string) => {
			text = next;
		},
		handleInput: (data: string) => {
			text += data;
		},
		render: (width: number) => [
			"─".repeat(width),
			`${tuiMod.CURSOR_MARKER}${" ".repeat(width)}`,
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

	// Typing normal characters dismisses ghost text instead of accepting it.
	text = "";
	suggestion = "yes, go ahead";
	wrapped.handleInput("n");
	assert.equal(text, "n");
	assert.equal(suggestion, undefined);
});
