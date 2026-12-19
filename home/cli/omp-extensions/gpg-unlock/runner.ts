/**
 * Cross-platform GPG passphrase verification & gpg-agent caching helper.
 *
 * Security invariants:
 * - Passphrase never enters argv, env, disk files, LLM context, or session logs.
 * - Passphrase is piped exclusively over `--passphrase-fd 0` to `gpg --pinentry-mode loopback`.
 * - Buffers holding the passphrase are zeroed immediately after the write completes.
 * - Uses `--detach-sign --output /dev/null /dev/null` so `gpg` verifies the passphrase
 *   and populates `gpg-agent`'s cache atomically in one step.
 */

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export const PINNED_GPG_BIN = "__PI_GPG_BIN__";
export const PINNED_GPG_CONNECT_AGENT_BIN = "__PI_GPG_CONNECT_AGENT_BIN__";
export const PINNED_GIT_BIN = "__PI_GIT_BIN__";

const UNPINNED_GPG_SENTINEL = "__PI_GPG_" + "BIN__";
const UNPINNED_AGENT_SENTINEL = "__PI_GPG_" + "CONNECT_AGENT_BIN__";
const UNPINNED_GIT_SENTINEL = "__PI_GIT_" + "BIN__";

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

function resolveBinary(
	binName: string,
	pinned: string,
	sentinel: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (pinned !== sentinel) {
		if (!isImmutableExecutable(pinned)) {
			throw new Error(`Pinned ${binName} binary ${pinned} is missing, not executable, or writable.`);
		}
		return pinned;
	}
	for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
		const candidate = join(dir, binName);
		if (isImmutableExecutable(candidate)) return candidate;
	}
	throw new Error(`Could not find immutable executable ${binName} on PATH.`);
}

export function resolveGpgBinary(
	env: NodeJS.ProcessEnv = process.env,
	pinned: string = PINNED_GPG_BIN,
): string {
	return resolveBinary("gpg", pinned, UNPINNED_GPG_SENTINEL, env);
}

export function resolveGpgConnectAgentBinary(
	env: NodeJS.ProcessEnv = process.env,
	pinned: string = PINNED_GPG_CONNECT_AGENT_BIN,
): string {
	return resolveBinary("gpg-connect-agent", pinned, UNPINNED_AGENT_SENTINEL, env);
}

export function resolveGitBinary(
	env: NodeJS.ProcessEnv = process.env,
	pinned: string = PINNED_GIT_BIN,
): string {
	return resolveBinary("git", pinned, UNPINNED_GIT_SENTINEL, env);
}
export interface SigningKeyInfo {
	keyId: string;
	fingerprint: string;
	uid: string;
	signingGrip: string;
	keygrips: string[];
}

export interface GpgUnlockResult {
	ok: boolean;
	badPassphrase: boolean;
	error?: string;
}

interface CmdOutput {
	code: number | null;
	stdout: string;
	stderr: string;
}

function runCommand(
	bin: string,
	args: readonly string[],
	options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: Buffer; signal?: AbortSignal } = {},
): Promise<CmdOutput> {
	const { promise, resolve, reject } = Promise.withResolvers<CmdOutput>();
	const child = spawn(bin, args, {
		cwd: options.cwd,
		env: options.env ?? process.env,
		stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
	});

	const outChunks: Buffer[] = [];
	const errChunks: Buffer[] = [];
	child.stdout?.on("data", (d: Buffer) => outChunks.push(d));
	child.stderr?.on("data", (d: Buffer) => errChunks.push(d));

	const onAbort = () => child.kill("SIGTERM");
	if (options.signal) {
		if (options.signal.aborted) onAbort();
		else options.signal.addEventListener("abort", onAbort, { once: true });
	}

	child.once("error", (err) => {
		options.signal?.removeEventListener("abort", onAbort);
		reject(err);
	});
	child.once("close", (code) => {
		options.signal?.removeEventListener("abort", onAbort);
		resolve({
			code,
			stdout: Buffer.concat(outChunks).toString("utf8"),
			stderr: Buffer.concat(errChunks).toString("utf8"),
		});
	});

	if (options.input !== undefined && child.stdin) {
		const copy = Buffer.from(options.input);
		child.stdin.write(copy, () => {
			copy.fill(0);
		});
		child.stdin.end();
	}

	return promise;
}

/** Parse `gpg --list-secret-keys --with-colons --with-keygrip` output into structured keys. */
export function parseSecretKeysOutput(stdout: string): SigningKeyInfo[] {
	const keys: SigningKeyInfo[] = [];
	let current: SigningKeyInfo | null = null;
	let inPrimary = false;

	for (const line of stdout.split("\n")) {
		const fields = line.split(":");
		const rec = fields[0];
		if (rec === "sec") {
			if (current) keys.push(current);
			current = {
				keyId: fields[4] ?? "",
				fingerprint: "",
				uid: "",
				signingGrip: "",
				keygrips: [],
			};
			inPrimary = true;
		} else if (rec === "ssb") {
			inPrimary = false;
		} else if (!current) {
			continue;
		} else if (rec === "fpr" && inPrimary && !current.fingerprint) {
			current.fingerprint = fields[9] ?? "";
		} else if (rec === "uid" && !current.uid && fields[1] !== "r" && fields[1] !== "e") {
			current.uid = fields[9] ?? "";
		} else if (rec === "grp") {
			const grip = fields[9] ?? "";
			if (grip) {
				current.keygrips.push(grip);
				if (inPrimary && !current.signingGrip) current.signingGrip = grip;
			}
		}
	}
	if (current) keys.push(current);
	return keys.filter((k) => Boolean(k.keyId && k.signingGrip));
}

export async function resolveSigningKey(
	cwd: string,
	explicitKey?: string,
	opts: { gpgBin?: string; gitBin?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<SigningKeyInfo> {
	const gpgBin = opts.gpgBin ?? resolveGpgBinary(opts.env);
	const gitBin = opts.gitBin ?? resolveGitBinary(opts.env);
	let query = explicitKey?.trim() ?? "";

	if (!query) {
		try {
			const gitRes = await runCommand(gitBin, ["-C", cwd, "config", "--get", "user.signingkey"], {
				env: opts.env,
			});
			if (gitRes.code === 0) query = gitRes.stdout.trim();
		} catch {
			// Outside a git repo or git unavailable; fall back to first secret key.
		}
	}

	const args = ["--list-secret-keys", "--with-colons", "--with-keygrip"];
	if (query) args.push(query);
	const res = await runCommand(gpgBin, args, { env: opts.env });
	if (res.code !== 0) {
		throw new Error(
			query
				? `Could not resolve GPG secret key "${query}": ${res.stderr.trim() || `exit ${res.code}`}`
				: `Could not list GPG secret keys: ${res.stderr.trim() || `exit ${res.code}`}`,
		);
	}
	const parsed = parseSecretKeysOutput(res.stdout);
	const key = parsed[0];
	if (!key) {
		throw new Error(query ? `No secret GPG key found for "${query}".` : "No secret GPG keys found in keyring.");
	}
	return key;
}

/** Check whether `gpg-agent` already holds a cached passphrase for `signingGrip`. */
export async function isKeyUnlocked(
	signingGrip: string,
	opts: { gpgConnectAgentBin?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
	const bin = opts.gpgConnectAgentBin ?? resolveGpgConnectAgentBinary(opts.env);
	try {
		const res = await runCommand(bin, [`keyinfo ${signingGrip}`, "/bye"], { env: opts.env });
		if (res.code !== 0) return false;
		for (const line of res.stdout.split("\n")) {
			if (!line.startsWith("S KEYINFO ")) continue;
			const parts = line.trim().split(/\s+/);
			// Format: S KEYINFO <grip> <type> <serial> <idstr> <cached> <protection> <fpr> <ttl> <flags>
			if (parts[2] === signingGrip && parts[6] === "1") return true;
		}
		return false;
	} catch {
		return false;
	}
}

export async function unlockGpgKey(opts: {
	keyId: string;
	password: Buffer;
	gpgBin?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}): Promise<GpgUnlockResult> {
	const { keyId, password, env, signal } = opts;
	const gpgBin = opts.gpgBin ?? resolveGpgBinary(env);
	if (password.length === 0) {
		throw new Error("Passphrase must not be empty");
	}
	const payload = Buffer.concat([password, Buffer.from("\n", "utf8")]);
	password.fill(0);

	try {
		const res = await runCommand(
			gpgBin,
			[
				"--batch",
				"--yes",
				"--pinentry-mode",
				"loopback",
				"--passphrase-fd",
				"0",
				"-u",
				keyId,
				"--detach-sign",
				"--output",
				"/dev/null",
				"/dev/null",
			],
			{ env, input: payload, signal },
		);
		if (res.code === 0) {
			return { ok: true, badPassphrase: false };
		}
		const errText = res.stderr.trim() || `gpg exited with status ${res.code ?? "?"}`;
		const badPassphrase = /(?:bad passphrase|decryption failed|invalid passphrase|wrong passphrase)/i.test(
			errText,
		);
		return { ok: false, badPassphrase, error: errText };
	} finally {
		payload.fill(0);
	}
}
