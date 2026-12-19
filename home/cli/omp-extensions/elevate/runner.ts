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
	lstatSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export const DEFAULT_SUDO_BIN = "/run/wrappers/bin/sudo";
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

/**
 * Return true when the current Linux process has PR_SET_NO_NEW_PRIVS (`NoNewPrivs: 1`),
 * such as inside a `buildFHSEnv` (`bwrap`) wrapper or restricted sandbox where setuid
 * binaries like `sudo` cannot gain root privileges.
 */
export function hasNoNewPrivs(procStatusPath = "/proc/self/status"): boolean {
	try {
		const status = readFileSync(procStatusPath, "utf8");
		return /^NoNewPrivs:\s*1\b/m.test(status);
	} catch {
		return false;
	}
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

async function invalidateSudoTicket(sudoBin: string): Promise<void> {
	await new Promise<void>((resolve) => {
		try {
			const child = spawn(sudoBin, ["-K"], { stdio: "ignore" });
			child.once("error", () => resolve());
			child.once("close", () => resolve());
		} catch {
			resolve();
		}
	});
}

export async function runElevated(options: ElevatedRunOptions): Promise<ElevatedRunResult> {
	const {
		argv,
		cwd,
		password,
		askpassBin,
		sudoBin = DEFAULT_SUDO_BIN,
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

		const { exitCode, termSignal } = await new Promise<{
			exitCode: number | null;
			termSignal: NodeJS.Signals | null;
		}>((resolve, reject) => {
			const child = spawn(
				sudoBin,
				["-k", "-A", "-p", `pi-elevate:${sessionId}`, "--", ...argv],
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
		await invalidateSudoTicket(sudoBin);
	}
}
