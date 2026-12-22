import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	assertNoSecretKeys,
	chooseVaultDecision,
	formatVaultSummary,
	isSecretKey,
	redactSecrets,
	resolveProfile,
	runVaultCtlCall,
	runVaultCtlPrompt,
	runVaultCtlRead,
	runVaultPair,
} from "./vault-core.ts";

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
