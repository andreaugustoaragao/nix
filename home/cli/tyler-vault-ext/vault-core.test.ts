import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	assertNoSecretKeys,
	buildVaultCtlTtyArgs,
	chooseVaultDecision,
	exactSudoOrigin,
	formatVaultSummary,
	isSecretKey,
	isTernPane,
	isTtyRequiredError,
	parseApprovalActionDefaults,
	parseApprovalPayload,
	prepareLogin,
	READ_OPS,
	runLoginWorkflow,
	redactSecrets,
	resolveProfile,
	runVaultCtlCall,
	runVaultCtlPrompt,
	runVaultCtlPromptViaTern,
	runVaultCtlRead,
	runVaultPair,
	submitChallenge,
	unlockVault,
	VAULT_ACTIONS,
} from "./vault-core.ts";

test("exactSudoOrigin and VAULT_ACTIONS include local sudo actions", () => {
	assert.equal(exactSudoOrigin("sudo://workstation"), true);
	assert.equal(exactSudoOrigin("sudo://ws.home.lan"), true);
	assert.equal(exactSudoOrigin("sudo://workstation:22"), false);
	assert.equal(exactSudoOrigin("sudo://alice@workstation"), false);
	assert.equal(exactSudoOrigin("sudo://workstation/path"), false);
	assert.equal(exactSudoOrigin("https://workstation"), false);
	assert.equal(VAULT_ACTIONS.includes("sudo_leases"), true);
	assert.equal(VAULT_ACTIONS.includes("sudo_revoke"), true);
});

test("isSecretKey and redactSecrets preserve postal_code while redacting code and password", () => {
	assert.equal(isSecretKey("postal_code"), false);
	assert.equal(isSecretKey("code"), true);
	assert.equal(isSecretKey("password"), true);
	const out = redactSecrets({
		first_name: "Andre",
		postal_code: "80023",
		code: "123",
		password: "secret",
	});
	assert.deepEqual(out, {
		first_name: "Andre",
		postal_code: "80023",
		code: "[REDACTED]",
		password: "[REDACTED]",
	});
});

test("unlock reprompts only after authentication failure, wipes each entry and verifies the profile", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-unlock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status') echo "$STATE" ;;
  *' call unlock')
    input=$(cat)
    case "$input" in
      *synthetic-correct*) echo '{}' ;;
      *synthetic-other*) echo 'synthetic-other' >&2; exit 1 ;;
      *) echo 'tyler-vault-ctl: Unlock failed or vault data is damaged' >&2; exit 1 ;;
    esac ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
	const profile = "automation-work";
	const state = { profile, exists: true, locked: false, mode: "manual" };
	const env = { ...process.env, STATE: JSON.stringify(state) };
	const run = async (...entries: (string | null)[]) => {
		const buffers: Buffer[] = [];
		let count = 0;
		const result = await unlockVault({ profile, vaultCtlBin: ctl, env }, "Test unlock", async (spec) => {
			assert.equal(spec.profile, profile);
			assert.ok(entries.length, "unexpected extra prompt");
			assert.doesNotMatch(JSON.stringify(spec), /synthetic-/);
			if (++count > 1) {
				assert.match(spec.title, new RegExp(`Unlock failed .*${count}/3`));
				assert.match(spec.reason, /master password.*Esc/);
				assert.ok(buffers.every((b) => b.every((v) => v === 0)));
			}
			const value = entries.shift();
			if (!value) return null;
			const buf = Buffer.from(`synthetic-${value}`);
			buffers.push(buf);
			return buf;
		});
		assert.equal(entries.length, 0);
		assert.ok(buffers.every((b) => b.every((v) => v === 0)));
		assert.doesNotMatch(JSON.stringify(result), /synthetic-/);
		return result.details.status;
	};
	assert.equal(await run("mistype", "correct"), "unlocked");
	assert.equal(await run("mistype", null), "cancelled");
	assert.equal(await run("mistype", "mistype", "mistype"), "unlock_failed");
	assert.equal(await run("other"), "error");
	env.STATE = JSON.stringify({ ...state, locked: true });
	assert.equal(await run("correct"), "error");
	env.STATE = JSON.stringify({ ...state, profile: "automation-personal" });
	assert.equal(await run("correct"), "error");
	env.STATE = JSON.stringify({ ...state, locked: true, screen_locked: true, mode: "unattended", unattended_unlocked: true });
	assert.equal(await run("correct"), "unlocked");
});

test("resolveProfile maps explicit aliases and infers from project directories", () => {
	const home = process.env.HOME || "/home/test";
	assert.equal(resolveProfile("/tmp", "work"), "automation-work");
	assert.equal(resolveProfile("/tmp", "automation-work"), "automation-work");
	assert.equal(resolveProfile("/tmp", "personal"), "automation-personal");
	assert.equal(resolveProfile("/tmp", "automation-personal"), "automation-personal");
	assert.equal(resolveProfile(join(home, "projects", "work", "kestrel")), "automation-work");
	assert.equal(resolveProfile(join(home, "projects", "personal", "tyler")), "automation-personal");
	assert.equal(resolveProfile("/tmp"), "automation-personal");
	assert.throws(() => resolveProfile("/tmp", "private"), /Invalid profile/);
});

test("assertNoSecretKeys and redactSecrets catch nested and suffixed secret fields", () => {
	assert.equal(isSecretKey("password"), true);
	assert.equal(isSecretKey("master_password"), true);
	assert.equal(isSecretKey("reauth_password"), true);
	assert.equal(isSecretKey("api_key"), true);
	assert.equal(isSecretKey("recovery_key"), true);
	assert.equal(isSecretKey("proof"), true);
	assert.equal(isSecretKey("alias"), false);
	assert.equal(isSecretKey("username"), false);

	assert.doesNotThrow(() => assertNoSecretKeys({ alias: "github", origins: ["https://github.com"] }));
	assert.throws(() => assertNoSecretKeys({ nested: { password: "leak" } }), /Secret field "password"/);
	assert.throws(() => assertNoSecretKeys([{ api_key: "leak" }]), /Secret field "api_key"/);
	assert.throws(() => assertNoSecretKeys({ proof: "abc" }), /Secret field "proof"/);

	const redacted = redactSecrets({
		alias: "demo",
		password: "secret-value",
		nested: { recovery_key: "RK-1", proof: "p", ok: true },
		items: [{ token: "t", id: "1" }],
	});
	assert.deepEqual(redacted, {
		alias: "demo",
		password: "[REDACTED]",
		nested: { recovery_key: "[REDACTED]", proof: "[REDACTED]", ok: true },
		items: [{ token: "[REDACTED]", id: "1" }],
	});
});

test("decision is bound to the selected request and shows the only eligible account before approval", async () => {
	const result = await chooseVaultDecision([
		{ id: "old", decided: true },
		{ id: "other", choices: [{ item: "wrong", alias: "unrelated" }] },
		{ id: "target", name: "agent", origin: "https://example.test", operation: "login", choices: [{ item: "right", alias: "web" }] },
	], async ({ title, prompt, options }) => {
		if (title === "Pending Requests") {
			assert.deepEqual(options.map((o) => o.value), ["other", "target"]);
			return "target";
		}
		assert.equal(title, "Request Decision");
		assert.match(prompt ?? "", /agent · login · https:\/\/example\.test\nAccount: web/);
		return "once";
	});
	assert.deepEqual(result, { id: "target", decision: "once", item: "right" });
});

test("decision allows only offered accounts, preserves deny and cancellation, and rejects stale choices", async () => {
	const choices = [{ item: "a", alias: "alpha" }, { item: "b", alias: "beta" }];
	const choose = (available: unknown, ...answers: (string | null)[]) =>
		chooseVaultDecision([{ id: "req", choices: available }], async ({ title, options }) => {
			if (title === "Select Account") assert.deepEqual(options.map((o) => o.label), ["alpha", "beta"]);
			assert.ok(answers.length > 0, `Unexpected ${title} prompt`);
			return answers.shift() ?? null;
		});
	assert.deepEqual(await choose(choices, "req", "task", "b"), { id: "req", decision: "task", item: "b" });
	assert.equal(await choose(choices, "req", "always", "other"), null);
	assert.equal(await choose(choices, "req", "once", null), null);
	assert.equal(await choose(choices, "req", null), null);
	assert.equal(await choose(choices, "gone"), null);
	for (const bad of [undefined, [], [null, { id: "a", alias: "alpha" }]]) {
		assert.equal(await choose(bad, "req", "once"), null);
		assert.deepEqual(await choose(bad, "req", "deny"), { id: "req", decision: "deny" });
	}
});

test("shared login checks use exact origins, typed factors and no account disclosure", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-prepare-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status') echo "$STATUS" ;;
  *' list') echo "$ITEMS" ;;
  *' call save') cat > "${dir}/save"; echo '{"id":"saved-id"}' ;;
  *' call desktop_preference') cat > "${dir}/preference"; echo '{}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const profile = "automation-work";
	const origin = "https://login.example.test";
	const item = { alias: "private-alias", kind: "login", fields: ["username", "password", "totp"], origins: [origin] };
	const status = { profile, exists: true, locked: false, screen_locked: false };
	const env = { ...process.env, STATUS: JSON.stringify(status), ITEMS: JSON.stringify({ items: [item] }) };
	const opts = { profile, vaultCtlBin: ctl, env } as const;
	const check = async (step: string, expected: string) => {
		const res = await prepareLogin({ origin, step }, undefined, opts);
		assert.equal(res.details.status, expected);
		assert.doesNotMatch(JSON.stringify(res), /private-alias|saved-id|synthetic/);
	};
	for (const step of ["login", "password_step", "totp"]) await check(step, "ready");
	const readyWithSteps = await prepareLogin({ origin, step: "login" }, undefined, opts);
	assert.deepEqual(readyWithSteps.details.available_steps, ["login", "password_step", "totp"]);
	assert.match(readyWithSteps.text, /available_steps: login, password_step, totp/);
	assert.doesNotMatch(JSON.stringify(readyWithSteps), /private-alias|saved-id|synthetic/);
	await check("passkey", "missing_factor");
	await check("constructor", "invalid_request");
	for (const bad of ["http://login.example.test", `${origin}/path`, `${origin}?q=x`, "https://x@login.example.test"]) {
		assert.equal((await prepareLogin({ origin: bad }, undefined, opts)).details.status, "invalid_request");
	}
	env.ITEMS = JSON.stringify({ items: [item, item] });
	await check("login", "ambiguous");
	const candidates = [
		{ ...item, id: "one", desktop_eligible: true },
		{ ...item, id: "two", alias: "other-account", desktop_eligible: true, fields: ["username", "password"] },
		{ ...item, id: "unavailable", desktop_eligible: false },
	];
	env.ITEMS = JSON.stringify({ items: candidates, desktop_preferences: {} });
	const pick = (choice: string | null) => prepareLogin({ origin }, undefined, opts, async (spec) => {
		assert.ok(spec.prompt?.includes(origin));
		assert.deepEqual(spec.options.map((option) => option.value), ["cancel", "one", "two"]);
		return choice;
	});
	assert.equal((await pick(null)).details.status, "cancelled");
	assert.equal((await pick("unavailable")).ok, false);
	assert.equal((await prepareLogin({ origin, step: "totp" }, undefined, opts, async () => "two")).details.status, "missing_factor");
	assert.equal((await prepareLogin({ origin, item: "one" }, undefined, opts)).ok, false);
	assert.throws(() => readFileSync(join(dir, "preference")), /ENOENT/);
	const selected = await pick("one");
	assert.equal(selected.details.status, "ready");
	assert.doesNotMatch(JSON.stringify(selected), /private-alias|other-account|"one"/);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "preference"), "utf8")), { origin, item: "one" });
	env.ITEMS = JSON.stringify({ items: candidates, desktop_preferences: { [origin]: "two" } });
	await check("login", "ready");
	await check("totp", "missing_factor");
	env.ITEMS = JSON.stringify({ items: [candidates[0]], desktop_preferences: { [origin]: "gone" } });
	await check("login", "stale");
	const clear = await prepareLogin({}, async () => ({ origin }), opts, async (spec) => {
		assert.equal(spec.options.at(-1)?.value, "clear");
		return "clear";
	}, true);
	assert.equal(clear.details.status, "updated");
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "preference"), "utf8")), { origin, item: null });
	env.ITEMS = JSON.stringify({ items: [{ ...candidates[0], owner: "automation-personal" }], desktop_preferences: {} });
	await check("login", "ambiguous");
	assert.equal((await prepareLogin({ origin }, undefined, opts, async () => "one", true)).details.status, "updated");
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "preference"), "utf8")), { origin, item: "one" });
	env.ITEMS = JSON.stringify({ items: [candidates[2]], desktop_preferences: {} });
	await check("login", "unavailable");
	env.ITEMS = JSON.stringify({ items: [item, { ...item, kind: "passkey" }] });
	await check("passkey", "missing_factor");
	env.ITEMS = JSON.stringify({ items: [{ ...item, fields: ["passkey_rp_id", "passkey_credential_id", "passkey_private_key", "passkey_user_handle"] }] });
	await check("passkey", "ready");
	env.STATUS = JSON.stringify({ ...status, locked: true });
	await check("login", "locked");
	env.STATUS = JSON.stringify({ ...status, profile: "automation-personal" });
	await check("login", "unavailable");
	env.STATUS = JSON.stringify(status);
	env.ITEMS = JSON.stringify({ items: [{ ...item, origins: [origin + ".invalid"] }] });
	await check("login", "missing");
	assert.equal((await prepareLogin({ origin }, async () => null, opts, async () => "manual")).details.status, "cancelled");
	assert.throws(() => readFileSync(join(dir, "save")), /ENOENT/);
	const res = await prepareLogin({ origin }, async (spec) => {
		assert.ok(spec.description.includes(origin));
		assert.deepEqual(spec.fields.filter((f) => f.secret).map((f) => f.name), ["password", "confirm_password", "totp"]);
		env.ITEMS = JSON.stringify({ items: [{ ...item, id: "saved-id", desktop_eligible: true }] });
		return { alias: "private-alias", username: "synthetic", password: "synthetic-password", confirm_password: "synthetic-password", totp: "synthetic-seed", origin: "https://other.example" };
	}, opts, async () => "manual");
	assert.equal(res.details.status, "saved");
	assert.doesNotMatch(JSON.stringify(res), /private-alias|saved-id|synthetic/);
	const payload = JSON.parse(readFileSync(join(dir, "save"), "utf8"));
	assert.deepEqual(payload.origins, [origin]);
	assert.equal(payload.fields.mode, "web_app");
	assert.equal(payload.fields.totp, "synthetic-seed");
});

test("owner setup opens only the current Agent Vault and checks the requested origin and factor before continuing", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-setup-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "opened");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status') echo "$STATE" ;;
  *' list') echo "$ITEMS" ;;
  '--profile automation-personal --auto-spawn call open_setup') cat >> "${log}"; echo "$OPEN" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const profile = "automation-personal";
	const origin = "https://site.example.test";
	const status = { profile, exists: true, locked: false, screen_locked: false };
	const env = { ...process.env, STATE: JSON.stringify(status), ITEMS: '{"items":[]}', OPEN: JSON.stringify({ profile, status: "opened" }) };
	const opts = { profile, vaultCtlBin: ctl, env } as const;
	const item = { kind: "login", alias: "private-alias", desktop_eligible: true, fields: ["username", "password"], origins: [origin] };
	const run = async (choice: string | null, after?: () => void, step = "login") => {
		let prompts = 0;
		const result = await prepareLogin({ origin, step }, async () => assert.fail("unexpected manual form"), opts, async (spec) => {
			assert.ok(spec.prompt?.includes(origin));
			assert.ok(++prompts <= 2, "setup must not loop");
			if (prompts === 1) {
				assert.equal(spec.options.some((o) => o.value === "manual"), step === "login");
				return choice;
			}
			after?.();
			return after ? "check" : null;
		});
		assert.doesNotMatch(JSON.stringify(result), /private-alias/);
		return result;
	};
	assert.equal((await run(null)).details.status, "cancelled");
	assert.equal((await run("handoff")).details.status, "handoff_required");
	assert.equal((await run("manual", undefined, "passkey")).ok, false);
	assert.throws(() => readFileSync(log), /ENOENT/);
	assert.equal((await run("setup")).details.status, "cancelled");
	assert.equal(readFileSync(log, "utf8"), "{}");
	const automatic = await prepareLogin({ origin }, undefined, opts, async (spec) => {
		if (!spec.ready) return "setup";
		env.ITEMS = JSON.stringify({ items: [item] });
		return new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("metadata watch did not complete")), 8000);
			spec.ready!.addEventListener("abort", () => { clearTimeout(timer); resolve("check"); }, { once: true });
		});
	});
	assert.equal(automatic.details.status, "ready");
	assert.doesNotMatch(JSON.stringify(automatic), /private-alias/);
	env.ITEMS = '{"items":[]}';
	assert.equal((await run("setup", () => { env.ITEMS = JSON.stringify({ items: [{ ...item, origins: [origin + ".other"] }] }); })).ok, false);
	assert.equal((await run("setup", () => { env.ITEMS = JSON.stringify({ items: [item] }); }, "totp")).details.status, "missing_factor");
	assert.equal((await run("setup", () => { env.ITEMS = JSON.stringify({ items: [{ ...item, fields: [...item.fields, "totp"] }] }); }, "totp")).details.status, "ready");
	env.ITEMS = '{"items":[]}';
	assert.equal((await run("setup", () => { env.STATE = JSON.stringify({ ...status, locked: true }); })).details.status, "locked");
	env.STATE = JSON.stringify(status);
	env.OPEN = JSON.stringify({ profile: "automation-work", status: "opened" });
	assert.equal((await run("setup")).details.status, "setup_unavailable");
});

test("correcting a saved password requires owner selection and confirmation and writes only the password", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-correction-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "save");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' list') echo "$ITEMS" ;;
  *' call save') cat > "${log}"; echo '{"id":"chosen"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const item = { id: "chosen", kind: "login", alias: "private", desktop_eligible: true,
		origins: ["https://login.example.test"], fields: ["username", "password", "mode", "totp"] };
	const env = { ...process.env, ITEMS: JSON.stringify({ items: [item, { ...item, id: "blocked", desktop_eligible: false }] }) };
	const opts = { profile: "automation-work", vaultCtlBin: ctl, env } as const;
	const password = "  XYZ$&+'🦋!  ";
	const run = (confirm: string, approval: string, defaults = {}) => runLoginWorkflow("update_login", defaults, {
		select: async (spec) => {
			assert.ok(spec.options.every((o) => o.value !== "blocked"));
			if (spec.title === "Update saved login") return "chosen";
			if (spec.title === "Choose login field to update") return "password";
			return approval;
		},
		form: async (spec) => {
			assert.ok(spec.fields.every((f) => f.required && f.secret && !f.defaultValue));
			return { password, confirm_password: confirm };
		},
	}, opts);
	assert.equal((await run(password, "replace", { id: "chosen" })).details.status, "invalid_request");
	assert.equal((await run(password.trim(), "replace")).details.status, "mismatch");
	assert.equal((await run(password, "cancel")).details.status, "cancelled");
	assert.throws(() => readFileSync(log), /ENOENT/);
	const res = await run(password, "replace");
	assert.equal(res.details.status, "updated");
	assert.doesNotMatch(JSON.stringify(res), /private|XYZ|chosen/);
	assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), {
		kind: "login", id: item.id, alias: item.alias, origins: item.origins, fields: { password },
	});
	const totpSeed = "JBSWY3DPEHPK3PXP";
	const totpRes = await runLoginWorkflow("update_login", {}, {
		select: async (spec) => {
			if (spec.title === "Update saved login") return "chosen";
			if (spec.title === "Choose login field to update") return "totp";
			return "replace";
		},
		form: async (spec) => {
			assert.deepEqual(spec.fields.map((f) => [f.name, f.required, f.secret]), [["totp", true, true]]);
			return { totp: `  ${totpSeed}  ` };
		},
	}, opts);
	assert.equal(totpRes.details.status, "updated");
	assert.doesNotMatch(JSON.stringify(totpRes), /JBSWY3DPEHPK3PXP|private|chosen/);
	assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), {
		kind: "login", id: item.id, alias: item.alias, origins: item.origins, fields: { totp: totpSeed },
	});
});

test("update_login allows adding a password to a passkey-only login", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-add-pw-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "save");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' list') echo "$ITEMS" ;;
  *' call save') cat > "${log}"; echo '{"id":"pk-only"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const item = { id: "pk-only", kind: "login", alias: "google-avaya", desktop_eligible: true,
		origins: ["https://accounts.google.com"], fields: ["mode", "passkey_credential_id", "username"] };
	const env = { ...process.env, ITEMS: JSON.stringify({ items: [item] }) };
	const opts = { profile: "automation-work", vaultCtlBin: ctl, env } as const;
	const password = "new-work-password";
	let seenPasswordOption = "";
	const res = await runLoginWorkflow("update_login", {}, {
		select: async (spec) => {
			if (spec.title === "Update saved login") return "pk-only";
			if (spec.title === "Choose login field to update") {
				seenPasswordOption = spec.options.find((o) => o.value === "password")?.label ?? "";
				return "password";
			}
			return "replace";
		},
		form: async (spec) => {
			assert.equal(spec.title, "Add saved password");
			return { password, confirm_password: password };
		},
	}, opts);
	assert.equal(seenPasswordOption, "Add password");
	assert.equal(res.details.status, "updated");
	assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), {
		kind: "login", id: item.id, alias: item.alias, origins: item.origins, fields: { password },
	});
});

test("prepare_login missing TOTP factor offers masked TOTP entry only for a local matched login", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-missing-totp-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "save");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status') echo "$STATE" ;;
  *' list') echo "$ITEMS" ;;
  *' call save') cat > "${log}"; echo '{"id":"local-1"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const origin = "https://accounts.example.test";
	const status = { profile: "automation-work", exists: true, locked: false, screen_locked: false };
	const baseItem = { id: "local-1", kind: "login", alias: "work-login", desktop_eligible: true,
		origins: [origin], fields: ["username", "password", "mode"] };
	const env = { ...process.env, STATE: JSON.stringify(status), ITEMS: JSON.stringify({ items: [baseItem], desktop_preferences: {} }) };
	const opts = { profile: "automation-work", vaultCtlBin: ctl, env } as const;
	const totpSeed = "JBSWY3DPEHPK3PXP";
	const saved = await prepareLogin({ origin, step: "totp" }, async (spec) => {
		assert.deepEqual(spec.fields.map((f) => [f.name, f.required, f.secret]), [["totp", true, true]]);
		env.ITEMS = JSON.stringify({ items: [{ ...baseItem, fields: [...baseItem.fields, "totp"] }], desktop_preferences: {} });
		return { totp: totpSeed };
	}, opts, async (spec) => {
		assert.ok(spec.options.some((o) => o.value === "add_totp"));
		return "add_totp";
	});
	assert.equal(saved.details.status, "stale");
	assert.throws(() => readFileSync(log), /ENOENT/);
	env.ITEMS = JSON.stringify({ items: [baseItem], desktop_preferences: {} });
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status') echo "$STATE" ;;
  *' list') if [ -f "${log}" ]; then echo "$ITEMS_AFTER"; else echo "$ITEMS"; fi ;;
  *' call save') cat > "${log}"; echo '{"id":"local-1"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const env2 = {
		...env,
		ITEMS_AFTER: JSON.stringify({ items: [{ ...baseItem, fields: [...baseItem.fields, "totp"] }], desktop_preferences: {} }),
	};
	const okRes = await prepareLogin({ origin, step: "totp" }, async () => ({ totp: ` ${totpSeed} ` }), { ...opts, env: env2 }, async (spec) => {
		assert.ok(spec.options.some((o) => o.value === "add_totp"));
		return "add_totp";
	});
	assert.equal(okRes.details.status, "saved");
	assert.equal(okRes.ok, true);
	assert.doesNotMatch(JSON.stringify(okRes), /JBSWY3DPEHPK3PXP|work-login|local-1/);
	assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), {
		id: "local-1", alias: "work-login", kind: "login", origins: [origin], fields: { totp: totpSeed },
	});
	// Shared items (with owner set) must not offer masked TOTP mutation.
	rmSync(log, { force: true });
	const sharedEnv = {
		...process.env,
		STATE: JSON.stringify(status),
		ITEMS: JSON.stringify({ items: [{ ...baseItem, owner: "automation-personal" }], desktop_preferences: { [origin]: "local-1" } }),
	};
	const sharedRes = await prepareLogin({ origin, step: "totp" }, async () => assert.fail("unexpected form"), { ...opts, env: sharedEnv }, async (spec) => {
		assert.ok(spec.options.every((o) => o.value !== "add_totp"));
		return "cancel";
	});
	assert.equal(sharedRes.details.status, "cancelled");
});

test("targeted missing-account setup binds a single save to the pending request, not agent defaults", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-queue-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const log = join(dir, "log");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' requests') echo "$QUEUE" ;;
  *' call save') cat >> "${log}"; echo '{"id":"saved-id"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const origin = "https://app.example.test";
	const request = { id: "target", operation: "login", name: "test", origin, reason: "missing", can_add_login: true, choices: [] };
	const env = { ...process.env, QUEUE: JSON.stringify({ requests: [{ ...request, id: "other" }, request] }) };
	const opts = { profile: "automation-personal", vaultCtlBin: ctl, env } as const;
	const run = async (defaults: Record<string, unknown>, ...answers: string[]) => runLoginWorkflow("decide_request", defaults, {
		select: async (spec) => {
			assert.ok(spec.prompt?.includes(origin));
			assert.notEqual(spec.title, "Pending Requests");
			return answers.shift() ?? null;
		},
		form: async () => ({ alias: "private", username: "synthetic", password: "private", confirm_password: "private", providers: "https://idp.example.test", identity_path: "/me", identity_field: "email" }),
	}, opts);
	const target = { request_id: "target" };
	assert.equal((await run({ request_id: "stale" })).details.status, "stale");
	assert.equal((await run({ ...target, decision: "always" })).details.status, "invalid_request");
	assert.equal((await run(target, "add_login", "always")).ok, false);
	assert.equal((await run(target, "add_oauth", "cancel")).ok, false);
	assert.throws(() => readFileSync(log), /ENOENT/);
	const saved = await run(target, "add_oauth", "always");
	assert.equal(saved.details.status, "decided");
	assert.doesNotMatch(JSON.stringify(saved), /private|synthetic|saved-id/);
	assert.deepEqual(JSON.parse(readFileSync(log, "utf8")), {
		kind: "oauth", alias: "private", origins: [origin, "https://idp.example.test"],
		fields: { username: "synthetic", identity_path: "/me", identity_field: "email" }, allow_always: "target",
	});
	for (const change of [{ can_add_login: false }, { operation: "api" }, { reason: "permission" }, { takeover: true }, { description: { operations: ["login"] } }]) {
		assert.equal(await chooseVaultDecision([{ ...request, ...change }], async () => "add_oauth", "target"), null);
	}
});

test("runVaultCtlRead, runVaultCtlCall, runVaultCtlPrompt, and runVaultPair roundtrip cleanly via stdin and redact output", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-vault-core-"));
	const ctlLog = join(dir, "ctl.log");
	const pairLog = join(dir, "pair.log");
	const fakeCtl = join(dir, "fake-ctl");
	const fakePair = join(dir, "fake-pair");
	try {
		writeFileSync(
			fakeCtl,
			`#!/bin/sh
echo "ARGV:$*" >> ${JSON.stringify(ctlLog)}
if printf '%s' "$*" | grep -q ' call '; then
  STDIN=$(cat)
  echo "STDIN:$STDIN" >> ${JSON.stringify(ctlLog)}
fi
echo '{"ok":true,"password":"must-redact","recovery_key":"RK-999","exists":true,"locked":false,"mode":"manual"}'
`,
		);
		chmodSync(fakeCtl, 0o700);

		writeFileSync(
			fakePair,
			`#!/bin/sh
echo "PAIR:$*" >> ${JSON.stringify(pairLog)}
echo "Configured tyler_vault for agy (automation-personal)."
`,
		);
		chmodSync(fakePair, 0o700);

		const readRes = await runVaultCtlRead("status", {
			profile: "automation-work",
			vaultCtlBin: fakeCtl,
		});
		assert.equal(readRes.ok, true);
		assert.equal(readRes.data?.password, "[REDACTED]");
		assert.equal(readRes.data?.recovery_key, "[REDACTED]");
		assert.equal(formatVaultSummary(readRes.data ?? {}, "automation-work"), "Agent Vault (automation-work): unlocked (mode: manual).");
		assert.equal(
			formatVaultSummary({ exists: true, locked: true, screen_locked: true, unattended_unlocked: true, mode: "unattended" }, "automation-personal"),
			"Agent Vault (automation-personal): screen locked, unattended unlocked (mode: unattended).",
		);

		const callRes = await runVaultCtlCall(
			"unlock",
			{ password: "top-secret-password" },
			{ profile: "automation-work", vaultCtlBin: fakeCtl },
		);
		assert.equal(callRes.ok, true);
		assert.equal(callRes.data?.password, "[REDACTED]");

		const logText = readFileSync(ctlLog, "utf8");
		assert.doesNotMatch(logText.split("\n").filter((l) => l.startsWith("ARGV:")).join("\n"), /top-secret-password/);
		assert.match(logText, /STDIN:\{"password":"top-secret-password"\}/);

		await assert.rejects(
			() => runVaultCtlPrompt("unlock", { password: "nope" }, { profile: "automation-work", vaultCtlBin: fakeCtl }),
			/Secret field "password"/,
		);

		const promptRes = await runVaultCtlPrompt("enroll_agent", { name: "pi-work" }, { profile: "automation-work", vaultCtlBin: fakeCtl });
		assert.equal(promptRes.ok, true);

		const regId = "A".repeat(43);
		const pairRes = await runVaultPair("agy", "automation-personal", regId, { vaultPairBin: fakePair });
		assert.equal(pairRes.ok, true);
		assert.match(readFileSync(pairLog, "utf8"), /PAIR:--client agy --profile automation-personal --registration /);

		const badPair = await runVaultPair("agy", "automation-personal", "short", { vaultPairBin: fakePair });
		assert.equal(badPair.ok, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("owner-controlled everyday-vault import previews metadata, commits selection, handles duplicates and cancels cleanly", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-import-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const previewLog = join(dir, "preview");
	const commitLog = join(dir, "commit");
	const cancelLog = join(dir, "cancel");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status') echo "$STATE" ;;
  *' call import_preview') cat > "${previewLog}"; echo "$PREVIEW" ;;
  *' call import_commit') cat > "${commitLog}"; echo '{"imported":1}' ;;
  *' call import_cancel') cat > "${cancelLog}"; echo '{}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const origin = "https://accounts.example.test";
	const status = { profile: "automation-work", exists: true, locked: false, screen_locked: false };
	const rows = [
		{ alias: "Work Google", username: "work@example.test", origins: [origin], fields: ["username", "password", "totp", "passkey_rp_id", "passkey_credential_id", "passkey_private_key", "passkey_user_handle"], duplicate: false, ignored: false },
		{ alias: "Existing Google", username: "existing@example.test", origins: [origin], fields: ["username", "password"], duplicate: true, ignored: false, existing: [{ id: "existing-id-1", alias: "avaya-google-web" }] },
		{ unsupported: true },
	];
	const env = {
		...process.env,
		STATE: JSON.stringify(status),
		PREVIEW: JSON.stringify({ preview: "tok-123", rows, partial: true }),
	};
	const opts = { profile: "automation-work", vaultCtlBin: ctl, env } as const;

	// Reject extra defaults or invalid origins
	assert.equal((await runLoginWorkflow("import", { origin, password: "bad" }, {
		select: async () => assert.fail("unexpected select"),
		form: async () => assert.fail("unexpected form"),
	}, opts)).details.status, "invalid_request");
	assert.equal((await runLoginWorkflow("import", { origin: "http://insecure.test" }, {
		select: async () => assert.fail("unexpected select"),
		form: async () => assert.fail("unexpected form"),
	}, opts)).details.status, "invalid_request");

	// Locked Agent Vault stops cleanly
	const lockedEnv = { ...env, STATE: JSON.stringify({ ...status, locked: true }) };
	assert.equal((await runLoginWorkflow("import", { origin }, {
		select: async () => assert.fail("unexpected select"),
		form: async () => assert.fail("unexpected form"),
	}, { ...opts, env: lockedEnv })).details.status, "locked");

	// Cancel during row selection calls import_cancel
	const cancelled = await runLoginWorkflow("import", { origin }, {
		select: async (spec) => {
			assert.equal(spec.options.length, 4); // 2 supported rows + Sync + Cancel (unsupported excluded)
			assert.match(spec.options[0]!.label, /Work Google \(work@example\.test\) \[passkey, password, totp\]/);
			return "cancel";
		},
		form: async () => ({ password: "everyday-master-secret" }),
	}, opts);
	assert.equal(cancelled.details.status, "cancelled");
	assert.deepEqual(JSON.parse(readFileSync(cancelLog, "utf8")), { preview: "tok-123" });
	assert.throws(() => readFileSync(commitLog), /ENOENT/);

	// Sync refresh + duplicate row offers replace-in-place or separate alias
	let picks = 0;
	const imported = await runLoginWorkflow("import", { origin }, {
		select: async (spec) => {
			if (spec.title === "Existing login found") return "separate";
			picks++;
			return picks === 1 ? "sync" : "1";
		},
		form: async (spec): Promise<Record<string, string>> => {
			if (spec.title.startsWith("Import from")) {
				assert.deepEqual(spec.fields.map((f) => [f.name, f.secret]), [["password", true]]);
				return { password: "everyday-master-secret" };
			}
			return { alias: "Work Google Copy" };
		},
	}, opts);
	assert.equal(imported.ok, true);
	assert.equal(imported.details.status, "imported");
	assert.doesNotMatch(JSON.stringify(imported), /everyday-master-secret|Work Google|Existing Google|work@example|existing@example|tok-123/);
	assert.deepEqual(JSON.parse(readFileSync(previewLog, "utf8")), {
		format: "backend", paired: true, include_account: true, origin, password: "everyday-master-secret", sync: true,
	});
	assert.deepEqual(JSON.parse(readFileSync(commitLog, "utf8")), {
		preview: "tok-123", selected: [{ row: 1, alias: "Work Google Copy" }],
	});

	// Replace existing login in place preserves item ID without prompting for a new alias
	const replaced = await runLoginWorkflow("import", { origin }, {
		select: async (spec) => (spec.title === "Existing login found" ? "replace:existing-id-1" : "1"),
		form: async () => ({ password: "everyday-master-secret" }),
	}, opts);
	assert.equal(replaced.ok, true);
	assert.equal(replaced.details.replaced, true);
	assert.doesNotMatch(JSON.stringify(replaced), /avaya-google-web|existing-id-1/);
	assert.deepEqual(JSON.parse(readFileSync(commitLog, "utf8")), {
		preview: "tok-123", selected: [{ row: 1, replace: "existing-id-1" }],
	});

	// Standalone query/browse flow accepts a keyword or blank filter and works with passwordless backends
	const byQuery = await runLoginWorkflow("import", {}, {
		select: async () => "0",
		form: async (spec): Promise<Record<string, string>> => {
			assert.deepEqual(spec.fields.map((f) => f.name), ["query", "password"]);
			return { query: "google", password: "" };
		},
	}, opts);
	assert.equal(byQuery.ok, true);
	assert.deepEqual(JSON.parse(readFileSync(previewLog, "utf8")), {
		format: "backend", paired: true, include_account: true, query: "google", password: "", sync: false,
	});
	assert.deepEqual(JSON.parse(readFileSync(commitLog, "utf8")), {
		preview: "tok-123", selected: [{ row: 0 }],
	});
});

test("unattended_unlocked screen-locked import forwards reauth_password and SSH import sends target_kind/origins/host_key", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-import-ssh-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const previewLog = join(dir, "preview.json");
	const commitLog = join(dir, "commit.json");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status') echo "$STATE" ;;
  *' call import_preview') cat > "${previewLog}"; echo "$PREVIEW" ;;
  *' call import_commit') cat > "${commitLog}"; echo '{"imported":1}' ;;
  *' call import_cancel') echo '{}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const opts = { profile: "automation-personal", vaultCtlBin: ctl } as const;

	// Screen-locked unattended_unlocked import succeeds when reauth password is provided
	process.env.STATE = JSON.stringify({
		profile: "automation-personal",
		exists: true,
		locked: true,
		screen_locked: true,
		unattended_unlocked: true,
		mode: "unattended",
	});
	process.env.PREVIEW = JSON.stringify({
		preview: "tok-ssh-1",
		rows: [{
			alias: "OPNsense",
			username: "root",
			origins: ["ssh://192.168.100.2:22"],
			fields: ["username", "password"],
			duplicate: false,
			unsupported: false,
		}],
	});
	const lockedNoReauth = await runLoginWorkflow("import", { kind: "ssh", origin: "ssh://192.168.100.2:22" }, {
		select: async () => "0",
		form: async () => ({ password: "pw" }),
	}, opts);
	assert.equal(lockedNoReauth.ok, false);
	assert.equal(lockedNoReauth.details.status, "locked");

	const sshRes = await runLoginWorkflow("import", { kind: "ssh", origin: "ssh://192.168.100.2:22" }, {
		select: async () => "0",
		form: async (spec): Promise<Record<string, string>> => {
			if (spec.title.startsWith("Import SSH item")) {
				return { password: "everyday-master-secret" };
			}
			return { origins: "ssh://192.168.100.2:22", host_key: "SHA256:abc123" };
		},
	}, opts, "reauth-master");
	assert.equal(sshRes.ok, true);
	assert.equal(sshRes.details.status, "imported");
	assert.deepEqual(JSON.parse(readFileSync(previewLog, "utf8")), {
		format: "backend",
		paired: true,
		include_account: true,
		target_kind: "ssh",
		origin: "ssh://192.168.100.2:22",
		password: "everyday-master-secret",
		sync: false,
		reauth_password: "reauth-master",
	});
	assert.deepEqual(JSON.parse(readFileSync(commitLog, "utf8")), {
		preview: "tok-ssh-1",
		selected: [{
			row: 0,
			origins: ["ssh://192.168.100.2:22"],
			host_key: "SHA256:abc123",
			sudo_same_as_login: true,
		}],
		reauth_password: "reauth-master",
	});
});

test("prepareLogin offers inline Create when vault does not exist and proceeds directly to login setup", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-prepare-create-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const createLog = join(dir, "create.json");
	const createdFlag = join(dir, "created");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status')
    if [ -f "${createdFlag}" ]; then
      echo "$AFTER_STATE"
    else
      echo "$BEFORE_STATE"
    fi ;;
  *' call create')
    cat > "${createLog}"
    touch "${createdFlag}"
    echo '{"ok":true,"mode":"unattended"}' ;;
  *' list')
    echo '{"items":[],"desktop_preferences":{}}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const profile = "automation-personal";
	const origin = "https://shop.example.test";
	const env = {
		...process.env,
		BEFORE_STATE: JSON.stringify({ profile, exists: false, locked: true, screen_locked: false }),
		AFTER_STATE: JSON.stringify({ profile, exists: true, locked: false, screen_locked: false }),
	};
	const opts = { profile, vaultCtlBin: ctl, env } as const;

	// Mismatched passwords refuse creation and return error
	const mismatch = await prepareLogin(
		{ origin, step: "login" },
		async () => ({ password: "secret-a", confirm: "secret-b" }),
		opts,
		async (spec) => (spec.title === "Create Agent Vault" ? "unattended" : "create"),
	);
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.details.status, "error");
	assert.throws(() => readFileSync(createLog), /ENOENT/);

	// Screen locked restricts creation modes to unattended (+ cancel)
	env.BEFORE_STATE = JSON.stringify({ profile, exists: false, locked: true, screen_locked: true });
	const lockedCancel = await prepareLogin(
		{ origin, step: "login" },
		async () => assert.fail("unexpected form"),
		opts,
		async (spec) => {
			if (spec.title === "Create Agent Vault") {
				assert.deepEqual(spec.options.map((o) => o.value), ["cancel", "unattended"]);
				return "cancel";
			}
			assert.ok(spec.options.some((o) => o.value === "create"));
			return "create";
		},
	);
	assert.equal(lockedCancel.details.status, "cancelled");

	// Confirmed password creates vault and immediately continues into missing-login setup (handoff)
	env.BEFORE_STATE = JSON.stringify({ profile, exists: false, locked: true, screen_locked: false });
	let stepCount = 0;
	const createdThenHandoff = await prepareLogin(
		{ origin, step: "login" },
		async (spec) => {
			assert.deepEqual(spec.fields.map((f) => f.name), ["password", "confirm"]);
			return { password: "master-password-123", confirm: "master-password-123" };
		},
		opts,
		async (spec) => {
			stepCount += 1;
			if (stepCount === 1) {
				assert.ok(spec.options.some((o) => o.value === "create"));
				return "create";
			}
			if (stepCount === 2) {
				assert.equal(spec.title, "Create Agent Vault");
				assert.deepEqual(spec.options.map((o) => o.value), ["cancel", "manual", "unattended", "desktop"]);
				return "unattended";
			}
			// Third prompt is the post-create missing-login menu (has import + manual, no create)
			assert.ok(!spec.options.some((o) => o.value === "create"));
			assert.ok(spec.options.some((o) => o.value === "import"));
			assert.ok(spec.options.some((o) => o.value === "manual"));
			return "handoff";
		},
	);
	assert.equal(createdThenHandoff.details.status, "handoff_required");
	assert.deepEqual(JSON.parse(readFileSync(createLog, "utf8")), {
		mode: "unattended",
		password: "master-password-123",
	});
});

test("import_preview surfaces safe sync/auth errors, retries rejected everyday-vault password, and never leaks arbitrary stderr", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-import-err-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const attemptsFile = join(dir, "attempts");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status')
    echo '{"profile":"automation-personal","exists":true,"locked":false,"screen_locked":false}' ;;
  *' call import_preview')
    cat >/dev/null
    case "$MODE" in
      retry_pw)
        n=0
        [ -f "${attemptsFile}" ] && n=$(cat "${attemptsFile}")
        n=$((n + 1))
        echo "$n" > "${attemptsFile}"
        if [ "$n" -eq 1 ]; then
          echo "tyler-vault-ctl: Invalid everyday Vault (personal) master password." >&2
          exit 1
        fi
        echo '{"preview":"tok-ok","rows":[{"alias":"Fidelity","username":"u@example.test","origins":["https://digital.fidelity.com"],"fields":["username","password"],"duplicate":false,"unsupported":false}]}' ;;
      sync_fail)
        echo "tyler-vault-ctl: Everyday Vault (personal) sync failed: HTTP request failed: sync request failed: status 502?secret=nope" >&2
        exit 1 ;;
      expired)
        echo "tyler-vault-ctl: Everyday Vault (personal) session expired; sign in via Tyler first." >&2
        exit 1 ;;
      unknown_secret)
        echo "tyler-vault-ctl: unexpected panic with leaked-secret-value-999" >&2
        exit 1 ;;
    esac ;;
  *' call import_commit') cat >/dev/null; echo '{"imported":1}' ;;
  *' call import_cancel') cat >/dev/null; echo '{}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });

	const baseOpts = { profile: "automation-personal", vaultCtlBin: ctl } as const;

	// 1. Rejected everyday Vault password prompts again and succeeds on retry
	let formCalls = 0;
	const retried = await runLoginWorkflow("import", { query: "fidelity" }, {
		select: async () => "0",
		form: async (spec) => {
			formCalls += 1;
			if (formCalls === 2) {
				assert.match(spec.title, /attempt 2\/3/);
				assert.match(spec.description ?? "", /Invalid everyday Vault \(personal\) master password/);
			}
			return { password: formCalls === 1 ? "wrong-pw" : "right-pw" };
		},
	}, { ...baseOpts, env: { ...process.env, MODE: "retry_pw" } });
	assert.equal(retried.ok, true);
	assert.equal(formCalls, 2);

	// 2. Sync failure surfaces clear cause and strips URL query parameters
	const syncErr = await runLoginWorkflow("import", { query: "fidelity" }, {
		select: async () => assert.fail("unexpected select"),
		form: async () => ({ password: "pw" }),
	}, { ...baseOpts, env: { ...process.env, MODE: "sync_fail" } });
	assert.equal(syncErr.ok, false);
	assert.match(syncErr.text, /Everyday Vault \(personal\) sync failed: HTTP request failed/);
	assert.doesNotMatch(syncErr.text, /secret=nope/);

	// 3. Session expired gives actionable guidance
	const expiredErr = await runLoginWorkflow("import", { query: "fidelity" }, {
		select: async () => assert.fail("unexpected select"),
		form: async () => ({ password: "pw" }),
	}, { ...baseOpts, env: { ...process.env, MODE: "expired" } });
	assert.equal(expiredErr.ok, false);
	assert.match(expiredErr.text, /session expired; sign in via Tyler first/);

	// 4. Unrecognized stderr fails closed and never leaks raw text
	const unknownErr = await runLoginWorkflow("import", { query: "fidelity" }, {
		select: async () => assert.fail("unexpected select"),
		form: async () => ({ password: "pw" }),
	}, { ...baseOpts, env: { ...process.env, MODE: "unknown_secret" } });
	assert.equal(unknownErr.ok, false);
	assert.equal(unknownErr.text, "Vault operation import_preview failed.");
	assert.doesNotMatch(unknownErr.text, /leaked-secret-value-999/);
});

test("submitChallenge collects masked OTP, rejects secret defaults, and forwards to call submit_challenge", async (t) => {
	// Rejects LLM passing code in defaults
	assert.throws(() => assertNoSecretKeys({ tab_id: 12, origin: "https://identity.pennymac.com", code: "123456" }), /code/);

	const dir = mkdtempSync(join(tmpdir(), "tyler-challenge-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const stdinLog = join(dir, "stdin.json");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *" call submit_challenge"*)
    cat > "${stdinLog}"
    case "$MODE" in
      no_fields) echo '{"status":"no_visible_fields","filled":false,"submitted":false,"tab_id":12,"origin":"https://identity.pennymac.com","paused":false}'; exit 0 ;;
      origin_changed) echo 'tyler-vault-ctl: Target tab origin changed (https://other.example != https://identity.pennymac.com); code not submitted.' >&2; exit 1 ;;
      *) echo '{"status":"filled_and_submitted","filled":true,"submitted":true,"tab_id":12,"origin":"https://identity.pennymac.com","paused":false}'; exit 0 ;;
    esac ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });

	const opts = { profile: "automation-personal" as const, vaultCtlBin: ctl, autoSpawn: false };

	// Invalid defaults rejected before prompting
	const badOrigin = await submitChallenge({ tab_id: 12, origin: "http://insecure.example" }, async () => assert.fail("unexpected prompt"), opts);
	assert.equal(badOrigin.ok, false);
	assert.equal(badOrigin.details?.status, "invalid_request");

	const badTab = await submitChallenge({ tab_id: 0, origin: "https://identity.pennymac.com" }, async () => assert.fail("unexpected prompt"), opts);
	assert.equal(badTab.ok, false);
	assert.equal(badTab.details?.status, "invalid_request");

	// Cancel returns cancelled without calling ctl
	const cancelled = await submitChallenge({ tab_id: 12, origin: "https://identity.pennymac.com" }, async () => null, opts);
	assert.equal(cancelled.ok, false);
	assert.equal(cancelled.details?.status, "cancelled");

	// Happy path pipes code via stdin and zeroes secret buffer
	const secretBuf = Buffer.from(" 654321 ", "utf8");
	const okRes = await submitChallenge(
		{ tab_id: 12, origin: "https://identity.pennymac.com", prompt: "SMS to ••••••8144" },
		async (spec) => {
			assert.match(spec.reason, /identity\.pennymac\.com/);
			assert.match(spec.reason, /8144/);
			return secretBuf;
		},
		opts,
	);
	assert.equal(okRes.ok, true);
	assert.match(okRes.text, /filled and submitted on tab 12/);
	assert.doesNotMatch(okRes.text, /654321/);
	assert.deepEqual([...secretBuf], new Array(secretBuf.length).fill(0), "secret buffer must be zeroed");
	assert.deepEqual(JSON.parse(readFileSync(stdinLog, "utf8")), {
		tab_id: 12,
		origin: "https://identity.pennymac.com",
		code: "654321",
	});

	// no_visible_fields returns actionable non-ok outcome
	const noFields = await submitChallenge(
		{ tab_id: 12, origin: "https://identity.pennymac.com" },
		async () => Buffer.from("111222", "utf8"),
		{ ...opts, env: { ...process.env, MODE: "no_fields" } },
	);
	assert.equal(noFields.ok, false);
	assert.equal(noFields.details?.status, "no_visible_fields");

	// origin_changed error surfaces cleanly
	const originErr = await submitChallenge(
		{ tab_id: 12, origin: "https://identity.pennymac.com" },
		async () => Buffer.from("111222", "utf8"),
		{ ...opts, env: { ...process.env, MODE: "origin_changed" } },
	);
	assert.equal(originErr.ok, false);
	assert.match(originErr.text, /Target tab origin changed/);
});

test("prepareLogin auto-chains unlock when locked and prompt is provided", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-prepare-unlock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ctl = join(dir, "ctl");
	const unlockedFlag = join(dir, "unlocked");
	writeFileSync(ctl, `#!/bin/sh
case "$*" in
  *' status')
    if [ -f "${unlockedFlag}" ]; then
      echo "$AFTER_STATE"
    else
      echo "$BEFORE_STATE"
    fi ;;
  *' call unlock')
    input=$(cat)
    case "$input" in
      *good-pw*) touch "${unlockedFlag}"; echo '{}' ;;
      *) echo 'tyler-vault-ctl: Unlock failed or vault data is damaged' >&2; exit 1 ;;
    esac ;;
  *' list') echo "$ITEMS" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
	const profile = "automation-work";
	const origin = "https://login.example.test";
	const item = { id: "id-1", alias: "work-login", kind: "login", desktop_eligible: true, fields: ["username", "password"], origins: [origin] };
	const baseEnv = {
		...process.env,
		BEFORE_STATE: JSON.stringify({ profile, exists: true, locked: true, screen_locked: false, mode: "manual" }),
		AFTER_STATE: JSON.stringify({ profile, exists: true, locked: false, screen_locked: false, mode: "manual" }),
		ITEMS: JSON.stringify({ items: [item], desktop_preferences: {} }),
	};
	const opts = { profile, vaultCtlBin: ctl, env: baseEnv } as const;

	// 1. Locked + no prompt -> returns locked
	const noPrompt = await prepareLogin({ origin, step: "login" }, undefined, opts);
	assert.equal(noPrompt.ok, false);
	assert.equal(noPrompt.details.status, "locked");

	// 2. Locked + prompt cancelled -> returns cancelled
	const cancelled = await prepareLogin(
		{ origin, step: "login" },
		undefined,
		opts,
		undefined,
		false,
		async (spec) => {
			assert.match(spec.reason, /Unlock automation-work to prepare login for https:\/\/login\.example\.test/);
			return null;
		},
	);
	assert.equal(cancelled.ok, false);
	assert.equal(cancelled.details.status, "cancelled");

	// 3. Locked + prompt succeeds -> unlocks and proceeds to ready
	const unlockedAndReady = await prepareLogin(
		{ origin, step: "login" },
		undefined,
		opts,
		undefined,
		false,
		async () => Buffer.from("good-pw"),
	);
	assert.equal(unlockedAndReady.ok, true);
	assert.equal(unlockedAndReady.details.status, "ready");
	assert.doesNotMatch(JSON.stringify(unlockedAndReady), /good-pw|work-login/);

	// 4. Screen-locked unattended vault -> unlocks and proceeds to unattended
	rmSync(unlockedFlag, { force: true });
	const unattendedEnv = {
		...baseEnv,
		BEFORE_STATE: JSON.stringify({ profile, exists: true, locked: true, screen_locked: true, unattended_unlocked: false, mode: "unattended" }),
		AFTER_STATE: JSON.stringify({ profile, exists: true, locked: true, screen_locked: true, unattended_unlocked: true, mode: "unattended" }),
	};
	const unattended = await prepareLogin(
		{ origin, step: "login" },
		undefined,
		{ ...opts, env: unattendedEnv },
		undefined,
		false,
		async () => Buffer.from("good-pw"),
	);
	assert.equal(unattended.ok, true);
	assert.equal(unattended.details.status, "unattended");
});

test("isTernPane, isTtyRequiredError, and buildVaultCtlTtyArgs handle edge cases", () => {
	assert.equal(isTernPane({}), null);
	assert.equal(isTernPane({ TERN_PANE: "   " }), null);
	assert.equal(isTernPane({ TERN_PANE: "  pane-42  " }), "pane-42");

	assert.equal(isTtyRequiredError({ ok: true, data: { status: "tty_required" } }), true);
	assert.equal(isTtyRequiredError({ ok: false, error: "Error: cannot open display :0" }), true);
	assert.equal(isTtyRequiredError({ ok: false, error: "zenity dialog failed: unavailable" }), true);
	assert.equal(isTtyRequiredError({ ok: false, error: "screen is locked" }), true);
	assert.equal(isTtyRequiredError({ ok: true, data: { status: "ready" } }), false);
	assert.equal(isTtyRequiredError({ ok: false, error: "permission denied" }), false);

	const args = buildVaultCtlTtyArgs("prepare_login", { origin: "https://example.com" }, { profile: "automation-work" });
	assert.deepEqual(args, [
		"--profile",
		"automation-work",
		"--auto-spawn",
		"--tty",
		"prompt",
		"prepare_login",
		"--defaults-json",
		'{"origin":"https://example.com"}',
	]);
	assert.throws(
		() => buildVaultCtlTtyArgs("unlock", { password: "nope" }, { profile: "automation-work" }),
		/Secret field "password"/,
	);
});

test("runVaultCtlPrompt falls back to tern split + wait on tty_required/display errors and cleans up temp dir", async () => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-vault-tern-test-"));
	const ternLog = join(dir, "tern.log");
	const scriptPathFile = join(dir, "script-path.txt");
	const fakeCtl = join(dir, "fake-ctl");
	const fakeTern = join(dir, "fake-tern");
	try {
		writeFileSync(
			fakeCtl,
			`#!/bin/sh
case " $* " in
  *" --tty "*)
    echo '{"ok":true,"status":"ready","password":"must-redact"}'
    exit 0
    ;;
  *)
    if [ "\${FAKE_CTL_MODE:-tty}" = "display" ]; then
      echo 'zenity failed: cannot open display' >&2
      exit 1
    fi
    echo '{"ok":true,"status":"tty_required"}'
    exit 0
    ;;
esac
`,
			{ mode: 0o700 },
		);
		chmodSync(fakeCtl, 0o700);

		writeFileSync(
			fakeTern,
			`#!/bin/sh
echo "TERN:$*" >> ${JSON.stringify(ternLog)}
if [ "$1" = "split" ]; then
  shift 4
  if [ "$1" = "--json" ]; then shift; fi
  if [ "$1" = "--" ]; then shift; fi
  printf '%s' "$1" > ${JSON.stringify(scriptPathFile)}
  "$1"
  echo '{"block":"pane-new-9"}'
  exit 0
fi
if [ "$1" = "wait" ]; then
  exit 0
fi
exit 1
`,
			{ mode: 0o700 },
		);
		chmodSync(fakeTern, 0o700);

		// 1. status: "tty_required" triggers Tern split fallback
		const res1 = await runVaultCtlPrompt(
			"prepare_login",
			{ origin: "https://example.com" },
			{
				profile: "automation-personal",
				vaultCtlBin: fakeCtl,
				ternBin: fakeTern,
				env: { ...process.env, TERN_PANE: "pane-1", FAKE_CTL_MODE: "tty" },
			},
		);
		assert.equal(res1.ok, true);
		assert.equal(res1.data?.status, "ready");
		assert.equal(res1.data?.password, "[REDACTED]");
		const log1 = readFileSync(ternLog, "utf8");
		assert.match(log1, /TERN:split pane-1 right --json -- /);
		assert.match(log1, /TERN:wait pane-new-9 --until exit --timeout /);
		const recordedScript = readFileSync(scriptPathFile, "utf8");
		assert.equal(existsSync(recordedScript), false);

		// 2. display/zenity error also triggers Tern split fallback
		const res2 = await runVaultCtlPrompt(
			"prepare_login",
			{ origin: "https://example.com" },
			{
				profile: "automation-personal",
				vaultCtlBin: fakeCtl,
				ternBin: fakeTern,
				env: { ...process.env, TERN_PANE: "pane-1", FAKE_CTL_MODE: "display" },
			},
		);
		assert.equal(res2.ok, true);
		assert.equal(res2.data?.status, "ready");

		// 3. Outside Tern (TERN_PANE unset), does NOT invoke tern
		rmSync(ternLog, { force: true });
		const res3 = await runVaultCtlPrompt(
			"prepare_login",
			{ origin: "https://example.com" },
			{
				profile: "automation-personal",
				vaultCtlBin: fakeCtl,
				ternBin: fakeTern,
				env: { ...process.env, TERN_PANE: "", FAKE_CTL_MODE: "tty" },
			},
		);
		assert.equal(res3.ok, true);
		assert.equal(res3.data?.status, "tty_required");
		assert.equal(existsSync(ternLog), false);

		// 4. Secret keys rejected before spawning tern
		await assert.rejects(
			() =>
				runVaultCtlPromptViaTern(
					"unlock",
					{ password: "secret" },
					{
						profile: "automation-personal",
						vaultCtlBin: fakeCtl,
						ternBin: fakeTern,
						env: { ...process.env, TERN_PANE: "pane-1" },
					},
				),
			/Secret field "password"/,
		);
		assert.equal(existsSync(ternLog), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runVaultCtlCall decide_action and pending_approval pin reauth/screen-locked errors and redacts unknown stderr", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "tyler-decide-errors-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fakeCtl = join(dir, "fake-ctl");
	writeFileSync(
		fakeCtl,
		`#!/bin/sh
cat >/dev/null
case "$ERR_MODE" in
  reauth_required) echo 'tyler-vault-ctl: Physical screen is locked; reauth_password is required.' >&2; exit 1 ;;
  reauth_failed) echo 'tyler-vault-ctl: Agent Vault reauth_password verification failed.' >&2; exit 1 ;;
  unattended_locked) echo 'tyler-vault-ctl: Agent Vault is locked while the physical screen is locked (unattended mode is not unlocked); unlock an unattended vault first.' >&2; exit 1 ;;
  status_unavail) echo 'tyler-vault-ctl: Agent Vault status is unavailable; cannot verify screen lock state.' >&2; exit 1 ;;
  monitor_unavail) echo 'tyler-vault-ctl: Desktop screen lock monitor is unavailable; cannot verify screen lock state.' >&2; exit 1 ;;
  not_remote) echo "tyler-vault-ctl: This approval prompt cannot be approved remotely; use Tyler's interactive prompt." >&2; exit 1 ;;
  only_external) echo 'tyler-vault-ctl: Only external agent approval prompts can be decided via decide_action.' >&2; exit 1 ;;
  no_match) echo 'tyler-vault-ctl: No matching pending approval.' >&2; exit 1 ;;
  inactive) echo 'tyler-vault-ctl: Approval prompt is no longer active.' >&2; exit 1 ;;
  nonce_mismatch) echo 'tyler-vault-ctl: Approval nonce mismatch or prompt superseded.' >&2; exit 1 ;;
  timeout) echo 'tyler-vault-ctl: Timed out waiting for approved action result.' >&2; exit 1 ;;
  locked) echo 'tyler-vault-ctl: Agent Vault is locked' >&2; exit 1 ;;
  secret_leak) echo 'tyler-vault-ctl: unexpected token super-secret-xyz' >&2; exit 1 ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o700 },
	);

	const decideCases: Array<[string, string]> = [
		["reauth_required", "Physical screen is locked; reauth_password is required."],
		["reauth_failed", "Agent Vault reauth_password verification failed."],
		[
			"unattended_locked",
			"Agent Vault is locked while the physical screen is locked (unattended mode is not unlocked); unlock an unattended vault first.",
		],
		["status_unavail", "Agent Vault status is unavailable; cannot verify screen lock state."],
		["monitor_unavail", "Desktop screen lock monitor is unavailable; cannot verify screen lock state."],
		["not_remote", "This approval prompt cannot be approved remotely; use Tyler's interactive prompt."],
		["only_external", "Only external agent approval prompts can be decided via decide_action."],
		["no_match", "No matching pending approval."],
		["inactive", "Approval prompt is no longer active."],
		["nonce_mismatch", "Approval nonce mismatch or prompt superseded."],
		["timeout", "Timed out waiting for approved action result."],
		["locked", "Agent Vault is locked."],
		["secret_leak", "Vault operation decide_action failed."],
	];

	for (const [mode, expected] of decideCases) {
		const res = await runVaultCtlCall(
			"decide_action",
			{ request_id: 9, decision: "approve" },
			{ profile: "automation-personal", vaultCtlBin: fakeCtl, env: { ...process.env, ERR_MODE: mode } },
		);
		assert.equal(res.ok, false, `expected failure for ${mode}`);
		assert.equal(res.error, expected, `unexpected error for ${mode}`);
		assert.doesNotMatch(res.error ?? "", /super-secret-xyz/);
	}

	// Verify require_reauth_if_screen_locked errors are pinned globally (e.g., pending_approval).
	const globalReauthCases: Array<[string, string]> = [
		["reauth_required", "Physical screen is locked; reauth_password is required."],
		["reauth_failed", "Agent Vault reauth_password verification failed."],
		[
			"unattended_locked",
			"Agent Vault is locked while the physical screen is locked (unattended mode is not unlocked); unlock an unattended vault first.",
		],
		["status_unavail", "Agent Vault status is unavailable; cannot verify screen lock state."],
		["monitor_unavail", "Desktop screen lock monitor is unavailable; cannot verify screen lock state."],
		["secret_leak", "Vault operation pending_approval failed."],
	];
	for (const [mode, expected] of globalReauthCases) {
		const res = await runVaultCtlCall(
			"pending_approval",
			{},
			{ profile: "automation-personal", vaultCtlBin: fakeCtl, env: { ...process.env, ERR_MODE: mode } },
		);
		assert.equal(res.ok, false, `expected failure for pending_approval ${mode}`);
		assert.equal(res.error, expected, `unexpected error for pending_approval ${mode}`);
		assert.doesNotMatch(res.error ?? "", /super-secret-xyz/);
	}
});

test("READ_OPS and VAULT_ACTIONS include action_grants and clear_action_grants", () => {
	assert.equal(READ_OPS.includes("action_grants"), true);
	assert.equal(VAULT_ACTIONS.includes("action_grants"), true);
	assert.equal(VAULT_ACTIONS.includes("clear_action_grants"), true);
});

test("parseApprovalPayload supports v2 payloads, legacy v1 deny-first fallback, and pending_approval mode", () => {
	// v2 JSON string payload preserves display_lines, nonce, flags, and normalizes allowed_decisions deny-first
	const v2 = parseApprovalPayload(
		JSON.stringify({
			status: "approval_required",
			request_id: 42,
			approval_nonce: "nonce-v2-xyz",
			profile: "automation-work",
			tab_id: 7,
			kind: "click",
			origin: "https://github.com",
			effect: "removal",
			summary: "Delete branch",
			reason: "Irreversible delete",
			display_lines: ["Click Delete branch", "Origin: https://github.com", "Effect: removal"],
			allowed_decisions: ["approve", "approve_for_task", "deny", "approve"],
			is_financial: false,
			requires_reauth: true,
			expires_in_secs: 90,
		}),
	);
	assert.ok(v2);
	assert.equal(v2.request_id, 42);
	assert.equal(v2.approval_nonce, "nonce-v2-xyz");
	assert.equal(v2.profile, "automation-work");
	assert.equal(v2.tab_id, 7);
	assert.equal(v2.kind, "click");
	assert.deepEqual(v2.display_lines, [
		"Click Delete branch",
		"Origin: https://github.com",
		"Effect: removal",
	]);
	assert.deepEqual(v2.allowed_decisions, ["deny", "approve", "approve_for_task"]);
	assert.equal(v2.is_financial, false);
	assert.equal(v2.requires_reauth, true);
	assert.equal(v2.expires_in_secs, 90);

	// Financial deny+approve only
	const fin = parseApprovalPayload({
		status: "approval_required",
		request_id: 43,
		approval_nonce: "nonce-fin",
		display_lines: ["Wire $10,000", "Origin: https://bank.example"],
		allowed_decisions: ["deny", "approve"],
		is_financial: true,
		requires_reauth: true,
	});
	assert.ok(fin);
	assert.equal(fin.is_financial, true);
	assert.equal(fin.requires_reauth, true);
	assert.deepEqual(fin.allowed_decisions, ["deny", "approve"]);

	// Deny-only server restriction preserved
	const denyOnly = parseApprovalPayload({
		status: "approval_required",
		request_id: 44,
		display_lines: ["Blocked"],
		allowed_decisions: ["deny"],
	});
	assert.deepEqual(denyOnly?.allowed_decisions, ["deny"]);

	// Legacy v1 payload omits display_lines/allowed_decisions/flags (even with legacy can_approve_for_task: true)
	const v1 = parseApprovalPayload({
		status: "approval_required",
		request_id: 7,
		origin: "https://bank.example",
		effect: "removal",
		summary: "Click `Delete`\r\n\u202espoof",
		reason: "Confirm",
		can_approve_for_task: true,
	});
	assert.ok(v1);
	assert.equal(v1.request_id, 7);
	assert.equal(v1.approval_nonce, undefined);
	assert.deepEqual(v1.allowed_decisions, ["deny", "approve"]);
	assert.equal(v1.is_financial, false);
	assert.equal(v1.requires_reauth, false);
	assert.deepEqual(v1.display_lines, [
		"Click `Delete` spoof",
		"Origin: https://bank.example",
		"Effect: removal",
		"Reason: Confirm",
	]);
	for (const l of v1.display_lines) {
		assert.doesNotMatch(l, /\u202e|\r|\n/);
	}

	// Missing status rejected by default, accepted with requireStatus: false (pending_approval)
	const pendingObj = {
		request_id: 55,
		approval_nonce: "nonce-pending",
		display_lines: ["Submit form"],
		allowed_decisions: ["deny", "approve"],
	};
	assert.equal(parseApprovalPayload(pendingObj), null);
	const parsedPending = parseApprovalPayload(pendingObj, {
		requireStatus: false,
		fallbackProfile: "automation-personal",
	});
	assert.ok(parsedPending);
	assert.equal(parsedPending.profile, "automation-personal");
	assert.equal(parsedPending.approval_nonce, "nonce-pending");

	// Invalid inputs rejected
	assert.equal(parseApprovalPayload("not-json"), null);
	assert.equal(parseApprovalPayload({ status: "ok", request_id: 1 }), null);
	assert.equal(parseApprovalPayload({ status: "approval_required", request_id: 0 }), null);
	assert.equal(parseApprovalPayload({ status: "approval_required", request_id: -3 }), null);
	assert.equal(parseApprovalPayload({ status: "approval_required", request_id: 1.5 }), null);
});

test("parseApprovalActionDefaults accepts only positive integer request_id and rejects decision/scope", () => {
	assert.deepEqual(parseApprovalActionDefaults({ request_id: 12 }), { ok: true, requestId: 12 });
	assert.deepEqual(
		parseApprovalActionDefaults({
			request_id: "31",
			origin: "https://spoof.example",
			effect: "harmless",
			summary: "Forged summary",
			reason: "Forged reason",
		}),
		{ ok: true, requestId: 31 },
	);
	assert.equal(parseApprovalActionDefaults({ request_id: 12, decision: "approve" }).ok, false);
	assert.equal(parseApprovalActionDefaults({ request_id: 12, scope: "task" }).ok, false);
	assert.equal(parseApprovalActionDefaults({}).ok, false);
	assert.equal(parseApprovalActionDefaults({ request_id: 0 }).ok, false);
	assert.equal(parseApprovalActionDefaults({ request_id: -5 }).ok, false);
	assert.equal(parseApprovalActionDefaults({ request_id: "abc" }).ok, false);
});

test("parseApprovalPayload collapses tabs to spaces in legacy values and strips C0/C1 control and BiDi chars on display_lines", () => {
	// High #1: tabs in legacy fallback values collapse to spaces instead of concatenating words.
	const legacyTab = parseApprovalPayload({
		status: "approval_required",
		request_id: 101,
		summary: "Submit\tWire",
		origin: "https://bank.example",
		reason: "Confirm\t\r\nnow\u202e\x1b[31m",
	});
	assert.ok(legacyTab);
	assert.deepEqual(legacyTab.display_lines, [
		"Submit Wire",
		"Origin: https://bank.example",
		"Reason: Confirm now[31m",
	]);
	for (const line of legacyTab.display_lines) {
		assert.doesNotMatch(line, /[\p{Cc}\p{Cf}]/u);
	}

	// Low #7: explicit display_lines are sanitized defense-in-depth (control & BiDi chars stripped, tabs collapsed, empty lines dropped).
	const v2Sanitized = parseApprovalPayload({
		status: "approval_required",
		request_id: 102,
		display_lines: [
			"Submit\tWire\u202e\x07\x1b[31m",
			"Origin:\u2066 https://bank.example\r\n\u200fnext\x9b",
			"\u202e\x00\r\n",
		],
		allowed_decisions: ["deny", "approve"],
	});
	assert.ok(v2Sanitized);
	assert.deepEqual(v2Sanitized.display_lines, [
		"Submit Wire[31m",
		"Origin: https://bank.example next",
	]);
	for (const line of v2Sanitized.display_lines) {
		assert.doesNotMatch(line, /[\p{Cc}\p{Cf}]/u);
	}

	// Control-only display_lines fall back cleanly to sanitized legacy fields.
	const allControlFallback = parseApprovalPayload({
		status: "approval_required",
		request_id: 103,
		display_lines: ["\u202e\r\n", "\x00\x1b\u2066"],
		summary: "Approve\tTransfer",
		origin: "https://bank.example",
	});
	assert.ok(allControlFallback);
	assert.deepEqual(allControlFallback.display_lines, [
		"Approve Transfer",
		"Origin: https://bank.example",
	]);
});
