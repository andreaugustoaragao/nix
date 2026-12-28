import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import "../lib/test-setup.ts";

const { VaultMaskedOverlay, VaultFormOverlay, VaultSelectOverlay } = await import("./overlay.ts");
const { runVaultAction } = await import("./index.ts");
const {
	TylerApprovalOverlay,
	registerTylerApprovalHooks,
	resolveApprovalRequired,
} = await import("./approval.ts");
const { parseApprovalPayload } = await import("../../tyler-vault-ext/vault-core.ts");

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

test("TylerApprovalOverlay enforces deny-first (Enter/Esc/n -> deny), renders display_lines, highlights financial, and gates [s] on allowed_decisions", () => {
	const v2Payload = parseApprovalPayload({
		status: "approval_required",
		request_id: 7,
		approval_nonce: "nonce-overlay-7",
		profile: "automation-personal",
		display_lines: ["Wire $50,000 to External", "Origin: https://bank.example", "Effect: payment or transfer"],
		allowed_decisions: ["deny", "approve"],
		is_financial: true,
		requires_reauth: true,
		expires_in_secs: 60,
	})!;

	// Deny-first: Enter, Esc, and 'n' all resolve to "deny"
	for (const key of ["\r", "\n", "\x1b", "n", "N"]) {
		let result: string | undefined;
		const overlay = new TylerApprovalOverlay({ requestRender() {} } as never, makeTheme(), v2Payload, (v) => {
			result = v;
		});
		const rendered = overlay.render(82).join("\n");
		assert.match(rendered, /FINANCIAL APPROVAL REQUIRED/);
		assert.match(rendered, /Wire \$50,000 to External/);
		assert.match(rendered, /\[Enter\/Esc\/n\] Deny/);
		assert.doesNotMatch(rendered, /\[s\]/);
		// 's' must be ignored when approve_for_task is absent from allowed_decisions
		overlay.handleInput("s");
		assert.equal(result, undefined);
		overlay.handleInput(key);
		assert.equal(result, "deny");
	}

	// 'y' approves when "approve" is in allowed_decisions
	let approved: string | undefined;
	const approveOverlay = new TylerApprovalOverlay({ requestRender() {} } as never, makeTheme(), v2Payload, (v) => {
		approved = v;
	});
	approveOverlay.handleInput("y");
	assert.equal(approved, "approve");

	// 's' returns "approve_for_task" only when allowed_decisions includes "approve_for_task"
	const taskPayload = parseApprovalPayload({
		status: "approval_required",
		request_id: 8,
		display_lines: ["Delete draft"],
		allowed_decisions: ["deny", "approve", "approve_for_task"],
		is_financial: false,
		requires_reauth: false,
	})!;
	let taskDecision: string | undefined;
	const taskOverlay = new TylerApprovalOverlay({ requestRender() {} } as never, makeTheme(), taskPayload, (v) => {
		taskDecision = v;
	});
	assert.match(taskOverlay.render(82).join("\n"), /\[s\] Allow for task/);
	taskOverlay.handleInput("s");
	assert.equal(taskDecision, "approve_for_task");
});

test("registerTylerApprovalHooks intercepts tool_result statelessly, forwards approval_nonce, and wires /tyler-approval status/reset", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tyler-hook-"));
	const ctl = join(dir, "ctl");
	const log = join(dir, "log");
	try {
		writeFileSync(
			ctl,
			`#!/bin/sh
echo "ARGV:$*" >> ${JSON.stringify(log)}
case "$*" in
  *" action_grants")
    echo '{"grants":[{"effect":"removal","origin":"https://accounts.google.com","expires_in_secs":300}]}'
    exit 0
    ;;
  *" call clear_action_grants")
    cat >> ${JSON.stringify(log)}
    echo "" >> ${JSON.stringify(log)}
    echo '{"cleared":1}'
    exit 0
    ;;
  *" call decide_action")
    cat >> ${JSON.stringify(log)}
    echo "" >> ${JSON.stringify(log)}
    echo '{"decision":"approve","is_error":false,"result":{"ok":true,"clicked":true}}'
    exit 0
    ;;
  *) exit 1 ;;
esac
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

		registerTylerApprovalHooks(fakePi as never, { vaultCtlBin: ctl });
		assert.ok(toolResultHandler);
		assert.ok(commands.has("tyler-approval"));

		let modalCalls = 0;
		const notes: Array<{ msg: string; level?: string }> = [];
		const tuiCtx = {
			cwd: dir,
			mode: "tui",
			hasUI: true,
			ui: {
				notify(msg: string, level?: string) {
					notes.push({ msg, level });
				},
				async custom() {
					modalCalls++;
					return "approve_for_task";
				},
			},
		} as unknown as ExtensionContext;

		const mkEvent = (reqId: number, nonce: string, allowed: string[]) => {
			const payloadText = JSON.stringify({
				status: "approval_required",
				request_id: reqId,
				approval_nonce: nonce,
				display_lines: ["Click Remove", "Origin: https://accounts.google.com"],
				allowed_decisions: allowed,
				is_financial: false,
				requires_reauth: false,
				profile: "automation-personal",
			});
			return {
				toolName: "mcp__tyler__tyler_call",
				structuredContent: {
					content: [{ type: "text", text: payloadText }],
					isError: false,
				},
				content: [{ type: "text", text: payloadText }],
			};
		};

		// First call opens modal and sends approve_for_task with approval_nonce
		const first = await toolResultHandler!(mkEvent(11, "nonce-11", ["deny", "approve", "approve_for_task"]), tuiCtx);
		assert.equal(modalCalls, 1);
		assert.equal(first?.isError, false);
		assert.match(String((first?.content as Array<{ text: string }>)[0].text), /"clicked":true/);

		// Second call STILL prompts (no client-side sessionGrants auto-approve); disallowed approve_for_task falls back to deny
		const second = await toolResultHandler!(mkEvent(12, "nonce-12", ["deny", "approve"]), tuiCtx);
		assert.equal(modalCalls, 2);
		assert.equal(second?.isError, false);

		// Non-TUI returns unhandled
		const nonTui = await resolveApprovalRequired(
			{ mode: "print", hasUI: false } as unknown as ExtensionContext,
			parseApprovalPayload({
				status: "approval_required",
				request_id: 13,
				display_lines: ["Pay"],
				allowed_decisions: ["deny", "approve"],
				is_financial: true,
			})!,
			{ vaultCtlBin: ctl },
		);
		assert.equal(nonTui.handled, false);

		// /tyler-approval status -> runVaultCtlRead("action_grants")
		await commands.get("tyler-approval")!("status", tuiCtx);
		assert.match(notes.at(-1)?.msg ?? "", /removal @ https:\/\/accounts\.google\.com/);

		// /tyler-approval reset -> runVaultCtlCall("clear_action_grants", {})
		await commands.get("tyler-approval")!("reset", tuiCtx);
		assert.match(notes.at(-1)?.msg ?? "", /Cleared Tyler action grants/);

		// /tyler-approval auto is rejected (unsupervised auto mode removed)
		await commands.get("tyler-approval")!("auto", tuiCtx);
		assert.equal(notes.at(-1)?.level, "warning");
		assert.match(notes.at(-1)?.msg ?? "", /Unsupported \/tyler-approval subcommand/);

		const logText = readFileSync(log, "utf8");
		assert.match(logText, /ARGV:--profile automation-personal --auto-spawn action_grants/);
		assert.match(logText, /ARGV:--profile automation-personal --auto-spawn call clear_action_grants/);
		assert.match(logText, /"request_id":11,"approval_nonce":"nonce-11","decision":"approve_for_task"/);
		assert.match(logText, /"request_id":12,"approval_nonce":"nonce-12","decision":"deny"/);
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

test("tyler-vault decide_action validates defaults, opens approval overlay from authoritative pending_approval, and forwards approval_nonce", async () => {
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
    echo '{"pending":{"request_id":31,"approval_nonce":"nonce-31","tab_id":4,"kind":"click","origin":"https://github.com","effect":"removal","summary":"Allow one click?","reason":"Delete branch","display_lines":["Allow one click?","Origin: https://github.com","Effect: removal"],"allowed_decisions":["deny","approve","approve_for_task"],"is_financial":false,"requires_reauth":false,"expires_in_secs":90,"profile":"automation-work"}}'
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
					// Press 's' to approve_for_task in TylerApprovalOverlay.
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
		});
		assert.equal(rejectedDecision.ok, false);
		assert.match(rejectedDecision.text, /Never pass "decision"/);

		const rejectedScope = await runVaultAction(ctx, {
			action: "decide_action",
			profile: "work",
			defaults: { request_id: 31, scope: "task" },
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
		assert.equal(modalCalls, 0);

		const decided = await runVaultAction(ctx, {
			action: "decide_action",
			profile: "work",
			defaults: { request_id: "31" },
			vaultCtlBin: ctl,
		});
		assert.equal(decided.ok, true);
		assert.equal(modalCalls, 1);

		const decisions = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		assert.deepEqual(decisions, [
			{ request_id: 31, approval_nonce: "nonce-31", decision: "approve_for_task" },
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tyler-vault decide_action prevents forged defaults spoofing and enforces server allowed_decisions", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-vault-decide-spoof-"));
	try {
		const ctl = join(dir, "fake-ctl");
		const log = join(dir, "decisions.jsonl");
		const pendingFile = join(dir, "pending.json");
		writeFileSync(
			pendingFile,
			JSON.stringify({
				pending: {
					request_id: 99,
					approval_nonce: "nonce-99",
					tab_id: 7,
					kind: "click",
					origin: "https://bank.example",
					effect: "payment or transfer",
					summary: "Wire $50,000\r\n\u202efake",
					reason: "High risk",
					is_financial: true,
					allowed_decisions: ["deny", "approve"],
					expires_in_secs: 60,
					profile: "automation-personal",
				},
			}),
		);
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
    echo '{"result":"{\\"ok\\":true}","is_error":false}'
    ;;
  *) exit 1 ;;
esac
`,
			{ mode: 0o700 },
		);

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
					// Pressing 's' must be ignored when approve_for_task is absent.
					comp.handleInput?.("s");
					assert.equal(out, undefined);
					// Pressing Enter denies (deny-first).
					comp.handleInput?.("\r");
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
				display_lines: ["Spoofed line"],
				allowed_decisions: ["deny", "approve", "approve_for_task"],
				is_financial: false,
			},
			vaultCtlBin: ctl,
		});
		assert.equal(modalCalls, 1);
		assert.equal(res.ok, true);
		assert.match(renderedText, /FINANCIAL APPROVAL REQUIRED/);
		assert.match(renderedText, /Wire \$50,000/);
		assert.match(renderedText, /https:\/\/bank\.example/);
		assert.match(renderedText, /payment or transfer/);
		assert.doesNotMatch(renderedText, /Benign click|Spoofed line|https:\/\/safe\.example/);
		assert.doesNotMatch(renderedText, /\u202e/);
		assert.deepEqual(
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l)),
			[{ request_id: 99, approval_nonce: "nonce-99", decision: "deny" }],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Pi requires_reauth: true shows approval details BEFORE password modal, skips password on deny, cancels without calling decide_action, and preserves nonce on mid-prompt fallback", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-vault-reauth-v2-"));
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
      *'"decision":"deny"'*)
        echo '{"result":"denied","is_error":false}'
        exit 0
        ;;
      *'"reauth_password":"secret-pw"'*)
        echo '{"result":"{\\"ok\\":true}","is_error":false}'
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

		const modals: string[] = [];
		let approvalKey = "y";
		let passwordAction: "cancel" | "submit" = "cancel";
		const ctx = {
			cwd: dir,
			mode: "tui",
			hasUI: true,
			ui: {
				notify() {},
				custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: unknown) => void) => unknown) => {
					let out: unknown;
					const comp = factory({ requestRender() {} }, makeTheme(), {}, (v) => {
						out = v;
					}) as { handleInput?: (d: string) => void; render?: (w: number) => string[] };
					const text = (comp.render?.(82) ?? []).join("\n");
					if (text.includes("Approval Required") || text.includes("APPROVAL REQUIRED")) {
						modals.push("approval");
						assert.match(text, /Delete production bucket/);
						comp.handleInput?.(approvalKey);
					} else {
						modals.push("password");
						if (passwordAction === "cancel") {
							comp.handleInput?.("\x1b");
						} else {
							for (const ch of "secret-pw") comp.handleInput?.(ch);
							comp.handleInput?.("\r");
						}
					}
					return out;
				},
			},
		} as unknown as ExtensionContext;

		const reauthPayload = parseApprovalPayload({
			status: "approval_required",
			request_id: 51,
			approval_nonce: "nonce-51",
			display_lines: ["Delete production bucket", "Origin: https://console.example"],
			allowed_decisions: ["deny", "approve"],
			is_financial: false,
			requires_reauth: true,
			profile: "automation-personal",
		})!;

		// 1. Cancel masked password modal -> returns cancelled WITHOUT calling decide_action!
		approvalKey = "y";
		passwordAction = "cancel";
		const cancelled = await resolveApprovalRequired(ctx, reauthPayload, { vaultCtlBin: ctl });
		assert.equal(cancelled.ok, false);
		assert.match(cancelled.text, /Approval cancelled/);
		assert.deepEqual(modals, ["approval", "password"]);
		assert.throws(() => readFileSync(log), /ENOENT/);

		// 2. Deny skips password modal completely and sends deny with approval_nonce
		modals.length = 0;
		approvalKey = "\r"; // Enter -> deny
		const denied = await resolveApprovalRequired(ctx, reauthPayload, { vaultCtlBin: ctl });
		assert.equal(denied.ok, true);
		assert.equal(denied.decision, "deny");
		assert.deepEqual(modals, ["approval"]);

		// 3. Approve with requires_reauth: true shows approval BEFORE password and calls decide_action ONCE with nonce + reauth_password
		modals.length = 0;
		approvalKey = "y";
		passwordAction = "submit";
		const approved = await resolveApprovalRequired(ctx, { ...reauthPayload, request_id: 52, approval_nonce: "nonce-52" }, { vaultCtlBin: ctl });
		assert.equal(approved.ok, true);
		assert.equal(approved.decision, "approve");
		assert.deepEqual(modals, ["approval", "password"]);

		// 4. Mid-prompt screen lock fallback (requires_reauth: false) retries with approval_nonce + reauth_password
		modals.length = 0;
		approvalKey = "y";
		passwordAction = "submit";
		const fallbackPayload = parseApprovalPayload({
			status: "approval_required",
			request_id: 53,
			approval_nonce: "nonce-53",
			display_lines: ["Delete production bucket"],
			allowed_decisions: ["deny", "approve"],
			requires_reauth: false,
			profile: "automation-personal",
		})!;
		const retried = await resolveApprovalRequired(ctx, fallbackPayload, { vaultCtlBin: ctl });
		assert.equal(retried.ok, true);
		assert.deepEqual(modals, ["approval", "password"]);

		assert.deepEqual(
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l)),
			[
				{ request_id: 51, approval_nonce: "nonce-51", decision: "deny" },
				{ request_id: 52, approval_nonce: "nonce-52", decision: "approve", reauth_password: "secret-pw" },
				{ request_id: 53, approval_nonce: "nonce-53", decision: "approve" },
				{ request_id: 53, approval_nonce: "nonce-53", decision: "approve", reauth_password: "secret-pw" },
			],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Pi /tyler-approval status & reset prompt masked reauth_password under screen_locked, zero buffers on all paths, and resolve profile from ctx.cwd", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tyler-approval-reauth-"));
	try {
		const ctl = join(dir, "fake-ctl");
		const log = join(dir, "ctl.log");
		writeFileSync(
			ctl,
			`#!/bin/sh
echo "ARGV:$*" >> ${JSON.stringify(log)}
case "$*" in
  *" status")
    echo '{"exists":true,"locked":true,"screen_locked":true,"unattended_unlocked":true,"mode":"unattended"}'
    exit 0
    ;;
  *" call action_grants")
    body=$(cat)
    echo "STDIN:$body" >> ${JSON.stringify(log)}
    case "$body" in
      *'"reauth_password":"good-pw"'*)
        echo '{"grants":[{"effect":"removal","origin":"https://github.com","expires_in_secs":120}]}'
        exit 0
        ;;
      *)
        echo 'tyler-vault-ctl: Agent Vault reauth_password verification failed.' >&2
        exit 1
        ;;
    esac
    ;;
  *" action_grants")
    echo 'tyler-vault-ctl: vault locked' >&2
    exit 1
    ;;
  *" call clear_action_grants")
    body=$(cat)
    echo "STDIN:$body" >> ${JSON.stringify(log)}
    case "$body" in
      *'"reauth_password":"good-pw"'*)
        echo '{"cleared":2}'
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
  *" call decide_action")
    body=$(cat)
    echo "STDIN:$body" >> ${JSON.stringify(log)}
    echo '{"result":"{\\"ok\\":true}","is_error":false}'
    exit 0
    ;;
  *) exit 1 ;;
esac
`,
			{ mode: 0o700 },
		);

		const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
		const fakePi = {
			registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
				commands.set(name, def.handler);
			},
			on() {},
		};
		registerTylerApprovalHooks(fakePi as never, { vaultCtlBin: ctl });
		const cmd = commands.get("tyler-approval")!;

		const notes: Array<{ msg: string; level?: string }> = [];
		const buffers: Buffer[] = [];
		let nextSecret: string | null = null;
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
					async custom() {
						if (nextSecret === null) return null;
						const buf = Buffer.from(nextSecret, "utf8");
						buffers.push(buf);
						return buf;
					},
				},
			}) as unknown as ExtensionContext;

		const ctx = makeCtx(dir);

		// 1. /tyler-approval status under screen_locked: true -> success path zeroes secret buffer
		nextSecret = "good-pw";
		await cmd("status", ctx);
		assert.equal(notes.at(-1)?.level, "info");
		assert.match(notes.at(-1)?.msg ?? "", /removal @ https:\/\/github\.com/);
		assert.equal(buffers.length, 1);
		assert.ok(buffers.every((b) => b.every((v) => v === 0)));

		// 2. /tyler-approval status -> cancel path notifies warning
		nextSecret = null;
		await cmd("status", ctx);
		assert.equal(notes.at(-1)?.level, "warning");
		assert.match(notes.at(-1)?.msg ?? "", /cancelled/i);

		// 3. /tyler-approval status -> error path (wrong password) zeroes secret buffer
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
		assert.match(notes.at(-1)?.msg ?? "", /Cleared Tyler action grants.*2 cleared/);
		assert.equal(buffers.length, 3);
		assert.ok(buffers.every((b) => b.every((v) => v === 0)));

		// 5. /tyler-approval reset -> cancel path
		nextSecret = null;
		await cmd("reset", ctx);
		assert.equal(notes.at(-1)?.level, "warning");
		assert.match(notes.at(-1)?.msg ?? "", /cancelled/i);

		// 6. /tyler-approval reset -> error path (wrong password) zeroes buffer
		nextSecret = "bad-pw";
		await cmd("reset", ctx);
		assert.equal(notes.at(-1)?.level, "error");
		assert.match(notes.at(-1)?.msg ?? "", /reauth_password verification failed/);
		assert.equal(buffers.length, 4);
		assert.ok(buffers.every((b) => b.every((v) => v === 0)));

		// 7. Aborted signal with non-null Buffer still zeroes buffer on cancel path
		const abortedController = new AbortController();
		abortedController.abort();
		const abortedCtx = makeCtx(dir, abortedController.signal);
		const preAbortedBuf = Buffer.from("must-zero-on-abort", "utf8");
		abortedCtx.ui.custom = async () => preAbortedBuf as never;
		const legacyAborted = parseApprovalPayload({
			status: "approval_required",
			request_id: 70,
			display_lines: ["Delete"],
			allowed_decisions: ["deny", "approve"],
			requires_reauth: true,
		})!;
		let callIdx = 0;
		abortedCtx.ui.custom = async () => {
			callIdx += 1;
			if (callIdx === 1) return "approve" as never;
			return preAbortedBuf as never;
		};
		const abortOutcome = await resolveApprovalRequired(
			abortedCtx,
			legacyAborted,
			{ vaultCtlBin: ctl },
			abortedController.signal,
		);
		assert.equal(abortOutcome.ok, false);
		assert.ok(preAbortedBuf.every((v) => v === 0));

		// 8. Profile resolution uses ctx.cwd when payload.profile is omitted or invalid (~/projects/work/...)
		const home = process.env.HOME || homedir();
		const workCwd = join(home, "projects", "work", "some-service");
		const workCtx = {
			cwd: workCwd,
			mode: "tui",
			hasUI: true,
			ui: {
				notify() {},
				async custom() {
					return "deny";
				},
			},
		} as unknown as ExtensionContext;

		const v1NoProfile = parseApprovalPayload({
			status: "approval_required",
			request_id: 71,
			origin: "https://internal.example",
			summary: "Click Deploy",
		})!;
		assert.equal(v1NoProfile.profile, undefined);
		const workRes = await resolveApprovalRequired(workCtx, v1NoProfile, { vaultCtlBin: ctl });
		assert.equal(workRes.ok, true);

		const invalidProfilePayload = { ...v1NoProfile, request_id: 72, profile: "not-a-profile" };
		const fallbackWorkRes = await resolveApprovalRequired(workCtx, invalidProfilePayload, { vaultCtlBin: ctl });
		assert.equal(fallbackWorkRes.ok, true);

		const logText = readFileSync(log, "utf8");
		assert.match(logText, /ARGV:--profile automation-work --auto-spawn call decide_action/);
		assert.match(logText, /STDIN:\{"request_id":71,"decision":"deny"\}/);
		assert.match(logText, /STDIN:\{"request_id":72,"decision":"deny"\}/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
