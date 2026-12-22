/**
 * Shared non-secret & stdin-zeroizing core for Tyler Agent Vault extensions (Pi & OMP).
 *
 * Security invariants:
 * - Never passes secrets in argv.
 * - Sends JSON payloads to `tyler-vault-ctl call` strictly via stdin Buffers and zeroes them in `finally`.
 * - Rejects secret keys from LLM-supplied `defaults` recursively.
 * - Redacts secret/proof/recovery fields from all returned payloads recursively.
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const DEFAULT_VAULT_CTL_BIN = "__TYLER_VAULT_CTL_BIN__";
export const DEFAULT_VAULT_PAIR_BIN = "tyler-vault-pair";

export type VaultProfile = "automation-work" | "automation-personal";
export type PairClient = "pi" | "omp" | "codex" | "cursor" | "agy";

export const PAIR_CLIENTS: readonly PairClient[] = ["pi", "omp", "codex", "cursor", "agy"];

export const READ_OPS = [
	"status",
	"list",
	"agents",
	"requests",
	"activity",
	"accounts",
	"invitations",
	"generation",
] as const;

export const VAULT_ACTIONS = [
	"status",
	"list",
	"agents",
	"requests",
	"activity",
	"accounts",
	"invitations",
	"generation",
	"unlock",
	"create",
	"lock",
	"mode",
	"save_item",
	"delete_item",
	"enroll_agent",
	"enroll_builtin",
	"configure_agent",
	"remove_agent",
	"grant",
	"revoke",
	"decide_request",
	"takeover",
	"resume",
	"share",
	"unshare",
	"accept_share",
	"import",
	"backup",
	"restore",
	"replace_recovery",
	"lockdown",
	"pair",
] as const;

export type VaultAction = (typeof VAULT_ACTIONS)[number];

export const SECRET_KEYS: readonly string[] = [
	"password",
	"passphrase",
	"totp",
	"secret",
	"token",
	"api_key",
	"key",
	"recovery_key",
	"proof",
];

const PUBLIC_ID_RE = /^[A-Za-z0-9_-]{43}$/;

export interface VaultRunnerOptions {
	profile: VaultProfile;
	targetProfile?: VaultProfile;
	vaultCtlBin?: string;
	vaultPairBin?: string;
	autoSpawn?: boolean;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface VaultResult<T = Record<string, unknown>> {
	ok: boolean;
	data?: T;
	error?: string;
}

export function resolveVaultCtlBin(override?: string): string {
	if (override && override.trim().length > 0) return override;
	if (!DEFAULT_VAULT_CTL_BIN.startsWith("__TYLER_")) return DEFAULT_VAULT_CTL_BIN;
	return "tyler-vault-ctl";
}

export function resolveVaultPairBin(override?: string): string {
	if (override && override.trim().length > 0) return override;
	return DEFAULT_VAULT_PAIR_BIN;
}

export function resolveProfile(cwd: string, explicit?: string): VaultProfile {
	if (explicit !== undefined && explicit.trim().length > 0) {
		const norm = explicit.trim();
		if (norm === "work" || norm === "automation-work") return "automation-work";
		if (norm === "personal" || norm === "automation-personal") return "automation-personal";
		throw new Error(`Invalid profile ${JSON.stringify(norm)}; expected work, personal, automation-work, or automation-personal.`);
	}
	const home = process.env.HOME || homedir();
	const absCwd = resolve(cwd);
	const workRoot = resolve(home, "projects", "work");
	const personalRoot = resolve(home, "projects", "personal");
	if (absCwd === workRoot || absCwd.startsWith(workRoot + "/")) return "automation-work";
	if (absCwd === personalRoot || absCwd.startsWith(personalRoot + "/")) return "automation-personal";
	return "automation-personal";
}

export function isSecretKey(key: string): boolean {
	const lower = key.toLowerCase();
	return SECRET_KEYS.some((s) => lower === s || lower.endsWith(`_${s}`));
}

export function assertNoSecretKeys(value: unknown, path = "$"): void {
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			assertNoSecretKeys(value[i], `${path}[${i}]`);
		}
		return;
	}
	if (value && typeof value === "object") {
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			if (isSecretKey(k)) {
				throw new Error(
					`Secret field "${k}" is forbidden in tool arguments (${path}.${k}); collect it in a masked host prompt instead.`,
				);
			}
			assertNoSecretKeys(v, `${path}.${k}`);
		}
	}
}

export function redactSecrets<T>(value: T): T {
	if (Array.isArray(value)) {
		return value.map((item) => redactSecrets(item)) as unknown as T;
	}
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = isSecretKey(k) ? "[REDACTED]" : redactSecrets(v);
		}
		return out as T;
	}
	return value;
}

export function isValidRegistrationId(id: string): boolean {
	return PUBLIC_ID_RE.test(id);
}

interface DecisionOption {
	value: string;
	label: string;
}

// The queue is authoritative. The vault-wide item list can include accounts
// that are suspended or ineligible for this particular request.
export async function chooseVaultDecision(
	requests: Record<string, unknown>[],
	select: (spec: { title: string; prompt?: string; options: DecisionOption[] }) => Promise<string | null>,
): Promise<{ id: string; decision: string; item?: string } | null> {
	const pending = requests.filter((r) => r && typeof r.id === "string" && r.id.trim() && !r.decided);
	if (!pending.length) return null;
	const options = pending.map((r) => ({
		value: String(r.id),
		label: `${r.name ?? r.agent ?? "Agent"} · ${r.operation ?? "request"} · ${r.origin ?? ""}${r.resource ?? ""}`,
	}));
	const id = await select({ title: "Pending Requests", options });
	const index = pending.findIndex((r) => r.id === id);
	if (!id || index < 0) return null;
	const choices = pending[index]!.choices;
	const accounts: DecisionOption[] = [];
	if (Array.isArray(choices)) {
		for (const choice of choices) {
			if (typeof choice?.item === "string" && choice.item.trim() && typeof choice.alias === "string" && choice.alias.trim()) {
				accounts.push({ value: choice.item, label: choice.alias });
			}
		}
	}
	const context = options[index]!.label;
	const account = accounts.length === 1 ? accounts[0] : undefined;
	const permissions = accounts.length ? [
		{ value: "once", label: "Allow once" },
		{ value: "task", label: "Allow for this task" },
		{ value: "always", label: "Always allow" },
	] : [];
	const decision = await select({
		title: "Request Decision",
		prompt: `${context}\n${account ? `Account: ${account.label}` : accounts.length ? "Choose an account after allowing." : "No eligible account. Esc to cancel."}`,
		options: [...permissions, { value: "deny", label: "Deny" }],
	});
	if (decision === "deny") return { id, decision };
	if (!decision || !permissions.some((p) => p.value === decision)) return null;
	const item = account?.value ?? await select({ title: "Select Account", prompt: context, options: accounts });
	if (!item || !accounts.some((a) => a.value === item)) return null;
	return { id, decision, item };
}

interface ExecResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

function execCommand(
	bin: string,
	args: string[],
	opts: {
		input?: Buffer;
		env?: NodeJS.ProcessEnv;
		signal?: AbortSignal;
		timeoutMs?: number;
	} = {},
): Promise<ExecResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(bin, args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: opts.env ?? process.env,
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let settled = false;
		const timeoutMs = opts.timeoutMs ?? 30_000;

		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				child.kill("SIGTERM");
				rejectPromise(new Error(`Command ${bin} timed out after ${timeoutMs}ms`));
			}
		}, timeoutMs);

		const onAbort = () => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				child.kill("SIGTERM");
				rejectPromise(new Error(`Command ${bin} aborted`));
			}
		};
		if (opts.signal) {
			if (opts.signal.aborted) {
				clearTimeout(timer);
				child.kill("SIGTERM");
				rejectPromise(new Error(`Command ${bin} aborted`));
				return;
			}
			opts.signal.addEventListener("abort", onAbort, { once: true });
		}

		child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

		child.on("error", (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			rejectPromise(err);
		});

		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			resolvePromise({
				code,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
			});
		});

		if (opts.input) {
			child.stdin.write(opts.input);
		}
		child.stdin.end();
	});
}

function baseCtlArgs(opts: VaultRunnerOptions): string[] {
	const args = ["--profile", opts.profile];
	if (opts.targetProfile) {
		args.push("--target-profile", opts.targetProfile);
	}
	if (opts.autoSpawn !== false) {
		args.push("--auto-spawn");
	}
	return args;
}

function parseJsonResult<T>(res: ExecResult, label: string): VaultResult<T> {
	if (res.code !== 0) {
		const msg = res.stderr.trim() || res.stdout.trim() || `${label} exited with code ${res.code}`;
		return { ok: false, error: msg };
	}
	const trimmed = res.stdout.trim();
	if (!trimmed) {
		return { ok: true, data: {} as T };
	}
	try {
		const parsed = JSON.parse(trimmed) as T;
		return { ok: true, data: redactSecrets(parsed) };
	} catch {
		return { ok: false, error: `Invalid JSON output from ${label}` };
	}
}

export async function runVaultCtlRead<T = Record<string, unknown>>(
	op: (typeof READ_OPS)[number],
	opts: VaultRunnerOptions,
): Promise<VaultResult<T>> {
	const bin = resolveVaultCtlBin(opts.vaultCtlBin);
	const args = [...baseCtlArgs(opts), op];
	const res = await execCommand(bin, args, {
		env: opts.env,
		signal: opts.signal,
		timeoutMs: opts.timeoutMs,
	});
	return parseJsonResult<T>(res, `tyler-vault-ctl ${op}`);
}

export async function runVaultCtlCall<T = Record<string, unknown>>(
	op: string,
	params: Record<string, unknown>,
	opts: VaultRunnerOptions,
): Promise<VaultResult<T>> {
	const bin = resolveVaultCtlBin(opts.vaultCtlBin);
	const args = [...baseCtlArgs(opts), "call", op];
	const payloadBuf = Buffer.from(JSON.stringify(params ?? {}), "utf8");
	try {
		const res = await execCommand(bin, args, {
			input: payloadBuf,
			env: opts.env,
			signal: opts.signal,
			timeoutMs: opts.timeoutMs,
		});
		return parseJsonResult<T>(res, `tyler-vault-ctl call ${op}`);
	} finally {
		payloadBuf.fill(0);
	}
}

export async function runVaultCtlPrompt<T = Record<string, unknown>>(
	action: string,
	defaults: Record<string, unknown> | undefined,
	opts: VaultRunnerOptions,
): Promise<VaultResult<T>> {
	if (defaults !== undefined) {
		assertNoSecretKeys(defaults);
	}
	const bin = resolveVaultCtlBin(opts.vaultCtlBin);
	const args = [...baseCtlArgs(opts), "prompt", action];
	if (defaults && Object.keys(defaults).length > 0) {
		args.push("--defaults-json", JSON.stringify(defaults));
	}
	const res = await execCommand(bin, args, {
		env: opts.env,
		signal: opts.signal,
		timeoutMs: opts.timeoutMs ?? 120_000,
	});
	return parseJsonResult<T>(res, `tyler-vault-ctl prompt ${action}`);
}

export async function runVaultPair(
	client: PairClient,
	profile: VaultProfile,
	registrationId: string,
	opts: Pick<VaultRunnerOptions, "vaultPairBin" | "env" | "signal" | "timeoutMs"> = {},
): Promise<{ ok: boolean; message: string }> {
	if (!PAIR_CLIENTS.includes(client)) {
		return { ok: false, message: `Unsupported client ${JSON.stringify(client)}.` };
	}
	if (!isValidRegistrationId(registrationId)) {
		return { ok: false, message: "Invalid 43-character public registration ID." };
	}
	const bin = resolveVaultPairBin(opts.vaultPairBin);
	const res = await execCommand(
		bin,
		["--client", client, "--profile", profile, "--registration", registrationId],
		{
			env: opts.env,
			signal: opts.signal,
			timeoutMs: opts.timeoutMs ?? 30_000,
		},
	);
	if (res.code !== 0) {
		return {
			ok: false,
			message: res.stderr.trim() || res.stdout.trim() || `tyler-vault-pair exited with code ${res.code}`,
		};
	}
	return {
		ok: true,
		message: res.stdout.trim() || `Paired ${client} with ${profile}.`,
	};
}

export function formatVaultSummary(status: Record<string, unknown>, profile: VaultProfile): string {
	const exists = status.exists === true;
	const locked = status.locked !== false;
	const mode = typeof status.mode === "string" ? status.mode : "unknown";
	if (!exists) {
		return `Agent Vault (${profile}): not created yet.`;
	}
	if (locked) {
		if (status.screen_locked === true && status.unattended_unlocked === true) {
			return `Agent Vault (${profile}): screen locked, unattended unlocked (mode: ${mode}).`;
		}
		const reason = status.screen_locked === true ? "screen locked" : "locked";
		return `Agent Vault (${profile}): ${reason} (mode: ${mode}).`;
	}
	return `Agent Vault (${profile}): unlocked (mode: ${mode}).`;
}
