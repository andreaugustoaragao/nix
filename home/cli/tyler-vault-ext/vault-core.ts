/**
 * Shared non-secret & stdin-zeroizing core for Tyler Agent Vault extensions (Pi & OMP).
 *
 * Security invariants:
 * - Never passes secrets in argv.
 * - Sends JSON payloads to `tyler-vault-ctl call` strictly via stdin Buffers and zeroes them in `finally`.
 * - Rejects secret keys from LLM-supplied `defaults` recursively.
 * - Redacts secret/proof/recovery fields from all returned payloads recursively.
 */

import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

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
	"pending_approval",
	"action_grants",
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
	"pending_approval",
	"action_grants",
	"activity",
	"accounts",
	"invitations",
	"generation",
	"unlock",
	"create",
	"lock",
	"mode",
	"prepare_login",
	"choose_login",
	"save_item",
	"create_login",
	"update_login",
	"save_oauth",
	"delete_item",
	"enroll_agent",
	"enroll_builtin",
	"configure_agent",
	"remove_agent",
	"grant",
	"revoke",
	"decide_request",
	"decide_action",
	"clear_action_grants",
	"submit_challenge",
	"submit_card",
	"list_identities",
	"list_cards",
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
	"sudo_leases",
	"sudo_revoke",
] as const;

export type VaultAction = (typeof VAULT_ACTIONS)[number];

export const SECRET_KEYS: readonly string[] = [
	"password",
	"passphrase",
	"totp",
	"code",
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
	ternBin?: string;
	preferTernSplit?: boolean;
	autoSpawn?: boolean;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface VaultResult<T = Record<string, unknown>> {
	ok: boolean;
	data?: T;
	error?: string;
	unlockRejected?: boolean;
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
	if (lower === "postal_code") return false;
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

// Single-line secret entry must be lossless. Never submit a truncated prefix
// or join separate clipboard lines into a different credential.
export function appendVaultText(buffer: string[], text: string | null): string | undefined {
	const reject = (message: string) => {
		buffer.fill("");
		buffer.length = 0;
		return `${message} Ctrl+U to retry.`;
	};
	if (text === null) return reject("Field cleared: exceeds 4096 characters.");
	for (const ch of text) {
		const cp = ch.codePointAt(0)!;
		if (cp < 32 || (cp >= 127 && cp <= 159) || (cp >= 0xd800 && cp <= 0xdfff) || buffer.length >= 4096) {
			return reject(buffer.length >= 4096 ? "Field cleared: exceeds 4096 characters." : "Field cleared: enter a single line.");
		}
		buffer.push(ch);
	}
	return undefined;
}

export const loginPasswordFields = [
	{ name: "password", label: "Password", secret: true, required: true },
	{ name: "confirm_password", label: "Confirm password", secret: true, required: true },
];

export function passwordConfirmed(values: Record<string, string>): boolean {
	return Boolean(values.password) && values.password === values.confirm_password;
}

interface DecisionOption {
	value: string;
	label: string;
}

interface DecisionUI {
	select(spec: { title: string; prompt?: string; options: DecisionOption[]; ready?: AbortSignal }): Promise<string | null>;
	form(spec: {
		title: string;
		description: string;
		fields: { name: string; label: string; secret?: boolean; required?: boolean; defaultValue?: string }[];
	}): Promise<Record<string, string> | null>;
}

type Decision = { id: string; decision: string; item?: string };

function exactOrigin(value: unknown): value is string {
	if (typeof value !== "string" || !value.startsWith("https://")) return false;
	try { return new URL(value).origin === value; } catch { return false; }
}

// The queue is authoritative. The vault-wide item list can include accounts
// that are suspended or ineligible for this particular request.
export async function chooseVaultDecision(
	requests: Record<string, unknown>[],
	select: DecisionUI["select"],
	requestId?: string,
): Promise<Decision | null> {
	const pending = requests.filter((r) => r && typeof r.id === "string" && r.id.trim() && !r.decided);
	if (!pending.length) return null;
	const options = pending.map((r) => ({
		value: String(r.id),
		label: `${r.name ?? r.agent ?? "Agent"} · ${r.operation ?? "request"} · ${r.origin ?? ""}${r.resource ?? ""}`,
	}));
	const id = requestId ?? await select({ title: "Pending Requests", options });
	const index = pending.findIndex((r) => r.id === id);
	if (!id || index < 0 || pending.filter((r) => r.id === id).length !== 1) return null;
	const request = pending[index]!;
	const { choices } = request;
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
	if (request.operation === "login" && request.can_add_login === true && request.reason === "missing"
		&& Array.isArray(choices) && choices.length === 0 && exactOrigin(request.origin) && !request.takeover) {
		permissions.push({ value: "add_login", label: "Add a password login and allow once…" });
		if (!(request.description as { operations?: unknown } | undefined)?.operations) {
			permissions.push({ value: "add_oauth", label: "Add an OAuth sign-in…" });
		}
	}
	const decision = await select({
		title: "Request Decision",
		prompt: `${context}\n${account ? `Account: ${account.label}` : accounts.length ? "Choose an account after allowing." : "No eligible account. Esc to cancel."}`,
		options: [{ value: "deny", label: "Deny" }, ...permissions],
	});
	if (decision === "deny") return { id, decision };
	if (!decision || !permissions.some((p) => p.value === decision)) return null;
	if (decision === "add_login" || decision === "add_oauth") return { id, decision };
	const item = account?.value ?? await select({ title: "Select Account", prompt: context, options: accounts });
	if (!item || !accounts.some((a) => a.value === item)) return null;
	return { id, decision, item };
}

export interface VaultOutcome {
	ok: boolean;
	text: string;
	details: Record<string, unknown>;
}

const factors = {
	login: ["username"],
	password_step: ["password"],
	totp: ["totp"],
	passkey: ["passkey_rp_id", "passkey_credential_id", "passkey_private_key", "passkey_user_handle"],
};

// Standard desktop tasks match login items at the live document origin, not
// standalone TOTP or passkey items. Keep the inventory local to the extension.
export async function prepareLogin(
	defaults: Record<string, unknown>,
	form: DecisionUI["form"] | undefined,
	opts: VaultRunnerOptions,
	select?: DecisionUI["select"],
	manage = false,
	prompt?: (spec: { title: string; profile: VaultProfile; label: string; reason: string }) => Promise<Buffer | null>,
): Promise<VaultOutcome> {
	try {
		return await checkLogin(defaults, form, opts, select, manage, false, prompt);
	} catch {
		const aborted = opts.signal?.aborted;
		return {
			ok: false, text: aborted ? "Setup cancelled. Stop this sign-in." : "Agent Vault unavailable. No sign-in confirmed.",
			details: { profile: opts.profile, status: aborted ? "cancelled" : "unavailable" },
		};
	}
}

// A recheck may resolve an ambiguity, but must never reopen setup or ask for
// secrets again. This flag is private, never derived from tool arguments.
async function checkLogin(
	defaults: Record<string, unknown>,
	form: DecisionUI["form"] | undefined,
	opts: VaultRunnerOptions,
	select: DecisionUI["select"] | undefined,
	manage: boolean,
	recheck: boolean,
	prompt?: (spec: { title: string; profile: VaultProfile; label: string; reason: string }) => Promise<Buffer | null>,
): Promise<VaultOutcome> {
	const { profile } = opts;
	let { origin } = defaults;
	const { step = "login" } = defaults;
	const outcome = (status: string, text: string, ok = false, extra?: Record<string, unknown>): VaultOutcome => ({
		ok, text: `${profile}: ${text}`, details: { status, profile, ...(extra ?? {}) },
	});
	if (manage && !select) return outcome("unavailable", "Account selection requires a TUI.");
	if (manage && origin === undefined && form) {
		const site = await form({
			title: "Shared desktop account",
			description: "Choose or clear the saved login for one exact sign-in origin.",
			fields: [{ name: "origin", label: "HTTPS origin", required: true }],
		});
		if (!site || opts.signal?.aborted) return outcome("cancelled", "Selection cancelled.");
		origin = site.origin.trim();
	}
	if (!exactOrigin(origin) || typeof step !== "string" || !Object.hasOwn(factors, step)
		|| Object.keys(defaults).some((k) => k !== "origin" && k !== "step")) {
		return outcome("invalid_request", "Use defaults.origin (exact HTTPS origin) and optional step: login, password_step, totp or passkey.");
	}
	const site = origin;
	const cancelled = () => outcome("cancelled", "Setup cancelled. Stop this sign-in.");
	const verify = () => checkLogin({ origin: site, step }, undefined, opts, select, false, true);
	const setup = async (
		missing: "setup_required" | "missing" | "missing_factor",
		editableTotpTarget?: { id: string; alias: string; origins: string[]; fields: string[] },
		screenLocked = false,
	): Promise<VaultOutcome | null> => {
		const reason = missing === "setup_required" ? "No Agent Vault exists."
			: missing === "missing_factor" ? "The saved login lacks the requested factor." : "No saved login matches.";
		if (manage || recheck || !select) return outcome(missing, `${reason} Owner setup required. Do not submit credentials.`);
		if (opts.signal?.aborted) return cancelled();
		const canCreate = missing === "setup_required" && Boolean(form);
		const manual = missing === "missing" && form && (step === "login" || step === "password_step");
		const addTotp = missing === "missing_factor" && step === "totp" && form && Boolean(editableTotpTarget);
		const canImport = (missing === "missing" || missing === "missing_factor") && Boolean(form)
			&& (profile === "automation-work" || profile === "automation-personal");
		const choice = await select({
			title: "Authentication required",
			prompt: `${site} · ${step}\n${reason} Saved logins are shared by standard agents in this profile.`,
			options: [
				{ value: "cancel", label: "Cancel" },
				...(canCreate ? [{ value: "create", label: "Create Agent Vault now" }] : []),
				{ value: "setup", label: "Set up access privately in Tyler" },
				...(canImport ? [{ value: "import", label: "Import from everyday Vault (masked password)" }] : []),
				...(manual ? [{ value: "manual", label: "Enter login in this masked form" }] : []),
				...(addTotp ? [{ value: "add_totp", label: "Enter TOTP seed in this masked form" }] : []),
				{ value: "handoff", label: "Sign in myself on the task page" },
			],
		});
		if (opts.signal?.aborted) return cancelled();
		if (choice === "create" && canCreate && form) {
			const mode = await select({
				title: "Create Agent Vault",
				prompt: screenLocked
					? "Screen is locked: only unattended mode can be created remotely."
					: "Select unlock mode for this Agent Vault:",
				options: screenLocked
					? [
						{ value: "cancel", label: "Cancel" },
						{ value: "unattended", label: "Unattended (master password, works while screen locked)" },
					]
					: [
						{ value: "cancel", label: "Cancel" },
						{ value: "manual", label: "Manual (master password)" },
						{ value: "unattended", label: "Unattended (master password, stays unlocked on screen lock)" },
						{ value: "desktop", label: "Desktop (keychain-backed)" },
					],
			});
			if (!mode || mode === "cancel" || opts.signal?.aborted) return cancelled();
			const payload: Record<string, unknown> = { mode };
			if (mode !== "desktop" && mode !== "auto") {
				const pw = await form({
					title: "Set Vault Password",
					description: `Enter and confirm the master password for ${mode} mode.`,
					fields: [
						{ name: "password", label: "Master password", required: true, secret: true },
						{ name: "confirm", label: "Confirm password", required: true, secret: true },
					],
				});
				if (!pw || opts.signal?.aborted) return cancelled();
				if (!pw.password || pw.password !== pw.confirm) {
					return outcome("error", "Passwords did not match. Agent Vault was not created.");
				}
				payload.password = pw.password;
			}
			const created = await runVaultCtlCall("create", payload, opts);
			if (!created.ok) return outcome("error", "Could not create Agent Vault. Check Tyler before retrying.");
			return checkLogin({ origin: site, step }, form, opts, select, false, false);
		}
		if (choice === "import" && canImport && form) {
			const imported = await importFromEverydayVault({ origin: site }, { select, form }, opts);
			if (!imported.ok) return imported;
			const checked = await verify();
			return checked.details.status === "ready" ? outcome("saved", `Imported login ready. ${checked.text}`, true) : checked;
		}
		if (choice === "manual" && manual) return null;
		if (choice === "add_totp" && addTotp && editableTotpTarget && form) {
			const values = await form({
				title: "Add authenticator (TOTP) seed",
				description: `${editableTotpTarget.alias} · ${editableTotpTarget.origins.join(", ")}\nEnter the Base32 TOTP secret or otpauth:// URI. Existing username, password, and mode stay unchanged.`,
				fields: [{ name: "totp", label: "TOTP seed", required: true, secret: true }],
			});
			const totp = values?.totp?.trim() ?? "";
			if (!values || !totp || opts.signal?.aborted) return cancelled();
			const recheckInv = await runVaultCtlRead("list", opts);
			const current = Array.isArray(recheckInv.data?.items)
				? recheckInv.data.items.find((i) => i?.id === editableTotpTarget.id && i?.kind === "login" && !i.owner)
				: undefined;
			if (!current || current.alias !== editableTotpTarget.alias
				|| JSON.stringify(current.origins) !== JSON.stringify(editableTotpTarget.origins)
				|| JSON.stringify(current.fields) !== JSON.stringify(editableTotpTarget.fields)) {
				return outcome("stale", "Login metadata changed. Nothing saved.");
			}
			const saved = await runVaultCtlCall("save", {
				id: editableTotpTarget.id,
				alias: editableTotpTarget.alias,
				kind: "login",
				origins: editableTotpTarget.origins,
				fields: { totp },
			}, opts);
			if (!saved.ok || saved.data?.id !== editableTotpTarget.id) {
				return outcome("error", "Save not confirmed. Check the vault before retrying.");
			}
			const checked = await verify();
			return checked.details.status === "ready" ? outcome("saved", `TOTP seed saved. ${checked.text}`, true) : checked;
		}
		if (choice === "handoff") return outcome("handoff_required", "Owner requested desktop_task handoff on the same owned tab. Wait for Resume, then verify the page. Do not fill credentials.");
		if (choice !== "setup") return cancelled();
		const opened = await runVaultCtlCall("open_setup", {}, opts);
		if (!opened.ok || opened.data?.status !== "opened" || opened.data.profile !== profile) {
			return outcome("setup_unavailable", "Could not open private Agent Vault controls. No sign-in attempted.");
		}
		if (opts.signal?.aborted) return cancelled();
		// Poll only non-secret metadata. The watcher cannot open another prompt,
		// submit a login or choose an account. Always check again after dismissal.
		const ready = new AbortController();
		const stop = new AbortController();
		const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = Date.now() + 5 * 60_000;
		const watch = async () => {
			if (signal.aborted) return;
			const check = await checkLogin({ origin: site, step }, undefined, { ...opts, signal, autoSpawn: false }, undefined, false, true)
				.catch(() => undefined);
			if (signal.aborted) return;
			if (check?.details.status === "ready" || check?.details.status === "ambiguous" || Date.now() >= deadline) ready.abort();
			else timer = setTimeout(watch, 2000);
		};
		timer = setTimeout(watch, 2000);
		let next: string | null;
		try {
			next = await select({
				title: "Private Agent Vault setup", ready: ready.signal,
				prompt: `Finish setup for ${site} in Tyler. The ${step} check continues automatically when ready. Esc cancels.`,
				options: [{ value: "check", label: "Check now" }, { value: "cancel", label: "Cancel sign-in" }],
			});
		} finally {
			stop.abort();
			clearTimeout(timer);
		}
		if (next !== "check" || opts.signal?.aborted) return cancelled();
		if (Date.now() >= deadline) return outcome("setup_timeout", "Setup check expired. Stop this sign-in.");
		return verify();
	};
	const status = await runVaultCtlRead("status", opts);
	if (!status.ok || status.data?.profile !== profile || typeof status.data.exists !== "boolean") return outcome("unavailable", "Cannot confirm vault profile.");
	if (status.data.exists === false) return await setup("setup_required", undefined, status.data.screen_locked === true) ?? cancelled();
	if (!manage && !recheck && status.data.screen_locked === true && status.data.unattended_unlocked === true) {
		return outcome("unattended", "Unattended vault unlocked; metadata unavailable. Only use a previously authorized sign-in.", true);
	}
	if (status.data.locked !== false || status.data.screen_locked !== false) {
		if (!recheck && !manage && prompt && status.data.locked !== false) {
			const unlocked = await unlockVault(opts, `Unlock ${profile} to prepare login for ${site}.`, prompt);
			if (!unlocked.ok) return unlocked;
			return checkLogin({ origin: site, step }, form, opts, select, manage, false, undefined);
		}
		return outcome("locked", "Unlock this Agent Vault in the TUI first.");
	}
	const inventory = await runVaultCtlRead("list", opts);
	const items = inventory.data?.items;
	if (!inventory.ok || !Array.isArray(items)) return outcome("unavailable", "Could not check saved logins.");
	const atSite = items.filter((i) => i?.kind === "login" && Array.isArray(i.origins) && i.origins.includes(origin));
	const matches = atSite.filter((i) => recheck ? i.desktop_eligible === true : i.desktop_eligible !== false);
	const preferences = inventory.data?.desktop_preferences;
	const supported = preferences && typeof preferences === "object" && !Array.isArray(preferences);
	const preferred = supported ? (preferences as Record<string, unknown>)[origin] : undefined;
	let login = preferred !== undefined ? matches.find((i) => i.id === preferred) : matches.length === 1 ? matches[0] : undefined;
	// Shared vault links are resolved by Tyler only after an explicit choice.
	const needsChoice = preferred === undefined && (atSite.length > 1 || login?.owner !== undefined);
	const supportsStep = (fields: unknown): boolean => Array.isArray(fields)
		&& factors[step as keyof typeof factors].every((field) => fields.includes(field));
	if (manage || needsChoice || (!login && preferred !== undefined)) {
		if (!supported || !select) {
			if (preferred !== undefined) return outcome("stale", "Saved preference unavailable. Have the owner review it in the TUI.");
			return outcome("ambiguous", "Owner selection requires an interactive TUI and a compatible Tyler build.");
		}
		const choices = matches.filter((i) => i.desktop_eligible === true && typeof i.alias === "string" && typeof i.id === "string" && i.id);
		if (preferred !== undefined && !login && !manage) return outcome("stale", "Saved login unavailable. Review it with choose_login.");
		if (!choices.length && preferred === undefined) return outcome("missing", "No eligible desktop logins.");
		const selected = await select({
			title: "Remember shared desktop account",
			prompt: `${origin}\nApplies to future sign-ins by ALL standard agents in this profile. Does not switch signed-in sessions.`,
			options: [
				{ value: "cancel", label: "Cancel" },
				...choices.map((i) => ({ value: i.id, label: `${i.id === preferred ? "(current) " : ""}${i.alias}` })),
				...(manage && preferred !== undefined ? [{ value: "clear", label: "Clear preference; use normal matching" }] : []),
			],
		});
		const clear = manage && preferred !== undefined && selected === "clear";
		login = choices.find((i) => i.id === selected);
		if (!selected || selected === "cancel" || (!clear && !login) || opts.signal?.aborted) return outcome("cancelled", "Selection cancelled.");
		if (!manage && !supportsStep(login?.fields)) {
			return outcome("missing_factor", "Selected login lacks this factor. Preference unchanged.");
		}
		const result = await runVaultCtlCall("desktop_preference", { origin, item: clear ? null : selected }, opts);
		if (!result.ok) return outcome("error", "Could not confirm the preference. Do not try another account.");
		if (manage) return outcome("updated", `Desktop preference ${clear ? "cleared" : "saved"}. Existing sessions are unchanged.`, true);
	}
	if (login) {
		const fields = login.fields;
		if (!supportsStep(fields)) {
			const editableTotpTarget = step === "totp" && !login.owner && login.desktop_eligible === true
				&& typeof login.id === "string" && login.id && typeof login.alias === "string" && login.alias
				&& Array.isArray(login.origins) && login.origins.length > 0 && login.origins.every(exactOrigin)
				&& Array.isArray(fields) && fields.every((f): f is string => typeof f === "string")
				? { id: login.id, alias: login.alias, origins: login.origins as string[], fields }
				: undefined;
			return await setup("missing_factor", editableTotpTarget) ?? cancelled();
		}
		const availableSteps = (Object.keys(factors) as Array<keyof typeof factors>)
			.filter((k) => Array.isArray(fields) && factors[k].every((field) => fields.includes(field)));
		return outcome(
			"ready",
			`Saved login matches ${origin} (available_steps: ${availableSteps.join(", ")}). Recheck the same owned tab and origin before requesting ${step}; verify sign-in separately.`,
			true,
			{ available_steps: availableSteps },
		);
	}
	if (atSite.length) return outcome("unavailable", "No eligible saved login. Review this account in Tyler.");
	const decision = await setup("missing");
	if (decision || !form) return decision ?? cancelled();
	const values = await form({
		title: "Save shared automation login",
		description: `Only for ${origin}. All standard desktop agents in this profile can use this login. Enter saves; Esc cancels.`,
		fields: [
			{ name: "alias", label: "Alias", defaultValue: new URL(origin).host, required: true },
			{ name: "username", label: "Username", required: true },
			...loginPasswordFields,
			{ name: "totp", label: "TOTP seed (optional)", secret: true },
		],
	});
	if (!values || opts.signal?.aborted) return outcome("cancelled", "Setup cancelled.");
	if (!passwordConfirmed(values)) return outcome("mismatch", "Passwords did not match. Nothing saved.");
	const fields: Record<string, string> = { username: values.username, password: values.password, mode: "web_app" };
	if (values.totp) fields.totp = values.totp;
	const result = await runVaultCtlCall("save", { kind: "login", alias: values.alias, origins: [origin], fields }, opts);
	if (!result.ok || typeof result.data?.id !== "string" || !result.data.id) return outcome("error", "Save not confirmed. Check the vault before retrying.");
	const checked = await verify();
	return checked.details.status === "ready" ? outcome("saved", `Login saved. ${checked.text}`, true) : checked;
}

// The owner picks a local item. Neither the model nor the website may select
// it, expand its origin list, change its mode, or supply replacement fields.
async function updateLogin(ui: DecisionUI, opts: VaultRunnerOptions, reauth?: string): Promise<VaultOutcome> {
	const { profile } = opts;
	const result = (status: string, text: string): VaultOutcome => ({ ok: status === "updated", text, details: { status, profile } });
	const cancel = () => result("cancelled", "Cancelled. No saved login changed.");
	const auth = reauth === undefined ? {} : { reauth_password: reauth };
	const list = async () => {
		const res = reauth === undefined ? await runVaultCtlRead("list", opts) : await runVaultCtlCall("list", auth, opts);
		if (!res.ok || !Array.isArray(res.data?.items)) return null;
		return res.data.items.filter((i) => i?.kind === "login" && i.desktop_eligible === true && !i.owner
			&& typeof i.id === "string" && i.id && typeof i.alias === "string" && i.alias
			&& Array.isArray(i.fields) && (i.fields.includes("password") || i.fields.includes("username"))
			&& Array.isArray(i.origins) && i.origins.length && i.origins.every(exactOrigin));
	};
	const items = await list();
	if (!items) return result("error", "Unable to read login metadata.");
	if (!items.length) return result("empty", "No editable local logins. Review shared or suspended items in Tyler.");
	const id = await ui.select({
		title: "Update saved login",
		prompt: "Only changes the local vault copy, not credentials on the website.",
		options: [{ value: "", label: "Cancel" }, ...items.map((i) => ({ value: i.id, label: `${i.alias} · ${i.origins.join(", ")}` }))],
	});
	const item = items.find((i) => i.id === id);
	if (!item || opts.signal?.aborted) return cancel();
	const hasPassword = Array.isArray(item.fields) && item.fields.includes("password");
	const hasTotp = Array.isArray(item.fields) && item.fields.includes("totp");
	const targetField = await ui.select({
		title: "Choose login field to update",
		prompt: `${item.alias} · ${item.origins.join(", ")}`,
		options: [
			{ value: "cancel", label: "Cancel" },
			{ value: "password", label: hasPassword ? "Replace saved password" : "Add password" },
			{ value: "totp", label: hasTotp ? "Replace authenticator (TOTP) seed" : "Add authenticator (TOTP) seed" },
		],
	});
	if ((targetField !== "password" && targetField !== "totp") || opts.signal?.aborted) return cancel();
	if (targetField === "totp") {
		const values = await ui.form({
			title: hasTotp ? "Replace authenticator (TOTP) seed" : "Add authenticator (TOTP) seed",
			description: `${item.alias} · ${item.origins.join(", ")}\nEnter the Base32 TOTP secret or otpauth:// URI. Existing username, password, and mode stay unchanged.`,
			fields: [{ name: "totp", label: "TOTP seed", required: true, secret: true }],
		});
		const totp = values?.totp?.trim() ?? "";
		if (!values || !totp || opts.signal?.aborted) return cancel();
		const approval = await ui.select({
			title: hasTotp ? "Replace saved TOTP seed?" : "Save authenticator (TOTP) seed?",
			prompt: `${item.alias} · ${item.origins.join(", ")}\nOnly updates the local vault copy. No website login will run.`,
			options: [{ value: "cancel", label: "Cancel" }, { value: "replace", label: hasTotp ? "Replace TOTP seed" : "Save TOTP seed" }],
		});
		if (approval !== "replace" || opts.signal?.aborted) return cancel();
		const current = (await list())?.find((i) => i.id === id);
		if (!current || current.alias !== item.alias || JSON.stringify(current.origins) !== JSON.stringify(item.origins)
			|| JSON.stringify(current.fields) !== JSON.stringify(item.fields)) return result("stale", "Login metadata changed. Nothing saved.");
		const saved = await runVaultCtlCall("save", {
			id, alias: item.alias, kind: "login", origins: item.origins, fields: { totp }, ...auth,
		}, opts);
		return saved.ok && saved.data?.id === id
			? result("updated", `Saved TOTP seed updated in ${profile}. Website sign-in not tested.`)
			: result("error", "Update not confirmed. Check the vault before retrying.");
	}
	const values = await ui.form({
		title: hasPassword ? "Correct saved password" : "Add saved password",
		description: `${item.alias} · ${item.origins.join(", ")}\nEnter the current website password twice. Other factors and sign-in mode stay unchanged.`,
		fields: loginPasswordFields,
	});
	if (!values || opts.signal?.aborted) return cancel();
	if (!passwordConfirmed(values)) return result("mismatch", "Passwords did not match. Nothing saved.");
	const approval = await ui.select({
		title: hasPassword ? "Replace saved password?" : "Save password?",
		prompt: `${item.alias} · ${item.origins.join(", ")}\n${hasPassword ? "This may end registered sign-ins. " : ""}No website login will run.`,
		options: [{ value: "cancel", label: "Cancel" }, { value: "replace", label: hasPassword ? "Replace vault copy" : "Save password" }],
	});
	if (approval !== "replace" || opts.signal?.aborted) return cancel();
	const current = (await list())?.find((i) => i.id === id);
	if (!current || current.alias !== item.alias || JSON.stringify(current.origins) !== JSON.stringify(item.origins)
		|| JSON.stringify(current.fields) !== JSON.stringify(item.fields)) return result("stale", "Login metadata changed. Nothing saved.");
	const saved = await runVaultCtlCall("save", {
		id, alias: item.alias, kind: "login", origins: item.origins, fields: { password: values.password }, ...auth,
	}, opts);
	return saved.ok && saved.data?.id === id
		? result("updated", `Saved password updated in ${profile}. Website sign-in not tested.`)
		: result("error", "Update not confirmed. Check the vault before retrying.");
}

function exactSshOrigin(value: unknown): value is string {
	return typeof value === "string" && /^ssh:\/\/[^\s/:?#]+(?::[1-9][0-9]{0,4})?$/.test(value);
}

export function exactSudoOrigin(value: unknown): value is string {
	return typeof value === "string" && /^sudo:\/\/[^\s/:?#@]+$/.test(value);
}

// Owner-controlled two-phase import from the strictly paired everyday Vault
// (`work` -> `automation-work`, `personal` -> `automation-personal`). Works
// across all Tyler everyday Vault backends (Bitwarden/Vaultwarden, KeePass,
// KeePassXC, Pass, SecretService, etc.). Only non-secret preview metadata
// crosses the socket; Tyler immediately locks and drops the temporary everyday
// Vault after building the preview.
export async function importFromEverydayVault(
	defaults: Record<string, unknown>,
	ui: DecisionUI,
	opts: VaultRunnerOptions,
	reauth?: string,
): Promise<VaultOutcome> {
	const { profile } = opts;
	const result = (status: string, text: string, extra?: Record<string, unknown>): VaultOutcome => ({
		ok: status === "imported",
		text,
		details: { status, profile, ...extra },
	});
	const cancel = () => result("cancelled", "Import cancelled. No logins added.");
	if (profile !== "automation-work" && profile !== "automation-personal") {
		return result("invalid_profile", "Everyday Vault import requires automation-work or automation-personal.");
	}
	const everydayName = profile === "automation-work" ? "work" : "personal";
	if (Object.keys(defaults).some((k) => k !== "origin" && k !== "query" && k !== "kind")) {
		return result("invalid_request", "Only optional defaults.origin, defaults.query, or defaults.kind is accepted for import.");
	}
	const rawKind = defaults.kind;
	if (rawKind !== undefined && rawKind !== "login" && rawKind !== "ssh") {
		return result("invalid_request", 'defaults.kind must be "login" or "ssh".');
	}
	const targetKind: "login" | "ssh" = rawKind === "ssh" ? "ssh" : "login";
	const isSsh = targetKind === "ssh";
	let origin = defaults.origin;
	let query = typeof defaults.query === "string" ? defaults.query.trim() : undefined;
	if (origin !== undefined && !(isSsh ? exactSshOrigin(origin) : exactOrigin(origin))) {
		return result(
			"invalid_request",
			isSsh
				? "Use a canonical ssh://<host>[:<port>] origin for defaults.origin (or pass defaults.query)."
				: "Use an exact HTTPS origin for defaults.origin (or pass defaults.query).",
		);
	}
	const status = await runVaultCtlRead("status", opts);
	if (!status.ok || status.data?.profile !== profile || status.data.exists !== true) {
		return result("unavailable", `Create and unlock the ${profile} Agent Vault first.`);
	}
	const unattendedReauthOk =
		status.data.screen_locked === true
		&& status.data.unattended_unlocked === true
		&& typeof reauth === "string"
		&& reauth.length > 0;
	if (status.data.locked !== false && !unattendedReauthOk) {
		return result("locked", `Unlock the ${profile} Agent Vault in the TUI first.`);
	}
	const auth = reauth === undefined ? {} : { reauth_password: reauth };
	const needsFilter = origin === undefined && query === undefined;
	const baseDescription = origin
		? `Match ${origin} in your ${everydayName} everyday Vault → ${profile}. Leave password blank for passwordless backends; everyday Vault locks immediately after preview.`
		: `Copy ${isSsh ? "an SSH item" : "a login"} from your ${everydayName} everyday Vault → ${profile}. Filter by name, domain, URL, or leave blank to browse; everyday Vault locks immediately after preview.`;
	const formatFactors = (fields: string[]): string => {
		const badges: string[] = [];
		if (fields.includes("passkey_credential_id")) badges.push("passkey");
		if (fields.includes("private_key")) badges.push("ssh_key");
		if (fields.includes("password")) badges.push("password");
		if (fields.includes("totp")) badges.push("totp");
		return badges.length ? badges.join(", ") : fields.join(", ");
	};
	const promptPasswordLimit = 3;
	let password = "";
	let synced = false;
	let passwordAttempts = 0;
	let promptErrorNote: string | undefined;
	const fetchPreview = (sync: boolean) => runVaultCtlCall("import_preview", {
		format: "backend",
		paired: true,
		include_account: true,
		...(isSsh ? { target_kind: "ssh" } : {}),
		...(origin !== undefined ? { origin } : { query: query ?? "" }),
		password,
		sync,
		...auth,
	}, opts);
	const collectUnlockForm = async (): Promise<boolean> => {
		passwordAttempts += 1;
		const unlockForm = await ui.form({
			title: passwordAttempts === 1
				? (isSsh
					? `Import SSH item from ${everydayName} everyday Vault`
					: `Import from ${everydayName} everyday Vault`)
				: `Everyday Vault password rejected · attempt ${passwordAttempts}/${promptPasswordLimit}`,
			description: promptErrorNote
				? `${promptErrorNote} Try again or press Esc to cancel.`
				: baseDescription,
			fields: [
				...(needsFilter ? [{ name: "query", label: "Search or site (optional)", required: false, ...(query ? { defaultValue: query } : {}) }] : []),
				{ name: "password", label: "Everyday Vault password (blank if passwordless)", required: false, secret: true },
			],
		});
		if (!unlockForm || opts.signal?.aborted) return false;
		if (needsFilter) query = (unlockForm.query ?? "").trim();
		password = unlockForm.password ?? "";
		return true;
	};
	if (!(await collectUnlockForm())) return cancel();
	while (true) {
		const previewRes = await fetchPreview(synced);
		if (!previewRes.ok && previewRes.unlockRejected && !synced) {
			if (passwordAttempts >= promptPasswordLimit) {
				return result("error", `${previewRes.error ?? "Invalid everyday Vault master password."} Stopped after ${promptPasswordLimit} attempts.`);
			}
			promptErrorNote = previewRes.error ?? "Invalid everyday Vault master password.";
			if (!(await collectUnlockForm())) return cancel();
			continue;
		}
		if (!previewRes.ok || typeof previewRes.data?.preview !== "string" || !previewRes.data.preview || !Array.isArray(previewRes.data.rows)) {
			return result("error", previewRes.error ?? "Could not unlock or preview the paired everyday Vault.");
		}
		const previewToken = previewRes.data.preview;
		const cancelPreview = async () => {
			await runVaultCtlCall("import_cancel", { preview: previewToken, ...auth }, opts).catch(() => undefined);
			return cancel();
		};
		const rawRows = previewRes.data.rows as Array<Record<string, unknown>>;
		const candidates = rawRows
			.map((row, index) => ({
				index,
				unsupported: row?.unsupported === true,
				duplicate: row?.duplicate === true,
				alias: typeof row?.alias === "string" ? row.alias : "",
				username: typeof row?.username === "string" ? row.username : "",
				origins: Array.isArray(row?.origins) ? row.origins.filter((o): o is string => typeof o === "string") : [],
				fields: Array.isArray(row?.fields) ? row.fields.filter((f): f is string => typeof f === "string") : [],
				existing: Array.isArray(row?.existing)
					? (row.existing as Array<Record<string, unknown>>)
						.filter((e) => typeof e?.id === "string" && e.id && typeof e?.alias === "string" && e.alias)
						.map((e) => ({ id: e.id as string, alias: e.alias as string }))
					: [],
			}))
			.filter((r) => !r.unsupported && r.alias && (isSsh || r.origins.length > 0));
		if (!candidates.length) {
			await runVaultCtlCall("import_cancel", { preview: previewToken, ...auth }, opts).catch(() => undefined);
			if (!synced) {
				const retry = await ui.select({
					title: "No local matches found",
					prompt: `No matches in local ${everydayName} everyday Vault cache for ${origin ?? (query || (isSsh ? "all SSH candidates" : "all logins"))}.`,
					options: [
						{ value: "sync", label: "Sync latest from everyday Vault & retry" },
						{ value: "cancel", label: "Cancel" },
					],
				});
				if (retry === "sync" && !opts.signal?.aborted) {
					synced = true;
					continue;
				}
				return cancel();
			}
			return result("empty", `No importable ${isSsh ? "SSH items" : "logins"} matched in the ${everydayName} everyday Vault.`);
		}
		const chosenStr = await ui.select({
			title: isSsh ? `Import SSH item into ${profile}` : `Import into ${profile}`,
			prompt: isSsh
				? `Select an item to promote to SSH from ${everydayName} everyday Vault:`
				: `Select a login to copy from ${everydayName} everyday Vault (standard agents in ${profile} can use it for blind login):`,
			options: [
				...candidates.map((r) => {
					const acct = r.username && r.username !== r.alias ? ` (${r.username})` : "";
					const siteSuffix = origin === undefined && r.origins.length > 0 ? ` · ${r.origins.join(", ")}` : "";
					return {
						value: String(r.index),
						label: `${r.alias}${acct} [${formatFactors(r.fields)}]${siteSuffix}${r.duplicate ? " [dup]" : ""}`,
					};
				}),
				...(!synced ? [{ value: "sync", label: "↻ Sync latest from everyday Vault & refresh" }] : []),
				{ value: "cancel", label: "Cancel" },
			],
		});
		if (chosenStr === "sync" && !synced && !opts.signal?.aborted) {
			await runVaultCtlCall("import_cancel", { preview: previewToken, ...auth }, opts).catch(() => undefined);
			synced = true;
			continue;
		}
		const chosen = candidates.find((r) => String(r.index) === chosenStr);
		if (!chosen || opts.signal?.aborted) return cancelPreview();
		let sshOrigins: string[] | undefined;
		let sshHostKey: string | undefined;
		let sshPrivateKey: string | undefined;
		let sshPassphrase: string | undefined;
		let sshSudoSame: boolean | undefined;
		let sshSudoPassword: string | undefined;
		if (isSsh) {
			const defaultHostKey = suggestSshHostKey(chosen.origins);
			const defaultKeyPath = suggestSshIdentityFile(chosen.origins);
			const sshForm = await ui.form({
				title: "SSH item target, host key & auth",
				description: `Confirm approved ssh://<host>[:<port>] origins for "${chosen.alias}". Host key and private key path are auto-suggested locally when found; private keys stay encrypted inside Agent Vault.`,
				fields: [
					{ name: "origins", label: "SSH origins (comma-sep ssh://host[:port])", required: true, defaultValue: chosen.origins.join(",") },
					{ name: "host_key", label: "Pinned host key (optional SHA256:... or pubkey)", required: false, ...(defaultHostKey ? { defaultValue: defaultHostKey } : {}) },
					{ name: "private_key_path", label: "Private key file path (optional, e.g. ~/.ssh/id_ed25519)", required: false, ...(defaultKeyPath ? { defaultValue: defaultKeyPath } : {}) },
					{ name: "passphrase", label: "Private key passphrase (optional)", required: false, secret: true },
					{ name: "sudo_same_as_login", label: "Use login password for sudo (true/false)", required: false, defaultValue: "true" },
					{ name: "sudo_password", label: "Separate sudo password (optional)", required: false, secret: true },
				],
			});
			if (!sshForm || opts.signal?.aborted) return cancelPreview();
			sshOrigins = (sshForm.origins ?? "").split(",").map((s) => s.trim()).filter(Boolean);
			if (!sshOrigins.length) return cancelPreview();
			const hk = (sshForm.host_key ?? "").trim();
			if (hk) sshHostKey = hk;
			const keyPathRaw = (sshForm.private_key_path ?? "").trim();
			if (keyPathRaw) {
				const keyPath = keyPathRaw.startsWith("~/") ? resolve(homedir(), keyPathRaw.slice(2)) : resolve(keyPathRaw);
				try {
					sshPrivateKey = readFileSync(keyPath, "utf8");
				} catch {
					await runVaultCtlCall("import_cancel", { preview: previewToken, ...auth }, opts).catch(() => undefined);
					return result("error", `Could not read SSH private key file: ${keyPathRaw}`);
				}
				if (sshForm.passphrase) sshPassphrase = sshForm.passphrase;
			}
			const spw = sshForm.sudo_password ?? "";
			if (spw) {
				sshSudoPassword = spw;
				sshSudoSame = false;
			} else {
				const rawSame = (sshForm.sudo_same_as_login ?? "true").trim().toLowerCase();
				if (rawSame === "false" || rawSame === "no" || rawSame === "n") {
					sshSudoSame = false;
				} else {
					sshSudoSame = true;
				}
			}
		}
		let overrideAlias: string | undefined;
		let replaceId: string | undefined;
		if (chosen.duplicate) {
			if (chosen.existing.length > 0) {
				const dupChoice = await ui.select({
					title: "Existing login found",
					prompt: `An existing item in ${profile} already matches ${(sshOrigins ?? chosen.origins).join(", ")}. Replace it in place or save separately?`,
					options: [
						...chosen.existing.map((e) => ({
							value: `replace:${e.id}`,
							label: `Replace "${e.alias}" in place`,
						})),
						{ value: "separate", label: "Import as a separate item (enter new alias)" },
						{ value: "cancel", label: "Cancel" },
					],
				});
				if (!dupChoice || dupChoice === "cancel" || opts.signal?.aborted) {
					return cancelPreview();
				}
				if (dupChoice.startsWith("replace:")) {
					replaceId = dupChoice.slice("replace:".length);
				}
			}
			if (!replaceId) {
				const renamed = await ui.form({
					title: "Duplicate item — choose distinct alias",
					description: `Enter a new alias distinct from "${chosen.alias}" and any existing alias in ${profile}.`,
					fields: [{ name: "alias", label: "New alias", required: true }],
				});
				const nextAlias = renamed?.alias?.trim() ?? "";
				if (!renamed || !nextAlias || nextAlias.toLowerCase() === chosen.alias.toLowerCase() || opts.signal?.aborted) {
					return cancelPreview();
				}
				overrideAlias = nextAlias;
			}
		}
		const selection: Record<string, unknown> = { row: chosen.index };
		if (replaceId) selection.replace = replaceId;
		else if (overrideAlias) selection.alias = overrideAlias;
		if (sshOrigins) selection.origins = sshOrigins;
		if (sshHostKey) selection.host_key = sshHostKey;
		if (sshPrivateKey) selection.private_key = sshPrivateKey;
		if (sshPassphrase) selection.passphrase = sshPassphrase;
		if (sshSudoSame !== undefined) selection.sudo_same_as_login = sshSudoSame;
		if (sshSudoPassword) selection.sudo_password = sshSudoPassword;
		const committed = await runVaultCtlCall("import_commit", {
			preview: previewToken,
			selected: [selection],
			...auth,
		}, opts);
		if (!committed.ok || typeof committed.data?.imported !== "number" || committed.data.imported < 1) {
			return result("error", committed.error ?? "Import commit not confirmed. Check the vault before retrying.");
		}
		return result(
			"imported",
			replaceId
				? `Updated existing ${isSsh ? "SSH item" : "login"} from ${everydayName} everyday Vault in ${profile}.${isSsh ? "" : " Website sign-in not tested."}`
				: `Imported ${committed.data.imported} ${isSsh ? "SSH item" : "login"} from ${everydayName} everyday Vault into ${profile}.${isSsh ? "" : " Website sign-in not tested."}`,
			{ imported: committed.data.imported, replaced: Boolean(replaceId) },
		);
	}
}

function parseSshOriginHostPort(origin: string): { host: string; port: number } | null {
	const trimmed = origin.trim();
	if (!trimmed.startsWith("ssh://")) return null;
	const rest = trimmed.slice("ssh://".length);
	if (rest.startsWith("[")) {
		const close = rest.indexOf("]");
		if (close <= 1) return null;
		const host = rest.slice(1, close);
		const tail = rest.slice(close + 1);
		const port = tail.startsWith(":") ? Number(tail.slice(1)) : 22;
		return Number.isInteger(port) && port > 0 ? { host, port } : null;
	}
	const colon = rest.indexOf(":");
	if (colon === -1) return rest ? { host: rest, port: 22 } : null;
	const host = rest.slice(0, colon);
	const port = Number(rest.slice(colon + 1));
	return host && Number.isInteger(port) && port > 0 ? { host, port } : null;
}

function suggestSshHostKey(origins: string[]): string | undefined {
	for (const origin of origins) {
		const parsed = parseSshOriginHostPort(origin);
		if (!parsed) continue;
		const target = parsed.port === 22 ? parsed.host : `[${parsed.host}]:${parsed.port}`;
		try {
			const out = execFileSync("ssh-keygen", ["-F", target, "-l"], {
				encoding: "utf8",
				timeout: 2000,
				stdio: ["ignore", "pipe", "ignore"],
			});
			for (const tok of out.split(/\s+/)) {
				if (tok.startsWith("SHA256:")) return tok;
			}
		} catch {
			// Best-effort local known_hosts lookup.
		}
	}
	return undefined;
}

function suggestSshIdentityFile(origins: string[]): string | undefined {
	for (const origin of origins) {
		const parsed = parseSshOriginHostPort(origin);
		if (!parsed) continue;
		try {
			const out = execFileSync("ssh", ["-G", parsed.host], {
				encoding: "utf8",
				timeout: 2000,
				stdio: ["ignore", "pipe", "ignore"],
			});
			for (const line of out.split("\n")) {
				if (!line.startsWith("identityfile ")) continue;
				const raw = line.slice("identityfile ".length).trim();
				const expanded = raw.startsWith("~/") ? resolve(homedir(), raw.slice(2)) : resolve(raw);
				if (existsSync(expanded)) return expanded;
			}
		} catch {
			// Best-effort local ssh config lookup.
		}
	}
	return undefined;
}

// Never return the form or CLI diagnostics to either harness. A pending save
// and its authorization are a single Tyler transaction, not save + decide.
export async function runLoginWorkflow(
	action: "save_oauth" | "decide_request" | "update_login" | "import",
	defaults: Record<string, unknown>,
	ui: DecisionUI,
	opts: VaultRunnerOptions,
	reauth?: string,
): Promise<VaultOutcome> {
	const { profile } = opts;
	const stop = (status: string, text: string): VaultOutcome => ({ ok: false, text, details: { profile, status } });
	if (action === "import") {
		return importFromEverydayVault(defaults, ui, opts, reauth);
	}
	if (action === "update_login") {
		if (Object.keys(defaults).length) return stop("invalid_request", "The owner selects the login privately. Do not supply defaults.");
		return updateLogin(ui, opts, reauth);
	}
	const cancelled = () => stop("cancelled", "Cancelled. No decision submitted.");
	const auth = reauth === undefined ? {} : { reauth_password: reauth };
	let target: { id: string; origin: string; context: string; oauth: boolean } | undefined;
	if (action === "decide_request") {
		const id = defaults.request_id;
		if (Object.keys(defaults).some((key) => key !== "request_id") || (id !== undefined && (typeof id !== "string" || !id.trim()))) {
			return stop("invalid_request", "Only a non-empty request_id may be supplied for a decision.");
		}
		const result = reauth === undefined ? await runVaultCtlRead("requests", opts) : await runVaultCtlCall("requests", auth, opts);
		const queue = result.data?.requests;
		if (!result.ok || !Array.isArray(queue)) return stop("error", "Could not read pending requests.");
		const pending = queue.filter((r) => r && !r.decided);
		if (typeof id === "string" && pending.filter((r) => r.id === id).length !== 1) {
			return stop("stale", "That request is no longer pending. Check the original request status.");
		}
		if (!pending.length) return { ok: true, text: `No pending Agent Vault requests in ${profile}.`, details: { status: "empty", profile } };
		const selected = await chooseVaultDecision(pending, ui.select, id);
		if (!selected || opts.signal?.aborted) return cancelled();
		const { decision } = selected;
		if (decision !== "add_login" && decision !== "add_oauth") {
			const result = await runVaultCtlCall("decide", { ...selected, ...auth }, opts);
			if (!result.ok) return stop("error", "Decision not confirmed. Check the original request status.");
			return { ok: true, text: `Recorded decision "${decision}" for ${profile}.`, details: { status: "decided", profile, decision } };
		}
		const request = pending.find((r) => r.id === selected.id);
		target = {
			id: selected.id, origin: request.origin, oauth: decision === "add_oauth",
			context: `${request.name ?? request.agent} · login · ${request.origin}${request.resource ?? ""}`,
		};
	}
	const oauth = target?.oauth ?? true;
	const form = await ui.form({
		title: oauth ? "Save OAuth sign-in" : "Save password login",
		description: target?.context ?? "Use the application origin, not a provider authorization URL. Sign in only in Tyler.",
		fields: [
			{ name: "alias", label: "Alias", required: true },
			...(target ? [] : [{ name: "origin", label: "Application HTTPS origin", required: true }]),
			{ name: "username", label: oauth ? "Expected account email or ID" : "Username", required: true },
			...(oauth ? [
				{ name: "providers", label: "Provider HTTPS origins (comma-separated)" },
				{ name: "identity_path", label: "Account path", defaultValue: "/api/users/me", required: true },
				{ name: "identity_field", label: "Account field", defaultValue: "email", required: true },
			] : [
				...loginPasswordFields,
				{ name: "totp", label: "TOTP seed (optional)", secret: true },
			]),
		],
	});
	if (!form || opts.signal?.aborted) return cancelled();
	const providers = oauth && form.providers?.trim() ? form.providers.split(",").map((s) => s.trim()) : [];
	const origins = [target?.origin ?? form.origin?.trim(), ...providers];
	if (!origins.every(exactOrigin) || new Set(origins).size !== origins.length) {
		return stop("invalid_origin", "Use distinct HTTPS origins without paths, queries, or trailing slashes.");
	}
	const fields: Record<string, string> = { username: form.username.trim() };
	if (oauth) {
		fields.identity_path = form.identity_path.trim();
		fields.identity_field = form.identity_field.trim();
	} else {
		if (!passwordConfirmed(form)) return stop("mismatch", "Passwords did not match. Nothing saved.");
		fields.password = form.password;
		if (form.totp) fields.totp = form.totp;
	}
	const payload: Record<string, unknown> = { kind: oauth ? "oauth" : "login", alias: form.alias.trim(), origins, fields, ...auth };
	let decision: string | null = null;
	if (target) {
		decision = await ui.select({
			title: "Confirm save and permission",
			prompt: `${target.context}\nAccount: ${payload.alias}${providers.length ? `\nProviders: ${providers.join(", ")}` : ""}`,
			options: [
				{ value: "cancel", label: "Cancel" },
				{ value: "once", label: "Save and allow once" },
				...(oauth ? [{ value: "always", label: "Save and always allow this agent until revoked" }] : []),
			],
		});
		if (decision !== "once" && !(oauth && decision === "always")) return cancelled();
		payload[decision === "once" ? "allow_once" : "allow_always"] = target.id;
	}
	if (opts.signal?.aborted) return cancelled();
	const saved = await runVaultCtlCall("save", payload, opts);
	if (!saved.ok || typeof saved.data?.id !== "string" || !saved.data.id) return stop("error", "Save not confirmed. Check vault state before retrying.");
	return target
		? { ok: true, text: `Saved and allowed (${decision}). Check the original request status once; sign-in is not yet verified.`, details: { status: "decided", profile, decision } }
		: { ok: true, text: `Saved OAuth sign-in in ${profile}. No permission granted.`, details: { status: "saved", profile } };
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
		if (opts.signal?.aborted) {
			rejectPromise(new Error(`Command ${bin} aborted`));
			return;
		}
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

		child.stdin.on("error", () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			child.kill("SIGTERM");
			rejectPromise(new Error("Vault command input failed."));
		});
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

function sanitizeSafeCause(raw: string): string {
	const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? "";
	// Strip URL query strings so incidental query parameters are never surfaced.
	const withoutQuery = firstLine.replace(/\?[^\s"'<>]+/g, "");
	return withoutQuery.length > 180 ? `${withoutQuery.slice(0, 177)}...` : withoutQuery;
}

function classifyVaultCtlCallError(op: string, res: ExecResult): { error: string; unlockRejected?: boolean } {
	const line = (res.stderr.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "").trim();
	const msg = line.startsWith("tyler-vault-ctl:") ? line.slice("tyler-vault-ctl:".length).trim() : "";
	if (res.code === 1 && msg) {
		if (op === "unlock" && msg === "Unlock failed or vault data is damaged") {
			return {
				unlockRejected: true,
				error: "Unlock failed. Check your master password. The vault data may also be damaged.",
			};
		}
		if (op === "import_preview") {
			const invalidPw = /^Invalid everyday Vault \((work|personal)\) master password\.?$/.exec(msg);
			if (invalidPw || msg === "Invalid Agent Vault request") {
				const label = invalidPw ? ` (${invalidPw[1]})` : "";
				return {
					unlockRejected: true,
					error: `Invalid everyday Vault${label} master password.`,
				};
			}
			const notLoggedIn = /^Everyday Vault \((work|personal)\) (is not logged in|session expired)[^]*$/.exec(msg);
			if (notLoggedIn) {
				return {
					error: `Everyday Vault (${notLoggedIn[1]}) ${notLoggedIn[2]}; sign in via Tyler first.`,
				};
			}
			const syncFailed = /^Everyday Vault \((work|personal)\) sync failed:\s*(.+)$/.exec(msg);
			if (syncFailed) {
				return {
					error: `Everyday Vault (${syncFailed[1]}) sync failed: ${sanitizeSafeCause(syncFailed[2]!)}`,
				};
			}
			const unlockFailed = /^Everyday Vault \((work|personal)\) unlock failed:\s*(.+)$/.exec(msg);
			if (unlockFailed) {
				return {
					error: `Everyday Vault (${unlockFailed[1]}) unlock failed: ${sanitizeSafeCause(unlockFailed[2]!)}`,
				};
			}
			if (/^Everyday Vault \((work|personal)\) is not configured\.?$/.test(msg) || msg === "Everyday Vault is not configured.") {
				return { error: msg };
			}
			if (/^Everyday Vault \((work|personal)\) (is locked|locked before sync completed)\.?$/.test(msg)) {
				return { error: msg };
			}
			if (msg === "Agent Vault service unavailable") {
				return {
					error: "Everyday Vault sync/preview failed (Agent Vault service unavailable — restart Tyler daemon if running an older build).",
				};
			}
		}
		if (op === "submit_challenge") {
			if (
				msg === "Target tab not found." ||
				msg === "Target tab does not belong to an active desktop task." ||
				msg === "Target tab browser is not loaded." ||
				msg === "Desktop automation is not active for this profile." ||
				msg === "Timed out waiting for verification code fill confirmation." ||
				/^Target tab origin changed \([^)]+\); code not submitted\.$/.test(msg)
			) {
				return { error: msg };
			}
		}
		if (op === "decide_action") {
			const decideActionErrors: Record<string, string> = {
				"No matching pending approval.": "No matching pending approval.",
				"Approval prompt is no longer active.": "Approval prompt is no longer active.",
				"Approval nonce mismatch or prompt superseded.":
					"Approval nonce mismatch or prompt superseded.",
				"Timed out waiting for approved action result.":
					"Timed out waiting for approved action result.",
				"This approval prompt cannot be approved remotely; use Tyler's interactive prompt.":
					"This approval prompt cannot be approved remotely; use Tyler's interactive prompt.",
				"Only external agent approval prompts can be decided via decide_action.":
					"Only external agent approval prompts can be decided via decide_action.",
				"Agent Vault is locked": "Agent Vault is locked.",
				"Agent Vault is locked.": "Agent Vault is locked.",
			};
			if (decideActionErrors[msg]) {
				return { error: decideActionErrors[msg]! };
			}
		}
		const pinnedKnownErrors: Record<string, string> = {
			"Physical screen is locked; reauth_password is required.":
				"Physical screen is locked; reauth_password is required.",
			"Agent Vault is locked while the physical screen is locked (unattended mode is not unlocked); unlock an unattended vault first.":
				"Agent Vault is locked while the physical screen is locked (unattended mode is not unlocked); unlock an unattended vault first.",
			"Agent Vault reauth_password verification failed.":
				"Agent Vault reauth_password verification failed.",
			"Agent Vault status is unavailable; cannot verify screen lock state.":
				"Agent Vault status is unavailable; cannot verify screen lock state.",
			"Desktop screen lock monitor is unavailable; cannot verify screen lock state.":
				"Desktop screen lock monitor is unavailable; cannot verify screen lock state.",
			"Agent Vault is not created yet": "Agent Vault is not created yet.",
			"Agent Vault service unavailable": "Agent Vault service unavailable.",
			"Desktop secure storage is locked or unavailable": "Desktop secure storage is locked or unavailable.",
			"Desktop and unattended modes require a working screen lock monitor":
				"Desktop and unattended modes require a working screen lock monitor.",
			"Agent Vault storage unavailable or in use": "Agent Vault storage unavailable or in use.",
			"Unlock failed or vault data is damaged": "Unlock failed or vault data is damaged.",
		};
		if (pinnedKnownErrors[msg]) {
			return { error: pinnedKnownErrors[msg]! };
		}
		if (msg.startsWith("vault-admin.sock is not running") || msg.startsWith("timed out waiting for vault-admin.sock")) {
			return { error: "Tyler Agent Vault daemon is offline (vault-admin.sock unreachable)." };
		}
	}
	return { error: `Vault operation ${op} failed.` };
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
		if (res.code !== 0) {
			// Never relay arbitrary stderr from a secret-bearing call; only map
			// pinned, non-secret diagnostic messages so the user gets clear feedback.
			return { ok: false, ...classifyVaultCtlCallError(op, res) };
		}
		return parseJsonResult<T>(res, `tyler-vault-ctl call ${op}`);
	} finally {
		payloadBuf.fill(0);
	}
}

export async function unlockVault(
	opts: VaultRunnerOptions,
	reason: string,
	prompt: (spec: { title: string; profile: VaultProfile; label: string; reason: string }) => Promise<Buffer | null>,
): Promise<VaultOutcome> {
	const { profile, signal } = opts;
	const fail = (text: string, status = "error"): VaultOutcome => ({ ok: false, text, details: { status, profile } });
	const cancelled = () => fail("Unlock cancelled.", "cancelled");
	const limit = 3;
	let message = reason;
	for (let attempt = 1; attempt <= limit; attempt++) {
		if (signal?.aborted) return cancelled();
		const secret = await prompt({
			title: attempt === 1 ? "Unlock Agent Vault" : `Unlock failed · attempt ${attempt}/${limit}`,
			profile, label: "Master password", reason: message,
		});
		if (!secret) return cancelled();
		try {
			if (signal?.aborted) return cancelled();
			const call = runVaultCtlCall("unlock", { password: secret.toString("utf8") }, opts);
			secret.fill(0);
			const res = await call;
			if (signal?.aborted) return cancelled();
			if (res.unlockRejected) {
				message = `${res.error} Try again or press Esc to cancel.`;
				if (attempt === limit) return fail(`${res.error} Stopped after ${limit} attempts.`, "unlock_failed");
				continue;
			}
			if (!res.ok) return fail(`Could not unlock ${profile}. Check Tyler and the vault status before retrying.`);
			const status = await runVaultCtlRead("status", opts);
			const state = status.data;
			if (!status.ok || state?.profile !== profile || state.exists !== true
				|| !(state.locked === false || (state.mode === "unattended" && state.unattended_unlocked === true))) {
				return fail(`Could not verify that ${profile} is unlocked. Check the vault status.`);
			}
			return { ok: true, text: formatVaultSummary(state, profile), details: { status: "unlocked", profile } };
		} catch {
			return signal?.aborted ? cancelled() : fail(`Unlock could not be confirmed for ${profile}. Check Tyler and the vault status.`);
		} finally {
			secret.fill(0);
		}
	}
	return fail("Unlock failed.");
}

// Collect a one-time authentication challenge code (SMS, email, or ad-hoc OTP)
// inside a native masked TUI overlay and blind-fill it directly into a verified
// active desktop_task tab over vault-admin.sock. Never exposes the code to the
// LLM, chat transcript, or argv.
export async function submitChallenge(
	defaults: Record<string, unknown>,
	prompt: (spec: { title: string; profile: VaultProfile; label: string; reason: string }) => Promise<Buffer | null>,
	opts: VaultRunnerOptions,
): Promise<VaultOutcome> {
	const { profile, signal } = opts;
	const fail = (text: string, status = "error", extra?: Record<string, unknown>): VaultOutcome => ({
		ok: false,
		text,
		details: { status, profile, ...extra },
	});
	if (profile !== "automation-work" && profile !== "automation-personal") {
		return fail("submit_challenge requires automation-work or automation-personal.", "invalid_profile");
	}
	if (Object.keys(defaults).some((k) => k !== "tab_id" && k !== "origin" && k !== "prompt")) {
		return fail("Only defaults.tab_id, defaults.origin, and optional defaults.prompt are accepted for submit_challenge.", "invalid_request");
	}
	const rawTab = defaults.tab_id;
	if (typeof rawTab !== "number" || !Number.isInteger(rawTab) || rawTab < 1) {
		return fail("submit_challenge requires a positive integer defaults.tab_id.", "invalid_request");
	}
	if (!exactOrigin(defaults.origin)) {
		return fail("submit_challenge requires an exact HTTPS origin in defaults.origin.", "invalid_request");
	}
	const origin = defaults.origin;
	const rawPrompt = typeof defaults.prompt === "string" ? defaults.prompt.trim().replace(/\s+/g, " ") : "";
	const hint = rawPrompt.length > 160 ? `${rawPrompt.slice(0, 157)}...` : rawPrompt;
	const reason = hint
		? `${origin} (tab ${rawTab}) · ${hint}`
		: `Enter the one-time verification code for ${origin} (tab ${rawTab}).`;
	if (signal?.aborted) return fail("Challenge entry cancelled.", "cancelled");
	const secret = await prompt({
		title: "Verification Code Challenge",
		profile,
		label: "Verification code",
		reason,
	});
	if (!secret) return fail("Challenge entry cancelled.", "cancelled");
	let code = "";
	try {
		code = secret.toString("utf8").trim();
	} finally {
		secret.fill(0);
	}
	if (!code) return fail("Challenge entry cancelled.", "cancelled");
	if (code.length > 128) return fail("Verification code is too long (max 128 characters).", "invalid_request");
	if (signal?.aborted) return fail("Challenge entry cancelled.", "cancelled");
	const res = await runVaultCtlCall("submit_challenge", { tab_id: rawTab, origin, code }, opts);
	code = "";
	if (!res.ok) {
		return fail(res.error ?? "Failed to submit verification code.", "error", { tab_id: rawTab, origin });
	}
	const status = typeof res.data?.status === "string" ? res.data.status : "unknown";
	const filled = res.data?.filled === true;
	const submitted = res.data?.submitted === true;
	const paused = res.data?.paused === true;
	if (!filled) {
		return fail(
			`No visible verification code input found on tab ${rawTab} (${origin}). Use desktop_task handoff if the page needs manual interaction.`,
			"no_visible_fields",
			{ tab_id: rawTab, origin, paused },
		);
	}
	const pausedNote = paused ? " (desktop_task is still paused — click Resume in Tyler when ready)" : "";
	return {
		ok: true,
		text: submitted
			? `Verification code filled and submitted on tab ${rawTab} (${origin})${pausedNote}. Verify the resulting page with observe_page.`
			: `Verification code filled on tab ${rawTab} (${origin})${pausedNote}. Click the page submit button or verify with observe_page.`,
		details: { status, filled, submitted, paused, tab_id: rawTab, origin, profile },
	};
}

export async function createLogin(
	defaults: Record<string, unknown>,
	ui: {
		select: DecisionUI["select"];
		prompt: (opts: { title: string; profile: string; label: string; reason: string }) => Promise<Buffer | null>;
	},
	opts: VaultRunnerOptions,
	signal?: AbortSignal,
): Promise<VaultOutcome> {
	const profile = opts.profile;
	const fail = (text: string, status = "error", extra?: Record<string, unknown>): VaultOutcome => ({
		ok: false,
		text,
		details: { status, profile, ...extra },
	});
	if (profile !== "automation-work" && profile !== "automation-personal") {
		return fail("create_login requires automation-work or automation-personal.", "invalid_profile");
	}
	if (!exactOrigin(defaults.origin)) {
		return fail("create_login requires an exact HTTPS origin in defaults.origin.", "invalid_request");
	}
	const origin = defaults.origin;
	const username = typeof defaults.username === "string" ? defaults.username.trim() : "";
	if (!username) {
		return fail("create_login requires a non-empty defaults.username.", "invalid_request");
	}
	const alias = typeof defaults.alias === "string" && defaults.alias.trim()
		? defaults.alias.trim()
		: origin;
	const minLen = typeof defaults.min_len === "number" && Number.isInteger(defaults.min_len) ? defaults.min_len : undefined;
	const maxLen = typeof defaults.max_len === "number" && Number.isInteger(defaults.max_len) ? defaults.max_len : undefined;
	const policy = defaults.policy && typeof defaults.policy === "object" ? defaults.policy : undefined;
	const everydayName = profile === "automation-work" ? "work" : "personal";
	if (signal?.aborted) return fail("Create login cancelled.", "cancelled");

	const bounds = minLen || maxLen ? ` (${minLen ?? 12}-${maxLen ?? 256} chars)` : "";
	const choice = await ui.select({
		title: `Create Login · ${alias}`,
		prompt: `Generate a random password${bounds} for ${username} @ ${origin}. Where should it be saved?`,
		options: [
			{ value: "both", label: `Both ${everydayName} everyday Vault and ${profile} Agent Vault` },
			{ value: "agent", label: `${profile} Agent Vault only` },
			{ value: "everyday", label: `${everydayName} everyday Vault only` },
			{ value: "cancel", label: "Cancel" },
		],
	});
	if (!choice || choice === "cancel") return fail("Create login cancelled.", "cancelled");
	const saveAgent = choice === "both" || choice === "agent";
	const saveEveryday = choice === "both" || choice === "everyday";

	let everydayPassword: string | undefined;
	if (saveEveryday) {
		if (signal?.aborted) return fail("Create login cancelled.", "cancelled");
		const pwBuf = await ui.prompt({
			title: `Unlock ${everydayName} Everyday Vault`,
			profile,
			label: "Master password",
			reason: `Save the generated login for ${origin} (${username}) into your ${everydayName} everyday Vault.`,
		});
		if (!pwBuf) return fail("Create login cancelled.", "cancelled");
		try {
			everydayPassword = pwBuf.toString("utf8");
		} finally {
			pwBuf.fill(0);
		}
		if (!everydayPassword) return fail("Create login cancelled.", "cancelled");
	}

	const payload: Record<string, unknown> = {
		origin,
		username,
		alias,
		save_agent: saveAgent,
		save_everyday: saveEveryday,
	};
	if (minLen !== undefined) payload.min_len = minLen;
	if (maxLen !== undefined) payload.max_len = maxLen;
	if (policy !== undefined) payload.policy = policy;
	if (everydayPassword !== undefined) payload.everyday_password = everydayPassword;
	if (typeof defaults.sync === "boolean") payload.sync = defaults.sync;
	if (typeof defaults.notes === "string") payload.notes = defaults.notes;

	const res = await runVaultCtlCall("create_login", payload, opts);
	everydayPassword = undefined;
	if (!res.ok) {
		return fail(res.error ?? "Failed to create login.", "error", { origin, alias, username });
	}
	return {
		ok: true,
		text: `Created login for ${username} @ ${origin} (agent_saved=${Boolean(res.data?.agent_saved)}, everyday_saved=${Boolean(res.data?.everyday_saved)}).`,
		details: {
			status: "created",
			profile,
			origin,
			alias,
			username,
			agent_saved: Boolean(res.data?.agent_saved),
			agent_item_id: res.data?.agent_item_id ?? null,
			everyday_saved: Boolean(res.data?.everyday_saved),
			everyday_item_id: res.data?.everyday_item_id ?? null,
		},
	};
}

export async function listIdentities(
	defaults: Record<string, unknown>,
	prompt: (opts: { title: string; profile: string; label: string; reason: string }) => Promise<Buffer | null>,
	opts: VaultRunnerOptions,
	signal?: AbortSignal,
): Promise<VaultOutcome> {
	const profile = opts.profile;
	const fail = (text: string, status = "error"): VaultOutcome => ({
		ok: false,
		text,
		details: { status, profile },
	});
	if (profile !== "automation-work" && profile !== "automation-personal") {
		return fail("list_identities requires automation-work or automation-personal.", "invalid_profile");
	}
	const everydayName = profile === "automation-work" ? "work" : "personal";
	if (signal?.aborted) return fail("Cancelled.", "cancelled");
	const pwBuf = await prompt({
		title: `Unlock ${everydayName} Everyday Vault`,
		profile,
		label: "Master password",
		reason: `Read non-secret Identity items from your ${everydayName} everyday Vault.`,
	});
	if (!pwBuf) return fail("Cancelled.", "cancelled");
	let everydayPassword = "";
	try {
		everydayPassword = pwBuf.toString("utf8");
	} finally {
		pwBuf.fill(0);
	}
	const res = await runVaultCtlCall("list_everyday_identities", {
		everyday_password: everydayPassword,
		sync: defaults.sync === true,
	}, opts);
	everydayPassword = "";
	if (!res.ok) return fail(res.error ?? "Failed to list identities.");
	const identities = Array.isArray(res.data?.identities) ? res.data.identities : [];
	return {
		ok: true,
		text: identities.length === 0
			? `No Identity items found in ${everydayName} everyday Vault.`
			: `Found ${identities.length} Identity item(s) in ${everydayName} everyday Vault:\n${JSON.stringify(identities, null, 2)}`,
		details: { status: "ok", profile, identities },
	};
}

export async function listCards(
	defaults: Record<string, unknown>,
	prompt: (opts: { title: string; profile: string; label: string; reason: string }) => Promise<Buffer | null>,
	opts: VaultRunnerOptions,
	signal?: AbortSignal,
): Promise<VaultOutcome> {
	const profile = opts.profile;
	const fail = (text: string, status = "error"): VaultOutcome => ({
		ok: false,
		text,
		details: { status, profile },
	});
	if (profile !== "automation-work" && profile !== "automation-personal") {
		return fail("list_cards requires automation-work or automation-personal.", "invalid_profile");
	}
	const everydayName = profile === "automation-work" ? "work" : "personal";
	if (signal?.aborted) return fail("Cancelled.", "cancelled");
	const pwBuf = await prompt({
		title: `Unlock ${everydayName} Everyday Vault`,
		profile,
		label: "Master password",
		reason: `List non-secret Card metadata (brand/last4/expiry) from your ${everydayName} everyday Vault.`,
	});
	if (!pwBuf) return fail("Cancelled.", "cancelled");
	let everydayPassword = "";
	try {
		everydayPassword = pwBuf.toString("utf8");
	} finally {
		pwBuf.fill(0);
	}
	const res = await runVaultCtlCall("list_everyday_cards", {
		everyday_password: everydayPassword,
		sync: defaults.sync === true,
	}, opts);
	everydayPassword = "";
	if (!res.ok) return fail(res.error ?? "Failed to list cards.");
	const cards = Array.isArray(res.data?.cards) ? res.data.cards : [];
	return {
		ok: true,
		text: cards.length === 0
			? `No Card items found in ${everydayName} everyday Vault.`
			: `Found ${cards.length} Card item(s) in ${everydayName} everyday Vault:\n${JSON.stringify(cards, null, 2)}`,
		details: { status: "ok", profile, cards },
	};
}

export async function submitCard(
	defaults: Record<string, unknown>,
	ui: {
		select: DecisionUI["select"];
		form: DecisionUI["form"];
		prompt: (opts: { title: string; profile: string; label: string; reason: string }) => Promise<Buffer | null>;
	},
	opts: VaultRunnerOptions,
	signal?: AbortSignal,
): Promise<VaultOutcome> {
	const profile = opts.profile;
	const fail = (text: string, status = "error", extra?: Record<string, unknown>): VaultOutcome => ({
		ok: false,
		text,
		details: { status, profile, ...extra },
	});
	if (profile !== "automation-work" && profile !== "automation-personal") {
		return fail("submit_card requires automation-work or automation-personal.", "invalid_profile");
	}
	const rawTab = defaults.tab_id;
	if (typeof rawTab !== "number" || !Number.isInteger(rawTab) || rawTab < 1) {
		return fail("submit_card requires a positive integer defaults.tab_id.", "invalid_request");
	}
	if (!exactOrigin(defaults.origin)) {
		return fail("submit_card requires an exact HTTPS origin in defaults.origin.", "invalid_request");
	}
	const origin = defaults.origin;
	const everydayName = profile === "automation-work" ? "work" : "personal";
	if (signal?.aborted) return fail("Card entry cancelled.", "cancelled");

	const mode = await ui.select({
		title: "Payment Card Blind-Fill",
		prompt: `Blind-fill payment card on tab ${rawTab} (${origin}) without auto-submitting the order.`,
		options: [
			{ value: "vault", label: `Use saved card from ${everydayName} everyday Vault` },
			{ value: "manual", label: "Enter card details in masked form (one-shot)" },
			{ value: "cancel", label: "Cancel" },
		],
	});
	if (!mode || mode === "cancel") return fail("Card entry cancelled.", "cancelled");

	let res: VaultResult<Record<string, unknown>>;
	if (mode === "vault") {
		const pwBuf = await ui.prompt({
			title: `Unlock ${everydayName} Everyday Vault`,
			profile,
			label: "Master password",
			reason: `Select a saved card to blind-fill into ${origin} (tab ${rawTab}).`,
		});
		if (!pwBuf) return fail("Card entry cancelled.", "cancelled");
		let everydayPassword = "";
		try {
			everydayPassword = pwBuf.toString("utf8");
		} finally {
			pwBuf.fill(0);
		}
		const listed = await runVaultCtlCall("list_everyday_cards", {
			everyday_password: everydayPassword,
			sync: defaults.sync === true,
		}, opts);
		if (!listed.ok) {
			everydayPassword = "";
			return fail(listed.error ?? "Failed to list cards.");
		}
		const cards = (Array.isArray(listed.data?.cards) ? listed.data.cards : []) as Array<Record<string, unknown>>;
		if (cards.length === 0) {
			everydayPassword = "";
			return fail(`No Card items found in ${everydayName} everyday Vault.`, "empty");
		}
		const chosenId = await ui.select({
			title: "Select Payment Card",
			prompt: `Choose card to blind-fill on ${origin} (order will NOT be submitted):`,
			options: [
				...cards.map((c) => {
					const name = typeof c.name === "string" ? c.name : "Card";
					const brand = typeof c.brand === "string" ? ` · ${c.brand}` : "";
					const last4 = typeof c.last4 === "string" ? ` ••${c.last4}` : "";
					const exp = typeof c.exp_month === "string" && typeof c.exp_year === "string" ? ` (${c.exp_month}/${c.exp_year})` : "";
					return { value: String(c.id ?? ""), label: `${name}${brand}${last4}${exp}` };
				}),
				{ value: "cancel", label: "Cancel" },
			],
		});
		if (!chosenId || chosenId === "cancel") {
			everydayPassword = "";
			return fail("Card entry cancelled.", "cancelled");
		}
		res = await runVaultCtlCall("submit_card", {
			tab_id: rawTab,
			origin,
			card_id: chosenId,
			everyday_password: everydayPassword,
			sync: defaults.sync === true,
		}, opts);
		everydayPassword = "";
	} else {
		const values = await ui.form({
			title: "Masked Payment Card Entry",
			description: `One-shot blind-fill on ${origin} (tab ${rawTab}). Card is NOT stored and order is NOT submitted.`,
			fields: [
				{ name: "cardholder_name", label: "Cardholder name", required: true },
				{ name: "number", label: "Card number", secret: true, required: true },
				{ name: "exp_month", label: "Exp month (MM)", required: true },
				{ name: "exp_year", label: "Exp year (YYYY)", required: true },
				{ name: "code", label: "Security code (CVV)", secret: true, required: true },
			],
		});
		if (!values) return fail("Card entry cancelled.", "cancelled");
		res = await runVaultCtlCall("submit_card", {
			tab_id: rawTab,
			origin,
			cardholder_name: values.cardholder_name,
			number: values.number,
			exp_month: values.exp_month,
			exp_year: values.exp_year,
			code: values.code,
		}, opts);
	}
	if (!res.ok) {
		return fail(res.error ?? "Failed to blind-fill payment card.", "error", { tab_id: rawTab, origin });
	}
	const filled = res.data?.filled === true;
	if (!filled) {
		return fail(
			`No visible payment card inputs found on tab ${rawTab} (${origin}). Use desktop_task handoff if the card form is in a cross-origin iframe.`,
			"no_visible_fields",
			{ tab_id: rawTab, origin },
		);
	}
	return {
		ok: true,
		text: `Payment card blind-filled on tab ${rawTab} (${origin}) without submitting the order. Verify totals and submit only after explicit confirmation.`,
		details: { status: "filled", profile, tab_id: rawTab, origin, filled, count: res.data?.count ?? 0, submitted: false },
	};
}

const TTY_REQUIRED_RE = /tty_required|cannot open display|zenity.*(display|failed|unavailable)|screen is locked/i;

export function isTernPane(env: NodeJS.ProcessEnv = process.env): string | null {
	const value = env.TERN_PANE?.trim();
	return value ? value : null;
}

export function isTtyRequiredError(res: { ok: boolean; data?: Record<string, unknown>; error?: string }): boolean {
	if (res.data?.status === "tty_required") {
		return true;
	}
	return !res.ok && typeof res.error === "string" && TTY_REQUIRED_RE.test(res.error);
}

export function buildVaultCtlTtyArgs(
	action: string,
	defaults: Record<string, unknown> | undefined,
	opts: VaultRunnerOptions,
): string[] {
	if (defaults !== undefined) {
		assertNoSecretKeys(defaults);
	}
	const args = [...baseCtlArgs(opts), "--tty", "prompt", action];
	if (defaults && Object.keys(defaults).length > 0) {
		args.push("--defaults-json", JSON.stringify(defaults));
	}
	return args;
}

function shQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

function extractTernPaneId(stdout: string): string | null {
	const trimmed = stdout.trim();
	if (!trimmed) {
		return null;
	}
	try {
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
		const candidates = [
			parsed.id,
			parsed.pane_id,
			parsed.block_id,
			parsed.block,
			parsed.pane,
			parsed.paneId,
			parsed.blockId,
			(parsed.block as Record<string, unknown> | undefined)?.id,
			(parsed.pane as Record<string, unknown> | undefined)?.id,
		];
		for (const candidate of candidates) {
			if (typeof candidate === "string" && candidate.trim()) {
				return candidate.trim();
			}
		}
	} catch {
		// Fall back to a plain single-token pane ID.
	}
	return /^\S+$/.test(trimmed) ? trimmed : null;
}

export async function runVaultCtlPromptViaTern<T = Record<string, unknown>>(
	action: string,
	defaults: Record<string, unknown> | undefined,
	opts: VaultRunnerOptions,
): Promise<VaultResult<T>> {
	if (defaults !== undefined) {
		assertNoSecretKeys(defaults);
	}
	const paneId = isTernPane(opts.env);
	if (!paneId) {
		return { ok: false, error: "TERN_PANE is not set; cannot open a Tern split for masked TTY input." };
	}
	const bin = resolveVaultCtlBin(opts.vaultCtlBin);
	const ternBin = opts.ternBin?.trim() || "tern";
	const args = buildVaultCtlTtyArgs(action, defaults, opts);
	const timeoutMs = opts.timeoutMs ?? 120_000;
	const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));

	const dir = mkdtempSync(join(tmpdir(), "tyler-vault-tern-"));
	try {
		chmodSync(dir, 0o700);
		const outFile = join(dir, "out.json");
		const errFile = join(dir, "err.txt");
		const codeFile = join(dir, "exit.txt");
		const scriptPath = join(dir, "run.sh");
		const cmd = [bin, ...args].map(shQuote).join(" ");
		writeFileSync(
			scriptPath,
			`#!/bin/sh\n${cmd} > ${shQuote(outFile)} 2> ${shQuote(errFile)}\nstatus=$?\nprintf '%s' "$status" > ${shQuote(codeFile)}\nexit "$status"\n`,
			{ mode: 0o700 },
		);
		chmodSync(scriptPath, 0o700);

		const splitRes = await execCommand(
			ternBin,
			["split", paneId, "right", "--json", "--", scriptPath],
			{ env: opts.env, signal: opts.signal, timeoutMs: 15_000 },
		);
		if (splitRes.code !== 0) {
			const msg = splitRes.stderr.trim() || splitRes.stdout.trim() || `tern split exited with code ${splitRes.code}`;
			return { ok: false, error: msg };
		}

		const newPaneId = extractTernPaneId(splitRes.stdout);
		let fallbackCode = 1;
		if (newPaneId) {
			const waitRes = await execCommand(
				ternBin,
				["wait", newPaneId, "--until", "exit", "--timeout", String(timeoutSec)],
				{ env: opts.env, signal: opts.signal, timeoutMs: (timeoutSec + 5) * 1000 },
			);
			fallbackCode = waitRes.code ?? 1;
		} else {
			const deadline = Date.now() + timeoutMs;
			while (!existsSync(codeFile)) {
				if (opts.signal?.aborted) {
					return { ok: false, error: "Cancelled while waiting for Tern split." };
				}
				if (Date.now() >= deadline) {
					return { ok: false, error: "Timed out waiting for Tern split." };
				}
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 100);
				});
			}
		}

		const stdout = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
		const stderr = existsSync(errFile) ? readFileSync(errFile, "utf8") : "";
		let code = fallbackCode;
		if (existsSync(codeFile)) {
			const parsedCode = Number.parseInt(readFileSync(codeFile, "utf8").trim(), 10);
			if (Number.isFinite(parsedCode)) {
				code = parsedCode;
			}
		}
		return parseJsonResult<T>({ code, stdout, stderr }, `tyler-vault-ctl --tty prompt ${action}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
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
	if (opts.preferTernSplit && isTernPane(opts.env)) {
		return runVaultCtlPromptViaTern<T>(action, defaults, opts);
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
	const parsed = parseJsonResult<T>(res, `tyler-vault-ctl prompt ${action}`);
	if (isTtyRequiredError(parsed as { ok: boolean; data?: Record<string, unknown>; error?: string }) && isTernPane(opts.env)) {
		return runVaultCtlPromptViaTern<T>(action, defaults, opts);
	}
	return parsed;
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

export type ApprovalDecision = "deny" | "approve" | "approve_for_task";

export interface ApprovalPayload {
	request_id: number;
	approval_nonce?: string;
	profile?: string;
	tab_id?: number;
	kind?: string;
	origin?: string;
	effect?: string;
	summary?: string;
	reason?: string;
	display_lines: string[];
	allowed_decisions: ApprovalDecision[];
	is_financial: boolean;
	requires_reauth: boolean;
	expires_in_secs?: number;
}

export interface ParseApprovalPayloadOptions {
	requireStatus?: boolean;
	fallbackProfile?: VaultProfile;
}

export const REAUTH_REQUIRED_RE = /reauth_password is required/i;

const VALID_APPROVAL_DECISIONS = new Set<ApprovalDecision>(["deny", "approve", "approve_for_task"]);
const MAX_FALLBACK_DISPLAY_CHARS = 200;

function sanitizeDisplayLine(raw: string): string {
	return raw
		.replace(/[\t\r\n\u2028\u2029]+/g, " ")
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.trim();
}

function cleanLegacyDisplayValue(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const cleaned = sanitizeDisplayLine(raw);
	if (!cleaned) return undefined;
	const chars = Array.from(cleaned);
	if (chars.length <= MAX_FALLBACK_DISPLAY_CHARS) return cleaned;
	return `${chars.slice(0, MAX_FALLBACK_DISPLAY_CHARS - 1).join("")}…`;
}

export function buildFallbackApprovalDisplayLines(payload: {
	summary?: string;
	origin?: string;
	effect?: string;
	reason?: string;
}): string[] {
	const lines: string[] = [];
	lines.push(cleanLegacyDisplayValue(payload.summary) ?? "Action requires approval");
	const origin = cleanLegacyDisplayValue(payload.origin);
	if (origin) lines.push(`Origin: ${origin}`);
	const effect = cleanLegacyDisplayValue(payload.effect);
	if (effect) lines.push(`Effect: ${effect}`);
	const reason = cleanLegacyDisplayValue(payload.reason);
	if (reason) lines.push(`Reason: ${reason}`);
	return lines;
}

export function parseApprovalPayload(
	raw: unknown,
	opts: ParseApprovalPayloadOptions = {},
): ApprovalPayload | null {
	let obj: unknown = raw;
	if (typeof raw === "string") {
		try {
			obj = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
	const rec = obj as Record<string, unknown>;
	const requireStatus = opts.requireStatus ?? true;
	if (requireStatus) {
		if (rec.status !== "approval_required") return null;
	} else if (rec.status !== undefined && rec.status !== "approval_required") {
		return null;
	}

	const rawId = rec.request_id;
	const reqId =
		typeof rawId === "number"
			? rawId
			: typeof rawId === "string" && /^\d+$/.test(rawId.trim())
				? Number(rawId.trim())
				: NaN;
	if (!Number.isSafeInteger(reqId) || reqId <= 0) return null;

	const approval_nonce =
		typeof rec.approval_nonce === "string" && rec.approval_nonce.trim().length > 0
			? rec.approval_nonce
			: undefined;
	const profile =
		typeof rec.profile === "string" && rec.profile.trim().length > 0
			? rec.profile.trim()
			: opts.fallbackProfile;
	const tab_id =
		typeof rec.tab_id === "number" && Number.isInteger(rec.tab_id) ? rec.tab_id : undefined;
	const kind = typeof rec.kind === "string" ? rec.kind : undefined;
	const origin = typeof rec.origin === "string" ? rec.origin : undefined;
	const effect = typeof rec.effect === "string" ? rec.effect : undefined;
	const summary = typeof rec.summary === "string" ? rec.summary : undefined;
	const reason = typeof rec.reason === "string" ? rec.reason : undefined;
	const expires_in_secs =
		typeof rec.expires_in_secs === "number" && Number.isFinite(rec.expires_in_secs)
			? rec.expires_in_secs
			: undefined;

	const rawDisplayLines = Array.isArray(rec.display_lines)
		? rec.display_lines
				.filter((l): l is string => typeof l === "string")
				.map(sanitizeDisplayLine)
				.filter((l) => l.length > 0)
		: [];
	const display_lines =
		rawDisplayLines.length > 0
			? rawDisplayLines
			: buildFallbackApprovalDisplayLines({ summary, origin, effect, reason });

	let allowed_decisions: ApprovalDecision[];
	if (Array.isArray(rec.allowed_decisions)) {
		const seen = new Set<ApprovalDecision>();
		for (const item of rec.allowed_decisions) {
			if (typeof item === "string" && VALID_APPROVAL_DECISIONS.has(item as ApprovalDecision)) {
				seen.add(item as ApprovalDecision);
			}
		}
		if (seen.size === 0) {
			allowed_decisions = ["deny", "approve"];
		} else {
			allowed_decisions = ["deny", ...Array.from(seen).filter((d) => d !== "deny")];
		}
	} else {
		allowed_decisions = ["deny", "approve"];
	}

	return {
		request_id: reqId,
		approval_nonce,
		profile,
		tab_id,
		kind,
		origin,
		effect,
		summary,
		reason,
		display_lines,
		allowed_decisions,
		is_financial: rec.is_financial === true,
		requires_reauth: rec.requires_reauth === true,
		expires_in_secs,
	};
}

export function parseApprovalActionDefaults(
	defaults: Record<string, unknown>,
): { ok: true; requestId: number } | { ok: false; error: string } {
	if ("decision" in defaults && defaults.decision !== undefined) {
		return { ok: false, error: 'Never pass "decision" in defaults; the owner chooses in the overlay.' };
	}
	if ("scope" in defaults && defaults.scope !== undefined) {
		return { ok: false, error: 'Never pass "scope" in defaults; the owner chooses in the overlay.' };
	}
	const rawId = defaults.request_id;
	const reqId =
		typeof rawId === "number"
			? rawId
			: typeof rawId === "string" && /^\d+$/.test(rawId.trim())
				? Number(rawId.trim())
				: NaN;
	if (!Number.isSafeInteger(reqId) || reqId <= 0) {
		return { ok: false, error: "decide_action requires a positive integer defaults.request_id." };
	}
	return { ok: true, requestId: reqId };
}
