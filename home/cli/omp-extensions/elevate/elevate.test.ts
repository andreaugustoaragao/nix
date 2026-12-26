import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertTmpMountUnchanged, parseBuiltClosure, verifyActivatedSystem } from "./nix-apply.ts";
import {
	canUseSystemdUserRun,
	formatShellArgv,
	hasNoNewPrivs,
	parseCommandLine,
	readSecretPasswordFile,
	resolveAskpassBinary,
	runElevated,
} from "./runner.ts";
/** Create a fake sudo + askpass fixture to deterministically test the full protocol without root. */
function makeSudoFixture(dir: string, expectedPassword: string) {
	const logPath = join(dir, "sudo.log");
	const askpassPath = join(dir, "fake-askpass.mjs");
	const sudoPath = join(dir, "fake-sudo.mjs");

	writeFileSync(
		askpassPath,
		`#!${process.execPath}
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
const prompt = process.argv[2] ?? "";
if (!prompt.startsWith("pi-elevate:")) process.exit(1);
const id = prompt.slice("pi-elevate:".length);
const base = process.env.XDG_RUNTIME_DIR;
const sessDir = join(base, "pi-e-" + id);
const nonce = readFileSync(join(sessDir, "n"), "utf8");
const sock = createConnection(join(sessDir, "s"), () => sock.write(nonce + "\\n"));
const chunks = [];
sock.on("data", (d) => chunks.push(d));
sock.on("end", () => {
  const pw = Buffer.concat(chunks);
  if (pw.length === 0) process.exit(1);
  process.stdout.write(pw);
  process.stdout.write("\\n");
  process.exit(0);
});
sock.on("error", () => process.exit(1));
`,
		{ mode: 0o755 },
	);

	writeFileSync(
		sudoPath,
		`#!${process.execPath}
import { appendFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(logPath)};
if (args[0] === "-K") {
  appendFileSync(logPath, "INVALIDATE\\n");
  process.exit(0);
}
const promptIdx = args.indexOf("-p");
const prompt = promptIdx >= 0 ? args[promptIdx + 1] : "";
const sepIdx = args.indexOf("--");
const cmdArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];
const askpass = process.env.SUDO_ASKPASS;
if (!askpass) {
  process.stderr.write("sudo: no askpass program specified\\n");
  process.exit(1);
}
const pw1 = execFileSync(askpass, [prompt], { encoding: "utf8" }).replace(/\\n$/, "");
appendFileSync(logPath, "ASK1:" + (pw1 === ${JSON.stringify(expectedPassword)} ? "OK" : "BAD") + "\\n");
if (pw1 !== ${JSON.stringify(expectedPassword)}) {
  try { execFileSync(askpass, [prompt], { encoding: "utf8" }); } catch {}
  process.stderr.write("sudo: 1 incorrect password attempt\\n");
  process.exit(1);
}
appendFileSync(logPath, "EXEC:" + JSON.stringify(cmdArgs) + "\\n");
const res = spawnSync(cmdArgs[0], cmdArgs.slice(1), { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
		{ mode: 0o755 },
	);

	return { sudoPath, askpassPath, logPath };
}

test("formatShellArgv quotes metacharacters and control chars unambiguously", () => {
	assert.equal(formatShellArgv(["systemctl", "restart", "foo bar"]), "systemctl restart 'foo bar'");
	assert.equal(formatShellArgv(["echo", "a'b", ""]), "echo 'a'\\''b' ''");
	assert.equal(formatShellArgv(["cmd", "x\ny"]), "cmd $'x\\ny'");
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

test("runElevated delivers password once via AF_UNIX socket, zeroes buffer, cleans dir, and runs sudo -K", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ompe-test-"));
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
		assert.ok(pw.every((b) => b === 0));
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("pi-e-")).length, 0);
		const log = readFileSync(logPath, "utf8");
		assert.match(log, /EXEC:/);
		assert.match(log, /INVALIDATE/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("real compiled Go pi-elevate-askpass binary integrates end-to-end with AF_UNIX broker", async () => {
	let realAskpass = process.env.PI_ELEVATE_ASKPASS_BIN;
	if (!realAskpass) {
		try {
			realAskpass = resolveAskpassBinary();
		} catch {
			return;
		}
	}
	assert.equal(existsSync(realAskpass), true, `Expected real Go binary at ${realAskpass}`);

	const dir = mkdtempSync(join(tmpdir(), "ompe-go-"));
	try {
		const { sudoPath, logPath } = makeSudoFixture(dir, "go-wire-secret!42");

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
	const valid = `/nix/store/0123456789abcdef0123456789abcdef-nixos-system-workstation-26.05`;
	assert.equal(parseBuiltClosure(JSON.stringify([{ outputs: { out: valid } }]), "workstation"), valid);
	assert.throws(() => parseBuiltClosure(JSON.stringify([{ outputs: { out: valid } }]), "maui"));
	assert.throws(() => parseBuiltClosure(JSON.stringify([]), "workstation"));

	const dir = mkdtempSync(join(tmpdir(), "ompe-nix-"));
	try {
		const cur = join(dir, "current");
		const next = join(dir, "next");
		mkdirSync(join(cur, "etc/systemd/system"), { recursive: true });
		mkdirSync(join(next, "etc/systemd/system"), { recursive: true });
		assertTmpMountUnchanged(next, cur);
		writeFileSync(join(next, "etc/systemd/system/tmp.mount"), "[Mount]\n");
		assert.throws(() => assertTmpMountUnchanged(next, cur), /boot-only update/);
		const link = join(dir, "current-link");
		writeFileSync(join(dir, "dummy"), "");
		chmodSync(next, 0o755);
		assert.equal(existsSync(cur), true);
		const verified = verifyActivatedSystem(cur, cur);
		assert.equal(verified.matched, true);
		assert.equal(verified.activeSystem, cur);
		assert.equal(existsSync(link), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("hasNoNewPrivs detects PR_SET_NO_NEW_PRIVS in /proc/self/status", () => {
	const dir = mkdtempSync(join(tmpdir(), "ompe-nnp-"));
	try {
		const enabledPath = join(dir, "status-1");
		const disabledPath = join(dir, "status-0");
		writeFileSync(enabledPath, "Name:\tomp\nUid:\t1000\nNoNewPrivs:\t1\nSeccomp:\t0\n");
		writeFileSync(disabledPath, "Name:\tomp\nUid:\t1000\nNoNewPrivs:\t0\nSeccomp:\t0\n");
		assert.equal(hasNoNewPrivs(enabledPath), true);
		assert.equal(hasNoNewPrivs(disabledPath), false);
		assert.equal(hasNoNewPrivs(join(dir, "missing")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveAskpassBinary enforces immutability and ignores env/PATH when pinned", () => {
	const dir = mkdtempSync(join(tmpdir(), "ompe-askpass-"));
	try {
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
	const dir = mkdtempSync(join(tmpdir(), "ompe-pwfile-"));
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

test("canUseSystemdUserRun and runElevated wrap sudo via systemd-run --user when enabled", async () => {
	const dir = mkdtempSync(join(tmpdir(), "ompe-sdrun-"));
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
			argv: [process.execPath, "-e", 'console.log("OMP_SDRUN_OK")'],
			cwd: dir,
			password: pw,
			askpassBin: askpassPath,
			sudoBin: sudoPath,
			useSystemdRun: true,
			systemdRunBin: sdRunPath,
			runtimeBaseDir: dir,
		});
		assert.equal(res.exitCode, 0);
		assert.match(res.output, /OMP_SDRUN_OK/);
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
