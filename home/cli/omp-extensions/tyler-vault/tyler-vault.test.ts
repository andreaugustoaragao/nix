import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir, tmpdir } from "node:os";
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

test("OMP approval hook is stateless, puts deny at index 0, forwards approval_nonce, and wires /tyler-approval status/reset", async (t) => {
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
	const { registerTylerApprovalHooks } = await import("./approval.ts").finally(() => hooks.deregister());
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-approval-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "decisions.jsonl");
	const ctlLog = join(dir, "ctl.log");
	writeFileSync(ctl, `#!/bin/sh
echo "ARGV:$*" >> "${ctlLog}"
case "$*" in
 *' action_grants')
   echo '{"grants":[{"effect":"removal","origin":"https://mail.google.com","expires_in_secs":240}]}'
   ;;
 *' call clear_action_grants')
   cat >/dev/null
   echo '{"cleared":1}'
   ;;
 *' call decide_action')
   body=$(cat)
   echo "$body" >> "${log}"
   echo '{"result":"{\\"ok\\":true,\\"deleted\\":1}","is_error":false}'
   ;;
 *) exit 1 ;;
esac
`, { mode: 0o700 });

	const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	let toolResultHandler: ((event: Record<string, unknown>, ctx: ExtensionContext) => Promise<Record<string, unknown> | void>) | undefined;
	const fakePi = {
		registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, def.handler);
		},
		on(event: string, fn: typeof toolResultHandler) {
			if (event === "tool_result") toolResultHandler = fn;
		},
	};
	registerTylerApprovalHooks(fakePi as never, { vaultCtlBin: ctl });
	assert.ok(toolResultHandler, "expected tool_result handler registered");
	assert.ok(commands.has("tyler-approval"));

	let overlayCount = 0;
	let nextKeys: string[] = ["enter"];
	const notes: Array<{ msg: string; level?: string }> = [];
	const seenOptions: string[][] = [];
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify(msg: string, level?: string) {
				notes.push({ msg, level });
			},
			async custom(factory: (ui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => {
				spec: { options: Array<{ value: string }> };
				done: (v: unknown) => void;
			}) {
				overlayCount += 1;
				let answer: unknown;
				const { spec, done } = factory({}, {}, {}, (v) => { answer = v; });
				seenOptions.push(spec.options.map((o) => o.value));
				const controller = createSelectController(spec.options, () => {}, done);
				for (const id of nextKeys) controller.handleKey({ id });
				return answer;
			},
		},
	} as unknown as ExtensionContext;

	// 1. Default Enter selects index 0 ("deny")!
	nextKeys = ["enter"];
	const payload1 = JSON.stringify({
		status: "approval_required",
		request_id: 11,
		approval_nonce: "nonce-omp-11",
		display_lines: ["Delete email", "Origin: https://mail.google.com"],
		allowed_decisions: ["deny", "approve", "approve_for_task"],
		is_financial: false,
		requires_reauth: false,
		profile: "automation-personal",
	});
	const out1 = await toolResultHandler!({ toolName: "mcp__tyler_call", content: [{ type: "text", text: payload1 }] }, ctx);
	assert.equal(overlayCount, 1);
	assert.equal(out1?.isError, false);
	assert.deepEqual(seenOptions[0], ["deny", "approve", "approve_for_task"]);

	// 2. Navigating down twice selects "approve_for_task" when allowed
	nextKeys = ["down", "down", "enter"];
	const payload2 = JSON.stringify({
		status: "approval_required",
		request_id: 12,
		approval_nonce: "nonce-omp-12",
		display_lines: ["Delete email", "Origin: https://mail.google.com"],
		allowed_decisions: ["deny", "approve", "approve_for_task"],
		is_financial: false,
		requires_reauth: false,
		profile: "automation-personal",
	});
	const out2 = await toolResultHandler!({ toolName: "mcp__tyler_tyler_call", content: [{ type: "text", text: payload2 }] }, ctx);
	assert.equal(overlayCount, 2);
	assert.equal(out2?.isError, false);

	// 3. Subsequent request still opens modal (no client-side sessionGrants) and Esc -> deny
	nextKeys = ["escape"];
	const payload3 = JSON.stringify({
		status: "approval_required",
		request_id: 13,
		approval_nonce: "nonce-omp-13",
		display_lines: ["Delete email"],
		allowed_decisions: ["deny", "approve"],
		profile: "automation-personal",
	});
	const out3 = await toolResultHandler!({ toolName: "mcp__tyler_call", content: [{ type: "text", text: payload3 }] }, ctx);
	assert.equal(overlayCount, 3);
	assert.equal(out3?.isError, false);
	assert.deepEqual(seenOptions[2], ["deny", "approve"]);

	// /tyler-approval status & reset call action_grants & clear_action_grants; auto rejected
	await commands.get("tyler-approval")!("status", ctx);
	assert.match(notes.at(-1)?.msg ?? "", /removal @ https:\/\/mail\.google\.com/);
	await commands.get("tyler-approval")!("reset", ctx);
	assert.match(notes.at(-1)?.msg ?? "", /Cleared Tyler action grants/);
	await commands.get("tyler-approval")!("auto", ctx);
	assert.equal(notes.at(-1)?.level, "warning");

	const ctlLogText = readFileSync(ctlLog, "utf8");
	assert.match(ctlLogText, /ARGV:--profile automation-personal --auto-spawn action_grants/);
	assert.match(ctlLogText, /ARGV:--profile automation-personal --auto-spawn call clear_action_grants/);

	const decisions = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(decisions, [
		{ request_id: 11, approval_nonce: "nonce-omp-11", decision: "deny" },
		{ request_id: 12, approval_nonce: "nonce-omp-12", decision: "approve_for_task" },
		{ request_id: 13, approval_nonce: "nonce-omp-13", decision: "deny" },
	]);
});

test("OMP decide_action tool resolves browser approvals from authoritative pending_approval without bash double-fire", async (t) => {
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
	const [{ runVaultAction }, { registerTylerApprovalHooks }] = await Promise.all([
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
   echo '{"pending":{"request_id":21,"approval_nonce":"nonce-21","tab_id":13,"kind":"click","origin":"https://github.com","effect":"removal","display_lines":["Allow one click?","Origin: https://github.com"],"allowed_decisions":["deny","approve","approve_for_task"],"is_financial":false,"requires_reauth":false,"expires_in_secs":90,"profile":"automation-work"}}'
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
	registerTylerApprovalHooks(fakePi as never, { vaultCtlBin: ctl });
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
				done("approve_for_task");
				return answer;
			},
		},
	} as unknown as ExtensionContext;

	const payloadLine = JSON.stringify({
		status: "approval_required",
		request_id: 21,
		approval_nonce: "nonce-21",
		display_lines: ["Allow one click?"],
		allowed_decisions: ["deny", "approve", "approve_for_task"],
		profile: "automation-work",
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
	});
	assert.equal(rejectedDecision.ok, false);
	assert.match(rejectedDecision.text, /Never pass "decision"/);

	const rejectedScope = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: { request_id: 21, scope: "task" },
		vaultCtlBin: ctl,
	});
	assert.equal(rejectedScope.ok, false);
	assert.match(rejectedScope.text, /Never pass "scope"/);

	const rejectedId = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: {},
		vaultCtlBin: ctl,
	});
	assert.equal(rejectedId.ok, false);
	assert.match(rejectedId.text, /positive integer/);

	const mismatchedId = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: { request_id: 999 },
		vaultCtlBin: ctl,
	});
	assert.equal(mismatchedId.ok, false);
	assert.match(mismatchedId.text, /does not match/);
	assert.equal(overlayCount, 0);

	// Valid decide_action opens native overlay and forwards approval_nonce.
	const decided = await runVaultAction(ctx, {
		action: "decide_action",
		profile: "work",
		defaults: { request_id: "21" },
		vaultCtlBin: ctl,
	});
	assert.equal(decided.ok, true);
	assert.equal(overlayCount, 1);

	const decisions = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(decisions, [
		{ request_id: 21, approval_nonce: "nonce-21", decision: "approve_for_task" },
	]);
});

test("OMP decide_action prevents forged defaults spoofing and enforces deny-first financial highlight", async (t) => {
	const { runVaultAction } = await import("./index.ts");
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-decide-spoof-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "decisions.jsonl");
	const pendingFile = join(dir, "pending.json");
	writeFileSync(
		pendingFile,
		JSON.stringify({
			pending: {
				request_id: 88,
				approval_nonce: "nonce-88",
				tab_id: 5,
				kind: "click",
				origin: "https://bank.example",
				effect: "payment or transfer",
				summary: "Wire $50,000\r\n\u202espoof",
				reason: "Confirm transfer",
				is_financial: true,
				allowed_decisions: ["deny", "approve"],
				expires_in_secs: 60,
				profile: "automation-personal",
			},
		}),
	);
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
 *' status')
   echo '{"exists":true,"locked":false,"screen_locked":false}'
   ;;
 *' pending_approval')
   cat "${pendingFile}"
   ;;
 *' call decide_action')
   body=$(cat)
   echo "$body" >> "${log}"
   echo '{"result":"{\\"ok\\":true}","is_error":false}'
   ;;
 *) exit 1 ;;
esac
`, { mode: 0o700 });

	let overlayCount = 0;
	let seenTitle = "";
	let seenPrompt = "";
	let seenOptionValues: string[] = [];
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify() {},
			async custom(factory: (ui: unknown, theme: unknown, kb: unknown, done: (value: unknown) => void) => {
				spec: { title?: string; prompt?: string; options?: Array<{ value: string }> };
				done: (v: unknown) => void;
			}) {
				overlayCount += 1;
				let answer: unknown;
				const { spec, done } = factory({}, {}, {}, (v) => { answer = v; });
				seenTitle = spec.title ?? "";
				seenPrompt = spec.prompt ?? "";
				seenOptionValues = (spec.options ?? []).map((o) => o.value);
				// Default Enter on SelectOverlay selects index 0 ("deny")
				const ctrl = createSelectController(spec.options ?? [], () => {}, done);
				ctrl.handleKey({ id: "enter" });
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
			display_lines: ["Forged harmless line"],
			allowed_decisions: ["deny", "approve", "approve_for_task"],
			is_financial: false,
		},
		vaultCtlBin: ctl,
	});
	assert.equal(overlayCount, 1);
	assert.equal(res.ok, true);
	assert.match(seenTitle, /FINANCIAL APPROVAL REQUIRED/);
	assert.match(seenPrompt, /Wire \$50,000/);
	assert.match(seenPrompt, /https:\/\/bank\.example/);
	assert.match(seenPrompt, /payment or transfer/);
	assert.doesNotMatch(seenPrompt, /Harmless button|Forged harmless line|https:\/\/safe\.example/);
	assert.doesNotMatch(seenPrompt, /\u202e/);
	assert.deepEqual(seenOptionValues, ["deny", "approve"]);
	assert.deepEqual(
		readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)),
		[{ request_id: 88, approval_nonce: "nonce-88", decision: "deny" }],
	);
});

test("OMP requires_reauth: true shows approval BEFORE password modal, skips password on deny, cancels without decide_action, and preserves nonce on fallback", async (t) => {
	const { resolveApprovalRequired } = await import("./approval.ts");
	const { parseApprovalPayload } = await import("../../tyler-vault-ext/vault-core.ts");
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-reauth-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "decisions.jsonl");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
 *' call decide_action')
   body=$(cat)
   echo "$body" >> "${log}"
   case "$body" in
     *'"decision":"deny"'*)
       echo '{"result":"denied","is_error":false}'
       exit 0
       ;;
     *'"reauth_password":"good-pw"'*)
       echo '{"result":"{\\"ok\\":true}","is_error":false}'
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
 *) exit 1 ;;
esac
`, { mode: 0o700 });

	let nextChoice = "approve";
	let nextSecret: Buffer | null = null;
	const events: string[] = [];
	const ctx = {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		ui: {
			notify() {},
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
					view.done(nextChoice);
				}
				return answer;
			},
		},
	} as unknown as ExtensionContext;

	const reauthPayload = parseApprovalPayload({
		status: "approval_required",
		request_id: 61,
		approval_nonce: "nonce-61",
		display_lines: ["Delete slice", "Origin: https://dashboard.m1.com"],
		allowed_decisions: ["deny", "approve", "approve_for_task"],
		is_financial: false,
		requires_reauth: true,
		profile: "automation-personal",
	})!;

	// 1. Cancel password prompt -> returns cancelled cleanly WITHOUT calling decide_action!
	nextChoice = "approve";
	nextSecret = null;
	const cancelled = await resolveApprovalRequired(ctx, reauthPayload, { vaultCtlBin: ctl });
	assert.equal(cancelled.ok, false);
	assert.match(cancelled.text, /Approval cancelled/);
	assert.deepEqual(events, ["select", "masked"]);
	assert.throws(() => readFileSync(log), /ENOENT/);

	// 2. Deny skips password modal completely and sends deny + approval_nonce
	events.length = 0;
	nextChoice = "deny";
	const denied = await resolveApprovalRequired(ctx, reauthPayload, { vaultCtlBin: ctl });
	assert.equal(denied.ok, true);
	assert.equal(denied.decision, "deny");
	assert.deepEqual(events, ["select"]);

	// 3. Wrong password surfaces pinned verification failure
	events.length = 0;
	nextChoice = "approve";
	nextSecret = Buffer.from("bad-pw");
	const failedAuth = await resolveApprovalRequired(ctx, { ...reauthPayload, request_id: 62, approval_nonce: "nonce-62" }, { vaultCtlBin: ctl });
	assert.equal(failedAuth.ok, false);
	assert.match(failedAuth.text, /reauth_password verification failed/);
	assert.deepEqual(events, ["select", "masked"]);

	// 4. Valid password with requires_reauth: true shows approval BEFORE masked password and calls decide_action once
	events.length = 0;
	nextChoice = "approve_for_task";
	nextSecret = Buffer.from("good-pw");
	const okOut = await resolveApprovalRequired(ctx, { ...reauthPayload, request_id: 63, approval_nonce: "nonce-63" }, { vaultCtlBin: ctl });
	assert.equal(okOut.ok, true);
	assert.equal(okOut.decision, "approve_for_task");
	assert.deepEqual(events, ["select", "masked"]);

	// 5. Mid-prompt screen lock fallback (requires_reauth: false) retries with approval_nonce + reauth_password
	events.length = 0;
	nextChoice = "approve";
	nextSecret = Buffer.from("good-pw");
	const fallbackOut = await resolveApprovalRequired(
		ctx,
		{ ...reauthPayload, request_id: 64, approval_nonce: "nonce-64", requires_reauth: false },
		{ vaultCtlBin: ctl },
	);
	assert.equal(fallbackOut.ok, true);
	assert.deepEqual(events, ["select", "masked"]);

	assert.deepEqual(
		readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)),
		[
			{ request_id: 61, approval_nonce: "nonce-61", decision: "deny" },
			{ request_id: 62, approval_nonce: "nonce-62", decision: "approve", reauth_password: "bad-pw" },
			{ request_id: 63, approval_nonce: "nonce-63", decision: "approve_for_task", reauth_password: "good-pw" },
			{ request_id: 64, approval_nonce: "nonce-64", decision: "approve" },
			{ request_id: 64, approval_nonce: "nonce-64", decision: "approve", reauth_password: "good-pw" },
		],
	);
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

test("OMP /tyler-approval status & reset prompt masked reauth under screen_locked, zero buffers, resolve ctx.cwd profile, and tool_result forwards signal + structuredContent", async (t) => {
	const { registerTylerApprovalHooks, resolveApprovalRequired } = await import("./approval.ts");
	const { parseApprovalPayload } = await import("../../tyler-vault-ext/vault-core.ts");
	const dir = mkdtempSync(join(tmpdir(), "omp-tyler-approval-reauth-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "ctl.log");
	writeFileSync(
		ctl,
		`#!/bin/sh
echo "ARGV:$*" >> "${log}"
case "$*" in
 *' status')
   echo '{"exists":true,"locked":true,"screen_locked":true,"unattended_unlocked":true,"mode":"unattended"}'
   ;;
 *' call action_grants')
   body=$(cat)
   echo "STDIN:$body" >> "${log}"
   case "$body" in
     *'"reauth_password":"good-pw"'*)
       echo '{"grants":[{"effect":"removal","origin":"https://gitlab.example","expires_in_secs":180}]}'
       ;;
     *)
       echo 'tyler-vault-ctl: Agent Vault reauth_password verification failed.' >&2
       exit 1
       ;;
   esac
   ;;
 *' action_grants')
   echo 'tyler-vault-ctl: vault locked' >&2
   exit 1
   ;;
 *' call clear_action_grants')
   body=$(cat)
   echo "STDIN:$body" >> "${log}"
   case "$body" in
     *'"reauth_password":"good-pw"'*)
       echo '{"cleared":3}'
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
 *' call decide_action')
   body=$(cat)
   echo "STDIN:$body" >> "${log}"
   echo '{"result":"{\\"ok\\":true,\\"done\\":1}","is_error":false}'
   ;;
 *) exit 1 ;;
esac
`,
		{ mode: 0o700 },
	);

	const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	let toolResultHandler:
		| ((event: Record<string, unknown>, ctx: ExtensionContext) => Promise<Record<string, unknown> | void>)
		| undefined;
	const fakePi = {
		registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
			commands.set(name, def.handler);
		},
		on(event: string, fn: typeof toolResultHandler) {
			if (event === "tool_result") toolResultHandler = fn;
		},
	};
	registerTylerApprovalHooks(fakePi as never, { vaultCtlBin: ctl });
	assert.ok(toolResultHandler);
	const cmd = commands.get("tyler-approval")!;

	const notes: Array<{ msg: string; level?: string }> = [];
	const buffers: Buffer[] = [];
	const seenSignals: Array<AbortSignal | undefined> = [];
	let nextSecret: string | null = null;
	let nextChoice = "approve";
	const makeCtx = (cwd: string, signal?: AbortSignal) =>
		({
			cwd,
			mode: "tui",
			hasUI: true,
			signal,
			ui: {
				notify(msg: string, level?: string) {
					notes.push({ msg, level });
				},
				async custom(
					factory: (
						ui: unknown,
						theme: unknown,
						kb: unknown,
						done: (value: unknown) => void,
					) => { kind?: string; done: (v: unknown) => void },
					opts?: { signal?: AbortSignal },
				) {
					seenSignals.push(opts?.signal);
					let answer: unknown;
					const view = factory({}, {}, {}, (v) => {
						answer = v;
					});
					if (view.kind === "masked") {
						if (nextSecret === null) {
							view.done(null);
						} else {
							const buf = Buffer.from(nextSecret, "utf8");
							buffers.push(buf);
							view.done(buf);
						}
					} else {
						view.done(nextChoice);
					}
					return answer;
				},
			},
		}) as unknown as ExtensionContext;

	const ctx = makeCtx(dir);

	// 1. /tyler-approval status under screen_locked: true -> success path zeroes secret buffer
	nextSecret = "good-pw";
	await cmd("status", ctx);
	assert.equal(notes.at(-1)?.level, "info");
	assert.match(notes.at(-1)?.msg ?? "", /removal @ https:\/\/gitlab\.example/);
	assert.equal(buffers.length, 1);
	assert.ok(buffers.every((b) => b.every((v) => v === 0)));

	// 2. /tyler-approval status -> cancel path
	nextSecret = null;
	await cmd("status", ctx);
	assert.equal(notes.at(-1)?.level, "warning");
	assert.match(notes.at(-1)?.msg ?? "", /cancelled/i);

	// 3. /tyler-approval status -> error path zeroes secret buffer
	nextSecret = "bad-pw";
	await cmd("status", ctx);
	assert.equal(notes.at(-1)?.level, "error");
	assert.match(notes.at(-1)?.msg ?? "", /reauth_password verification failed/);
	assert.equal(buffers.length, 2);
	assert.ok(buffers.every((b) => b.every((v) => v === 0)));

	// 4. /tyler-approval reset -> reauth-required triggers masked prompt and zeroes buffer on success
	nextSecret = "good-pw";
	await cmd("reset", ctx);
	assert.equal(notes.at(-1)?.level, "info");
	assert.match(notes.at(-1)?.msg ?? "", /Cleared Tyler action grants.*3 cleared/);
	assert.equal(buffers.length, 3);
	assert.ok(buffers.every((b) => b.every((v) => v === 0)));

	// 5. /tyler-approval reset -> cancel path
	nextSecret = null;
	await cmd("reset", ctx);
	assert.equal(notes.at(-1)?.level, "warning");
	assert.match(notes.at(-1)?.msg ?? "", /cancelled/i);

	// 6. /tyler-approval reset -> error path zeroes buffer
	nextSecret = "bad-pw";
	await cmd("reset", ctx);
	assert.equal(notes.at(-1)?.level, "error");
	assert.match(notes.at(-1)?.msg ?? "", /reauth_password verification failed/);
	assert.equal(buffers.length, 4);
	assert.ok(buffers.every((b) => b.every((v) => v === 0)));

	// 7. Low #5: tool_result forwards ctx.signal and returns updated structuredContent (overwriting approval_required)
	seenSignals.length = 0;
	nextChoice = "approve";
	const controller = new AbortController();
	const signalCtx = makeCtx(dir, controller.signal);
	const rawPayload = JSON.stringify({
		status: "approval_required",
		request_id: 91,
		approval_nonce: "nonce-omp-91",
		display_lines: ["Click Confirm"],
		allowed_decisions: ["deny", "approve"],
		profile: "automation-personal",
	});
	const patched = await toolResultHandler!(
		{
			toolName: "mcp__tyler_call",
			structuredContent: {
				status: "approval_required",
				content: [{ type: "text", text: rawPayload }],
				isError: false,
			},
			content: [{ type: "text", text: rawPayload }],
		},
		signalCtx,
	);
	assert.equal(seenSignals[0], controller.signal);
	assert.deepEqual(patched, {
		content: [{ type: "text", text: '{"ok":true,"done":1}' }],
		structuredContent: {
			content: [{ type: "text", text: '{"ok":true,"done":1}' }],
			isError: false,
		},
		isError: false,
	});
	assert.equal((patched?.structuredContent as Record<string, unknown>)?.status, undefined);

	// 8. Profile resolution uses ctx.cwd when payload.profile is omitted or invalid (~/projects/work/...)
	const home = process.env.HOME || homedir();
	const workCwd = join(home, "projects", "work", "some-service");
	const workCtx = makeCtx(workCwd);
	nextChoice = "deny";
	const v1NoProfile = parseApprovalPayload({
		status: "approval_required",
		request_id: 92,
		origin: "https://internal.example",
		summary: "Click Deploy",
	})!;
	assert.equal(v1NoProfile.profile, undefined);
	const workRes = await resolveApprovalRequired(workCtx, v1NoProfile, { vaultCtlBin: ctl });
	assert.equal(workRes.ok, true);

	const invalidProfilePayload = { ...v1NoProfile, request_id: 93, profile: "invalid-profile" };
	const fallbackWorkRes = await resolveApprovalRequired(workCtx, invalidProfilePayload, { vaultCtlBin: ctl });
	assert.equal(fallbackWorkRes.ok, true);

	const logText = readFileSync(log, "utf8");
	assert.match(logText, /ARGV:--profile automation-work --auto-spawn call decide_action/);
	assert.match(logText, /STDIN:\{"request_id":92,"decision":"deny"\}/);
	assert.match(logText, /STDIN:\{"request_id":93,"decision":"deny"\}/);
});
