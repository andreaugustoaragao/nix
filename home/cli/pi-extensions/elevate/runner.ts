/**
 * Linux privilege elevation runner: one-shot AF_UNIX SUDO_ASKPASS broker
 * backed by `/run/wrappers/bin/sudo -k -A` and immediate `sudo -K` cleanup.
 *
 * Security invariants:
 * - Password never enters argv, env, disk files, LLM context, or session logs.
 * - Ephemeral directory (`0700`) and socket/nonce (`0600`) live in XDG_RUNTIME_DIR (tmpfs).
 * - Password Buffer is zeroed immediately after the single authenticated socket write.
 * - Second askpass call from sudo deterministically signals PAM rejection without stderr scraping.
 * - `sudo -K` runs unconditionally in `finally` so no cached root ticket remains for `bash`.
 */

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { homedir, hostname as osHostname, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export const DEFAULT_SUDO_BIN = "/run/wrappers/bin/sudo";
export const DEFAULT_SYSTEMD_RUN_BIN = "/run/current-system/sw/bin/systemd-run";
export const ASKPASS_BIN_NAME = "pi-elevate-askpass";
export const PINNED_ASKPASS_BIN = "__PI_ELEVATE_ASKPASS__";
const UNPINNED_ASKPASS_SENTINEL = "__PI_ELEVATE_" + "ASKPASS__";
export const MAX_OUTPUT_BYTES = 50 * 1024;
export const MAX_OUTPUT_LINES = 2000;

export interface ElevatedRunOptions {
	argv: readonly string[];
	cwd: string;
	password: Buffer;
	askpassBin: string;
	sudoBin?: string;
	useSystemdRun?: boolean;
	systemdRunBin?: string;
	runtimeBaseDir?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onOutput?: (chunk: string) => void;
}

export interface ElevatedRunResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	output: string;
	truncated: boolean;
	fullOutputPath?: string;
	authRejected: boolean;
	timedOut: boolean;
	aborted: boolean;
	wallTimeSec: number;
}

/** Unambiguous POSIX shell quoting for human inspection in the approval modal. */
export function formatShellArgv(argv: readonly string[]): string {
	return argv
		.map((arg) => {
			if (arg.length === 0) return "''";
			// Escape control characters explicitly so nothing is hidden visually.
			if (/[\x00-\x1f\x7f]/.test(arg)) {
				const escaped = [...arg]
					.map((ch) => {
						const code = ch.charCodeAt(0);
						if (ch === "\\") return "\\\\";
						if (ch === "'") return "\\'";
						if (ch === "\n") return "\\n";
						if (ch === "\r") return "\\r";
						if (ch === "\t") return "\\t";
						if (code < 0x20 || code === 0x7f) return `\\x${code.toString(16).padStart(2, "0")}`;
						return ch;
					})
					.join("");
				return `$'${escaped}'`;
			}
			if (/^[A-Za-z0-9_./:=+,-]+$/.test(arg)) return arg;
			return `'${arg.replace(/'/g, "'\\''")}'`;
		})
		.join(" ");
}

/** Quote-aware command line parser for `/elevate <command>`. */
export function parseCommandLine(input: string): string[] {
	const out: string[] = [];
	let cur = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	let hasToken = false;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (escaped) {
			cur += ch;
			escaped = false;
			hasToken = true;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			else cur += ch;
			continue;
		}
		if (inDouble) {
			if (ch === '"') inDouble = false;
			else if (ch === "\\") escaped = true;
			else cur += ch;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			hasToken = true;
		} else if (ch === "'") {
			inSingle = true;
			hasToken = true;
		} else if (ch === '"') {
			inDouble = true;
			hasToken = true;
		} else if (/\s/.test(ch)) {
			if (hasToken) {
				out.push(cur);
				cur = "";
				hasToken = false;
			}
		} else {
			cur += ch;
			hasToken = true;
		}
	}
	if (inSingle || inDouble || escaped) {
		throw new Error("Unterminated quote or escape in command.");
	}
	if (hasToken) out.push(cur);
	return out;
}

function isImmutableExecutable(candidate: string): boolean {
	if (!isAbsolute(candidate)) return false;
	try {
		const st = statSync(candidate);
		if (!st.isFile()) return false;
		if ((st.mode & 0o111) === 0) return false;
		// Reject any writable executable (user, group, or world).
		if ((st.mode & 0o222) !== 0) return false;
		return true;
	} catch {
		return false;
	}
}

/** Resolve and validate the immutable `pi-elevate-askpass` binary path. */
export function resolveAskpassBinary(
	env: NodeJS.ProcessEnv = process.env,
	pinned: string = PINNED_ASKPASS_BIN,
): string {
	if (pinned !== UNPINNED_ASKPASS_SENTINEL) {
		if (!isImmutableExecutable(pinned)) {
			throw new Error(
				`Pinned askpass binary ${pinned} is missing, not executable, or writable.`,
			);
		}
		return pinned;
	}

	const explicit = env.PI_ELEVATE_ASKPASS;
	const candidates = explicit
		? [explicit]
		: (env.PATH ?? "")
				.split(delimiter)
				.filter(Boolean)
				.map((dir) => join(dir, ASKPASS_BIN_NAME));

	for (const candidate of candidates) {
		if (isImmutableExecutable(candidate)) return candidate;
	}
	throw new Error(
		`Could not find immutable executable ${ASKPASS_BIN_NAME} on PATH. Rebuild/activate Nix configuration first.`,
	);
}

/**
 * Return true when the current Linux process has PR_SET_NO_NEW_PRIVS (`NoNewPrivs: 1`),
 * where setuid binaries like `sudo` cannot gain root privileges.
 */
export function hasNoNewPrivs(procStatusPath = "/proc/self/status"): boolean {
	try {
		const status = readFileSync(procStatusPath, "utf8");
		return /^NoNewPrivs:\s*1\b/m.test(status);
	} catch {
		return false;
	}
}

/**
 * Read a secret password file (e.g. from T3 Code `request_secret` with `delivery: "file"`).
 * Validates absolute path, non-symlink regular file, current UID ownership, strict 0600 mode,
 * and non-empty content after stripping a single trailing LF or CRLF.
 */
export function readSecretPasswordFile(passwordFile: string): Buffer {
	if (!isAbsolute(passwordFile)) {
		throw new Error(`passwordFile must be an absolute path: ${passwordFile}`);
	}
	const lst = lstatSync(passwordFile);
	if (lst.isSymbolicLink() || !lst.isFile()) {
		throw new Error(`passwordFile must be a regular non-symlink file: ${passwordFile}`);
	}
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	if (uid !== undefined && lst.uid !== uid) {
		throw new Error(`passwordFile must be owned by current uid ${uid}: ${passwordFile}`);
	}
	if ((lst.mode & 0o077) !== 0) {
		throw new Error(`passwordFile must not be group/world accessible (require 0600): ${passwordFile}`);
	}
	const raw = readFileSync(passwordFile);
	let end = raw.length;
	if (end > 0 && raw[end - 1] === 0x0a) {
		end--;
		if (end > 0 && raw[end - 1] === 0x0d) end--;
	}
	const trimmed = Buffer.from(raw.subarray(0, end));
	raw.fill(0);
	if (trimmed.length === 0) {
		throw new Error(`passwordFile is empty: ${passwordFile}`);
	}
	return trimmed;
}

/**
 * Resolve `systemd-run` executable if available.
 */
export function resolveSystemdRunBinary(
	env: NodeJS.ProcessEnv = process.env,
	explicit?: string,
): string | null {
	const candidates = explicit
		? [explicit]
		: [
				DEFAULT_SYSTEMD_RUN_BIN,
				...(env.PATH ?? "")
					.split(delimiter)
					.filter(Boolean)
					.map((dir) => join(dir, "systemd-run")),
			];
	for (const candidate of candidates) {
		if (!isAbsolute(candidate)) continue;
		try {
			const st = statSync(candidate);
			if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
		} catch {
			// continue
		}
	}
	return null;
}

/**
 * Return true when `systemd-run --user` can be used to escape a NoNewPrivs sandbox.
 */
export function canUseSystemdUserRun(
	env: NodeJS.ProcessEnv = process.env,
	systemdRunBin?: string,
): boolean {
	if (!resolveSystemdRunBinary(env, systemdRunBin)) return false;
	if (env.DBUS_SESSION_BUS_ADDRESS) return true;
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	if (uid !== undefined) {
		try {
			return statSync(`/run/user/${uid}/bus`).isSocket();
		} catch {
			return false;
		}
	}
	return false;
}

export function resolveRuntimeBaseDir(env: NodeJS.ProcessEnv = process.env): string {
	if (env.XDG_RUNTIME_DIR) return env.XDG_RUNTIME_DIR;
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	if (uid !== undefined) {
		const candidate = `/run/user/${uid}`;
		try {
			const st = lstatSync(candidate);
			if (st.isDirectory() && st.uid === uid) return candidate;
		} catch {
			// fall back to tmpdir
		}
	}
	return tmpdir();
}

function truncateTail(full: string): { output: string; truncated: boolean; fullOutputPath?: string } {
	const lines = full.split("\n");
	if (Buffer.byteLength(full, "utf8") <= MAX_OUTPUT_BYTES && lines.length <= MAX_OUTPUT_LINES) {
		return { output: full, truncated: false };
	}
	let tail = lines.slice(-MAX_OUTPUT_LINES).join("\n");
	if (Buffer.byteLength(tail, "utf8") > MAX_OUTPUT_BYTES) {
		const buf = Buffer.from(tail, "utf8");
		tail = buf.subarray(buf.length - MAX_OUTPUT_BYTES).toString("utf8");
	}
	const fullOutputPath = join(tmpdir(), `pi-elevate-${randomBytes(8).toString("hex")}.log`);
	try {
		writeFileSync(fullOutputPath, full, { mode: 0o600 });
		return { output: tail, truncated: true, fullOutputPath };
	} catch {
		return { output: tail, truncated: true };
	}
}

async function invalidateSudoTicket(
	sudoBin: string,
	options?: { useSystemdRun?: boolean; systemdRunBin?: string },
): Promise<void> {
	const resolvedSystemd = options?.useSystemdRun
		? resolveSystemdRunBinary(process.env, options.systemdRunBin)
		: null;
	const command = resolvedSystemd ?? sudoBin;
	const args = resolvedSystemd
		? ["--user", "--quiet", "--wait", "--collect", "--", sudoBin, "-K"]
		: ["-K"];
	await new Promise<void>((resolve) => {
		try {
			const child = spawn(command, args, { stdio: "ignore" });
			child.once("error", () => resolve());
			child.once("close", () => resolve());
		} catch {
			resolve();
		}
	});
}

export interface VaultSudoRunOptions {
	argv: readonly string[];
	cwd: string;
	socketPath: string;
	token: string;
	digest: string;
	askpassBin: string;
	sudoBin?: string;
	useSystemdRun?: boolean;
	systemdRunBin?: string;
	runtimeBaseDir?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onOutput?: (chunk: string) => void;
}

export interface VaultSudoAuthResult {
	status: "approved" | "pending" | "denied" | "cancelled" | "expired" | "locked" | "unavailable";
	reason?: string;
	requestId?: string;
	task?: string;
	origin?: string;
	alias?: string;
	resource?: string;
	cwd?: string;
	permission?: string;
	token?: string;
	digest?: string;
	expiresAt?: number;
	tokenExpiresAt?: number;
	choices?: string[];
}

export function resolveVaultAdminSocketPaths(
	env: NodeJS.ProcessEnv = process.env,
	explicit?: readonly string[],
): string[] {
	const candidates = explicit
		? [...explicit]
		: [
				...(env.TYLER_VAULT_ADMIN_SOCK ? [env.TYLER_VAULT_ADMIN_SOCK] : []),
				...["automation-personal", "automation-work"].map((profile) =>
					env.XDG_RUNTIME_DIR
						? join(env.XDG_RUNTIME_DIR, "tyler", profile, "vault-admin.sock")
						: join(homedir(), ".cache", "tyler", profile, "vault-admin.sock"),
				),
			];
	const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
	return candidates.filter((sockPath) => {
		if (!isAbsolute(sockPath)) return false;
		try {
			const dirSt = lstatSync(dirname(sockPath));
			if (!dirSt.isDirectory() || (dirSt.mode & 0o777) !== 0o700) return false;
			if (uid !== undefined && dirSt.uid !== uid) return false;
			const st = lstatSync(sockPath);
			if (!st.isSocket() || (st.mode & 0o777) !== 0o600) return false;
			if (uid !== undefined && st.uid !== uid) return false;
			return true;
		} catch {
			return false;
		}
	});
}

export function callVaultAdminSocket(
	socketPath: string,
	op: string,
	params: Record<string, unknown>,
	timeoutMs = 3000,
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
	if (op === "sudo_claim") {
		return Promise.reject(new Error("sudo_claim is restricted to pi-elevate-askpass"));
	}
	return new Promise((resolve) => {
		let settled = false;
		const finish = (value: { ok: boolean; data?: Record<string, unknown>; error?: string }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(value);
		};
		const socket = createConnection(socketPath);
		const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
		timer.unref();
		let buf = "";
		socket.on("connect", () => {
			socket.write(`${JSON.stringify({ op, params })}\n`);
		});
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			if (buf.length > 256 * 1024) {
				finish({ ok: false, error: "response too large" });
				return;
			}
			const nl = buf.indexOf("\n");
			if (nl === -1) return;
			try {
				const parsed = JSON.parse(buf.slice(0, nl)) as {
					ok?: boolean;
					data?: Record<string, unknown>;
					error?: string;
				};
				if (parsed.ok) finish({ ok: true, data: parsed.data ?? {} });
				else finish({ ok: false, error: parsed.error ?? "vault error" });
			} catch {
				finish({ ok: false, error: "invalid json" });
			}
		});
		socket.on("error", (err) => finish({ ok: false, error: err.message }));
		socket.on("end", () => finish({ ok: false, error: "unexpected eof" }));
	});
}

export async function authorizeVaultSudo(opts: {
	socketPath: string;
	origin?: string;
	cwd: string;
	argv: readonly string[];
	resource?: string;
	agent?: string;
	task?: string;
	reason?: string;
	requestId?: string;
	timeoutMs?: number;
}): Promise<VaultSudoAuthResult> {
	const origin = opts.origin ?? `sudo://${osHostname()}`;
	const resource = opts.resource ?? formatShellArgv(opts.argv);
	const params: Record<string, unknown> = {
		origin,
		cwd: opts.cwd,
		argv: [...opts.argv],
		resource,
		agent: opts.agent ?? process.env.PI_ELEVATE_AGENT ?? "pi",
		...(opts.task ? { task: opts.task } : {}),
		...(opts.reason ? { reason: opts.reason } : {}),
		...(opts.requestId ? { request_id: opts.requestId } : {}),
	};
	const res = await callVaultAdminSocket(opts.socketPath, "sudo_authorize", params, opts.timeoutMs);
	if (!res.ok || !res.data) {
		const err = res.error ?? "vault_unavailable";
		if (/\blocked\b/i.test(err) && !/unavailable|ENOENT|ECONNREFUSED/i.test(err)) {
			return { status: "locked", reason: err };
		}
		return { status: "unavailable", reason: err };
	}
	const d = res.data;
	return {
		status: (typeof d.status === "string" ? d.status : "unavailable") as VaultSudoAuthResult["status"],
		reason: typeof d.reason === "string" ? d.reason : undefined,
		requestId: typeof d.request_id === "string" ? d.request_id : undefined,
		task: typeof d.task === "string" ? d.task : undefined,
		origin: typeof d.origin === "string" ? d.origin : origin,
		alias: typeof d.alias === "string" ? d.alias : undefined,
		resource: typeof d.resource === "string" ? d.resource : resource,
		cwd: typeof d.cwd === "string" ? d.cwd : opts.cwd,
		permission: typeof d.permission === "string" ? d.permission : undefined,
		token: typeof d.token === "string" ? d.token : undefined,
		digest: typeof d.digest === "string" ? d.digest : undefined,
		expiresAt: typeof d.expires_at === "number" ? d.expires_at : undefined,
		tokenExpiresAt: typeof d.token_expires_at === "number" ? d.token_expires_at : undefined,
		choices: Array.isArray(d.choices) ? d.choices.filter((c): c is string => typeof c === "string") : undefined,
	};
}

export async function decideVaultSudo(opts: {
	socketPath: string;
	id: string;
	decision: "once" | "task" | "always" | "deny" | "deny_always" | "cancel";
	item?: string;
	resource?: string;
	ttlSecs?: number;
	timeoutMs?: number;
}): Promise<{ ok: boolean; status?: string; error?: string }> {
	const params: Record<string, unknown> = {
		id: opts.id,
		decision: opts.decision,
		...(opts.item ? { item: opts.item } : {}),
		...(opts.resource ? { resource: opts.resource } : {}),
		...(opts.ttlSecs !== undefined ? { ttl_secs: opts.ttlSecs } : {}),
	};
	const res = await callVaultAdminSocket(opts.socketPath, "sudo_decide", params, opts.timeoutMs);
	if (!res.ok) return { ok: false, error: res.error };
	return { ok: true, status: typeof res.data?.status === "string" ? res.data.status : undefined };
}

export async function unlockVaultAdminSocket(
	socketPath: string,
	password: Buffer,
	timeoutMs = 3000,
): Promise<{ ok: boolean; error?: string }> {
	try {
		const res = await callVaultAdminSocket(
			socketPath,
			"unlock",
			{ password: password.toString("utf8") },
			timeoutMs,
		);
		if (!res.ok) return { ok: false, error: res.error };
		return { ok: true };
	} finally {
		password.fill(0);
	}
}

/**
 * Run `sudo -k -A` using a Tyler Agent Vault single-use claim token.
 * Password bytes never enter Node.js memory — `pi-elevate-askpass` claims the
 * password directly from `vault-admin.sock` using `{ token, digest }`.
 */
export async function runElevatedWithVault(
	options: VaultSudoRunOptions,
): Promise<ElevatedRunResult> {
	const {
		argv,
		cwd,
		socketPath,
		token,
		digest,
		askpassBin,
		sudoBin = DEFAULT_SUDO_BIN,
		useSystemdRun = false,
		systemdRunBin,
		timeoutMs = 120_000,
		signal,
		onOutput,
	} = options;

	if (argv.length === 0 || !argv[0]) {
		throw new Error("argv must contain at least one executable");
	}
	if (!/^[0-9a-f]{64}$/.test(token) || !/^[0-9a-f]{64}$/.test(digest)) {
		throw new Error("Invalid vault sudo claim token or digest");
	}

	const startMs = Date.now();
	const baseDir = options.runtimeBaseDir ?? resolveRuntimeBaseDir();
	const sessionId = randomBytes(8).toString("hex");
	const sessionDir = join(baseDir, `pi-e-${sessionId}`);
	const metaPath = join(sessionDir, "n");
	const sentinelPath = join(sessionDir, "c");

	try {
		mkdirSync(sessionDir, { mode: 0o700 });
		chmodSync(sessionDir, 0o700);
		writeFileSync(
			metaPath,
			JSON.stringify({ socket_path: socketPath, token, digest }),
			{ mode: 0o600, flag: "wx" },
		);
		chmodSync(metaPath, 0o600);

		const chunks: string[] = [];
		let timedOut = false;
		let aborted = false;

		const sudoArgs = ["-k", "-A", "-p", `pi-elevate-vault:${sessionId}`, "--", ...argv];
		const resolvedSystemd = useSystemdRun
			? resolveSystemdRunBinary(process.env, systemdRunBin)
			: null;
		if (useSystemdRun && !resolvedSystemd) {
			throw new Error("systemd-run is required for NoNewPrivs fallback but was not found.");
		}
		const spawnCmd = resolvedSystemd ?? sudoBin;
		const spawnArgs = resolvedSystemd
			? [
					"--user",
					"--quiet",
					"--wait",
					"--pipe",
					"--collect",
					`--working-directory=${cwd}`,
					`--setenv=SUDO_ASKPASS=${askpassBin}`,
					`--setenv=XDG_RUNTIME_DIR=${baseDir}`,
					"--",
					sudoBin,
					...sudoArgs,
				]
			: sudoArgs;

		const { exitCode, termSignal } = await new Promise<{
			exitCode: number | null;
			termSignal: NodeJS.Signals | null;
		}>((resolve, reject) => {
			const child = spawn(spawnCmd, spawnArgs, {
				cwd,
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...process.env,
					SUDO_ASKPASS: askpassBin,
					XDG_RUNTIME_DIR: baseDir,
				},
			});

			const push = (buf: Buffer) => {
				const text = buf.toString("utf8");
				chunks.push(text);
				onOutput?.(text);
			};
			child.stdout.on("data", push);
			child.stderr.on("data", push);

			let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
			if (timeoutMs > 0) {
				timeoutHandle = setTimeout(() => {
					timedOut = true;
					child.kill("SIGTERM");
				}, timeoutMs);
				timeoutHandle.unref();
			}

			const onAbort = () => {
				aborted = true;
				child.kill("SIGTERM");
			};
			if (signal) {
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}

			child.once("error", (err) => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				signal?.removeEventListener("abort", onAbort);
				reject(err);
			});
			child.once("close", (code, sig) => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				signal?.removeEventListener("abort", onAbort);
				resolve({ exitCode: code, termSignal: sig });
			});
		});

		const rawOutput = chunks.join("");
		const claimed = existsSync(sentinelPath);
		const authRejected =
			claimed &&
			exitCode === 1 &&
			/(?:no password was provided|incorrect password attempt|Sorry, try again|Authentication failure|a password is required)/i.test(
				rawOutput,
			);

		const { output, truncated, fullOutputPath } = truncateTail(rawOutput);
		return {
			exitCode,
			signal: termSignal,
			output,
			truncated,
			fullOutputPath,
			authRejected,
			timedOut,
			aborted,
			wallTimeSec: Math.max(0, (Date.now() - startMs) / 1000),
		};
	} finally {
		try {
			rmSync(sessionDir, { recursive: true, force: true });
		} catch {
			// best effort cleanup
		}
		await invalidateSudoTicket(sudoBin, { useSystemdRun, systemdRunBin });
	}
}

export async function runElevated(options: ElevatedRunOptions): Promise<ElevatedRunResult> {
	const {
		argv,
		cwd,
		password,
		askpassBin,
		sudoBin = DEFAULT_SUDO_BIN,
		useSystemdRun = false,
		systemdRunBin,
		timeoutMs = 120_000,
		signal,
		onOutput,
	} = options;

	if (argv.length === 0 || !argv[0]) {
		password.fill(0);
		throw new Error("argv must contain at least one executable");
	}
	if (password.length === 0) {
		throw new Error("Password must not be empty");
	}

	const startMs = Date.now();
	const baseDir = options.runtimeBaseDir ?? resolveRuntimeBaseDir();
	const sessionId = randomBytes(8).toString("hex"); // 16 lower-hex chars (keeps AF_UNIX path <= 108B)
	const nonceHex = randomBytes(32).toString("hex"); // 64 lower-hex chars (256-bit secret)
	const nonceBuf = Buffer.from(nonceHex, "ascii");
	const sessionDir = join(baseDir, `pi-e-${sessionId}`);
	const noncePath = join(sessionDir, "n");
	const sockPath = join(sessionDir, "s");

	let server: Server | undefined;
	let consumed = false;
	let authRejected = false;

	try {
		mkdirSync(sessionDir, { mode: 0o700 });
		chmodSync(sessionDir, 0o700);
		writeFileSync(noncePath, nonceHex, { mode: 0o600, flag: "wx" });
		chmodSync(noncePath, 0o600);

		server = createServer((socket) => {
			let received = Buffer.alloc(0);
			const timer = setTimeout(() => socket.destroy(), 2500);
			timer.unref();

			socket.on("data", (chunk) => {
				const part = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
				received = Buffer.concat([received, part]);
				if (received.length > 256) {
					clearTimeout(timer);
					socket.destroy();
					return;
				}
				const nl = received.indexOf(0x0a);
				if (nl === -1) return;
				clearTimeout(timer);
				const candidate = received.subarray(0, nl);
				const valid =
					candidate.length === nonceBuf.length && timingSafeEqual(candidate, nonceBuf);
				if (!valid) {
					socket.end();
					return;
				}
				if (!consumed) {
					consumed = true;
					const copy = Buffer.from(password);
					password.fill(0);
					socket.end(copy, () => {
						copy.fill(0);
					});
				} else {
					// sudo invokes SUDO_ASKPASS a second time only after PAM rejects the first attempt.
					authRejected = true;
					socket.end();
				}
			});
			socket.on("error", () => {
				clearTimeout(timer);
			});
		});

		await new Promise<void>((resolve, reject) => {
			server!.once("error", reject);
			server!.listen(sockPath, () => {
				server!.off("error", reject);
				try {
					chmodSync(sockPath, 0o600);
					resolve();
				} catch (err) {
					reject(err);
				}
			});
		});

		const chunks: string[] = [];
		let timedOut = false;
		let aborted = false;

		const sudoArgs = ["-k", "-A", "-p", `pi-elevate:${sessionId}`, "--", ...argv];
		const resolvedSystemd = useSystemdRun
			? resolveSystemdRunBinary(process.env, systemdRunBin)
			: null;
		if (useSystemdRun && !resolvedSystemd) {
			throw new Error("systemd-run is required for NoNewPrivs fallback but was not found.");
		}
		const spawnCmd = resolvedSystemd ?? sudoBin;
		const spawnArgs = resolvedSystemd
			? [
					"--user",
					"--quiet",
					"--wait",
					"--pipe",
					"--collect",
					`--working-directory=${cwd}`,
					`--setenv=SUDO_ASKPASS=${askpassBin}`,
					`--setenv=XDG_RUNTIME_DIR=${baseDir}`,
					"--",
					sudoBin,
					...sudoArgs,
				]
			: sudoArgs;

		const { exitCode, termSignal } = await new Promise<{
			exitCode: number | null;
			termSignal: NodeJS.Signals | null;
		}>((resolve, reject) => {
			const child = spawn(
				spawnCmd,
				spawnArgs,
				{
					cwd,
					stdio: ["ignore", "pipe", "pipe"],
					env: {
						...process.env,
						SUDO_ASKPASS: askpassBin,
						XDG_RUNTIME_DIR: baseDir,
					},
				},
			);

			const push = (buf: Buffer) => {
				const text = buf.toString("utf8");
				chunks.push(text);
				onOutput?.(text);
			};
			child.stdout.on("data", push);
			child.stderr.on("data", push);

			let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
			if (timeoutMs > 0) {
				timeoutHandle = setTimeout(() => {
					timedOut = true;
					child.kill("SIGTERM");
				}, timeoutMs);
				timeoutHandle.unref();
			}

			const onAbort = () => {
				aborted = true;
				child.kill("SIGTERM");
			};
			if (signal) {
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
			}

			child.once("error", (err) => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				signal?.removeEventListener("abort", onAbort);
				reject(err);
			});
			child.once("close", (code, sig) => {
				if (timeoutHandle) clearTimeout(timeoutHandle);
				signal?.removeEventListener("abort", onAbort);
				resolve({ exitCode: code, termSignal: sig });
			});
		});

		const rawOutput = chunks.join("");
		// Fallback check when sudoers sets passwd_tries=1 (no second askpass call).
		if (
			!authRejected &&
			consumed &&
			exitCode === 1 &&
			/(?:incorrect password attempt|Sorry, try again|Authentication failure)/i.test(rawOutput)
		) {
			authRejected = true;
		}

		const { output, truncated, fullOutputPath } = truncateTail(rawOutput);
		return {
			exitCode,
			signal: termSignal,
			output,
			truncated,
			fullOutputPath,
			authRejected,
			timedOut,
			aborted,
			wallTimeSec: Math.max(0, (Date.now() - startMs) / 1000),
		};
	} finally {
		password.fill(0);
		nonceBuf.fill(0);
		if (server) {
			await new Promise<void>((resolve) => server!.close(() => resolve()));
		}
		try {
			rmSync(sessionDir, { recursive: true, force: true });
		} catch {
			// best effort cleanup
		}
		await invalidateSudoTicket(sudoBin, { useSystemdRun, systemdRunBin });
	}
}
