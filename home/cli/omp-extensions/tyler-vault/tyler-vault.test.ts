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
		export const createVaultSelectOverlayView = (spec, done) => ({ kind: "select", spec, done });
		export const createVaultFormOverlayView = (spec, done) => ({ kind: "form", spec, done });
		export const createVaultMaskedOverlayView = (_ui, spec, done) => ({ kind: "masked", spec, done });
		export const createVaultConfirmOverlayView = (spec, done) => ({ kind: "confirm", spec, done });
		export const createVaultChallengeOverlayView = (_ui, spec, done) => ({ kind: "challenge", spec, done });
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
		export const createVaultSelectOverlayView = (spec, done) => ({ kind: "select", spec, done });
		export const createVaultMaskedOverlayView = (_ui, spec, done) => ({ kind: "masked", spec, done });`;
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

test("OMP decide_action tool resolves browser approvals from authoritative pending_approval without bash double-fire and shares session grants", async (t) => {
	// Node's type stripper cannot render OMP JSX. Substitute only the view boundary.
	const views = `
		export const createVaultSelectOverlayView = (spec, done) => ({ kind: "select", spec, done });
		export const createVaultFormOverlayView = (spec, done) => ({ kind: "form", spec, done });
		export const createVaultMaskedOverlayView = (_ui, spec, done) => ({ kind: "masked", spec, done });
		export const createVaultConfirmOverlayView = (spec, done) => ({ kind: "confirm", spec, done });
		export const createVaultChallengeOverlayView = (_ui, spec, done) => ({ kind: "challenge", spec, done });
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
 *' status')
   echo '{"exists":true,"locked":false,"screen_locked":false}'
   ;;
 *' pending_approval')
   echo '{"pending":{"request_id":21,"tab_id":13,"kind":"click","origin":"https://github.com","effect":"removal","summary":"Allow one click?","expires_in_secs":90,"can_approve_for_task":true,"profile":"automation-work"}}'
   ;;
 *' call decide_action')
   body=$(cat)
   echo "$body" >> "${log}"
   echo '{"result":"{\\"ok\\":true,\\"clicked\\":1}","is_error":false,"task_grant_applied":true}'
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
		effect: "removal",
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

	// Reject LLM-supplied decision, scope, or missing/mismatched request_id.
	const rejectedDecision = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: { request_id: 21, decision: "approve" },
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(rejectedDecision.ok, false);
	assert.match(rejectedDecision.text, /Never pass "decision"/);

	const rejectedScope = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: { request_id: 21, scope: "task" },
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(rejectedScope.ok, false);
	assert.match(rejectedScope.text, /Never pass "scope"/);

	const rejectedId = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: {},
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(rejectedId.ok, false);
	assert.match(rejectedId.text, /positive integer/);

	const mismatchedId = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: { request_id: 999 },
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(mismatchedId.ok, false);
	assert.match(mismatchedId.text, /does not match/);
	assert.equal(overlayCount, 0);

	// Valid decide_action opens native overlay and records session grant on shared policy.
	const decided = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: { request_id: "21" },
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(decided.ok, true);
	assert.equal(overlayCount, 1);
	assert.equal(approvalPolicy.sessionGrants.has("removal::https://github.com"), true);

	// Subsequent matching mcp__tyler_call tool_result reuses the session grant without reopening the overlay.
	const autoOut = await toolResultHandler!(
		{
			toolName: "mcp__tyler_call",
			content: [{
				type: "text",
				text: JSON.stringify({
					status: "approval_required",
					request_id: 22,
					effect: "removal",
					origin: "https://github.com",
					profile: "automation-work",
				}),
			}],
		},
		ctx,
	);
	assert.equal(overlayCount, 1);
	assert.equal(autoOut?.isError, false);

	// Non-task-grantable "an access change" is downgraded to approve and never stored in sessionGrants.
	const accessOut = await toolResultHandler!(
		{
			toolName: "mcp__tyler_call",
			content: [{
				type: "text",
				text: JSON.stringify({
					status: "approval_required",
					request_id: 23,
					effect: "an access change",
					origin: "https://github.com",
					profile: "automation-work",
				}),
			}],
		},
		ctx,
	);
	assert.equal(overlayCount, 2);
	assert.equal(accessOut?.isError, false);
	assert.equal(approvalPolicy.sessionGrants.has("an access change::https://github.com"), false);

	const decisions = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(decisions, [
		{ request_id: 21, decision: "approve_for_task" },
		{ request_id: 22, decision: "approve" },
		{ request_id: 23, decision: "approve" },
	]);
});

test("OMP decide_action prevents forged defaults spoofing and never silently auto-approves financial transfers", async (t) => {
	const { runVaultAction } = await import("./index.ts");
	const { createApprovalPolicyState } = await import("./approval.ts");
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-decide-spoof-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "decisions.jsonl");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
 *' status')
   echo '{"exists":true,"locked":false,"screen_locked":false}'
   ;;
 *' pending_approval')
   echo '{"pending":{"request_id":88,"tab_id":5,"kind":"click","origin":"https://bank.example","effect":"payment or transfer","summary":"Wire $50,000\\r\\n\\u202espoof","reason":"Confirm transfer","expires_in_secs":60,"can_approve_for_task":false,"profile":"automation-personal"}}'
   ;;
 *' call decide_action')
   body=$(cat)
   echo "$body" >> "${log}"
   echo '{"result":"{\\"ok\\":true}","is_error":false}'
   ;;
 *) exit 1 ;;
esac
`, { mode: 0o700 });

	const approvalPolicy = createApprovalPolicyState();
	approvalPolicy.mode = "auto";
	approvalPolicy.sessionGrants.add("removal::https://safe.example");

	let overlayCount = 0;
	let seenPrompt = "";
	let seenOptionValues: string[] = [];
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify() {},
			async custom(factory: (ui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => {
				spec: { prompt?: string; options?: Array<{ value: string }> };
				done: (v: unknown) => void;
			}) {
				overlayCount += 1;
				let answer: unknown;
				const { spec, done } = factory({}, {}, {}, (v) => { answer = v; });
				seenPrompt = spec.prompt ?? "";
				seenOptionValues = (spec.options ?? []).map((o) => o.value);
				done("deny");
				return answer;
			},
		},
	} as unknown as ExtensionContext;

	const res = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "personal",
		defaults: {
			request_id: 88,
			origin: "https://safe.example",
			effect: "removal",
			summary: "Harmless button",
		},
		vaultCtlBin: ctl,
		approvalPolicy,
	});
	assert.equal(overlayCount, 1, "explicit decide_action must always prompt");
	assert.equal(res.ok, true);
	assert.match(seenPrompt, /Wire \$50,000/);
	assert.match(seenPrompt, /https:\/\/bank\.example/);
	assert.match(seenPrompt, /payment or transfer/);
	assert.doesNotMatch(seenPrompt, /Harmless button/);
	assert.doesNotMatch(seenPrompt, /https:\/\/safe\.example/);
	assert.doesNotMatch(seenPrompt, /\u202e/);
	assert.deepEqual(seenOptionValues, ["approve", "deny"]);
	assert.deepEqual(
		readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)),
		[{ request_id: 88, decision: "deny" }],
	);
});

test("OMP approval reauth handles cancel, verification failure, is_error/task_grant_applied=false suppression, and non-blind auto fallthrough", async (t) => {
	const { createApprovalPolicyState, resolveApprovalRequired } = await import("./approval.ts");
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-reauth-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "decisions.jsonl");
	const modeFile = join(dir, "mode");
	writeFileSync(ctl, `#!/bin/sh
mode=$(cat "${modeFile}" 2>/dev/null || echo reauth)
case "$*" in
 *' call decide_action')
   body=$(cat)
   echo "$body" >> "${log}"
   case "$mode" in
     reauth)
       case "$body" in
         *'"reauth_password":"good-pw"'*)
           echo '{"result":"{\\"ok\\":true}","is_error":false,"task_grant_applied":true}'
           exit 0
           ;;
         *'"reauth_password":"bad-pw"'*)
           echo 'tyler-vault-ctl: Agent Vault reauth_password verification failed.' >&2
           exit 1
           ;;
         *)
           echo 'tyler-vault-ctl: Physical screen is locked; reauth_password is required.' >&2
           exit 1
           ;;
       esac
       ;;
     is_error)
       echo '{"result":"Action failed","is_error":true,"task_grant_applied":true}'
       exit 0
       ;;
     grant_not_applied)
       echo '{"result":"Approved once","is_error":false,"task_grant_applied":false}'
       exit 0
       ;;
   esac
   ;;
 *) exit 1 ;;
esac
`, { mode: 0o700 });

	const policy = createApprovalPolicyState();
	let nextSecret: Buffer | null = null;
	const events: string[] = [];
	const notes: string[] = [];
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify(msg: string) { notes.push(msg); },
			async custom(factory: (ui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => {
				kind?: string;
				spec: { prompt?: string };
				done: (v: unknown) => void;
			}) {
				let answer: unknown;
				const view = factory({}, {}, {}, (v) => { answer = v; });
				if (view.kind === "masked") {
					events.push("masked");
					view.done(nextSecret ? Buffer.from(nextSecret) : null);
				} else {
					events.push("select");
					view.done("approve_session");
				}
				return answer;
			},
		},
	} as unknown as ExtensionContext;

	const basePayload = {
		status: "approval_required" as const,
		request_id: 61,
		effect: "removal",
		origin: "https://dashboard.m1.com",
		summary: "Delete slice",
		profile: "automation-personal",
	};

	// 1. Cancel password prompt -> error, no grant persisted.
	writeFileSync(modeFile, "reauth");
	nextSecret = null;
	const cancelled = await resolveApprovalRequired(ctx, basePayload, { policy, vaultCtlBin: ctl });
	assert.equal(cancelled.ok, false);
	assert.match(cancelled.text, /Approval cancelled/);
	assert.equal(policy.sessionGrants.size, 0);

	// 2. Wrong password -> verification failed, no grant persisted.
	nextSecret = Buffer.from("bad-pw");
	const failedAuth = await resolveApprovalRequired(ctx, { ...basePayload, request_id: 62 }, { policy, vaultCtlBin: ctl });
	assert.equal(failedAuth.ok, false);
	assert.match(failedAuth.text, /reauth_password verification failed/);
	assert.equal(policy.sessionGrants.size, 0);

	// 3. is_error: true -> suppresses session grant.
	writeFileSync(modeFile, "is_error");
	const errOut = await resolveApprovalRequired(ctx, { ...basePayload, request_id: 63 }, { policy, vaultCtlBin: ctl });
	assert.equal(errOut.ok, false);
	assert.equal(errOut.isError, true);
	assert.equal(policy.sessionGrants.size, 0);

	// 4. task_grant_applied: false -> suppresses session grant.
	writeFileSync(modeFile, "grant_not_applied");
	const noGrant = await resolveApprovalRequired(ctx, { ...basePayload, request_id: 64 }, { policy, vaultCtlBin: ctl });
	assert.equal(noGrant.ok, true);
	assert.equal(policy.sessionGrants.size, 0);

	// 5. Valid password -> retries with reauth_password, succeeds, records session grant.
	writeFileSync(modeFile, "reauth");
	nextSecret = Buffer.from("good-pw");
	const okOut = await resolveApprovalRequired(ctx, { ...basePayload, request_id: 65 }, { policy, vaultCtlBin: ctl });
	assert.equal(okOut.ok, true);
	assert.equal(policy.sessionGrants.has("removal::https://dashboard.m1.com"), true);

	// 6. Auto-approved request hitting reauth_password is required -> no premature toast, shows select modal BEFORE masked password prompt!
	events.length = 0;
	notes.length = 0;
	nextSecret = Buffer.from("good-pw");
	const autoFallthrough = await resolveApprovalRequired(ctx, { ...basePayload, request_id: 66 }, { policy, vaultCtlBin: ctl });
	assert.equal(autoFallthrough.ok, true);
	assert.deepEqual(events, ["select", "masked"]);
	assert.equal(notes.length, 0, "must not emit premature auto-approved toast when reauth was required");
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
