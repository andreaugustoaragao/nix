import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import "../lib/test-setup.ts";

const { VaultMaskedOverlay, VaultFormOverlay } = await import("./overlay.ts");
const { runVaultAction } = await import("./index.ts");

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
	overlay.handleInput("p");
	overlay.handleInput("w");
	const rendered = overlay.render(70).join("\n");
	assert.match(rendered, /gh/);
	assert.doesNotMatch(rendered, /pw/);
	assert.match(rendered, /••/);
	overlay.handleInput("\r");
	assert.deepEqual(result, { alias: "gh", password: "pw" });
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
			makeTui([{ alias: "strict", origins: "https://example.test", username: "u", password: "p", mode: "" }]),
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
				{ alias: "gh", origins: "https://github.com", username: "u", password: "p", totp: "", mode: "web_app" },
				Buffer.from("reauth-save"),
			]),
			{ action: "save_item", profile: "personal", vaultCtlBin: ctl },
		);
		assert.equal(saveRes.ok, true);

		const badModeRes = await runVaultAction(
			makeTui([{ alias: "gh", origins: "https://github.com", username: "u", password: "p", totp: "", mode: "invalid" }]),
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
