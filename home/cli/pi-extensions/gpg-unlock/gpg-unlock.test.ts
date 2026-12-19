import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

const modules = process.env.PI_EXTENSION_NODE_MODULES;
if (!modules) {
	throw new Error("PI_EXTENSION_NODE_MODULES must point to the pinned Pi node_modules");
}

registerHooks({
	resolve(specifier, context, next) {
		try {
			return next(specifier, context);
		} catch (error) {
			if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":")) {
				throw error;
			}
			if (specifier.includes("/dist/")) {
				return next(pathToFileURL(join(modules, specifier)).href, context);
			}
			return next(specifier, {
				...context,
				parentURL: pathToFileURL(join(modules, "..", "package.json")).href,
			});
		}
	},
});

const { visibleWidth } = await import("@earendil-works/pi-tui");
const {
	isKeyUnlocked,
	parseSecretKeysOutput,
	resolveGitBinary,
	resolveGpgBinary,
	resolveGpgConnectAgentBinary,
	resolveSigningKey,
	unlockGpgKey,
} = await import("./runner.ts");
const { GpgUnlockOverlay } = await import("./overlay.ts");
const { runInteractiveGpgUnlock, default: registerGpgUnlock } = await import("./index.ts");

const HERE = dirname(fileURLToPath(import.meta.url));

function makeTheme(): Theme {
	return {
		appearance: "dark",
		fg: (_color: ThemeColor, text: string) => text,
		bg: (_color: string, text: string) => text,
		style: (text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
}

test("GpgUnlockOverlay masks passphrase, handles Kitty keys & bracketed paste, and zeroes buffer", () => {
	const box: { resolved?: Buffer | null } = {};
	const overlay = new GpgUnlockOverlay(
		{ requestRender() {} } as never,
		makeTheme(),
		{
			key: {
				keyId: "E42EDF7958831F08",
				fingerprint: "3EE4A471A9FAE05300AE36D1E42EDF7958831F08",
				uid: "Test <test@example.invalid>",
				signingGrip: "DADC78323E7DB34640D503F42EE215FACB4F7ED7",
				keygrips: ["DADC78323E7DB34640D503F42EE215FACB4F7ED7"],
			},
			reason: "Sign git commit",
			attempt: 1,
			maxAttempts: 3,
		},
		(pw) => {
			box.resolved = pw;
		},
	);
	overlay.focused = true;

	overlay.handleInput("\r");
	assert.equal(box.resolved, undefined);
	assert.match(overlay.render(74).join("\n"), /Enter your GPG passphrase/);

	overlay.handleInput("a");
	overlay.handleInput("\x1b[98u");
	overlay.handleInput("\x1b[99;1:3u");
	overlay.handleInput("\x7f");
	overlay.handleInput("\x1b[200~c!d\n\x1b[201~");

	const rendered = overlay.render(74);
	const joined = rendered.join("\n");
	assert.doesNotMatch(joined, /ac!d/);
	assert.match(joined, /••••/);
	for (const line of rendered) {
		assert.ok(visibleWidth(line) <= 74);
	}
	overlay.handleInput("\r");
	const submitted = box.resolved as Buffer | null | undefined;
	assert.ok(Buffer.isBuffer(submitted));
	assert.equal(submitted.toString("utf8"), "ac!d");
});

test("runInteractiveGpgUnlock unlocks real ephemeral gpg-agent after retry and short-circuits when cached", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-gpg-"));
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
			"Name-Real: Ephemeral Pi Test",
			"Name-Email: pi@example.invalid",
			"Passphrase: right-gpg-pass",
			"%commit",
			"",
		].join("\n");
		execFileSync("gpg", ["--batch", "--gen-key"], { input: batch, env });
		execFileSync("gpgconf", ["--reload", "gpg-agent"], { env });

		const initial = await resolveSigningKey(repo, undefined, { env });
		execFileSync("git", ["-C", repo, "init", "-q"]);
		execFileSync("git", ["-C", repo, "config", "user.signingkey", initial.keyId]);

		// Fails closed in non-TUI mode while key is locked
		const nonTui = await runInteractiveGpgUnlock(
			{ mode: "rpc", cwd: repo, ui: {} } as never,
			{ reason: "test", env },
		);
		assert.equal(nonTui.ok, false);
		assert.equal(nonTui.details.status, "unavailable");

		// First wrong passphrase -> deterministic retry -> second succeeds
		const inputs = ["wrong-pass", "right-gpg-pass"];
		let prompts = 0;
		const tuiCtx = {
			mode: "tui",
			cwd: repo,
			ui: {
				custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: Buffer | null) => void) => { handleInput(s: string): void; render(w: number): string[] }) => {
					prompts++;
					let out: Buffer | null = null;
					const comp = factory({ requestRender() {} }, makeTheme(), {}, (val) => {
						out = val;
					});
					comp.render(80);
					const next = inputs.shift();
					if (next === undefined) comp.handleInput("\x1b");
					else {
						comp.handleInput(next);
						comp.handleInput("\r");
					}
					return out;
				},
			},
		};

		const unlocked = await runInteractiveGpgUnlock(tuiCtx as never, { reason: "Commit", env });
		assert.equal(unlocked.ok, true);
		assert.equal(unlocked.details.status, "unlocked");
		assert.equal(prompts, 2);
		assert.equal(await isKeyUnlocked(initial.signingGrip, { env }), true);

		// Already unlocked -> returns immediately without prompting again
		const again = await runInteractiveGpgUnlock(tuiCtx as never, { reason: "Commit", env });
		assert.equal(again.ok, true);
		assert.equal(again.details.status, "already_unlocked");
		assert.equal(prompts, 2);

		// Verify runInteractiveGpgUnlock fails if gpg-agent did not cache the keygrip
		const fakeAgent = join(dir, "fake-agent-uncached");
		writeFileSync(fakeAgent, `#!/bin/sh\necho "S KEYINFO ${initial.signingGrip} D - - - P - - -"\necho OK\n`);
		chmodSync(fakeAgent, 0o755);
		const notCached = await runInteractiveGpgUnlock(
			{
				mode: "tui",
				cwd: repo,
				ui: {
					custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: Buffer | null) => void) => { handleInput(s: string): void; render(w: number): string[] }) => {
						let out: Buffer | null = null;
						const comp = factory({ requestRender() {} }, makeTheme(), {}, (val) => {
							out = val;
						});
						comp.handleInput("right-gpg-pass");
						comp.handleInput("\r");
						return out;
					},
				},
			} as never,
			{ reason: "Verify cache check", keyId: initial.keyId, env, gpgConnectAgentBin: fakeAgent },
		);
		assert.equal(notCached.ok, false);
		assert.equal(notCached.details.status, "failed");
		assert.match(notCached.text, /did not cache keygrip/);
		// parseSecretKeysOutput + direct unlockGpgKey smoke
		assert.equal(parseSecretKeysOutput("").length, 0);
		assert.equal(typeof unlockGpgKey, "function");
	} finally {
		try {
			execFileSync("gpgconf", ["--kill", "gpg-agent"], { env });
		} catch {
			// best effort
		}
		rmSync(dir, { recursive: true, force: true });
	}
});

test("guardrail: gpg-unlock registers tool/command and uses zero hardcoded colors", () => {
	const tools: string[] = [];
	const commands: string[] = [];
	registerGpgUnlock({
		registerTool: (def: { name: string }) => tools.push(def.name),
		registerCommand: (name: string) => commands.push(name),
	} as never);
	assert.deepEqual(tools, ["gpg_unlock"]);
	assert.deepEqual(commands, ["gpg-unlock"]);

	const literalPatterns = [/\{\s*r\s*:/, /["']#[\da-fA-F]{3,8}["']/, /\b(?:rgb|rgba|oklch|okhsl)\s*\(/i];
	for (const file of ["overlay.ts", "index.ts", "runner.ts"]) {
		const source = readFileSync(join(HERE, file), "utf8");
		for (const pat of literalPatterns) {
			assert.doesNotMatch(source, pat, `${file} must derive all colors from Theme tokens`);
		}
	}
});

test("resolveGpgBinary ignores PATH shadowing when pinned and rejects writable binaries", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-gpg-shadow-"));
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
