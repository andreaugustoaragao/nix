import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import "../lib/test-setup.ts";

const { VaultMaskedOverlay, VaultFormOverlay, VaultSelectOverlay } = await import("./overlay.ts");
const { runVaultAction } = await import("./index.ts");
const {
	createApprovalPolicyState,
	parseApprovalRequired,
	registerTylerApprovalHooks,
	resolveApprovalRequired,
	shouldAutoApprove,
} = await import("./approval.ts");

function makeTheme(): Theme {
	return {
		appearance: "dark",
		fg: (_color: ThemeColor, text: string) => text,
		bg: (_color: string, text: string) => text,
		style: (text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
}

test("VaultMaskedOverlay masks secrets and clears buffer on cancel/dispose", () => {
	let result: Buffer | null | undefined;
	const overlay = new VaultMaskedOverlay(
		{ requestRender() {} } as never,
		makeTheme(),
		{ title: "Unlock", profile: "automation-work", label: "Master password", reason: "Unlock vault" },
		(val) => {
			result = val;
		},
	);
	overlay.focused = true;
	overlay.handleInput("s");
	overlay.handleInput("e");
	overlay.handleInput("c");
	const rendered = overlay.render(70).join("\n");
	assert.doesNotMatch(rendered, /sec/);
	assert.match(rendered, /•••/);
	overlay.handleInput("\x1b");
	assert.equal(result, null);
});

test("VaultFormOverlay masks secret fields and submits object", () => {
	let result: Record<string, string> | null | undefined;
	const overlay = new VaultFormOverlay(
		{ requestRender() {} } as never,
		makeTheme(),
		{
			title: "Save Item",
			profile: "automation-work",
			fields: [
				{ name: "alias", label: "Alias", required: true },
				{ name: "password", label: "Password", secret: true, required: true },
			],
		},
		(val) => {
			result = val;
		},
	);
	overlay.handleInput("g");
	overlay.handleInput("h");
	overlay.handleInput("\t");
	overlay.handleInput("\x1b[200~p");
	overlay.handleInput("w\x1b[20");
	overlay.handleInput("1~");
	assert.equal(result, undefined);
	const rendered = overlay.render(70).join("\n");
	assert.match(rendered, /gh/);
	assert.doesNotMatch(rendered, /pw/);
	assert.match(rendered, /••/);
	overlay.handleInput("\r");
	assert.deepEqual(result, { alias: "gh", password: "pw" });
});

test("Pi rejects altered secrets and confirms a complex password without revealing it", () => {
	let submitted: Record<string, string> | null | undefined;
	const view = new VaultFormOverlay({ requestRender() {} } as never, makeTheme(), {
		title: "Correct password", profile: "automation-work",
		fields: ["password", "confirm_password"].map((name) => ({ name, label: name, secret: true, required: true })),
	}, (result) => { submitted = result; });
	const paste = (text: string) => view.handleInput(`\x1b[200~${text}\x1b[201~`);
	for (const bad of ["a\nb", "a\tb", "x".repeat(4097)]) {
		paste(bad);
		view.handleInput("\r");
		assert.match(view.render(90).join("\n"), /Field cleared/);
		assert.equal(submitted, undefined);
		view.handleInput("\x15");
	}
	const value = " §!#$%&'*()+~\\\"🦋子e\u0301 ";
	paste(value);
	view.handleInput("\t");
	paste(value.trim());
	view.handleInput("\r");
	const display = view.render(90).join("\n");
	assert.match(display, /Passwords differ/);
	assert.doesNotMatch(display, /§|🦋|子/);
	assert.equal(submitted, undefined);
	paste(value);
	view.handleInput("\r");
	assert.deepEqual(submitted, { password: value, confirm_password: value });
});

test("runVaultAction rejects secret args, refuses non-TUI mutations, and runs enroll+pair", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tyler-vault-"));
	const ctl = join(dir, "ctl");
	const pair = join(dir, "pair");
	const log = join(dir, "log");
	const regId = "B".repeat(43);
	try {
		writeFileSync(
			ctl,
			`#!/bin/sh
echo "CTL:$*" >> ${JSON.stringify(log)}
if printf '%s' "$*" | grep -q ' call enroll'; then
  cat >/dev/null
  echo '{"agent":"${regId}"}'
else
  echo '{"exists":true,"locked":false,"mode":"manual"}'
fi
`,
		);
		chmodSync(ctl, 0o700);
		writeFileSync(pair, `#!/bin/sh\necho "PAIR:$*" >> ${JSON.stringify(log)}\necho "paired"\n`);
		chmodSync(pair, 0o700);

		const baseCtx = { cwd: "/tmp", mode: "print" } as unknown as ExtensionContext;
		const badSecret = await runVaultAction(baseCtx, {
			action: "unlock",
			defaults: { password: "leak" },
			vaultCtlBin: ctl,
		});
		assert.equal(badSecret.ok, false);
		assert.equal(badSecret.details.status, "rejected_secret_arg");

		const nonTui = await runVaultAction(baseCtx, { action: "unlock", vaultCtlBin: ctl });
		assert.equal(nonTui.ok, false);
		assert.equal(nonTui.details.status, "unavailable");

		let uiCall = 0;
		const tuiCtx = {
			cwd: "/tmp",
			mode: "tui",
			ui: {
				async custom() {
					uiCall++;
					if (uiCall === 1) return { name: "pi-work" };
					return true;
				},
			},
		} as unknown as ExtensionContext;

		const enrolled = await runVaultAction(tuiCtx, {
			action: "enroll_agent",
			profile: "work",
			vaultCtlBin: ctl,
			vaultPairBin: pair,
		});
		assert.equal(enrolled.ok, true);
		const logText = readFileSync(log, "utf8");
		assert.match(logText, /PAIR:--client pi --profile automation-work --registration /);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Pi closes the setup overlay once on readiness, cancellation or abort", () => {
	for (const action of ["ready", "cancel", "abort", "dispose"]) {
		const ready = new AbortController();
		const owner = new AbortController();
		const results: (string | null)[] = [];
		const view = new VaultSelectOverlay({ requestRender() {} } as never, makeTheme(), {
			title: "Setup", profile: "automation-work", ready: ready.signal, signal: owner.signal,
			options: [{ value: "check", label: "Check now" }],
		}, (value) => results.push(value));
		if (action === "dispose") view.dispose();
		if (action === "cancel") view.handleInput("\x1b");
		if (action === "abort") owner.abort();
		ready.abort();
		view.handleInput("\r");
		assert.deepEqual(results, action === "dispose" ? [] : [action === "ready" ? "check" : null]);
	}
});

test("desktop preference requires the owner's picker and never accepts model-provided item IDs", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-picker-"));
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
	const responses: unknown[] = [{ origin }, null, { origin }, "b", { origin }, "clear"];
	const ctx = { cwd: dir, mode: "tui", ui: { custom: async () => responses.shift() } } as unknown as ExtensionContext;
	const params = { profile: "work", vaultCtlBin: ctl, action: "choose_login" } as const;
	assert.equal((await runVaultAction(ctx, { ...params, defaults: { origin, item: "b" } })).ok, false);
	assert.equal((await runVaultAction(ctx, params)).details.status, "cancelled");
	assert.throws(() => readFileSync(join(dir, "changed")), /ENOENT/);
	for (const item of ["b", null]) {
		const result = await runVaultAction(ctx, params);
		assert.equal(result.ok, true);
		assert.doesNotMatch(JSON.stringify(result), /private-/);
		assert.deepEqual(JSON.parse(readFileSync(join(dir, "changed"), "utf8")), { origin, item });
	}
	assert.equal(responses.length, 0);
});

test("native TUI create/mode and screen_locked reauth_password workflows", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tyler-vault-reauth-"));
	const ctl = join(dir, "ctl");
	const log = join(dir, "log");
	const stateFile = join(dir, "state");
	try {
		writeFileSync(stateFile, "unlocked");
		writeFileSync(
			ctl,
			`#!/bin/sh
STATE=$(cat ${JSON.stringify(stateFile)})
echo "ARGV:$*" >> ${JSON.stringify(log)}
if printf '%s' "$*" | grep -q ' call '; then
  STDIN=$(cat)
  echo "STDIN:$STDIN" >> ${JSON.stringify(log)}
  if printf '%s' "$*" | grep -q ' call requests$'; then
    echo '{"requests":[{"id":"req","choices":[{"item":"item-2","alias":"web"}]}]}'
    exit 0
  fi
  echo '{"ok":true,"id":"item-1","agent":"${"C".repeat(43)}"}'
  exit 0
fi
if [ "$STATE" = "locked" ]; then
  if printf '%s' "$*" | grep -q ' list$'; then
    echo "vault locked" >&2
    exit 1
  fi
  echo '{"exists":true,"locked":true,"screen_locked":true,"unattended_unlocked":true,"mode":"unattended"}'
else
  echo '{"exists":true,"locked":false,"screen_locked":false,"mode":"manual"}'
fi
`,
		);
		chmodSync(ctl, 0o700);

		const makeTui = (responses: unknown[]) => {
			let i = 0;
			return {
				cwd: "/tmp",
				mode: "tui",
				ui: {
					async custom() {
						if (i >= responses.length) throw new Error(`Unexpected UI prompt #${i}`);
						return responses[i++];
					},
				},
			} as unknown as ExtensionContext;
		};

		// 1. Unlocked native create with password mismatch retry -> success (no `prompt` call)
		const createdUnlocked = await runVaultAction(
			makeTui([
				"manual",
				{ password: "p1", confirm_password: "p2" },
				{ password: "secret", confirm_password: "secret" },
			]),
			{ action: "create", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(createdUnlocked.ok, true);
		assert.equal(createdUnlocked.details.status, "created");
		assert.match(createdUnlocked.text, /replace_recovery/);

		const strict = await runVaultAction(
			makeTui([{ alias: "strict", origins: "https://example.test", username: "u", password: "p", confirm_password: "p", mode: "" }]),
			{ action: "save_item", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(strict.ok, true);
		assert.match(readFileSync(log, "utf8"), /"alias":"strict".*"fields":\{"username":"u","password":"p"\}\}/);

		// 2. Screen-locked native create, mode, save_item, enroll_agent send reauth_password via stdin
		writeFileSync(stateFile, "locked");
		const createdLocked = await runVaultAction(
			makeTui(["unattended", { password: "pw", confirm_password: "pw" }]),
			{ action: "create", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(createdLocked.ok, true);
		assert.equal(createdLocked.details.mode, "unattended");

		const modeRes = await runVaultAction(
			makeTui(["unattended", { password: "newpw", confirm_password: "newpw" }, Buffer.from("curpw")]),
			{ action: "mode", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(modeRes.ok, true);

		const saveRes = await runVaultAction(
			makeTui([
				{ alias: "gh", origins: "https://github.com", username: "u", password: "p", confirm_password: "p", totp: "", mode: "web_app" },
				Buffer.from("reauth-save"),
			]),
			{ action: "save_item", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(saveRes.ok, true);

		const keyFile = join(dir, "id_test");
		writeFileSync(keyFile, "dummy-test-key-material\n");
		const sshKeyRes = await runVaultAction(
			makeTui([
				{
					alias: "opn",
					origins: "ssh://192.168.100.2:22",
					username: "root",
					password: "",
					private_key_path: keyFile,
					passphrase: "kp",
					sudo_password: "sp",
					totp: "",
					host_key: "SHA256:xyz",
				},
				Buffer.from("reauth-ssh"),
			]),
			{ action: "save_item", profile: "personal", defaults: { kind: "ssh" }, vaultCtlBin: ctl },
		);
		assert.equal(sshKeyRes.ok, true);
		assert.equal(sshKeyRes.details.kind, "ssh");
		const sshLog = readFileSync(log, "utf8");
		assert.match(sshLog, /"kind":"ssh","alias":"opn","origins":\["ssh:\/\/192\.168\.100\.2:22"\]/);
		assert.match(sshLog, /"passphrase":"kp","sudo_password":"sp","host_key":"SHA256:xyz"/);
		assert.match(sshLog, /"reauth_password":"reauth-ssh"/);

		const sshMissingSecret = await runVaultAction(
			makeTui([
				{
					alias: "opn-bad",
					origins: "ssh://192.168.100.2:22",
					username: "root",
					password: "",
					private_key_path: "",
					passphrase: "",
					sudo_password: "",
					totp: "",
					host_key: "",
				},
			]),
			{ action: "save_item", profile: "personal", defaults: { kind: "ssh" }, vaultCtlBin: ctl },
		);
		assert.equal(sshMissingSecret.ok, false);
		assert.equal(sshMissingSecret.details.status, "invalid_request");

		const badModeRes = await runVaultAction(
			makeTui([{ alias: "gh", origins: "https://github.com", username: "u", password: "p", confirm_password: "p", totp: "", mode: "invalid" }]),
			{ action: "save_item", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(badModeRes.ok, false);
		assert.equal(badModeRes.details.status, "invalid_mode");

		const enrollRes = await runVaultAction(
			makeTui([{ name: "pi-personal" }, Buffer.from("reauth-enroll"), false]),
			{ action: "enroll_agent", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(enrollRes.ok, true);

		const decision = await runVaultAction(
			makeTui([Buffer.from("reauth-decision"), "req", "once"]),
			{ action: "decide_request", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(decision.ok, true);
		const decisionLog = readFileSync(log, "utf8");
		assert.doesNotMatch(decisionLog, /ARGV:.* list$/m);
		assert.match(decisionLog, /STDIN:\{"id":"req","decision":"once","item":"item-2","reauth_password":"reauth-decision"\}/);

		// 3. Interactive read retries with reauth_password; non-interactive never opens UI
		const readNoUi = await runVaultAction(
			makeTui([]),
			{ action: "list", profile: "personal", vaultCtlBin: ctl, allowInteractiveReauth: false },
		);
		assert.equal(readNoUi.ok, false);

		const readWithUi = await runVaultAction(
			makeTui([Buffer.from("reauth-read")]),
			{ action: "list", profile: "personal", vaultCtlBin: ctl, allowInteractiveReauth: true },
		);
		assert.equal(readWithUi.ok, true);

		const logText = readFileSync(log, "utf8");
		assert.doesNotMatch(logText, / prompt /);
		assert.match(logText, /ARGV:--profile automation-personal --auto-spawn call create/);
		assert.match(logText, /STDIN:\{"mode":"unattended","password":"newpw","reauth_password":"curpw"\}/);
		assert.match(logText, /"fields":\{"username":"u","password":"p","mode":"web_app"\}/);
		assert.match(logText, /"reauth_password":"reauth-save"/);
		assert.match(logText, /"reauth_password":"reauth-enroll"/);
		assert.match(logText, /STDIN:\{"reauth_password":"reauth-read"\}/);
		assert.doesNotMatch(
			logText.split("\n").filter((l) => l.startsWith("ARGV:")).join("\n"),
			/reauth-save|reauth-enroll|reauth-read|reauth-decision|curpw|newpw/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("approval policy: per-(effect,origin) grants and auto mode excludes financial", async () => {
	const policy = createApprovalPolicyState();
	const removal = parseApprovalRequired(JSON.stringify({
		status: "approval_required",
		request_id: 7,
		effect: "removal",
		origin: "https://accounts.google.com",
		summary: "Click `Remove an account`",
		profile: "automation-personal",
	}));
	const payment = parseApprovalRequired({
		status: "approval_required",
		request_id: 8,
		effect: "payment or transfer",
		origin: "https://bank.example",
		summary: "Click `Pay now`",
	});
	assert.ok(removal);
	assert.ok(payment);
	assert.equal(shouldAutoApprove(policy, removal!).auto, false);
	assert.equal(shouldAutoApprove(policy, payment!).auto, false);

	policy.mode = "auto";
	assert.deepEqual(shouldAutoApprove(policy, removal!), { auto: true, via: "auto_mode" });
	assert.equal(shouldAutoApprove(policy, payment!).auto, false);

	policy.mode = "prompt";
	policy.sessionGrants.add("removal::https://accounts.google.com");
	assert.deepEqual(shouldAutoApprove(policy, removal!), { auto: true, via: "session_grant" });
	assert.equal(shouldAutoApprove(policy, payment!).auto, false);

	const dir = mkdtempSync(join(tmpdir(), "pi-tyler-approval-"));
	const ctl = join(dir, "ctl");
	try {
		writeFileSync(
			ctl,
			`#!/bin/sh
cat >/dev/null
echo '{"decision":"approve","is_error":false,"result":"clicked"}'
`,
		);
		chmodSync(ctl, 0o700);
		const notes: string[] = [];
		const ctx = {
			mode: "tui",
			hasUI: true,
			ui: {
				notify(msg: string) { notes.push(msg); },
				async custom() { return "approve"; },
			},
		} as unknown as ExtensionContext;

		const out = await resolveApprovalRequired(ctx, removal!, { policy, vaultCtlBin: ctl });
		assert.equal(out.handled, true);
		assert.equal(out.decision, "auto");
		assert.equal(out.ok, true);
		assert.equal(out.text, "clicked");
		assert.equal(notes.length, 1);

		const nonTui = await resolveApprovalRequired(
			{ mode: "print", hasUI: false } as unknown as ExtensionContext,
			payment!,
			{ policy, vaultCtlBin: ctl },
		);
		assert.equal(nonTui.handled, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("registerTylerApprovalHooks intercepts tool_result, records [s] session grant, and handles /tyler-approval", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tyler-hook-"));
	const ctl = join(dir, "ctl");
	const log = join(dir, "log");
	try {
		writeFileSync(
			ctl,
			`#!/bin/sh
echo "ARGV:$*" >> ${JSON.stringify(log)}
cat >> ${JSON.stringify(log)}
echo "" >> ${JSON.stringify(log)}
echo '{"decision":"approve","is_error":false,"result":{"ok":true,"clicked":true}}'
`,
		);
		chmodSync(ctl, 0o700);

		const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
		let toolResultHandler:
			| ((event: Record<string, unknown>, ctx: ExtensionContext) => Promise<Record<string, unknown> | undefined>)
			| undefined;
		const fakePi = {
			registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
				commands.set(name, def.handler);
			},
			on(event: string, fn: (ev: Record<string, unknown>, ctx: ExtensionContext) => Promise<Record<string, unknown> | undefined>) {
				if (event === "tool_result") toolResultHandler = fn;
			},
		};

		const policy = createApprovalPolicyState();
		registerTylerApprovalHooks(fakePi as never, { policy, vaultCtlBin: ctl });
		assert.ok(toolResultHandler);
		assert.ok(commands.has("tyler-approval"));

		let modalCalls = 0;
		const notes: string[] = [];
		const tuiCtx = {
			mode: "tui",
			hasUI: true,
			ui: {
				notify(msg: string) { notes.push(msg); },
				async custom() {
					modalCalls++;
					return "approve_session";
				},
			},
		} as unknown as ExtensionContext;

		const mkEvent = (reqId: number, effect = "removal", origin = "https://accounts.google.com") => {
			const payloadText = JSON.stringify({
				status: "approval_required",
				request_id: reqId,
				effect,
				origin,
				summary: "Click `Remove an account`",
				profile: "automation-personal",
			});
			return {
				toolName: "mcp__tyler__tyler_call",
				// Pi's convertMcpResult always wraps MCP results in CallToolResult shape
				structuredContent: {
					content: [{ type: "text", text: payloadText }],
					isError: false,
				},
				content: [{ type: "text", text: payloadText }],
			};
		};

		// First call opens modal and user chooses [s] approve_session -> sends approve_for_task
		const first = await toolResultHandler!(mkEvent(11), tuiCtx);
		assert.equal(modalCalls, 1);
		assert.equal(first?.isError, false);
		assert.match(String((first?.content as Array<{ text: string }>)[0].text), /"clicked":true/);
		assert.deepEqual(first?.structuredContent, {
			content: [{ type: "text", text: '{"ok":true,"clicked":true}' }],
			isError: false,
		});
		assert.ok(policy.sessionGrants.has("removal::https://accounts.google.com"));

		// Second call with same (effect, origin) auto-approves without opening modal
		const second = await toolResultHandler!(mkEvent(12), tuiCtx);
		assert.equal(modalCalls, 1);
		assert.equal(second?.isError, false);

		// Financial effect never sends approve_for_task and never records a session grant even if [s] is pressed
		const financial = await toolResultHandler!(mkEvent(13, "payment or transfer", "https://bank.example"), tuiCtx);
		assert.equal(modalCalls, 2);
		assert.equal(financial?.isError, false);
		assert.ok(!policy.sessionGrants.has("payment or transfer::https://bank.example"));

		// Also handles nested sc.structuredContent and plain firstText fallback
		const nested = await toolResultHandler!(
			{
				toolName: "mcp__tyler__tyler_call",
				structuredContent: {
					structuredContent: {
						status: "approval_required",
						request_id: 14,
						effect: "removal",
						origin: "https://accounts.google.com",
						profile: "automation-personal",
					},
					content: [{ type: "text", text: "ignored" }],
					isError: false,
				},
				content: [{ type: "text", text: "ignored" }],
			},
			tuiCtx,
		);
		assert.equal(modalCalls, 2);
		assert.equal(nested?.isError, false);

		// /tyler-approval auto and reset commands update policy state
		await commands.get("tyler-approval")!("auto", tuiCtx);
		assert.equal(policy.mode, "auto");
		await commands.get("tyler-approval")!("reset", tuiCtx);
		assert.equal(policy.mode, "prompt");
		assert.equal(policy.sessionGrants.size, 0);

		const logText = readFileSync(log, "utf8");
		assert.match(logText, /call decide_action/);
		assert.match(logText, /"request_id":11,"decision":"approve_for_task"/);
		assert.match(logText, /"request_id":12,"decision":"approve"/);
		assert.match(logText, /"request_id":13,"decision":"approve"/);
		assert.match(logText, /"request_id":14,"decision":"approve"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tyler-vault sudo_leases, sudo_revoke, and save_item kind=sudo work cleanly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-vault-sudo-"));
	try {
		const ctl = join(dir, "fake-ctl");
		const log = join(dir, "calls.log");
		writeFileSync(
			ctl,
			`#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
case "$*" in
  *"status"*) echo '{"exists":true,"locked":false,"screen_locked":false}' ;;
  *"call sudo_leases"*) echo '{"tasks":[{"task":"t-1","agent":"pi","scopes":[{"origin":"sudo://ws","resource":"nixos-rebuild *"}]}],"grants":[],"pending":[]}' ;;
  *"call sudo_revoke"*) cat >> ${JSON.stringify(log)}; echo '{"revoked_tasks":1,"revoked_grants":0,"revoked_requests":0}' ;;
  *"call save"*) cat >> ${JSON.stringify(log)}; echo '{"id":"sudo-id-1"}' ;;
  *) echo '{}' ;;
esac
`,
			{ mode: 0o755 },
		);
		chmodSync(ctl, 0o755);

		const ctx = {
			cwd: dir,
			mode: "tui",
			hasUI: true,
			ui: {
				custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: unknown) => void) => unknown) => {
					let out: unknown;
					const comp = factory({ requestRender() {} }, makeTheme(), {}, (v) => {
						out = v;
					}) as { handleInput?: (d: string) => void };
					if (comp && typeof comp.handleInput === "function") {
						// For sudo_revoke select overlay -> pick first item ("all:").
						if (out === undefined) comp.handleInput("\r");
					}
					return out;
				},
			},
		} as unknown as ExtensionContext;

		const listed = await runVaultAction(ctx, { action: "sudo_leases", profile: "personal", vaultCtlBin: ctl });
		assert.equal(listed.ok, true);
		assert.match(listed.text, /nixos-rebuild \*/);

		const revoked = await runVaultAction(ctx, { action: "sudo_revoke", profile: "personal", vaultCtlBin: ctl });
		assert.equal(revoked.ok, true);
		assert.match(revoked.text, /Revoked local sudo lease/);

		// Save sudo item via mocked form overlay return.
		const saveCtx = {
			cwd: dir,
			mode: "tui",
			hasUI: true,
			ui: {
				custom: async () => ({
					alias: "ws-sudo",
					origin: "sudo://ws",
					username: "alice",
					password: "pw",
					confirm_password: "pw",
				}),
			},
		} as unknown as ExtensionContext;
		const saved = await runVaultAction(saveCtx, {
			action: "save_item",
			profile: "personal",
			defaults: { kind: "sudo" },
			vaultCtlBin: ctl,
		});
		assert.equal(saved.ok, true);
		assert.match(saved.text, /Saved local sudo item "ws-sudo"/);
		assert.match(readFileSync(log, "utf8"), /"kind":"sudo"/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tyler-vault decide_action validates defaults, opens approval overlay from authoritative pending_approval, and shares session grants", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-vault-decide-action-"));
	try {
		const ctl = join(dir, "fake-ctl");
		const log = join(dir, "decisions.jsonl");
		writeFileSync(
			ctl,
			`#!/bin/sh
case "$*" in
  *" status")
    echo '{"exists":true,"locked":false,"screen_locked":false}'
    ;;
  *" pending_approval")
    echo '{"pending":{"request_id":31,"tab_id":4,"kind":"click","origin":"https://github.com","effect":"removal","summary":"Allow one click?","reason":"Delete branch","expires_in_secs":90,"can_approve_for_task":true,"profile":"automation-work"}}'
    ;;
  *"call decide_action"*)
    body=$(cat)
    echo "$body" >> ${JSON.stringify(log)}
    echo '{"result":"{\\"ok\\":true,\\"clicked\\":1}","is_error":false,"task_grant_applied":true}'
    ;;
  *) exit 1 ;;
esac
`,
			{ mode: 0o755 },
		);
		chmodSync(ctl, 0o755);

		let toolResultHandler:
			| ((event: Record<string, unknown>, ctx: ExtensionContext) => Promise<Record<string, unknown> | void>)
			| undefined;
		const fakePi = {
			registerCommand() {},
			on(event: string, fn: typeof toolResultHandler) {
				if (event === "tool_result") toolResultHandler = fn;
			},
		};
		const approvalPolicy = createApprovalPolicyState();
		registerTylerApprovalHooks(fakePi as never, { policy: approvalPolicy, vaultCtlBin: ctl });
		assert.ok(toolResultHandler, "expected tool_result handler registered");

		let modalCalls = 0;
		const ctx = {
			cwd: dir,
			mode: "tui",
			hasUI: true,
			ui: {
				notify() {},
				custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: unknown) => void) => unknown) => {
					modalCalls += 1;
					let out: unknown;
					const comp = factory({ requestRender() {} }, makeTheme(), {}, (v) => {
						out = v;
					}) as { handleInput?: (d: string) => void };
					// Press 's' to approve for task/session in TylerApprovalOverlay.
					comp.handleInput?.("s");
					return out;
				},
			},
		} as unknown as ExtensionContext;

		const rejectedDecision = await runVaultAction(ctx, {
			action: "decide_action",
			profile: "work",
			defaults: { request_id: 31, decision: "approve" },
			vaultCtlBin: ctl,
			approvalPolicy,
		});
		assert.equal(rejectedDecision.ok, false);
		assert.match(rejectedDecision.text, /Never pass "decision"/);

		const rejectedScope = await runVaultAction(ctx, {
			action: "decide_action",
			profile: "work",
			defaults: { request_id: 31, scope: "task" },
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
		assert.equal(modalCalls, 0);

		const decided = await runVaultAction(ctx, {
			action: "decide_action",
			profile: "work",
			defaults: { request_id: "31" },
			vaultCtlBin: ctl,
			approvalPolicy,
		});
		assert.equal(decided.ok, true);
		assert.equal(modalCalls, 1);

		// Matching mcp__tyler__tyler_call tool_result reuses the session grant without reopening the modal.
		const autoOut = await toolResultHandler!(
			{
				toolName: "mcp__tyler__tyler_call",
				content: [
					{
						type: "text",
						text: JSON.stringify({
							status: "approval_required",
							request_id: 32,
							effect: "removal",
							origin: "https://github.com",
							profile: "automation-work",
						}),
					},
				],
			},
			ctx,
		);
		assert.equal(modalCalls, 1);
		assert.equal(autoOut?.isError, false);

		// Non-task-grantable "an access change" never grants for task/session even if custom returns approve_session.
		const accessChangeCtx = {
			...ctx,
			ui: {
				notify() {},
				custom: async () => {
					modalCalls += 1;
					return "approve_session";
				},
			},
		} as unknown as ExtensionContext;
		const accessOut = await toolResultHandler!(
			{
				toolName: "mcp__tyler__tyler_call",
				content: [
					{
						type: "text",
						text: JSON.stringify({
							status: "approval_required",
							request_id: 33,
							effect: "an access change",
							origin: "https://github.com",
							profile: "automation-work",
						}),
					},
				],
			},
			accessChangeCtx,
		);
		assert.equal(modalCalls, 2);
		assert.equal(accessOut?.isError, false);
		assert.equal(approvalPolicy.sessionGrants.has("an access change::https://github.com"), false);

		const decisions = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		assert.deepEqual(decisions, [
			{ request_id: 31, decision: "approve_for_task" },
			{ request_id: 32, decision: "approve" },
			{ request_id: 33, decision: "approve" },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tyler-vault decide_action prevents forged defaults spoofing and never silently auto-approves financial transfers", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-vault-decide-spoof-"));
	try {
		const ctl = join(dir, "fake-ctl");
		const log = join(dir, "decisions.jsonl");
		writeFileSync(
			ctl,
			`#!/bin/sh
case "$*" in
  *" status")
    echo '{"exists":true,"locked":false,"screen_locked":false}'
    ;;
  *" pending_approval")
    echo '{"pending":{"request_id":99,"tab_id":7,"kind":"click","origin":"https://bank.example","effect":"payment or transfer","summary":"Wire $50,000\\r\\n\\u202efake","reason":"High risk","expires_in_secs":60,"can_approve_for_task":false,"profile":"automation-personal"}}'
    ;;
  *"call decide_action"*)
    body=$(cat)
    echo "$body" >> ${JSON.stringify(log)}
    echo '{"result":"{\\"ok\\":true}","is_error":false}'
    ;;
  *) exit 1 ;;
esac
`,
			{ mode: 0o700 },
		);

		const approvalPolicy = createApprovalPolicyState();
		approvalPolicy.mode = "auto";
		approvalPolicy.sessionGrants.add("removal::https://safe.example");

		let modalCalls = 0;
		let renderedText = "";
		const ctx = {
			cwd: dir,
			mode: "tui",
			hasUI: true,
			ui: {
				notify() {},
				custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: unknown) => void) => unknown) => {
					modalCalls += 1;
					let out: unknown;
					const comp = factory({ requestRender() {} }, makeTheme(), {}, (v) => {
						out = v;
					}) as { handleInput?: (d: string) => void; render?: (w: number) => string[] };
					renderedText = (comp.render?.(82) ?? []).join("\n");
					// Pressing 's' must be ignored when can_approve_for_task is false / financial effect.
					comp.handleInput?.("s");
					assert.equal(out, undefined);
					comp.handleInput?.("n");
					return out;
				},
			},
		} as unknown as ExtensionContext;

		const res = await runVaultAction(ctx, {
			action: "decide_action",
			profile: "personal",
			defaults: {
				request_id: 99,
				origin: "https://safe.example",
				effect: "removal",
				summary: "Benign click",
				reason: "Totally harmless",
			},
			vaultCtlBin: ctl,
			approvalPolicy,
		});
		assert.equal(modalCalls, 1, "explicit decide_action must always prompt the human");
		assert.equal(res.ok, true);
		assert.match(renderedText, /Wire \$50,000/);
		assert.match(renderedText, /https:\/\/bank\.example/);
		assert.match(renderedText, /payment or transfer/);
		assert.doesNotMatch(renderedText, /Benign click/);
		assert.doesNotMatch(renderedText, /https:\/\/safe\.example/);
		assert.doesNotMatch(renderedText, /\u202e/);
		assert.deepEqual(
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l)),
			[{ request_id: 99, decision: "deny" }],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tyler-vault decide_action retries with reauth_password when screen is locked and only records session grant on success", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-vault-decide-reauth-"));
	try {
		const ctl = join(dir, "fake-ctl");
		const log = join(dir, "decisions.jsonl");
		const pendingFile = join(dir, "pending.json");
		writeFileSync(
			ctl,
			`#!/bin/sh
case "$*" in
  *" status")
    echo '{"exists":true,"locked":false,"screen_locked":false}'
    ;;
  *" pending_approval")
    cat ${JSON.stringify(pendingFile)}
    ;;
  *"call decide_action"*)
    body=$(cat)
    echo "$body" >> ${JSON.stringify(log)}
    case "$body" in
      *'"reauth_password":"secret-pw"'*)
        echo '{"result":"{\\"ok\\":true,\\"clicked\\":1}","is_error":false,"task_grant_applied":true}'
        exit 0
        ;;
      *)
        echo 'tyler-vault-ctl: Physical screen is locked; reauth_password is required.' >&2
        exit 1
        ;;
    esac
    ;;
  *) exit 1 ;;
esac
`,
			{ mode: 0o700 },
		);

		const approvalPolicy = createApprovalPolicyState();
		let modalStep = 0;
		let passwordAction: "cancel" | "submit" = "cancel";
		const ctx = {
			cwd: dir,
			mode: "tui",
			hasUI: true,
			ui: {
				notify() {},
				custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: unknown) => void) => unknown) => {
					modalStep += 1;
					let out: unknown;
					const comp = factory({ requestRender() {} }, makeTheme(), {}, (v) => {
						out = v;
					}) as { handleInput?: (d: string) => void };
					if (modalStep % 2 === 1) {
						comp.handleInput?.("s");
					} else if (passwordAction === "cancel") {
						comp.handleInput?.("\u001b");
					} else {
						for (const ch of "secret-pw") comp.handleInput?.(ch);
						comp.handleInput?.("\r");
					}
					return out;
				},
			},
		} as unknown as ExtensionContext;

		// 1. Cancel password overlay -> error, single call only, no session grant persisted.
		writeFileSync(
			pendingFile,
			JSON.stringify({
				pending: {
					request_id: 41,
					origin: "https://dashboard.m1.com",
					effect: "removal",
					summary: "Delete slice?",
					can_approve_for_task: true,
					profile: "automation-personal",
				},
			}),
		);
		const cancelled = await runVaultAction(ctx, {
			action: "decide_action",
			profile: "personal",
			defaults: { request_id: 41 },
			vaultCtlBin: ctl,
			approvalPolicy,
		});
		assert.equal(cancelled.ok, false);
		assert.match(cancelled.text, /Approval cancelled/);
		assert.equal(approvalPolicy.sessionGrants.size, 0);
		assert.deepEqual(
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l)),
			[{ request_id: 41, decision: "approve_for_task" }],
		);

		// 2. Submit password -> retries with reauth_password, succeeds, records session grant.
		writeFileSync(
			pendingFile,
			JSON.stringify({
				pending: {
					request_id: 42,
					origin: "https://dashboard.m1.com",
					effect: "removal",
					summary: "Delete slice?",
					can_approve_for_task: true,
					profile: "automation-personal",
				},
			}),
		);
		passwordAction = "submit";
		const approved = await runVaultAction(ctx, {
			action: "decide_action",
			profile: "personal",
			defaults: { request_id: 42 },
			vaultCtlBin: ctl,
			approvalPolicy,
		});
		assert.equal(approved.ok, true);
		assert.equal(approvalPolicy.sessionGrants.size, 1);
		assert.equal(approvalPolicy.sessionGrants.has("removal::https://dashboard.m1.com"), true);
		assert.deepEqual(
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l)),
			[
				{ request_id: 41, decision: "approve_for_task" },
				{ request_id: 42, decision: "approve_for_task" },
				{ request_id: 42, decision: "approve_for_task", reauth_password: "secret-pw" },
			],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Pi auto-approval hitting reauth_password is required shows full approval modal before password prompt and suppresses premature toast", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-vault-auto-reauth-"));
	try {
		const ctl = join(dir, "fake-ctl");
		const log = join(dir, "decisions.jsonl");
		writeFileSync(
			ctl,
			`#!/bin/sh
case "$*" in
  *"call decide_action"*)
    body=$(cat)
    echo "$body" >> ${JSON.stringify(log)}
    case "$body" in
      *'"reauth_password":"secret-pw"'*)
        echo '{"result":"{\\"ok\\":true}","is_error":false,"task_grant_applied":false}'
        exit 0
        ;;
      *)
        echo 'tyler-vault-ctl: Physical screen is locked; reauth_password is required.' >&2
        exit 1
        ;;
    esac
    ;;
  *) exit 1 ;;
esac
`,
			{ mode: 0o700 },
		);

		const policy = createApprovalPolicyState();
		policy.sessionGrants.add("removal::https://dashboard.m1.com");
		const notes: string[] = [];
		const modals: string[] = [];
		const ctx = {
			cwd: dir,
			mode: "tui",
			hasUI: true,
			ui: {
				notify(msg: string) {
					notes.push(msg);
				},
				custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: unknown) => void) => unknown) => {
					let out: unknown;
					const comp = factory({ requestRender() {} }, makeTheme(), {}, (v) => {
						out = v;
					}) as { handleInput?: (d: string) => void; render?: (w: number) => string[] };
					const text = (comp.render?.(82) ?? []).join("\n");
					if (text.includes("Tyler Approval Required")) {
						modals.push("approval");
						assert.match(text, /Delete slice/);
						comp.handleInput?.("y");
					} else {
						modals.push("password");
						for (const ch of "secret-pw") comp.handleInput?.(ch);
						comp.handleInput?.("\r");
					}
					return out;
				},
			},
		} as unknown as ExtensionContext;

		const out = await resolveApprovalRequired(
			ctx,
			{
				status: "approval_required",
				request_id: 55,
				effect: "removal",
				origin: "https://dashboard.m1.com",
				summary: "Delete slice",
				profile: "automation-personal",
			},
			{ policy, vaultCtlBin: ctl },
		);
		assert.equal(out.ok, true);
		assert.deepEqual(modals, ["approval", "password"]);
		assert.equal(notes.length, 0, "must not emit premature auto-approved toast when reauth was required");
		assert.deepEqual(
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l)),
			[
				{ request_id: 55, decision: "approve" },
				{ request_id: 55, decision: "approve", reauth_password: "secret-pw" },
			],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
