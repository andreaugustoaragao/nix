import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	createFormController,
	createMaskedController,
	createSelectController,
	isTernNativeSurface,
	withTernBlockedStatus,
} from "./controller.ts";

test("createMaskedController masks input, handles paste/backspace/clear, and submits Buffer", () => {
	let submitted: Buffer | null | undefined;
	let lastCount = 0;
	let lastErr: string | undefined;
	const ctrl = createMaskedController(
		"Master password",
		(n, err) => {
			lastCount = n;
			lastErr = err;
		},
		(val) => {
			submitted = val;
		},
	);
	ctrl.handleKey({ id: "enter" });
	assert.equal(submitted, undefined);
	assert.match(lastErr ?? "", /Enter master password/);
	ctrl.handlePaste({ text: "ab\nc" });
	assert.equal(lastCount, 0);
	assert.match(lastErr ?? "", /Field cleared/);
	ctrl.handleKey({ id: "ctrl+u" });
	ctrl.handlePaste({ text: "abc" });
	ctrl.handleKey({ id: "backspace" });
	ctrl.handleKey({ id: "x", text: "z" });
	assert.equal(lastCount, 3);
	ctrl.handleKey({ id: "enter" });
	assert.ok(Buffer.isBuffer(submitted));
	assert.equal((submitted as Buffer).toString("utf8"), "abz");
	assert.equal(ctrl.count(), 0);
});

test("createFormController hides secret display values and enforces required fields", () => {
	let out: Record<string, string> | null | undefined;
	const ctrl = createFormController(
		[
			{ name: "alias", label: "Alias", required: true },
			{ name: "password", label: "Password", secret: true, required: true },
		],
		() => {},
		(v) => {
			out = v;
		},
	);
	ctrl.handleKey({ id: "a", text: "g" });
	ctrl.handleKey({ id: "enter" });
	assert.equal(out, undefined);
	assert.equal(ctrl.activeIndex(), 1);
	assert.match(ctrl.error() ?? "", /Password is required/);
	ctrl.handleKey({ id: "s", text: "s" });
	ctrl.handleKey({ id: "e", text: "e" });
	assert.equal(ctrl.displayValue(0), "g");
	assert.equal(ctrl.displayValue(1), "(2) ••");
	ctrl.handleKey({ id: "enter" });
	assert.deepEqual(out, { alias: "g", password: "se" });
});

test("OMP rejects invalid paste, preserves complex passwords exactly and blocks mismatches", () => {
	let submitted: Record<string, string> | null | undefined;
	const ctrl = createFormController(
		["password", "confirm_password"].map((name) => ({ name, label: name, secret: true, required: true })),
		() => {}, (value) => { submitted = value; },
	);
	for (const text of ["a\rb", "a\tb", "x".repeat(4097)]) {
		ctrl.handlePaste({ text });
		ctrl.handleKey({ id: "enter" });
		assert.match(ctrl.error() ?? "", /Field cleared/);
		assert.equal(submitted, undefined);
		ctrl.handleKey({ id: "ctrl+u" });
	}
	const text = " §!#$%&'*()+~\\\"🦋子e\u0301 ";
	ctrl.handlePaste({ text });
	ctrl.handleKey({ id: "tab" });
	ctrl.handlePaste({ text: text.trim() });
	ctrl.handleKey({ id: "enter" });
	assert.match(ctrl.error() ?? "", /Passwords differ/);
	assert.equal(ctrl.displayValue(1), "");
	assert.doesNotMatch(ctrl.displayValue(0), /§|🦋|子/);
	assert.equal(submitted, undefined);
	ctrl.handlePaste({ text });
	ctrl.handleKey({ id: "enter" });
	assert.deepEqual(submitted, { password: text, confirm_password: text });
});

test("OMP private setup resumes once and never resumes after cancellation or disposal", () => {
	for (const action of ["ready", "cancel", "dispose"]) {
		const ready = new AbortController();
		const results: (string | null)[] = [];
		const ctrl = createSelectController([{ value: "check" }], () => {}, (value) => results.push(value), ready.signal);
		if (action === "cancel") ctrl.handleKey({ id: "escape" });
		if (action === "dispose") ctrl.dispose();
		ready.abort();
		ctrl.handleKey({ id: "enter" });
		assert.deepEqual(results, action === "dispose" ? [] : [action === "ready" ? "check" : null]);
	}
});

test("createSelectController navigates with j/k and arrow keys and cancels on escape", () => {
	let choice: string | null | undefined;
	const ctrl = createSelectController(
		[{ value: "a" }, { value: "b" }, { value: "c" }],
		() => {},
		(v) => {
			choice = v;
		},
	);
	ctrl.handleKey({ id: "j" });
	ctrl.handleKey({ id: "down" });
	ctrl.handleKey({ id: "enter" });
	assert.equal(choice, "c");

	let cancelled: string | null | undefined;
	const ctrl2 = createSelectController([{ value: "a" }], () => {}, (v) => {
		cancelled = v;
	});
	ctrl2.handleKey({ id: "escape" });
	assert.equal(cancelled, null);
});

test("OMP desktop account picker cancels, selects the second login, and clears the preference", async (t) => {
	// Node's type stripper cannot render OMP JSX. Substitute only the view
	// boundary; run the real extension entry point, picker controller and CLI adapter.
	const views = `
		export const createVaultSelectOverlayView = (spec, done) => ({ spec, done });
		export const createVaultFormOverlayView = (spec, done) => ({ spec, done });
		export const createVaultConfirmOverlayView = null, createVaultMaskedOverlayView = null, createVaultChallengeOverlayView = null;
		export const renderVaultToolCall = null, renderVaultToolResult = null;`;
	const hooks = registerHooks({
		resolve(name, context, next) {
			if (
				name === "./overlay.tsx" &&
				(context.parentURL === new URL("./index.ts", import.meta.url).href ||
					context.parentURL === new URL("./approval.ts", import.meta.url).href)
			) {
				return { url: `data:text/javascript,${encodeURIComponent(views)}`, shortCircuit: true };
			}
			return next(name, context);
		},
	});
	const { runVaultAction } = await import("./index.ts").finally(() => hooks.deregister());
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-picker-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const origin = "https://login.example.test";
	const items = ["a", "b"].map((id) => ({ kind: "login", id, alias: `private-${id}`, desktop_eligible: true, fields: ["username"], origins: [origin] }));
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
 *' status') echo '{"exists":true,"profile":"automation-work","locked":false,"screen_locked":false}' ;;
 *' list') echo '${JSON.stringify({ items, desktop_preferences: { [origin]: "a" } })}' ;;
 *' call desktop_preference') cat > "${dir}/changed"; echo '{}' ;;
 *) exit 1 ;;
esac
`, { mode: 0o700 });
	const params = { profile: "work", vaultCtlBin: ctl, action: "choose_login" } as const;
	const run = (keys: string[]) => runVaultAction({
		cwd: dir, mode: "tui", hasUI: true,
		ui: {
			async custom(factory: (ui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => {
				spec: { profile: string; options?: { value: string }[]; fields?: { name: string }[] };
				done: (value: unknown) => void;
			}) {
				let answer: unknown;
				const { spec, done } = factory({}, {}, {}, (value) => { answer = value; });
				assert.equal(spec.profile, "automation-work");
				if (spec.options) {
					assert.deepEqual(spec.options.map((o) => o.value), ["cancel", "a", "b", "clear"]);
					const controller = createSelectController(spec.options, () => {}, done);
					for (const id of keys) controller.handleKey({ id });
				} else {
					assert.deepEqual(spec.fields?.map((f) => f.name), ["origin"]);
					done({ origin });
				}
				return answer;
			},
		},
	} as unknown as ExtensionContext, params);
	assert.equal((await run(["escape"])).details.status, "cancelled");
	assert.throws(() => readFileSync(join(dir, "changed")), /ENOENT/);
	for (const [keys, item] of [[["down", "down", "enter"], "b"], [["up", "enter"], null]] as const) {
		const result = await run([...keys]);
		assert.equal(result.details.status, "updated");
		assert.doesNotMatch(JSON.stringify(result), /private-/);
		assert.deepEqual(JSON.parse(readFileSync(join(dir, "changed"), "utf8")), { origin, item });
	}
});

test("OMP approval hook intercepts approval_required, sends approve_for_task, and auto-approves subsequent matching requests", async (t) => {
	const views = `
		export const createVaultSelectOverlayView = (spec, done) => ({ spec, done });`;
	const hooks = registerHooks({
		resolve(name, context, next) {
			if (name === "./overlay.tsx" && context.parentURL === new URL("./approval.ts", import.meta.url).href) {
				return { url: `data:text/javascript,${encodeURIComponent(views)}`, shortCircuit: true };
			}
			return next(name, context);
		},
	});
	const { registerTylerApprovalHooks, createApprovalPolicyState } = await import("./approval.ts").finally(() => hooks.deregister());
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-approval-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "decisions.jsonl");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
 *' call decide_action')
   body=$(cat)
   echo "$body" >> "${log}"
   echo '{"result":"{\\"ok\\":true,\\"deleted\\":1}","is_error":false}'
   ;;
 *) exit 1 ;;
esac
`, { mode: 0o700 });

	let toolResultHandler: ((event: Record<string, unknown>, ctx: ExtensionContext) => Promise<Record<string, unknown> | void>) | undefined;
	const fakePi = {
		registerCommand() {},
		on(event: string, fn: typeof toolResultHandler) {
			if (event === "tool_result") toolResultHandler = fn;
		},
	};
	const policy = createApprovalPolicyState();
	registerTylerApprovalHooks(fakePi as never, { policy, vaultCtlBin: ctl });
	assert.ok(toolResultHandler, "expected tool_result handler registered");

	let overlayCount = 0;
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify() {},
			async custom(factory: (ui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => { done: (v: unknown) => void }) {
				overlayCount += 1;
				let answer: unknown;
				const { done } = factory({}, {}, {}, (v) => { answer = v; });
				done("approve_session");
				return answer;
			},
		},
	} as unknown as ExtensionContext;

	const payload1 = JSON.stringify({
		status: "approval_required",
		request_id: 11,
		tab_id: 3,
		effect: "removal",
		origin: "https://mail.google.com",
		profile: "automation-personal",
		summary: "Allow one click?",
	});
	const out1 = await toolResultHandler!({ toolName: "mcp__tyler_call", content: [{ type: "text", text: payload1 }] }, ctx);
	assert.equal(overlayCount, 1);
	assert.equal(out1?.isError, false);

	// Second removal on same origin auto-approves without opening overlay
	const payload2 = JSON.stringify({
		status: "approval_required",
		request_id: 12,
		tab_id: 3,
		effect: "removal",
		origin: "https://mail.google.com",
		profile: "automation-personal",
		summary: "Allow one click?",
	});
	const out2 = await toolResultHandler!({ toolName: "mcp__tyler_tyler_call", content: [{ type: "text", text: payload2 }] }, ctx);
	assert.equal(overlayCount, 1);
	assert.equal(out2?.isError, false);

	const decisions = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(decisions, [
		{ request_id: 11, decision: "approve_for_task" },
		{ request_id: 12, decision: "approve" },
	]);
});

test("OMP decide_action tool resolves browser approvals without bash double-fire and shares session grants", async (t) => {
	// Node's type stripper cannot render OMP JSX. Substitute only the view boundary.
	const views = `
		export const createVaultSelectOverlayView = (spec, done) => ({ spec, done });
		export const createVaultFormOverlayView = (spec, done) => ({ spec, done });
		export const createVaultConfirmOverlayView = null, createVaultMaskedOverlayView = null, createVaultChallengeOverlayView = null;
		export const renderVaultToolCall = null, renderVaultToolResult = null;`;
	const hooks = registerHooks({
		resolve(name, context, next) {
			if (
				name === "./overlay.tsx" &&
				(context.parentURL === new URL("./index.ts", import.meta.url).href ||
					context.parentURL === new URL("./approval.ts", import.meta.url).href)
			) {
				return { url: `data:text/javascript,${encodeURIComponent(views)}`, shortCircuit: true };
			}
			return next(name, context);
		},
	});
	const [{ runVaultAction }, { registerTylerApprovalHooks, createApprovalPolicyState }] = await Promise.all([
		import("./index.ts"),
		import("./approval.ts"),
	]).finally(() => hooks.deregister());
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-decide-action-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "decisions.jsonl");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
 *' call decide_action')
   body=$(cat)
   echo "$body" >> "${log}"
   echo '{"result":"{\\"ok\\":true,\\"clicked\\":1}","is_error":false}'
   ;;
 *) exit 1 ;;
esac
`, { mode: 0o700 });

	let toolResultHandler: ((event: Record<string, unknown>, ctx: ExtensionContext) => Promise<Record<string, unknown> | void>) | undefined;
	const fakePi = {
		registerCommand() {},
		on(event: string, fn: typeof toolResultHandler) {
			if (event === "tool_result") toolResultHandler = fn;
		},
	};
	const approvalPolicy = createApprovalPolicyState();
	registerTylerApprovalHooks(fakePi as never, { policy: approvalPolicy, vaultCtlBin: ctl });
	assert.ok(toolResultHandler, "expected tool_result handler registered");

	let overlayCount = 0;
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify() {},
			async custom(factory: (ui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => { done: (v: unknown) => void }) {
				overlayCount += 1;
				let answer: unknown;
				const { done } = factory({}, {}, {}, (v) => { answer = v; });
				done("approve_session");
				return answer;
			},
		},
	} as unknown as ExtensionContext;

	const payloadLine = JSON.stringify({
		status: "approval_required",
		request_id: 21,
		tab_id: 13,
		effect: "an access change",
		origin: "https://github.com",
		profile: "automation-work",
		summary: "Allow one click?",
	});

	// Outer bash tool_result must NOT fire (mcp__tyler_call already fires tool_result directly).
	const bashIgnored = await toolResultHandler!(
		{
			toolName: "bash",
			input: { command: "mcp__tyler_call locator_action --arguments '{\"tab_id\":13}'" },
			content: [{ type: "text", text: payloadLine }],
		},
		ctx,
	);
	assert.equal(bashIgnored, undefined);
	assert.equal(overlayCount, 0);

	// Reject LLM-supplied decision or missing request_id.
	const rejectedDecision = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: { request_id: 21, decision: "approve" },
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(rejectedDecision.ok, false);
	assert.match(rejectedDecision.text, /Never pass "decision"/);

	const rejectedId = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: {},
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(rejectedId.ok, false);
	assert.match(rejectedId.text, /positive integer/);

	// Valid decide_action opens native overlay and records session grant on shared policy.
	const decided = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: {
			request_id: "21",
			origin: "https://github.com",
			effect: "an access change",
			summary: "Allow one click?",
		},
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(decided.ok, true);
	assert.equal(overlayCount, 1);

	// Subsequent matching mcp__tyler_call tool_result reuses the session grant without reopening the overlay.
	const autoOut = await toolResultHandler!(
		{
			toolName: "mcp__tyler_call",
			content: [{
				type: "text",
				text: JSON.stringify({
					status: "approval_required",
					request_id: 22,
					effect: "an access change",
					origin: "https://github.com",
					profile: "automation-work",
				}),
			}],
		},
		ctx,
	);
	assert.equal(overlayCount, 1);
	assert.equal(autoOut?.isError, false);

	const decisions = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(decisions, [
		{ request_id: 21, decision: "approve_for_task" },
		{ request_id: 22, decision: "approve" },
	]);
});

test("withTernBlockedStatus emits OSC 7501 blocked/clear only inside Tern TTY", async () => {
	const writes: string[] = [];
	const res = await withTernBlockedStatus(
		{ kind: "auth", title: "Tyler Vault", msg: "Unlock vault" },
		async () => "ok",
		{ env: { TERN_PANE: "pane-1" }, isTTY: true, write: (c) => writes.push(c) },
	);
	assert.equal(res, "ok");
	assert.equal(writes.length, 2);
	assert.match(writes[0]!, /^\x1b\]7501;state=blocked:id=omp-tyler-vault-\d+:kind=auth:title=.+:msg=.+\x1b\\$/);
	assert.match(writes[1]!, /^\x1b\]7501;state=clear:id=omp-tyler-vault-\d+\x1b\\$/);

	writes.length = 0;
	await withTernBlockedStatus(
		{ kind: "auth", title: "Tyler Vault", msg: "Unlock vault" },
		async () => "ok",
		{ env: {}, isTTY: true, write: (c) => writes.push(c) },
	);
	assert.equal(writes.length, 0);

	await withTernBlockedStatus(
		{ kind: "auth", title: "Tyler Vault", msg: "Unlock vault" },
		async () => "ok",
		{ env: { TERN_PANE: "pane-1" }, isTTY: false, write: (c) => writes.push(c) },
	);
	assert.equal(writes.length, 0);
});

test("createMaskedController handleEdit, submit, cancel, and isNumericOnly work", () => {
	let lastCount = 0;
	let result: Buffer | null = null;
	const ctrl = createMaskedController(
		"Code",
		(n) => {
			lastCount = n;
		},
		(buf) => {
			result = buf;
		},
	);
	ctrl.handleEdit({ from: 0, to: 0, text: "" });
	assert.equal(lastCount, 0);
	ctrl.handleEdit({ from: 0, to: 0, text: "123456" });
	assert.equal(lastCount, 6);
	assert.equal(ctrl.isNumericOnly(), true);
	ctrl.handleEdit({ from: 2, to: 4, text: "" });
	assert.equal(lastCount, 4);
	ctrl.handleEdit({ from: 0, to: 4, text: "" });
	assert.equal(lastCount, 0);
	ctrl.handleEdit({ from: 0, to: 0, text: "654321" });
	assert.equal(ctrl.submit(), true);
	assert.equal(result!.toString("utf8"), "654321");
	result!.fill(0);
});

test("createSelectController selectIndex/confirm/cancel and isTernNativeSurface work", () => {
	assert.equal(isTernNativeSurface({ TERN_PANE: "p1" }), true);
	assert.equal(isTernNativeSurface({ TERN_PANE: "p1", TERN_TSP: "0" }), false);
	assert.equal(isTernNativeSurface({}), false);

	let picked: string | null = null;
	const ctrl = createSelectController(
		[{ value: "a" }, { value: "b" }],
		() => {},
		(v) => {
			picked = v;
		},
	);
	ctrl.selectIndex(1);
	ctrl.confirm();
	assert.equal(picked, "b");
});
