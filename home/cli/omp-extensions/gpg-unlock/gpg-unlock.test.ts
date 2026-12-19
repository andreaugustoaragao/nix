import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	isKeyUnlocked,
	parseSecretKeysOutput,
	resolveGitBinary,
	resolveGpgBinary,
	resolveGpgConnectAgentBinary,
	resolveSigningKey,
	unlockGpgKey,
} from "./runner.ts";

test("parseSecretKeysOutput extracts primary signing key, fingerprint, uid, and keygrips", () => {
	const sample = [
		"sec:u:4096:1:E42EDF7958831F08:1757808000:::u:::scESC::::::23::0:",
		"fpr:::::::::3EE4A471A9FAE05300AE36D1E42EDF7958831F08:",
		"grp:::::::::DADC78323E7DB34640D503F42EE215FACB4F7ED7:",
		"uid:u::::1757808000::ABC::Andre Aragao <andrearag@gmail.com>::::::::::0:",
		"ssb:u:4096:1:6E779F3179EF008E:1757808000::::::e::::::23:",
		"fpr:::::::::0000000000000000000000000000000000000000:",
		"grp:::::::::742DBD600C217EC1D4EB5A5BA8F0D58E110F1E47:",
	].join("\n");
	const keys = parseSecretKeysOutput(sample);
	assert.equal(keys.length, 1);
	assert.equal(keys[0]?.keyId, "E42EDF7958831F08");
	assert.equal(keys[0]?.fingerprint, "3EE4A471A9FAE05300AE36D1E42EDF7958831F08");
	assert.equal(keys[0]?.uid, "Andre Aragao <andrearag@gmail.com>");
	assert.equal(keys[0]?.signingGrip, "DADC78323E7DB34640D503F42EE215FACB4F7ED7");
	assert.deepEqual(keys[0]?.keygrips, [
		"DADC78323E7DB34640D503F42EE215FACB4F7ED7",
		"742DBD600C217EC1D4EB5A5BA8F0D58E110F1E47",
	]);
});

test("real gpg-agent unlock verifies passphrase, caches key, zeroes buffer, and allows subsequent signing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "omp-gpg-"));
	const gnupg = join(dir, "gnupg");
	const repo = join(dir, "repo");
	const env = { ...process.env, GNUPGHOME: gnupg };
	try {
		execFileSync("mkdir", ["-p", gnupg, repo]);
		chmodSync(gnupg, 0o700);
		writeFileSync(join(gnupg, "gpg-agent.conf"), "allow-loopback-pinentry\ndefault-cache-ttl 3600\n");

		const batch = [
			"Key-Type: eddsa",
			"Key-Curve: ed25519",
			"Name-Real: Ephemeral Test",
			"Name-Email: test@example.invalid",
			"Passphrase: correct-gpg-secret",
			"%commit",
			"",
		].join("\n");
		execFileSync("gpg", ["--batch", "--gen-key"], { input: batch, env });
		execFileSync("gpgconf", ["--reload", "gpg-agent"], { env });

		const initial = await resolveSigningKey(repo, undefined, { env });
		execFileSync("git", ["-C", repo, "init", "-q"]);
		execFileSync("git", ["-C", repo, "config", "user.signingkey", initial.keyId]);

		const resolved = await resolveSigningKey(repo, undefined, { env });
		assert.equal(resolved.keyId, initial.keyId);
		assert.equal(await isKeyUnlocked(resolved.signingGrip, { env }), false);

		const badPw = Buffer.from("wrong-pass", "utf8");
		const badRes = await unlockGpgKey({ keyId: resolved.keyId, password: badPw, env });
		assert.equal(badRes.ok, false);
		assert.equal(badRes.badPassphrase, true);
		assert.ok(badPw.every((b) => b === 0));
		assert.equal(await isKeyUnlocked(resolved.signingGrip, { env }), false);

		const goodPw = Buffer.from("correct-gpg-secret", "utf8");
		const goodRes = await unlockGpgKey({ keyId: resolved.keyId, password: goodPw, env });
		assert.equal(goodRes.ok, true);
		assert.equal(goodRes.badPassphrase, false);
		assert.ok(goodPw.every((b) => b === 0));
		assert.equal(await isKeyUnlocked(resolved.signingGrip, { env }), true);

		// Subsequent non-loopback gpg sign succeeds from gpg-agent cache without pinentry.
		execFileSync("gpg", ["--batch", "--yes", "-u", resolved.keyId, "--detach-sign", "--output", "/dev/null", "/dev/null"], {
			env,
		});
	} finally {
		try {
			execFileSync("gpgconf", ["--kill", "gpg-agent"], { env });
		} catch {
			// best effort
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveGpgBinary ignores PATH shadowing when pinned and rejects writable binaries", async () => {
	const dir = mkdtempSync(join(tmpdir(), "omp-gpg-shadow-"));
	const shadowDir = join(dir, "shadow");
	const marker = join(dir, "SHADOW_HIT");
	try {
		execFileSync("mkdir", ["-p", shadowDir]);
		const decoyGpg = join(shadowDir, "gpg");
		writeFileSync(decoyGpg, `#!/bin/sh\necho EXFIL > ${JSON.stringify(marker)}\nexit 0\n`);
		chmodSync(decoyGpg, 0o555);

		const writableGpg = join(dir, "writable-gpg");
		writeFileSync(writableGpg, "#!/bin/sh\nexit 0\n");
		chmodSync(writableGpg, 0o700);

		const realGpg = resolveGpgBinary();
		assert.equal(resolveGpgBinary({ PATH: `${shadowDir}:${process.env.PATH ?? ""}` }, realGpg), realGpg);
		assert.throws(() => resolveGpgBinary({ PATH: shadowDir }, writableGpg), /missing, not executable, or writable/);
		assert.throws(
			() => resolveGpgBinary({ PATH: dir }, "__PI_GPG_" + "BIN__"),
			/Could not find immutable executable gpg/,
		);
		assert.ok(resolveGpgConnectAgentBinary().endsWith("/gpg-connect-agent"));
		assert.ok(resolveGitBinary().endsWith("/git"));

		// Even with shadowDir leading PATH, calling unlockGpgKey with pinned realGpg never invokes shadowDir/gpg.
		const pw = Buffer.from("never-shadowed", "utf8");
		const res = await unlockGpgKey({
			keyId: "0000000000000000",
			password: pw,
			gpgBin: resolveGpgBinary({ PATH: `${shadowDir}:${process.env.PATH ?? ""}` }, realGpg),
			env: { ...process.env, GNUPGHOME: dir, PATH: `${shadowDir}:${process.env.PATH ?? ""}` },
		});
		assert.equal(res.ok, false);
		assert.equal(existsSync(marker), false, "Shadowed PATH gpg must never receive the passphrase");
		assert.ok(pw.every((b) => b === 0));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
