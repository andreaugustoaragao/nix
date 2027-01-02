/**
 * In-Pi Tyler Agent Vault extension (`tyler_vault_status`, `tyler_vault_action`, `/tyler-vault`).
 *
 * Collects secrets and security-sensitive approvals exclusively inside native masked Pi TUI
 * overlays (falling back to `tyler-vault-ctl prompt` / `:agent-vault` when graphical recovery-key
 * display is required). Secrets never enter LLM context, tool arguments, or argv.
 */

import { readFileSync } from "node:fs";
import { hostname as osHostname, userInfo } from "node:os";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	assertNoSecretKeys,
	createLogin,
	listCards,
	listIdentities,
	loginPasswordFields,
	parseApprovalActionDefaults,
	parseApprovalPayload,
	passwordConfirmed,
	prepareLogin,
	REAUTH_REQUIRED_RE,
	runLoginWorkflow,
	submitCard,
	type VaultOutcome,
	formatVaultSummary,
	PAIR_CLIENTS,
	READ_OPS,
	resolveProfile,
	runVaultCtlCall,
	runVaultCtlPrompt,
	runVaultCtlRead,
	runVaultPair,
	submitChallenge,
	unlockVault,
	VAULT_ACTIONS,
	type PairClient,
	type VaultAction,
	type VaultProfile,
	type VaultRunnerOptions,
} from "../../tyler-vault-ext/vault-core.ts";
import {
	VaultConfirmOverlay,
	VaultFormOverlay,
	VaultMaskedOverlay,
	VaultSelectOverlay,
} from "./overlay.ts";
import {
	registerTylerApprovalHooks,
	resolveApprovalRequired,
} from "./approval.ts";

export type { VaultOutcome };

const OVERLAY_OPTS = {
	overlay: true,
	overlayOptions: {
		anchor: "center" as const,
		width: 82,
		maxHeight: "80%" as const,
		margin: 1,
	},
};

const VAULT_MODES = ["auto", "manual", "unattended", "desktop"] as const;
type VaultMode = (typeof VAULT_MODES)[number];

function buildModeOptions(
	screenLocked: boolean,
	preferredMode?: string,
	restrictWhenLocked = false,
): Array<{ value: VaultMode; label: string; detail?: string }> {
	const labels: Record<VaultMode, { label: string; detail: string }> = {
		auto: { label: "Auto", detail: "OS keyring auto-unlock; stays unlocked over SSH and screen lock" },
		manual: { label: "Manual", detail: "Password unlock each session" },
		unattended: { label: "Unattended", detail: "Password unlock; remains active while screen locked" },
		desktop: { label: "Desktop", detail: "Keyring unlock while screen is unlocked" },
	};
	const allowed: VaultMode[] =
		screenLocked && restrictWhenLocked ? ["auto", "unattended"] : [...VAULT_MODES];
	const pref = allowed.find((m) => m === preferredMode);
	const ordered = pref ? [pref, ...allowed.filter((m) => m !== pref)] : allowed;
	return ordered.map((value) => ({ value, ...labels[value] }));
}

async function checkScreenLocked(opts: VaultRunnerOptions): Promise<boolean> {
	const res = await runVaultCtlRead("status", opts);
	return res.ok && res.data?.screen_locked === true;
}

async function collectReauthPassword(
	ctx: ExtensionContext,
	profile: VaultProfile,
	reason: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const secret = await ctx.ui.custom<Buffer | null>(
		(tui, theme, _kb, done) =>
			new VaultMaskedOverlay(
				tui,
				theme,
				{
					title: "Re-authenticate Agent Vault",
					profile,
					label: "Master password",
					reason,
					signal,
				},
				done,
			),
		OVERLAY_OPTS,
	);
	if (!secret || secret.length === 0 || signal?.aborted) {
		if (secret) secret.fill(0);
		return null;
	}
	let password = "";
	try {
		password = secret.toString("utf8");
	} finally {
		secret.fill(0);
	}
	return password || null;
}

async function collectConfirmedPassword(
	ctx: ExtensionContext,
	profile: VaultProfile,
	title: string,
	description: string,
): Promise<string | null> {
	let currentDescription = description;
	while (true) {
		const form = await ctx.ui.custom<Record<string, string> | null>(
			(tui, theme, _kb, done) =>
				new VaultFormOverlay(
					tui,
					theme,
					{
						title,
						profile,
						description: currentDescription,
						fields: [
							{ name: "password", label: "Password", secret: true, required: true },
							{ name: "confirm_password", label: "Confirm password", secret: true, required: true },
						],
					},
					done,
				),
			OVERLAY_OPTS,
		);
		if (!form) return null;
		if (form.password === form.confirm_password) {
			return form.password;
		}
		currentDescription = `Passwords did not match. ${description}`;
	}
}

async function readVaultWithReauth(
	op: (typeof READ_OPS)[number],
	opts: VaultRunnerOptions,
	reauthPassword?: string,
) {
	if (reauthPassword !== undefined) {
		return runVaultCtlCall(op, { reauth_password: reauthPassword }, opts);
	}
	return runVaultCtlRead(op, opts);
}

function asReadOp(action: string): (typeof READ_OPS)[number] | null {
	if (action === "items") return "list";
	return (READ_OPS as readonly string[]).includes(action)
		? (action as (typeof READ_OPS)[number])
		: null;
}

export async function runVaultAction(
	ctx: ExtensionContext,
	params: {
		action: VaultAction;
		profile?: string;
		reason?: string;
		defaults?: Record<string, unknown>;
		signal?: AbortSignal;
		vaultCtlBin?: string;
		vaultPairBin?: string;
		env?: NodeJS.ProcessEnv;
		allowInteractiveReauth?: boolean;
	},
): Promise<VaultOutcome> {
	if (params.defaults !== undefined) {
		try {
			assertNoSecretKeys(params.defaults);
		} catch (err) {
			return {
				ok: false,
				text: err instanceof Error ? err.message : String(err),
				details: { status: "rejected_secret_arg" },
			};
		}
	}

	let profile: VaultProfile;
	try {
		profile = resolveProfile(ctx.cwd, params.profile);
	} catch (err) {
		return {
			ok: false,
			text: err instanceof Error ? err.message : String(err),
			details: { status: "invalid_profile" },
		};
	}

	const opts: VaultRunnerOptions = {
		profile,
		vaultCtlBin: params.vaultCtlBin,
		vaultPairBin: params.vaultPairBin,
		env: params.env,
		signal: params.signal,
	};

	const readOp = asReadOp(params.action);
	if (readOp) {
		let res = await runVaultCtlRead(readOp, opts);
		if (!res.ok && readOp !== "status" && params.allowInteractiveReauth && ctx.mode === "tui") {
			if (await checkScreenLocked(opts)) {
				const reauth = await collectReauthPassword(
					ctx,
					profile,
					`Screen is locked; enter your master password to read "${readOp}".`,
				);
				if (!reauth) {
					return { ok: false, text: "Re-authentication cancelled.", details: { status: "cancelled", profile } };
				}
				res = await runVaultCtlCall(readOp, { reauth_password: reauth }, opts);
			}
		}
		if (!res.ok) {
			return { ok: false, text: res.error ?? "Failed to read Agent Vault.", details: { status: "error", profile } };
		}
		const text =
			readOp === "status"
				? formatVaultSummary(res.data ?? {}, profile)
				: JSON.stringify(res.data ?? {}, null, 2);
		return { ok: true, text, details: { status: "ok", profile, op: readOp, data: res.data } };
	}

	if (params.action === "prepare_login" || params.action === "choose_login") {
		if (params.action === "prepare_login" && !params.profile?.trim()) {
			return { ok: false, text: "Specify the desktop task profile.", details: { status: "invalid_profile" } };
		}
		const interactive = ctx.mode === "tui";
		return prepareLogin(
			params.defaults ?? {},
			interactive ? (spec) => ctx.ui.custom<Record<string, string> | null>(
				(tui, theme, _kb, done) => new VaultFormOverlay(tui, theme, { ...spec, profile }, done),
				OVERLAY_OPTS,
			) : undefined,
			opts,
			interactive ? (spec) => ctx.ui.custom<string | null>(
				(tui, theme, _kb, done) => new VaultSelectOverlay(tui, theme, { ...spec, profile, signal: params.signal }, done),
				{ ...OVERLAY_OPTS, blocked: { kind: "auth", message: "Tyler Agent Vault" } },
			) : undefined,
			params.action === "choose_login",
			interactive ? (spec) => ctx.ui.custom<Buffer | null>(
				(tui, theme, _kb, done) => new VaultMaskedOverlay(tui, theme, spec, done),
				OVERLAY_OPTS,
			) : undefined,
		);
	}

	if (ctx.mode !== "tui") {
		return {
			ok: false,
			text: `Agent Vault action "${params.action}" requires an interactive Pi TUI session (refused in non-interactive mode).`,
			details: { status: "unavailable", profile, action: params.action },
		};
	}

	const reason = params.reason?.trim() || `Perform Agent Vault action: ${params.action}`;
	const defaults = params.defaults ?? {};

	switch (params.action) {
		case "unlock":
			return unlockVault(opts, reason, (spec) => ctx.ui.custom<Buffer | null>(
				(tui, theme, _kb, done) => new VaultMaskedOverlay(tui, theme, spec, done),
				OVERLAY_OPTS,
			));
		case "create": {
			const screenLocked = await checkScreenLocked(opts);
			const preferredMode =
				typeof defaults.mode === "string"
					? defaults.mode
					: screenLocked
						? "unattended"
						: "manual";
			const mode = await ctx.ui.custom<string | null>(
				(tui, theme, _kb, done) =>
					new VaultSelectOverlay(
						tui,
						theme,
						{
							title: "Create Agent Vault",
							profile,
							prompt: screenLocked
								? "Screen is locked: only unattended mode can be created remotely."
								: "Select unlock mode:",
							options: buildModeOptions(screenLocked, preferredMode, true),
						},
						done,
					),
				OVERLAY_OPTS,
			);
			if (!mode) return { ok: false, text: "Create cancelled.", details: { status: "cancelled", profile } };
			const payload: Record<string, unknown> = { mode };
			if (mode !== "desktop" && mode !== "auto") {
				const password = await collectConfirmedPassword(
					ctx,
					profile,
					"Set Vault Password",
					`Enter and confirm the master password for ${mode} mode.`,
				);
				if (!password) return { ok: false, text: "Create cancelled.", details: { status: "cancelled", profile } };
				payload.password = password;
			}
			const res = await runVaultCtlCall("create", payload, opts);
			return res.ok
				? {
						ok: true,
						text: `Agent Vault (${profile}) created in ${mode} mode. Recovery key is redacted from CLI output — view or rotate it via :agent-vault or \`tyler-vault-ctl --tty prompt replace_recovery\`.`,
						details: { status: "created", profile, mode, data: res.data },
					}
				: { ok: false, text: res.error ?? "Failed to create Agent Vault.", details: { status: "error", profile } };
		}
		case "mode": {
			const screenLocked = await checkScreenLocked(opts);
			const preferredMode = typeof defaults.mode === "string" ? defaults.mode : "unattended";
			const mode = await ctx.ui.custom<string | null>(
				(tui, theme, _kb, done) =>
					new VaultSelectOverlay(
						tui,
						theme,
						{
							title: "Change Unlock Mode",
							profile,
							prompt: "Select new unlock mode:",
							options: buildModeOptions(screenLocked, preferredMode, false),
						},
						done,
					),
				OVERLAY_OPTS,
			);
			if (!mode) return { ok: false, text: "Mode change cancelled.", details: { status: "cancelled", profile } };
			const payload: Record<string, unknown> = { mode };
			if (mode !== "desktop" && mode !== "auto") {
				const password = await collectConfirmedPassword(
					ctx,
					profile,
					"Set Mode Password",
					`Enter and confirm the password for ${mode} mode.`,
				);
				if (!password) return { ok: false, text: "Mode change cancelled.", details: { status: "cancelled", profile } };
				payload.password = password;
			}
			if (screenLocked) {
				const reauth = await collectReauthPassword(
					ctx,
					profile,
					`Screen is locked; enter your current master password to change mode to "${mode}".`,
				);
				if (!reauth) return { ok: false, text: "Mode change cancelled.", details: { status: "cancelled", profile } };
				payload.reauth_password = reauth;
			}
			const res = await runVaultCtlCall("mode", payload, opts);
			return res.ok
				? { ok: true, text: `Agent Vault (${profile}) mode changed to "${mode}".`, details: { status: "ok", profile, mode, data: res.data } }
				: { ok: false, text: res.error ?? "Failed to change mode.", details: { status: "error", profile } };
		}
		case "lock": {
			const res = await runVaultCtlCall("lock", {}, opts);
			return res.ok
				? { ok: true, text: `Agent Vault (${profile}) locked.`, details: { status: "locked", profile } }
				: { ok: false, text: res.error ?? "Failed to lock.", details: { status: "error", profile } };
		}
		case "lockdown":
		case "enroll_builtin": {
			const confirmed = await ctx.ui.custom<boolean>(
				(tui, theme, _kb, done) =>
					new VaultConfirmOverlay(
						tui,
						theme,
						{
							title: params.action === "lockdown" ? "Emergency Lockdown" : "Enable Built-in Agent",
							profile,
							message:
								params.action === "lockdown"
									? "Lock down Agent Vault and terminate all registered agent sessions?"
									: "Enable the built-in Tyler agent for this Agent Vault profile?",
						},
						done,
					),
				OVERLAY_OPTS,
			);
			if (!confirmed) return { ok: false, text: "Action cancelled.", details: { status: "cancelled", profile } };
			const payload: Record<string, unknown> = {};
			if (params.action === "enroll_builtin" && (await checkScreenLocked(opts))) {
				const reauth = await collectReauthPassword(
					ctx,
					profile,
					"Screen is locked; enter your master password to enable the built-in agent.",
				);
				if (!reauth) return { ok: false, text: "Action cancelled.", details: { status: "cancelled", profile } };
				payload.reauth_password = reauth;
			}
			const res = await runVaultCtlCall(params.action, payload, opts);
			return res.ok
				? { ok: true, text: `${params.action} completed for ${profile}.`, details: { status: "ok", profile, data: res.data } }
				: { ok: false, text: res.error ?? `${params.action} failed.`, details: { status: "error", profile } };
		}
		case "save_item": {
			const screenLocked = await checkScreenLocked(opts);
			const kind = defaults.kind === "ssh" ? "ssh" : defaults.kind === "sudo" ? "sudo" : "login";
			if (defaults.kind !== undefined && defaults.kind !== "login" && defaults.kind !== "ssh" && defaults.kind !== "sudo") {
				return { ok: false, text: 'Unsupported item kind (use "login", "ssh", or "sudo").', details: { status: "invalid_kind", profile } };
			}
			if (kind === "sudo") {
				const defaultOrigin =
					typeof defaults.origin === "string" && defaults.origin.trim()
						? defaults.origin.trim()
						: Array.isArray(defaults.origins) && typeof defaults.origins[0] === "string"
							? defaults.origins[0]
							: `sudo://${osHostname()}`;
				const defaultUser =
					typeof defaults.username === "string" && defaults.username.trim()
						? defaults.username.trim()
						: userInfo().username;
				const defaultAlias =
					typeof defaults.alias === "string" && defaults.alias.trim()
						? defaults.alias.trim()
						: `${osHostname()}-sudo`;
				const form = await ctx.ui.custom<Record<string, string> | null>(
					(tui, theme, _kb, done) =>
						new VaultFormOverlay(
							tui,
							theme,
							{
								title: "Save Local Sudo Item",
								profile,
								description: `Save this host's local sudo password in Tyler Agent Vault for bounded elevation leases. ${reason}`,
								fields: [
									{ name: "alias", label: "Sudo alias", required: true, defaultValue: defaultAlias },
									{ name: "origin", label: "Host origin (sudo://<hostname>)", required: true, defaultValue: defaultOrigin },
									{ name: "username", label: "Linux username", required: true, defaultValue: defaultUser },
									...loginPasswordFields,
								],
							},
							done,
						),
					OVERLAY_OPTS,
				);
				if (!form) return { ok: false, text: "Save local sudo item cancelled.", details: { status: "cancelled", profile } };
				if (!passwordConfirmed(form)) {
					return { ok: false, text: "Passwords did not match; sudo item was not saved.", details: { status: "invalid_request", profile } };
				}
				const alias = (form.alias ?? "").trim();
				const origin = (form.origin ?? "").trim();
				const username = (form.username ?? "").trim();
				const password = form.password ?? "";
				if (!alias || !/^sudo:\/\/[^\s/:?#@]+$/.test(origin) || !username || /\s/.test(username) || !password) {
					return { ok: false, text: "Valid alias, canonical sudo://<hostname>, username (no spaces), and password are required.", details: { status: "invalid_request", profile } };
				}
				const payload: Record<string, unknown> = {
					kind: "sudo",
					alias,
					origins: [origin],
					fields: { username, password },
				};
				if (screenLocked) {
					const reauth = await collectReauthPassword(
						ctx,
						profile,
						`Screen is locked; enter your master password to save sudo item "${alias}".`,
					);
					if (!reauth) return { ok: false, text: "Save local sudo item cancelled.", details: { status: "cancelled", profile } };
					payload.reauth_password = reauth;
				}
				const res = await runVaultCtlCall("save", payload, opts);
				return res.ok
					? { ok: true, text: `Saved local sudo item "${alias}" (${origin}) in ${profile}.`, details: { status: "saved", profile, kind: "sudo", alias, id: res.data?.id } }
					: { ok: false, text: res.error ?? "Failed to save local sudo item.", details: { status: "error", profile } };
			}
			if (kind === "ssh") {
				const form = await ctx.ui.custom<Record<string, string> | null>(
					(tui, theme, _kb, done) =>
						new VaultFormOverlay(
							tui,
							theme,
							{
								title: "Save SSH Item",
								profile,
								description: `Save an SSH host credential for vault-brokered access. Provide a password and/or private key file path. ${reason}`,
								fields: [
									{ name: "alias", label: "SSH alias", required: true, defaultValue: String(defaults.alias ?? "") },
									{ name: "origins", label: "SSH origins (comma-sep ssh://host[:port])", required: true, defaultValue: Array.isArray(defaults.origins) ? defaults.origins.join(",") : String(defaults.origins ?? "") },
									{ name: "username", label: "SSH username", required: true, defaultValue: String(defaults.username ?? "") },
									{ name: "password", label: "SSH password (optional)", secret: true },
									{ name: "private_key_path", label: "Private key file path (optional)" },
									{ name: "passphrase", label: "Private key passphrase (optional)", secret: true },
									{ name: "sudo_password", label: "Sudo/enable password (optional)", secret: true },
									{ name: "totp", label: "TOTP seed (optional)", secret: true },
									{ name: "host_key", label: "Pinned host key (optional SHA256:... or pubkey)", defaultValue: String(defaults.host_key ?? "") },
								],
							},
							done,
						),
					OVERLAY_OPTS,
				);
				if (!form) return { ok: false, text: "Save SSH item cancelled.", details: { status: "cancelled", profile } };
				const alias = (form.alias ?? "").trim();
				const origins = (form.origins ?? "").split(",").map((s) => s.trim()).filter(Boolean);
				const username = (form.username ?? "").trim();
				if (!alias || !origins.length || !username) {
					return { ok: false, text: "Alias, at least one SSH origin, and username are required.", details: { status: "invalid_request", profile } };
				}
				const password = form.password ?? "";
				const keyPath = (form.private_key_path ?? "").trim();
				let privateKey = "";
				if (keyPath) {
					try {
						privateKey = readFileSync(keyPath, "utf8");
					} catch (err) {
						return { ok: false, text: `Failed to read private key file: ${err instanceof Error ? err.message : String(err)}`, details: { status: "error", profile } };
					}
				}
				if (!password && !privateKey) {
					return { ok: false, text: "At least one of SSH password or private key file path is required.", details: { status: "invalid_request", profile } };
				}
				const fields: Record<string, string> = { username };
				if (password) fields.password = password;
				if (privateKey) {
					fields.private_key = privateKey;
					if (form.passphrase) fields.passphrase = form.passphrase;
				}
				if (form.sudo_password) fields.sudo_password = form.sudo_password;
				if (form.totp) fields.totp = form.totp;
				const hostKey = (form.host_key ?? "").trim();
				if (hostKey) fields.host_key = hostKey;
				const payload: Record<string, unknown> = { kind: "ssh", alias, origins, fields };
				if (screenLocked) {
					const reauth = await collectReauthPassword(
						ctx,
						profile,
						`Screen is locked; enter your master password to save SSH item "${alias}".`,
					);
					if (!reauth) return { ok: false, text: "Save SSH item cancelled.", details: { status: "cancelled", profile } };
					payload.reauth_password = reauth;
				}
				const res = await runVaultCtlCall("save", payload, opts);
				return res.ok
					? { ok: true, text: `Saved SSH item "${alias}" in ${profile}.`, details: { status: "saved", profile, kind: "ssh", alias, id: res.data?.id } }
					: { ok: false, text: res.error ?? "Failed to save SSH item.", details: { status: "error", profile } };
			}
			const form = await ctx.ui.custom<Record<string, string> | null>(
				(tui, theme, _kb, done) =>
					new VaultFormOverlay(
						tui,
						theme,
						{
							title: "Save Login Item",
							profile,
							description: `Shared with standard desktop agents in this profile. Only approve trusted credential origins. ${reason}`,
							fields: [
								{ name: "alias", label: "Alias", required: true, defaultValue: String(defaults.alias ?? "") },
								{ name: "origins", label: "Origins (comma-sep)", required: true, defaultValue: Array.isArray(defaults.origins) ? defaults.origins.join(",") : String(defaults.origins ?? "") },
								{ name: "username", label: "Username", required: true, defaultValue: String(defaults.username ?? "") },
								...loginPasswordFields,
								{ name: "totp", label: "TOTP seed (optional)", secret: true },
								{ name: "mode", label: "Mode (web_app or blank)", defaultValue: String(defaults.mode ?? "web_app") },
							],
						},
						done,
					),
				OVERLAY_OPTS,
			);
			if (!form) return { ok: false, text: "Save item cancelled.", details: { status: "cancelled", profile } };
			if (!passwordConfirmed(form)) return { ok: false, text: "Passwords did not match. Nothing saved.", details: { status: "mismatch", profile } };
			const mode = (form.mode ?? "").trim();
			if (mode && mode !== "web_app") {
				return { ok: false, text: 'Invalid login mode (use "web_app" or leave blank).', details: { status: "invalid_mode", profile } };
			}
			const origins = form.origins.split(",").map((s) => s.trim()).filter(Boolean);
			const fields: Record<string, string> = { username: form.username, password: form.password };
			if (form.totp) fields.totp = form.totp;
			if (mode === "web_app") fields.mode = "web_app";
			const payload: Record<string, unknown> = { kind: "login", alias: form.alias, origins, fields };
			if (screenLocked) {
				const reauth = await collectReauthPassword(
					ctx,
					profile,
					`Screen is locked; enter your master password to save "${form.alias}".`,
				);
				if (!reauth) return { ok: false, text: "Save item cancelled.", details: { status: "cancelled", profile } };
				payload.reauth_password = reauth;
			}
			const res = await runVaultCtlCall("save", payload, opts);
			return res.ok
				? { ok: true, text: `Saved login item "${form.alias}" in ${profile}.`, details: { status: "saved", profile, alias: form.alias, id: res.data?.id } }
				: { ok: false, text: res.error ?? "Failed to save item.", details: { status: "error", profile } };
		}
		case "enroll_agent": {
			const screenLocked = await checkScreenLocked(opts);
			const form = await ctx.ui.custom<Record<string, string> | null>(
				(tui, theme, _kb, done) =>
					new VaultFormOverlay(
						tui,
						theme,
						{
							title: "Register Agent",
							profile,
							description: "Enroll a new registered agent in Agent Vault.",
							fields: [{ name: "name", label: "Display name", required: true, defaultValue: String(defaults.name ?? "pi-agent") }],
						},
						done,
					),
				OVERLAY_OPTS,
			);
			if (!form) return { ok: false, text: "Enrollment cancelled.", details: { status: "cancelled", profile } };
			const payload: Record<string, unknown> = { name: form.name };
			if (screenLocked) {
				const reauth = await collectReauthPassword(
					ctx,
					profile,
					`Screen is locked; enter your master password to enroll "${form.name}".`,
				);
				if (!reauth) return { ok: false, text: "Enrollment cancelled.", details: { status: "cancelled", profile } };
				payload.reauth_password = reauth;
			}
			const res = await runVaultCtlCall("enroll", payload, opts);
			if (!res.ok) return { ok: false, text: res.error ?? "Failed to enroll agent.", details: { status: "error", profile } };
			const agentId = typeof res.data?.agent === "string" ? res.data.agent : undefined;
			let pairMessage = "";
			if (agentId) {
				const shouldPair = await ctx.ui.custom<boolean>(
					(tui, theme, _kb, done) =>
						new VaultConfirmOverlay(
							tui,
							theme,
							{
								title: "Pair Pi Client",
								profile,
								message: `Automatically pair Pi with this new ${profile} registration?`,
								confirmLabel: "pair Pi",
							},
							done,
						),
					OVERLAY_OPTS,
				);
				if (shouldPair) {
					const paired = await runVaultPair("pi", profile, agentId, opts);
					pairMessage = ` ${paired.message}`;
				}
			}
			return {
				ok: true,
				text: `Enrolled agent "${form.name}" in ${profile}.${pairMessage}`,
				details: { status: "enrolled", profile, agent: agentId },
			};
		}
		case "pair": {
			const screenLocked = await checkScreenLocked(opts);
			const clientChoice = (await ctx.ui.custom<string | null>(
				(tui, theme, _kb, done) =>
					new VaultSelectOverlay(
						tui,
						theme,
						{
							title: "Pair Client",
							profile,
							prompt: "Select client to pair:",
							options: PAIR_CLIENTS.map((c) => ({ value: c, label: c })),
						},
						done,
					),
				OVERLAY_OPTS,
			)) as PairClient | null;
			if (!clientChoice) return { ok: false, text: "Pairing cancelled.", details: { status: "cancelled", profile } };
			let reauth: string | undefined;
			if (screenLocked) {
				const pw = await collectReauthPassword(
					ctx,
					profile,
					"Screen is locked; enter your master password to list registered agents.",
				);
				if (!pw) return { ok: false, text: "Pairing cancelled.", details: { status: "cancelled", profile } };
				reauth = pw;
			}
			const agentsRes = await readVaultWithReauth("agents", opts, reauth);
			const agents = Array.isArray(agentsRes.data?.agents) ? (agentsRes.data.agents as Array<Record<string, unknown>>) : [];
			if (agents.length === 0) {
				return { ok: false, text: `No registered agents found in ${profile}. Enroll one first.`, details: { status: "empty", profile } };
			}
			const regId = await ctx.ui.custom<string | null>(
				(tui, theme, _kb, done) =>
					new VaultSelectOverlay(
						tui,
						theme,
						{
							title: "Select Registration",
							profile,
							options: agents.map((a) => ({
								value: String(a.id ?? a.agent ?? ""),
								label: String(a.name ?? a.id ?? "agent"),
							})),
						},
						done,
					),
				OVERLAY_OPTS,
			);
			if (!regId) return { ok: false, text: "Pairing cancelled.", details: { status: "cancelled", profile } };
			const paired = await runVaultPair(clientChoice, profile, regId, opts);
			return { ok: paired.ok, text: paired.message, details: { status: paired.ok ? "paired" : "error", profile, client: clientChoice } };
		}
		case "import":
		case "update_login":
		case "save_oauth":
		case "decide_request": {
			let reauth: string | undefined;
			if (await checkScreenLocked(opts)) {
				const pw = await collectReauthPassword(
					ctx,
					profile,
					"Screen is locked; re-authenticate to manage Agent Vault sign-ins.",
				);
				if (!pw) return { ok: false, text: "Cancelled.", details: { status: "cancelled", profile } };
				reauth = pw;
			}
			return runLoginWorkflow(params.action, defaults, {
				select: (spec) => ctx.ui.custom<string | null>(
					(tui, theme, _kb, done) => new VaultSelectOverlay(tui, theme, { ...spec, profile }, done),
					OVERLAY_OPTS,
				),
				form: (spec) => ctx.ui.custom<Record<string, string> | null>(
					(tui, theme, _kb, done) => new VaultFormOverlay(tui, theme, { ...spec, profile }, done),
					OVERLAY_OPTS,
				),
			}, opts, reauth);
		}
		case "decide_action": {
			const parsed = parseApprovalActionDefaults(defaults);
			if (!parsed.ok) {
				return { ok: false, text: parsed.error, details: { status: "invalid_args", profile } };
			}
			const expectedRequestId = parsed.requestId;
			let reauthPassword: string | undefined;
			try {
				const status = await runVaultCtlRead("status", opts).catch(() => ({
					ok: false as const,
					data: undefined,
					error: undefined,
				}));
				if (
					status.ok &&
					status.data?.screen_locked === true &&
					status.data?.unattended_unlocked === true
				) {
					const pw = await collectReauthPassword(
						ctx,
						profile,
						`Screen is locked; enter your master password to inspect and decide browser approval #${expectedRequestId}.`,
						params.signal,
					);
					if (!pw) {
						return {
							ok: false,
							text: "Approval cancelled.",
							details: { status: "cancelled", profile, request_id: expectedRequestId },
						};
					}
					reauthPassword = pw;
				}
				let pendingRes =
					reauthPassword !== undefined
						? await runVaultCtlCall("pending_approval", { reauth_password: reauthPassword }, opts)
						: await runVaultCtlRead("pending_approval", opts);
				if (
					!pendingRes.ok &&
					reauthPassword === undefined &&
					REAUTH_REQUIRED_RE.test(pendingRes.error ?? "")
				) {
					const pw = await collectReauthPassword(
						ctx,
						profile,
						`Screen is locked; enter your master password to inspect and decide browser approval #${expectedRequestId}.`,
						params.signal,
					);
					if (!pw) {
						return {
							ok: false,
							text: "Approval cancelled.",
							details: { status: "cancelled", profile, request_id: expectedRequestId },
						};
					}
					reauthPassword = pw;
					pendingRes = await runVaultCtlCall(
						"pending_approval",
						{ reauth_password: reauthPassword },
						opts,
					);
				}
				if (!pendingRes.ok) {
					return {
						ok: false,
						text: pendingRes.error ?? "Failed to read pending browser approval.",
						details: { status: "error", profile, request_id: expectedRequestId },
					};
				}
				const rawPending = pendingRes.data?.pending;
				if (!rawPending || typeof rawPending !== "object" || Array.isArray(rawPending)) {
					return {
						ok: false,
						text: "No pending browser approval prompt is active.",
						details: { status: "empty", profile, request_id: expectedRequestId },
					};
				}
				const authoritative = parseApprovalPayload(rawPending, {
					requireStatus: false,
					fallbackProfile: profile,
				});
				if (!authoritative) {
					return {
						ok: false,
						text: "pending_approval response missing valid request_id.",
						details: { status: "error", profile, request_id: expectedRequestId },
					};
				}
				if (authoritative.request_id !== expectedRequestId) {
					return {
						ok: false,
						text: `Pending browser approval request_id (${authoritative.request_id}) does not match defaults.request_id (${expectedRequestId}).`,
						details: { status: "mismatch", profile, request_id: expectedRequestId },
					};
				}
				const outcome = await resolveApprovalRequired(
					ctx,
					authoritative,
					{
						vaultCtlBin: params.vaultCtlBin,
						env: params.env,
						precollectedReauth: reauthPassword,
					},
					params.signal,
				);
				if (!outcome.handled) {
					return {
						ok: false,
						text: "Interactive TUI required to decide Tyler browser action approval.",
						details: { status: "ui_required", profile, request_id: authoritative.request_id },
					};
				}
				return {
					ok: outcome.ok,
					text: outcome.text,
					details: {
						status: outcome.ok ? outcome.decision : "error",
						profile,
						request_id: authoritative.request_id,
						decision: outcome.decision,
					},
				};
			} catch (err) {
				return {
					ok: false,
					text: params.signal?.aborted
						? "Approval cancelled."
						: err instanceof Error
							? err.message
							: "Failed to decide browser approval.",
					details: {
						status: params.signal?.aborted ? "cancelled" : "error",
						profile,
						request_id: expectedRequestId,
					},
				};
			} finally {
				reauthPassword = undefined;
			}
		}
		case "clear_action_grants": {
			let res = await runVaultCtlCall("clear_action_grants", {}, opts);
			if (!res.ok && REAUTH_REQUIRED_RE.test(res.error ?? "")) {
				const reauth = await collectReauthPassword(
					ctx,
					profile,
					"Screen is locked; enter your master password to clear Tyler action grants.",
					params.signal,
				);
				if (!reauth) {
					return { ok: false, text: "Clear action grants cancelled.", details: { status: "cancelled", profile } };
				}
				res = await runVaultCtlCall("clear_action_grants", { reauth_password: reauth }, opts);
			}
			return res.ok
				? { ok: true, text: `Cleared Tyler action grants in ${profile}.`, details: { status: "cleared", profile, data: res.data } }
				: { ok: false, text: res.error ?? "Failed to clear Tyler action grants.", details: { status: "error", profile } };
		}
		case "submit_challenge":
			return submitChallenge(defaults, (spec) => ctx.ui.custom<Buffer | null>(
				(tui, theme, _kb, done) => new VaultMaskedOverlay(tui, theme, spec, done),
				OVERLAY_OPTS,
			), opts);
		case "create_login":
			return createLogin(
				defaults,
				{
					select: async ({ title, prompt, options }) =>
						ctx.ui.custom<string | null>(
							(tui, theme, _kb, done) =>
								new VaultSelectOverlay(tui, theme, { title, profile, prompt, options }, done),
							OVERLAY_OPTS,
						),
					prompt: async (p) =>
						ctx.ui.custom<Buffer | null>(
							(tui, theme, _kb, done) => new VaultMaskedOverlay(tui, theme, p, done),
							OVERLAY_OPTS,
						),
				},
				opts,
			);
		case "list_identities":
			return listIdentities(
				defaults,
				async (p) =>
					ctx.ui.custom<Buffer | null>(
						(tui, theme, _kb, done) => new VaultMaskedOverlay(tui, theme, p, done),
						OVERLAY_OPTS,
					),
				opts,
			);
		case "list_cards":
			return listCards(
				defaults,
				async (p) =>
					ctx.ui.custom<Buffer | null>(
						(tui, theme, _kb, done) => new VaultMaskedOverlay(tui, theme, p, done),
						OVERLAY_OPTS,
					),
				opts,
			);
		case "submit_card":
			return submitCard(
				defaults,
				{
					select: async ({ title, prompt, options }) =>
						ctx.ui.custom<string | null>(
							(tui, theme, _kb, done) =>
								new VaultSelectOverlay(tui, theme, { title, profile, prompt, options }, done),
							OVERLAY_OPTS,
						),
					form: async (cfg) =>
						ctx.ui.custom<Record<string, string> | null>(
							(tui, theme, _kb, done) =>
								new VaultFormOverlay(tui, theme, { title: cfg.title, profile, description: cfg.description, fields: cfg.fields }, done),
							OVERLAY_OPTS,
						),
					prompt: async (p) =>
						ctx.ui.custom<Buffer | null>(
							(tui, theme, _kb, done) => new VaultMaskedOverlay(tui, theme, p, done),
							OVERLAY_OPTS,
						),
				},
				opts,
			);
		case "sudo_leases": {
			const res = await runVaultCtlCall("sudo_leases", {}, opts);
			if (!res.ok) return { ok: false, text: res.error ?? "Failed to list sudo leases.", details: { status: "error", profile } };
			const tasks = Array.isArray(res.data?.tasks) ? (res.data.tasks as Array<Record<string, unknown>>) : [];
			const grants = Array.isArray(res.data?.grants) ? (res.data.grants as Array<Record<string, unknown>>) : [];
			const pending = Array.isArray(res.data?.pending) ? (res.data.pending as Array<Record<string, unknown>>) : [];
			const lines: string[] = [];
			for (const t of tasks) {
				const scopes = Array.isArray(t.scopes)
					? (t.scopes as Array<Record<string, unknown>>).map((s) => `${String(s.origin ?? "")} ${String(s.resource ?? "")}`).join(", ")
					: "";
				lines.push(`task ${String(t.task ?? "")} (${String(t.agent ?? "")}): ${scopes}`);
			}
			for (const g of grants) {
				lines.push(`grant ${String(g.id ?? "")} [${String(g.rule ?? "")}] ${String(g.agent ?? "")}: ${String(g.origin ?? "")} ${String(g.resource ?? "")}`);
			}
			for (const p of pending) {
				lines.push(`pending ${String(p.id ?? "")} (${String(p.agent ?? "")}): ${String(p.origin ?? "")} ${String(p.resource ?? "")}`);
			}
			return {
				ok: true,
				text: lines.length ? `Local sudo leases (${profile}):\n${lines.join("\n")}` : `No active local sudo leases in ${profile}.`,
				details: { status: "ok", profile, tasks: tasks.length, grants: grants.length, pending: pending.length },
			};
		}
		case "sudo_revoke": {
			const screenLocked = await checkScreenLocked(opts);
			let reauth: string | undefined;
			if (screenLocked) {
				const pw = await collectReauthPassword(ctx, profile, "Screen is locked; enter your master password to revoke local sudo leases.");
				if (!pw) return { ok: false, text: "Sudo revoke cancelled.", details: { status: "cancelled", profile } };
				reauth = pw;
			}
			const listPayload: Record<string, unknown> = reauth !== undefined ? { reauth_password: reauth } : {};
			const listRes = await runVaultCtlCall("sudo_leases", listPayload, opts);
			if (!listRes.ok) return { ok: false, text: listRes.error ?? "Failed to read sudo leases.", details: { status: "error", profile } };
			const tasks = Array.isArray(listRes.data?.tasks) ? (listRes.data.tasks as Array<Record<string, unknown>>) : [];
			const grants = Array.isArray(listRes.data?.grants) ? (listRes.data.grants as Array<Record<string, unknown>>) : [];
			const options: Array<{ value: string; label: string }> = [
				{ value: "all:", label: "Revoke ALL local sudo leases & grants" },
				...tasks.map((t) => ({ value: `task:${String(t.task ?? "")}`, label: `Task ${String(t.task ?? "")} (${String(t.agent ?? "")})` })),
				...grants.map((g) => ({ value: `grant:${String(g.id ?? "")}`, label: `Grant ${String(g.id ?? "")} [${String(g.rule ?? "")}] ${String(g.resource ?? "")}` })),
			];
			const picked = await ctx.ui.custom<string | null>(
				(tui, theme, _kb, done) => new VaultSelectOverlay(tui, theme, { title: "Revoke Local Sudo Lease", profile, options }, done),
				OVERLAY_OPTS,
			);
			if (!picked) return { ok: false, text: "Sudo revoke cancelled.", details: { status: "cancelled", profile } };
			const payload: Record<string, unknown> = reauth !== undefined ? { reauth_password: reauth } : {};
			if (picked.startsWith("task:")) payload.task = picked.slice(5);
			else if (picked.startsWith("grant:")) payload.grant_id = picked.slice(6);
			const res = await runVaultCtlCall("sudo_revoke", payload, opts);
			return res.ok
				? { ok: true, text: `Revoked local sudo lease(s) in ${profile}.`, details: { status: "revoked", profile, data: res.data } }
				: { ok: false, text: res.error ?? "Failed to revoke sudo lease.", details: { status: "error", profile } };
		}
		case "revoke": {
			const screenLocked = await checkScreenLocked(opts);
			let reauth: string | undefined;
			if (screenLocked) {
				const pw = await collectReauthPassword(
					ctx,
					profile,
					"Screen is locked; enter your master password to revoke a grant.",
				);
				if (!pw) return { ok: false, text: "Revoke cancelled.", details: { status: "cancelled", profile } };
				reauth = pw;
			}
			const agentsRes = await readVaultWithReauth("agents", opts, reauth);
			const grants = Array.isArray(agentsRes.data?.grants) ? (agentsRes.data.grants as Array<Record<string, unknown>>) : [];
			if (grants.length === 0) {
				return { ok: true, text: `No active grants in ${profile}.`, details: { status: "empty", profile } };
			}
			const grantId = await ctx.ui.custom<string | null>(
				(tui, theme, _kb, done) =>
					new VaultSelectOverlay(
						tui,
						theme,
						{
							title: "Revoke Grant",
							profile,
							options: grants.map((g) => ({
								value: String(g.id ?? ""),
								label: `${String(g.operation ?? "grant")} · ${String(g.origin ?? g.id ?? "")}`,
							})),
						},
						done,
					),
				OVERLAY_OPTS,
			);
			if (!grantId) return { ok: false, text: "Revoke cancelled.", details: { status: "cancelled", profile } };
			const confirmed = await ctx.ui.custom<boolean>(
				(tui, theme, _kb, done) =>
					new VaultConfirmOverlay(tui, theme, { title: "Confirm Revoke", profile, message: `Revoke grant ${grantId}?` }, done),
				OVERLAY_OPTS,
			);
			if (!confirmed) return { ok: false, text: "Revoke cancelled.", details: { status: "cancelled", profile } };
			const payload: Record<string, unknown> = { id: grantId };
			if (reauth !== undefined) payload.reauth_password = reauth;
			const res = await runVaultCtlCall("revoke", payload, opts);
			return res.ok
				? { ok: true, text: `Revoked grant in ${profile}.`, details: { status: "revoked", profile } }
				: { ok: false, text: res.error ?? "Failed to revoke grant.", details: { status: "error", profile } };
		}
		default: {
			// Delegate remaining complex multi-step workflows (mode, grant, sharing, import, backup, restore, replace_recovery, etc.)
			// cleanly to tyler-vault-ctl prompt (zenity or :agent-vault fallback).
			const res = await runVaultCtlPrompt(params.action, defaults, opts);
			return res.ok
				? { ok: true, text: `Completed "${params.action}" workflow for ${profile}.`, details: { status: "ok", profile, data: res.data } }
				: { ok: false, text: res.error ?? `Failed "${params.action}".`, details: { status: "error", profile } };
		}
	}
}

export default function (pi: ExtensionAPI) {
	registerTylerApprovalHooks(pi);
	pi.registerTool({
		name: "tyler_vault_status",
		label: "Tyler Agent Vault Status",
		description: "Read non-secret Tyler Agent Vault state.",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		parameters: Type.Object({
			profile: Type.Optional(
				StringEnum(["work", "personal", "automation-work", "automation-personal"] as const),
			),
			kind: Type.Optional(
				StringEnum([
					"status",
					"items",
					"agents",
					"requests",
					"pending_approval",
					"action_grants",
					"activity",
					"accounts",
					"invitations",
					"generation",
				] as const),
			),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const outcome = await runVaultAction(ctx, {
				action: (params.kind ?? "status") as VaultAction,
				profile: params.profile as string | undefined,
				signal,
				allowInteractiveReauth: false,
			});
			return {
				content: [{ type: "text", text: outcome.text }],
				details: outcome.details,
				isError: !outcome.ok,
			};
		},
		renderCall(args, theme) {
			const kind = typeof args.kind === "string" ? args.kind : "status";
			const prof = typeof args.profile === "string" ? args.profile : "auto";
			return new Text(theme.fg("accent", theme.bold("tyler_vault_status ")) + theme.fg("text", `${kind} (${prof})`), 0, 0);
		},
		renderResult(result, _opts, theme) {
			const first = result.content[0];
			const body = first && first.type === "text" ? first.text : "";
			return new Text(theme.fg(result.isError ? "error" : "success", body), 0, 0);
		},
	});

	pi.registerTool({
		name: "tyler_vault_action",
		label: "Tyler Agent Vault Action",
		description:
			"Interactive Tyler Agent Vault actions (never pass secrets or decisions). " +
			"prepare_login: {origin, step} on explicit profile; on handoff_required use desktop_task handoff. " +
			"submit_challenge: {tab_id, origin, prompt?} blind-fills OTP in masked overlay. " +
			"import supports defaults.kind:'ssh'; save_item supports defaults.kind:'ssh'|'sudo'; sudo_leases/sudo_revoke manage local sudo leases; update_login takes no defaults; decide_request: {request_id} then check original request once after decision (no polling; report expiry upward immediately); decide_action: {request_id} for browser approval_required.",
		parameters: Type.Object({
			action: StringEnum(VAULT_ACTIONS),
			profile: Type.Optional(
				StringEnum(["work", "personal", "automation-work", "automation-personal"] as const),
			),
			reason: Type.Optional(Type.String({ maxLength: 240 })),
			defaults: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const outcome = await runVaultAction(ctx, {
				action: params.action as VaultAction,
				profile: params.profile as string | undefined,
				reason: params.reason,
				defaults: params.defaults as Record<string, unknown> | undefined,
				signal,
				allowInteractiveReauth: true,
			});
			return {
				content: [{ type: "text", text: outcome.text }],
				details: outcome.details,
				isError: !outcome.ok,
			};
		},
		renderCall(args, theme) {
			const action = typeof args.action === "string" ? args.action : "status";
			return new Text(theme.fg("accent", theme.bold("tyler_vault_action ")) + theme.fg("text", action), 0, 0);
		},
		renderResult(result, _opts, theme) {
			const first = result.content[0];
			const body = first && first.type === "text" ? first.text : "";
			return new Text(theme.fg(result.isError ? "error" : "success", body), 0, 0);
		},
	});

	pi.registerCommand("tyler-vault", {
		description: "Manage Tyler Agent Vault (work/personal) directly inside Pi with masked overlays",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			let profile: string | undefined;
			let action = tokens[0] as string | undefined;
			if (action === "work" || action === "personal" || action === "automation-work" || action === "automation-personal") {
				profile = action;
				action = tokens[1];
			}
			if (!action) {
				if (ctx.mode !== "tui") {
					const out = await runVaultAction(ctx, { action: "status", profile });
					ctx.ui.notify(out.text, out.ok ? "info" : "error");
					return;
				}
				const prof = resolveProfile(ctx.cwd, profile);
				const picked = await ctx.ui.custom<string | null>(
					(tui, theme, _kb, done) =>
						new VaultSelectOverlay(
							tui,
							theme,
							{
								title: "Tyler Agent Vault",
								profile: prof,
								options: [
									{ value: "status", label: "Status" },
									{ value: "unlock", label: "Unlock" },
									{ value: "lock", label: "Lock" },
									{ value: "create", label: "Create vault" },
									{ value: "mode", label: "Change unlock mode" },
									{ value: "save_item", label: "Add login item" },
									{ value: "save_ssh", label: "Add SSH item" },
									{ value: "save_sudo", label: "Add local sudo item" },
									{ value: "sudo_leases", label: "List active local sudo leases" },
									{ value: "sudo_revoke", label: "Revoke local sudo leases" },
									{ value: "import", label: "Import login from everyday Vault" },
									{ value: "import_ssh", label: "Import SSH item from everyday Vault" },
									{ value: "update_login", label: "Update saved password or TOTP seed" },
									{ value: "choose_login", label: "Choose or clear shared desktop account" },
									{ value: "save_oauth", label: "Add OAuth sign-in" },
									{ value: "enroll_agent", label: "Register & pair agent" },
									{ value: "pair", label: "Pair existing client" },
									{ value: "decide_request", label: "Pending requests" },
									{ value: "revoke", label: "Revoke grant" },
									{ value: "activity", label: "Activity log" },
									{ value: "lockdown", label: "Emergency lockdown" },
								],
							},
							done,
						),
					OVERLAY_OPTS,
				);
				if (!picked) return;
				action = picked;
			}
			const aliasMap: Record<string, VaultAction> = {
				items: "list",
				add: "save_item",
				save_ssh: "save_item",
				save_sudo: "save_item",
				import_ssh: "import",
				enroll: "enroll_agent",
				decide: "decide_request",
				grants: "agents",
			};
			const resolvedAction = aliasMap[action] ?? (action as VaultAction);
			const defaults =
				action === "save_ssh" || action === "import_ssh"
					? { kind: "ssh" }
					: action === "save_sudo"
						? { kind: "sudo" }
						: undefined;
			const out = await runVaultAction(ctx, { action: resolvedAction, profile, defaults, allowInteractiveReauth: true });
			ctx.ui.notify(out.text, out.ok ? "info" : "error");
		},
	});
}
