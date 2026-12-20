import assert from "node:assert/strict";
import test from "node:test";
import * as osc from "./osc.ts";

test("formatOsc7501 encodes child id, progress, kind, app, and sanitized base64 title/msg", () => {
	const seq = osc.formatOsc7501({
		state: "blocked",
		id: "brief/question",
		kind: "question",
		progress: 140,
		app: "pi",
		title: "Auth\nRefactor",
		msg: "Pick\u202e JWT or\tcookie?",
	});

	assert.ok(seq.startsWith("\x1b]7501;"));
	assert.ok(seq.endsWith("\x1b\\"));
	assert.ok(seq.includes("state=blocked"));
	assert.ok(seq.includes("id=brief/question"));
	assert.ok(seq.includes("kind=question"));
	assert.ok(seq.includes("progress=100"));
	assert.ok(seq.includes("app=pi"));

	const titleMatch = /title=([A-Za-z0-9+/=]+)/.exec(seq);
	if (!titleMatch) throw new Error("expected title");
	assert.equal(Buffer.from(titleMatch[1]!, "base64").toString("utf8"), "Auth Refactor");

	const msgMatch = /msg=([A-Za-z0-9+/=]+)/.exec(seq);
	if (!msgMatch) throw new Error("expected msg");
	assert.equal(Buffer.from(msgMatch[1]!, "base64").toString("utf8"), "Pick JWT or cookie?");

	const cleared = osc.formatOsc7501({ state: "clear", id: "sub/12" });
	assert.equal(cleared, "\x1b]7501;state=clear:id=sub/12\x1b\\");
});

test("formatOsc7501 drops invalid ids and ignores kind/progress outside allowed states", () => {
	const seq = osc.formatOsc7501({
		state: "done",
		id: "bad id with spaces",
		kind: "permission",
		progress: 50,
	});
	assert.equal(seq, "\x1b]7501;state=done\x1b\\");
});

test("formatOsc26 encodes Otty TAP v1 fields with base64 free-text and literal enums", () => {
	const seq = osc.formatOsc26({
		codeAgent: "pi",
		sessionId: "sess-1",
		sessionTitle: "Fix; semi=colon",
		projectFolder: "/home/aragao/repo",
		status: "awaiting-input",
		detail: "Needs decision",
		taskProgress: "2/4",
		taskList: ["Step 1", "Step 2"],
	});

	assert.ok(seq.startsWith("\x1b]26;CodeAgent=pi;"));
	assert.ok(seq.endsWith("\x1b\\"));
	assert.ok(seq.includes(";Status=awaiting-input;"));
	assert.ok(seq.includes(";TaskProgress=2/4;"));

	const titleMatch = /SessionTitle=([A-Za-z0-9+/=]+)/.exec(seq);
	if (!titleMatch) throw new Error("expected SessionTitle");
	assert.equal(Buffer.from(titleMatch[1]!, "base64").toString("utf8"), "Fix; semi=colon");

	const listMatch = /TaskList=([A-Za-z0-9+/=]+)/.exec(seq);
	if (!listMatch) throw new Error("expected TaskList");
	assert.equal(Buffer.from(listMatch[1]!, "base64").toString("utf8"), "Step 1\nStep 2");

	const cleared = osc.formatOsc26({ sessionTitle: "", status: "" });
	assert.equal(cleared, "\x1b]26;CodeAgent=pi;SessionTitle=;Status=\x1b\\");
});

test("canEmitOsc7501 detects Rex (REX_BLOCK / TERM_PROGRAM=rex), Herdr (HC_TERMINAL_ID), and PI_PROGRAM_STATUS overrides", () => {
	assert.equal(osc.canEmitOsc7501({ REX_BLOCK: "block:123" }, true), true);
	assert.equal(osc.canEmitOsc7501({ TERM_PROGRAM: "rex" }, true), true);
	assert.equal(osc.canEmitOsc7501({ HC_TERMINAL_ID: "t5" }, true), true);
	assert.equal(osc.canEmitOsc7501({ PI_PROGRAM_STATUS: "1" }, true), true);
	assert.equal(osc.canEmitOsc7501({ REX_BLOCK: "block:123", PI_PROGRAM_STATUS: "0" }, true), false);
	assert.equal(osc.canEmitOsc7501({ REX_BLOCK: "block:123" }, false), false);
	assert.equal(osc.canEmitOsc7501({}, true), false);
});
