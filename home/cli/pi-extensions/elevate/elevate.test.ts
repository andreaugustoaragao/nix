import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import "../lib/test-setup.ts";

const { visibleWidth } = await import("@earendil-works/pi-tui");
const {
	authorizeVaultSudo,
	callVaultAdminSocket,
	canUseSystemdUserRun,
	decideVaultSudo,
	formatShellArgv,
	hasNoNewPrivs,
	parseCommandLine,
	readSecretPasswordFile,
	resolveAskpassBinary,
	resolveVaultAdminSocketPaths,
	runElevated,
	runElevatedWithVault,
} = await import("./runner.ts");
const { assertTmpMountUnchanged, parseBuiltClosure, verifyActivatedSystem } = await import("./nix-apply.ts");
const { ElevateOverlay } = await import("./overlay.ts");
const { runInteractiveElevation, default: registerElevate } = await import("./index.ts");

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

/** Create a fake sudo + askpass fixture to deterministically test the full protocol without root. */
function makeSudoFixture(dir: string, expectedPassword: string) {
	const logPath = join(dir, "sudo.log");
	const askpassPath = join(dir, "fake-askpass");
	const sudoPath = join(dir, "fake-sudo");

	// Node-based askpass mirroring pkgs/pi-elevate/main.go protocol (nonce + AF_UNIX one-shot).
	writeFileSync(
		askpassPath,
		`#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const prompt = (process.argv[2] || "").trim();
if (!prompt.startsWith("pi-elevate:")) process.exit(1);
const id = prompt.slice("pi-elevate:".length);
const sessionDir = path.join(process.env.XDG_RUNTIME_DIR, "pi-e-" + id);
const nonce = fs.readFileSync(path.join(sessionDir, "n"), "utf8").trim();
const c = net.createConnection(path.join(sessionDir, "s"), () => {
  c.write(nonce + "\\n");
});
const chunks = [];
c.on("data", (d) => chunks.push(d));
c.on("end", () => {
  const pw = Buffer.concat(chunks);
  if (pw.length === 0) process.exit(1);
  process.stdout.write(pw);
  process.stdout.write("\\n");
});
c.on("error", () => process.exit(1));
`,
		{ mode: 0o555 },
	);
	chmodSync(askpassPath, 0o555);

	// Fake sudo supporting `-K`, `-k -A -p <prompt> -- <argv...>`, and PAM retry semantics (3 tries).
	writeFileSync(
		sudoPath,
		`#!${process.execPath}
const fs = require("node:fs");
const cp = require("node:child_process");
const args = process.argv.slice(2);
const log = ${JSON.stringify(logPath)};
if (args.length === 1 && args[0] === "-K") {
  fs.appendFileSync(log, "INVALIDATE\\n");
  process.exit(0);
}
let prompt = "";
let sepIdx = args.indexOf("--");
for (let i = 0; i < sepIdx; i++) {
  if (args[i] === "-p") prompt = args[i + 1];
}
const cmd = args.slice(sepIdx + 1);
const askpass = process.env.SUDO_ASKPASS;
if (!askpass) {
  process.stderr.write("sudo: no askpass program specified\\n");
  process.exit(1);
}
const expected = ${JSON.stringify(expectedPassword)};
for (let tries = 0; tries < 3; tries++) {
  const res = cp.spawnSync(askpass, [prompt], {
    encoding: "utf8",
    env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, SUDO_ASKPASS: askpass },
  });
  if (res.status !== 0) {
    process.stderr.write("sudo: no password was provided\\n");
    process.exit(1);
  }
  const got = (res.stdout || "").replace(/\\n$/, "");
  if (got === expected) {
    fs.appendFileSync(log, "EXEC:" + JSON.stringify(cmd) + "\\n");
    const run = cp.spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
    process.exit(run.status ?? 1);
  }
  process.stderr.write("Sorry, try again.\\n");
}
process.exit(1);
`,
		{ mode: 0o700 },
	);
	chmodSync(sudoPath, 0o700);
	return { sudoPath, askpassPath, logPath };
}

test("formatShellArgv quotes metacharacters and control chars unambiguously", () => {
	assert.equal(formatShellArgv(["/run/current-system/sw/bin/systemctl", "restart", "nginx"]), "/run/current-system/sw/bin/systemctl restart nginx");
	assert.equal(formatShellArgv(["echo", "a b", "it's", ""]), "echo 'a b' 'it'\\''s' ''");
	assert.equal(formatShellArgv(["cmd", "line1\nline2"]), "cmd $'line1\\nline2'");
});

test("parseCommandLine splits quoted commands and rejects unterminated quotes", () => {
	assert.deepEqual(parseCommandLine(`systemctl status "my service" 'a b' foo\\ bar`), [
		"systemctl",
		"status",
		"my service",
		"a b",
		"foo bar",
	]);
	assert.throws(() => parseCommandLine(`echo "unterminated`));
});

test("ElevateOverlay masks passwords, handles Kitty keys & bracketed paste, and displays full command", () => {
	let renders = 0;
	const box: { resolved?: Buffer | null } = {};
	const longArg = "very-long-argument-that-must-wrap-and-never-be-silently-truncated-1234567890";
	const overlay = new ElevateOverlay(
		{ requestRender: () => { renders++; } } as never,
		makeTheme(),
		{
			argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch", "--store-path", `/nix/store/${longArg}`],
			cwd: "/home/aragao/projects/personal/nix",
			reason: "Apply verified NixOS closure",
			attempt: 1,
			maxAttempts: 3,
		},
		(pw) => { box.resolved = pw; },
	);
	overlay.focused = true;

	// Empty Enter does not submit; shows inline error
	overlay.handleInput("\r");
	assert.equal(box.resolved, undefined);
	assert.match(overlay.render(70).join("\n"), /Enter your password/);

	// Mix plain keys, Kitty protocol printable key ('b' = 98), key release (ignored), backspace, and bracketed paste
	overlay.handleInput("a");
	overlay.handleInput("\x1b[98u"); // Kitty 'b'
	overlay.handleInput("\x1b[99;1:3u"); // Kitty key release — ignored
	overlay.handleInput("\x7f"); // backspace removes 'b'
	overlay.handleInput("\x1b[200~c!d\n\x1b[201~"); // paste 'c!d' (newline stripped)

	const rendered = overlay.render(70);
	const joined = rendered.join("\n");
	// Plaintext password MUST NEVER appear in rendered TUI lines
	assert.doesNotMatch(joined, /ac!d/);
	assert.match(joined, /••••/);
	// Full command MUST appear across wrapped lines (never truncated)
	assert.ok(joined.replace(/[│\s]+/g, "").includes(longArg));
	// Every rendered line fits requested width
	for (const line of rendered) {
		assert.ok(visibleWidth(line) <= 70, `Line overflowed 70 cols: ${visibleWidth(line)}`);
	}
	assert.ok(renders > 0);

	// Enter submits exact UTF-8 Buffer
	overlay.handleInput("\r");
	const submitted = box.resolved as Buffer | null | undefined;
	assert.ok(Buffer.isBuffer(submitted));
	assert.equal(submitted.toString("utf8"), "ac!d");

	// Esc cancels with null
	let cancelled: Buffer | null | undefined = Buffer.from("x");
	const overlay2 = new ElevateOverlay(
		{ requestRender() {} } as never,
		makeTheme(),
		{ argv: ["true"], cwd: "/tmp", reason: "test", attempt: 1, maxAttempts: 3 },
		(pw) => { cancelled = pw; },
	);
	overlay2.handleInput("secret");
	overlay2.handleInput("\x1b");
	assert.equal(cancelled, null);
});

test("runElevated delivers password once via AF_UNIX socket, zeroes buffer, cleans dir, and runs sudo -K", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pie-test-"));
	try {
		const { sudoPath, askpassPath, logPath } = makeSudoFixture(dir, "correct-horse");
		const pw = Buffer.from("correct-horse", "utf8");
		const res = await runElevated({
			argv: [process.execPath, "-e", 'console.log("ROOT_OK")'],
			cwd: dir,
			password: pw,
			askpassBin: askpassPath,
			sudoBin: sudoPath,
			runtimeBaseDir: dir,
		});

		assert.equal(res.authRejected, false);
		assert.equal(res.exitCode, 0);
		assert.match(res.output, /ROOT_OK/);
		// Password Buffer was zeroed in memory
		assert.ok(pw.every((b) => b === 0));
		// Ephemeral pi-e-* session directory was removed
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("pi-e-")).length, 0);
		// sudo -K ran after execution
		const log = readFileSync(logPath, "utf8");
		assert.match(log, /EXEC:/);
		assert.match(log, /INVALIDATE/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runInteractiveElevation retries deterministically on PAM failure, fails closed outside TUI, and respects user denial", { skip: process.platform !== "linux" }, async () => {
	const dir = mkdtempSync(join(tmpdir(), "pie-int-"));
	const prevAskpass = process.env.PI_ELEVATE_ASKPASS;
	try {
		const { sudoPath, askpassPath } = makeSudoFixture(dir, "right-pass");
		process.env.PI_ELEVATE_ASKPASS = askpassPath;
		const status0 = join(dir, "status-0");
		const status1 = join(dir, "status-1");
		writeFileSync(status0, "Name:\tpi\nNoNewPrivs:\t0\n");
		writeFileSync(status1, "Name:\tpi\nNoNewPrivs:\t1\n");

		// 1. Fails closed in non-TUI mode
		const nonTui = await runInteractiveElevation(
			{ mode: "rpc", cwd: dir, ui: {} } as never,
			{ argv: ["true"], reason: "test", sudoBin: sudoPath, runtimeBaseDir: dir, procStatusPath: status0 },
		);
		assert.equal(nonTui.ok, false);
		assert.equal(nonTui.details.status, "unavailable");

		// 1b. Fails closed before prompting when NoNewPrivs: 1
		let nnpPrompted = false;
		const nnpBlocked = await runInteractiveElevation(
			{
				mode: "tui",
				cwd: dir,
				ui: {
					custom: async () => {
						nnpPrompted = true;
						return null;
					},
				},
			} as never,
			{
				argv: ["true"],
				reason: "test",
				sudoBin: sudoPath,
				systemdRunBin: join(dir, "missing-systemd-run"),
				runtimeBaseDir: dir,
				procStatusPath: status1,
			},
		);
		assert.equal(nnpPrompted, false);
		assert.equal(nnpBlocked.ok, false);
		assert.equal(nnpBlocked.details.status, "unavailable");
		assert.match(nnpBlocked.text, /NoNewPrivs/);

		// 2. First password wrong -> deterministic retry with error message -> second password succeeds
		const seenErrors: (string | undefined)[] = [];
		const inputs = ["wrong-pass", "right-pass"];
		const tuiCtx = {
			mode: "tui",
			cwd: dir,
			ui: {
				custom: async (factory: (tui: unknown, theme: Theme, kb: unknown, done: (v: Buffer | null) => void) => { handleInput(s: string): void; render(w: number): string[] }) => {
					let out: Buffer | null = null;
					const comp = factory({ requestRender() {} }, makeTheme(), {}, (val) => { out = val; });
					const screen = comp.render(80).join("\n");
					seenErrors.push(screen.includes("Authentication failed") ? "retry" : undefined);
					const next = inputs.shift();
					if (next === undefined) {
						comp.handleInput("\x1b");
					} else {
						comp.handleInput(next);
						comp.handleInput("\r");
					}
					return out;
				},
			},
		};

		const retried = await runInteractiveElevation(tuiCtx as never, {
			argv: [process.execPath, "-e", 'console.log("ELEVATED_AFTER_RETRY")'],
			reason: "Retry test",
			sudoBin: sudoPath,
			runtimeBaseDir: dir,
			procStatusPath: status0,
		});
		assert.equal(retried.ok, true);
		assert.equal(retried.details.status, "ok");
		assert.match(retried.text, /ELEVATED_AFTER_RETRY/);
		assert.deepEqual(seenErrors, [undefined, "retry"]);

		// 3. User pressing Esc denies cleanly without spawning sudo
		const denied = await runInteractiveElevation(tuiCtx as never, {
			argv: ["true"],
			reason: "Deny test",
			sudoBin: sudoPath,
			runtimeBaseDir: dir,
			procStatusPath: status0,
		});
		assert.equal(denied.ok, false);
		assert.equal(denied.details.status, "denied");
		assert.equal(existsSync(join(dir, "pi-e-")), false);
	} finally {
		if (prevAskpass === undefined) delete process.env.PI_ELEVATE_ASKPASS;
		else process.env.PI_ELEVATE_ASKPASS = prevAskpass;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("real compiled Go pi-elevate-askpass binary integrates end-to-end with Node AF_UNIX broker", async () => {
	let realAskpass = process.env.PI_ELEVATE_ASKPASS_BIN;
	if (!realAskpass) {
		try {
			realAskpass = resolveAskpassBinary();
		} catch {
			return; // Not yet installed on PATH outside Nix check
		}
	}
	assert.equal(existsSync(realAskpass), true, `Expected real Go binary at ${realAskpass}`);

	const dir = mkdtempSync(join(tmpdir(), "pie-go-"));
	try {
		const { sudoPath, logPath } = makeSudoFixture(dir, "go-wire-secret!42");

		// 1. Valid secret handoff through real Go binary
		const okPw = Buffer.from("go-wire-secret!42", "utf8");
		const okRes = await runElevated({
			argv: [process.execPath, "-e", 'console.log("GO_WIRE_OK")'],
			cwd: dir,
			password: okPw,
			askpassBin: realAskpass,
			sudoBin: sudoPath,
			runtimeBaseDir: dir,
		});
		assert.equal(okRes.authRejected, false);
		assert.equal(okRes.exitCode, 0);
		assert.match(okRes.output, /GO_WIRE_OK/);
		assert.ok(okPw.every((b) => b === 0));
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("pi-e-")).length, 0);
		assert.match(readFileSync(logPath, "utf8"), /INVALIDATE/);

		// 2. Wrong password -> real Go binary exits non-zero on 2nd attempt -> deterministic authRejected
		const badPw = Buffer.from("wrong-go-secret", "utf8");
		const badRes = await runElevated({
			argv: [process.execPath, "-e", 'console.log("MUST_NOT_RUN")'],
			cwd: dir,
			password: badPw,
			askpassBin: realAskpass,
			sudoBin: sudoPath,
			runtimeBaseDir: dir,
		});
		assert.equal(badRes.authRejected, true);
		assert.notEqual(badRes.exitCode, 0);
		assert.doesNotMatch(badRes.output, /MUST_NOT_RUN/);
		assert.ok(badPw.every((b) => b === 0));
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("pi-e-")).length, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("nix-apply validates single host closure, tmp.mount parity, and /run/current-system verification", () => {
	const validPath = "/nix/store/0123456789abcdefghijklmnopqrstuv-nixos-system-workstation-26.11.20261208.abc";
	assert.equal(
		parseBuiltClosure(JSON.stringify([{ outputs: { out: validPath } }]), "workstation"),
		validPath,
	);
	assert.throws(() => parseBuiltClosure("not-json", "workstation"));
	assert.throws(() => parseBuiltClosure("[]", "workstation"));
	assert.throws(() =>
		parseBuiltClosure(JSON.stringify([{ outputs: { out: validPath } }, { outputs: { out: validPath } }]), "workstation"),
	);
	assert.throws(() => parseBuiltClosure(JSON.stringify([{ outputs: { out: validPath } }]), "other-host"));
	assert.throws(() => parseBuiltClosure(JSON.stringify([{ outputs: { out: "/tmp/evil" } }]), "workstation"));

	const dir = mkdtempSync(join(tmpdir(), "pie-nix-"));
	try {
		const cur = join(dir, "current");
		const target = join(dir, "target");
		const link = join(dir, "current-system");
		mkdirSync(join(cur, "etc/systemd/system"), { recursive: true });
		mkdirSync(join(target, "etc/systemd/system"), { recursive: true });
		symlinkSync(cur, link);

		// Matching tmp.mount state (both absent, then both present) passes
		assert.doesNotThrow(() => assertTmpMountUnchanged(target, cur));
		writeFileSync(join(cur, "etc/systemd/system/tmp.mount"), "[Mount]\n");
		assert.throws(() => assertTmpMountUnchanged(target, cur), /tmp storage/);
		writeFileSync(join(target, "etc/systemd/system/tmp.mount"), "[Mount]\n");
		assert.doesNotThrow(() => assertTmpMountUnchanged(target, cur));

		assert.equal(verifyActivatedSystem(cur, link).matched, true);
		assert.equal(verifyActivatedSystem(target, link).matched, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("guardrail: elevate extension registers tool/commands cleanly and uses zero hardcoded colors", () => {
	const tools: string[] = [];
	const commands: string[] = [];
	registerElevate({
		registerTool: (def: { name: string }) => tools.push(def.name),
		registerCommand: (name: string) => commands.push(name),
	} as never);
	assert.deepEqual(tools, ["elevate"]);
	assert.deepEqual(commands.sort(), ["elevate", "nix-apply", "sudo"]);

	const literalPatterns = [/\{\s*r\s*:/, /["']#[\da-fA-F]{3,8}["']/, /\b(?:rgb|rgba|oklch|okhsl)\s*\(/i];
	for (const file of ["overlay.ts", "index.ts", "nix-apply.ts"]) {
		const source = readFileSync(join(HERE, file), "utf8");
		for (const pat of literalPatterns) {
			assert.doesNotMatch(source, pat, `${file} must derive all colors from Theme tokens`);
		}
	}
});

test("hasNoNewPrivs and resolveAskpassBinary enforce sandbox and immutability invariants", () => {
	const dir = mkdtempSync(join(tmpdir(), "pie-sec-"));
	try {
		const status1 = join(dir, "s1");
		const status0 = join(dir, "s0");
		writeFileSync(status1, "NoNewPrivs:\t1\n");
		writeFileSync(status0, "NoNewPrivs:\t0\n");
		assert.equal(hasNoNewPrivs(status1), true);
		assert.equal(hasNoNewPrivs(status0), false);
		assert.equal(hasNoNewPrivs(join(dir, "missing")), false);

		const pinnedBin = join(dir, "pinned-askpass");
		const decoyBin = join(dir, "pi-elevate-askpass");
		const writableBin = join(dir, "writable-askpass");
		writeFileSync(pinnedBin, "#!/bin/sh\n");
		writeFileSync(decoyBin, "#!/bin/sh\n");
		writeFileSync(writableBin, "#!/bin/sh\n");
		chmodSync(pinnedBin, 0o555);
		chmodSync(decoyBin, 0o555);
		chmodSync(writableBin, 0o700);

		assert.equal(
			resolveAskpassBinary({ PI_ELEVATE_ASKPASS: decoyBin, PATH: dir }, pinnedBin),
			pinnedBin,
		);
		assert.throws(
			() => resolveAskpassBinary({ PI_ELEVATE_ASKPASS: decoyBin, PATH: dir }, writableBin),
			/missing, not executable, or writable/,
		);
		assert.throws(
			() => resolveAskpassBinary({ PI_ELEVATE_ASKPASS: writableBin, PATH: "" }, "__PI_ELEVATE_" + "ASKPASS__"),
			/Could not find immutable executable/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("readSecretPasswordFile validates mode, ownership, symlink, and trailing newline", () => {
	const dir = mkdtempSync(join(tmpdir(), "pie-pwfile-"));
	try {
		const goodLf = join(dir, "good-lf");
		const goodCrlf = join(dir, "good-crlf");
		const emptyFile = join(dir, "empty");
		const wideFile = join(dir, "wide");
		const linkFile = join(dir, "link");

		writeFileSync(goodLf, "secret-value\n", { mode: 0o600 });
		chmodSync(goodLf, 0o600);
		writeFileSync(goodCrlf, "secret-crlf\r\n", { mode: 0o600 });
		chmodSync(goodCrlf, 0o600);
		writeFileSync(emptyFile, "\n", { mode: 0o600 });
		chmodSync(emptyFile, 0o600);
		writeFileSync(wideFile, "secret\n", { mode: 0o644 });
		chmodSync(wideFile, 0o644);
		symlinkSync(goodLf, linkFile);

		assert.equal(readSecretPasswordFile(goodLf).toString("utf8"), "secret-value");
		assert.equal(readSecretPasswordFile(goodCrlf).toString("utf8"), "secret-crlf");
		assert.throws(() => readSecretPasswordFile("relative/path"), /absolute path/);
		assert.throws(() => readSecretPasswordFile(emptyFile), /empty/);
		assert.throws(() => readSecretPasswordFile(wideFile), /0600/);
		assert.throws(() => readSecretPasswordFile(linkFile), /non-symlink/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runElevated wraps sudo via systemd-run --user when useSystemdRun is enabled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pie-sdrun-"));
	try {
		const { sudoPath, askpassPath, logPath } = makeSudoFixture(dir, "sd-secret");
		const sdLogPath = join(dir, "sdrun.log");
		const sdRunPath = join(dir, "fake-systemd-run");
		writeFileSync(
			sdRunPath,
			`#!${process.execPath}
const { spawn } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(sdLogPath)}, JSON.stringify(args) + "\\n");
const sep = args.indexOf("--");
if (sep === -1) process.exit(2);
const env = { ...process.env };
let cwd = process.cwd();
for (const a of args.slice(0, sep)) {
	if (a.startsWith("--working-directory=")) cwd = a.slice("--working-directory=".length);
	if (a.startsWith("--setenv=")) {
		const eq = a.indexOf("=");
		const kv = a.slice(eq + 1);
		const kEq = kv.indexOf("=");
		env[kv.slice(0, kEq)] = kv.slice(kEq + 1);
	}
}
const cmd = args[sep + 1];
const rest = args.slice(sep + 2);
const child = spawn(cmd, rest, { cwd, env, stdio: "inherit" });
child.on("close", (code) => process.exit(code ?? 1));
`,
			{ mode: 0o755 },
		);

		assert.equal(canUseSystemdUserRun({ DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/fake" }, sdRunPath), true);
		assert.equal(canUseSystemdUserRun({ DBUS_SESSION_BUS_ADDRESS: "" }, join(dir, "missing")), false);

		const pw = Buffer.from("sd-secret", "utf8");
		const res = await runElevated({
			argv: [process.execPath, "-e", 'console.log("SDRUN_ROOT_OK")'],
			cwd: dir,
			password: pw,
			askpassBin: askpassPath,
			sudoBin: sudoPath,
			useSystemdRun: true,
			systemdRunBin: sdRunPath,
			runtimeBaseDir: dir,
		});
		assert.equal(res.exitCode, 0);
		assert.match(res.output, /SDRUN_ROOT_OK/);
		const sdLines = readFileSync(sdLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
		assert.ok(sdLines.length >= 2);
		assert.ok(sdLines[0]!.includes("--user"));
		assert.ok(sdLines[0]!.includes("--pipe"));
		assert.ok(sdLines[0]!.includes(sudoPath));
		assert.ok(sdLines[sdLines.length - 1]!.includes("-K"));
		assert.match(readFileSync(logPath, "utf8"), /INVALIDATE/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runInteractiveElevation supports rpc mode only with passwordFile and explains requirement otherwise", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pie-rpc-"));
	try {
		const status0 = join(dir, "s0");
		writeFileSync(status0, "NoNewPrivs:\t0\n");

		const rpcCtx = {
			mode: "rpc",
			hasUI: false,
			cwd: dir,
		} as unknown as Parameters<typeof runInteractiveElevation>[0];

		const missing = await runInteractiveElevation(rpcCtx, {
			argv: ["true"],
			reason: "test missing passwordFile",
			procStatusPath: status0,
		});
		assert.equal(missing.ok, false);
		assert.equal(missing.details.status, "unavailable");
		assert.match(missing.text, /passwordFile/);

		const { sudoPath, askpassPath } = makeSudoFixture(dir, "rpc-secret");
		const pwFile = join(dir, "pw");
		writeFileSync(pwFile, "rpc-secret\n", { mode: 0o600 });
		chmodSync(pwFile, 0o600);

		const prevAskpass = process.env.PI_ELEVATE_ASKPASS;
		process.env.PI_ELEVATE_ASKPASS = askpassPath;
		try {
			const ok = await runInteractiveElevation(rpcCtx, {
				argv: [process.execPath, "-e", 'console.log("RPC_OK")'],
				reason: "test rpc elevation",
				passwordFile: pwFile,
				sudoBin: sudoPath,
				runtimeBaseDir: dir,
				procStatusPath: status0,
			});
			assert.equal(ok.ok, true);
			assert.equal(ok.details.status, "ok");
			assert.match(ok.text, /RPC_OK/);
		} finally {
			if (prevAskpass === undefined) delete process.env.PI_ELEVATE_ASKPASS;
			else process.env.PI_ELEVATE_ASKPASS = prevAskpass;
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("vault sudo helpers enforce permissions, block sudo_claim in JS, and round-trip authorize/decide/run", async () => {
	const { createServer } = await import("node:net");
	const dir = mkdtempSync(join(tmpdir(), "pi-ev-"));
	try {
		const vaultDir = join(dir, "vault");
		mkdirSync(vaultDir, { mode: 0o700 });
		chmodSync(vaultDir, 0o700);
		const sockPath = join(vaultDir, "vault-admin.sock");

		const looseDir = join(dir, "loose");
		mkdirSync(looseDir, { mode: 0o755 });
		chmodSync(looseDir, 0o755);
		const looseSock = join(looseDir, "vault-admin.sock");

		const token = "a".repeat(64);
		const digest = "b".repeat(64);
		let claimed = false;

		const server = createServer((conn) => {
			let buf = "";
			conn.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				const nl = buf.indexOf("\n");
				if (nl === -1) return;
				const req = JSON.parse(buf.slice(0, nl)) as { op: string; params: Record<string, unknown> };
				if (req.op === "sudo_authorize") {
					if (req.params.request_id === "req-1") {
						conn.end(`${JSON.stringify({ ok: true, data: { status: "approved", token, digest, permission: "once" } })}\n`);
					} else {
						conn.end(`${JSON.stringify({ ok: true, data: { status: "pending", request_id: "req-1", task: "task-1" } })}\n`);
					}
				} else if (req.op === "sudo_decide") {
					conn.end(`${JSON.stringify({ ok: true, data: { status: "approved", id: "req-1" } })}\n`);
				} else if (req.op === "sudo_claim") {
					if (!claimed && req.params.token === token && req.params.digest === digest) {
						claimed = true;
						conn.end(`${JSON.stringify({ ok: true, data: { username: "alice", password: "vault-secret" } })}\n`);
					} else {
						conn.end(`${JSON.stringify({ ok: false, error: "burned" })}\n`);
					}
				} else {
					conn.end(`${JSON.stringify({ ok: false, error: "unknown" })}\n`);
				}
			});
		});
		await new Promise<void>((resolve) => server.listen(sockPath, resolve));
		chmodSync(sockPath, 0o600);
		const looseServer = createServer();
		await new Promise<void>((resolve) => looseServer.listen(looseSock, resolve));
		chmodSync(looseSock, 0o600);

		try {
			// Permissions filter keeps only 0700 dir + 0600 socket.
			assert.deepEqual(resolveVaultAdminSocketPaths({}, [sockPath, looseSock]), [sockPath]);

			// JS helper must never invoke sudo_claim directly.
			await assert.rejects(
				() => callVaultAdminSocket(sockPath, "sudo_claim", { token, digest }),
				/restricted/,
			);

			const pending = await authorizeVaultSudo({
				socketPath: sockPath,
				origin: "sudo://test-host",
				cwd: dir,
				argv: ["id"],
				agent: "pi",
			});
			assert.equal(pending.status, "pending");
			assert.equal(pending.requestId, "req-1");

			const decided = await decideVaultSudo({ socketPath: sockPath, id: "req-1", decision: "once" });
			assert.equal(decided.ok, true);

			const approved = await authorizeVaultSudo({
				socketPath: sockPath,
				origin: "sudo://test-host",
				cwd: dir,
				argv: ["id"],
				agent: "pi",
				requestId: "req-1",
			});
			assert.equal(approved.status, "approved");
			assert.equal(approved.token, token);

			// Fake askpass implementing pi-elevate-vault:<id> + fake sudo.
			const askpassPath = join(dir, "vault-askpass");
			writeFileSync(
				askpassPath,
				`#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const prompt = (process.argv[2] || "").trim();
if (!prompt.startsWith("pi-elevate-vault:")) process.exit(1);
const id = prompt.slice("pi-elevate-vault:".length);
const sessionDir = path.join(process.env.XDG_RUNTIME_DIR, "pi-e-" + id);
fs.writeFileSync(path.join(sessionDir, "c"), "", { flag: "wx", mode: 0o600 });
const meta = JSON.parse(fs.readFileSync(path.join(sessionDir, "n"), "utf8"));
const c = net.createConnection(meta.socket_path, () => {
  c.write(JSON.stringify({ op: "sudo_claim", params: { token: meta.token, digest: meta.digest } }) + "\\n");
});
let buf = "";
c.on("data", (d) => { buf += d.toString("utf8"); });
c.on("end", () => {
  const resp = JSON.parse(buf.trim());
  if (!resp.ok) process.exit(1);
  process.stdout.write(resp.data.password + "\\n");
});
c.on("error", () => process.exit(1));
`,
				{ mode: 0o555 },
			);
			chmodSync(askpassPath, 0o555);
			const { sudoPath } = makeSudoFixture(dir, "vault-secret");

			const runRes = await runElevatedWithVault({
				argv: [process.execPath, "-e", 'console.log("VAULT_OK")'],
				cwd: dir,
				socketPath: sockPath,
				token,
				digest,
				askpassBin: askpassPath,
				sudoBin: sudoPath,
				runtimeBaseDir: dir,
			});
			assert.equal(runRes.exitCode, 0);
			assert.equal(runRes.authRejected, false);
			assert.match(runRes.output, /VAULT_OK/);
			assert.equal(claimed, true);
		} finally {
			server.close();
			looseServer.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
