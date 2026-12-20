/**
 * In-OMP Tyler Agent Vault extension (`tyler_vault_status`, `tyler_vault_action`, `/tyler-vault`).
 *
 * Collects secrets and approvals inside native masked OMP TUI overlays (never in LLM context or argv).
 */

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	assertNoSecretKeys,
	formatVaultSummary,
	PAIR_CLIENTS,
	READ_OPS,
	resolveProfile,
	runVaultCtlCall,
	runVaultCtlPrompt,
	runVaultCtlRead,
	runVaultPair,
	VAULT_ACTIONS,
	type PairClient,
	type VaultAction,
	type VaultProfile,
	type VaultRunnerOptions,
} from "../../tyler-vault-ext/vault-core.ts";
import {
	createVaultConfirmOverlayView,
	createVaultFormOverlayView,
	createVaultMaskedOverlayView,
	createVaultSelectOverlayView,
	renderVaultToolCall,
	renderVaultToolResult,
} from "./overlay.tsx";

export interface VaultOutcome {
	ok: boolean;
	text: string;
	details: Record<string, unknown>;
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
		const res = await runVaultCtlRead(readOp, opts);
		if (!res.ok) {
			return { ok: false, text: res.error ?? "Failed to read Agent Vault.", details: { status: "error", profile } };
		}
		const text =
			readOp === "status"
				? formatVaultSummary(res.data ?? {}, profile)
				: JSON.stringify(res.data ?? {}, null, 2);
		return { ok: true, text, details: { status: "ok", profile, op: readOp, data: res.data } };
	}

	if (ctx.mode !== "tui" || !ctx.hasUI) {
		return {
			ok: false,
			text: `Agent Vault action "${params.action}" requires an interactive OMP TUI session (refused in non-interactive mode).`,
			details: { status: "unavailable", profile, action: params.action },
		};
	}

	const reason = params.reason?.trim() || `Perform Agent Vault action: ${params.action}`;
	const defaults = params.defaults ?? {};

	switch (params.action) {
		case "unlock": {
			const secret = await ctx.ui.custom<Buffer | null>(
				(ui, _theme, _kb, done) =>
					createVaultMaskedOverlayView(ui, { title: "Unlock Agent Vault", profile, label: "Master password", reason }, done),
				{ overlay: true, signal: params.signal },
			);
			if (!secret) return { ok: false, text: "Unlock cancelled.", details: { status: "cancelled", profile } };
			const password = secret.toString("utf8");
			secret.fill(0);
			const res = await runVaultCtlCall("unlock", { password }, opts);
			return res.ok
				? { ok: true, text: `Agent Vault (${profile}) unlocked.`, details: { status: "unlocked", profile } }
				: { ok: false, text: res.error ?? "Failed to unlock.", details: { status: "error", profile } };
		}
		case "create": {
			const res = await runVaultCtlPrompt("create", defaults, opts);
			return res.ok
				? { ok: true, text: `Agent Vault (${profile}) create workflow completed.`, details: { status: "ok", profile, data: res.data } }
				: { ok: false, text: res.error ?? "Failed to create Agent Vault.", details: { status: "error", profile } };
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
				(_ui, _theme, _kb, done) =>
					createVaultConfirmOverlayView(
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
				{ overlay: true, signal: params.signal },
			);
			if (!confirmed) return { ok: false, text: "Action cancelled.", details: { status: "cancelled", profile } };
			const res = await runVaultCtlCall(params.action, {}, opts);
			return res.ok
				? { ok: true, text: `${params.action} completed for ${profile}.`, details: { status: "ok", profile, data: res.data } }
				: { ok: false, text: res.error ?? `${params.action} failed.`, details: { status: "error", profile } };
		}
		case "save_item": {
			const form = await ctx.ui.custom<Record<string, string> | null>(
				(_ui, _theme, _kb, done) =>
					createVaultFormOverlayView(
						{
							title: "Save Login Item",
							profile,
							description: reason,
							fields: [
								{ name: "alias", label: "Alias", required: true, defaultValue: String(defaults.alias ?? "") },
								{ name: "origins", label: "Origins (comma-sep)", required: true, defaultValue: Array.isArray(defaults.origins) ? defaults.origins.join(",") : String(defaults.origins ?? "") },
								{ name: "username", label: "Username", required: true, defaultValue: String(defaults.username ?? "") },
								{ name: "password", label: "Password", secret: true, required: true },
								{ name: "totp", label: "TOTP seed (optional)", secret: true },
							],
						},
						done,
					),
				{ overlay: true, signal: params.signal },
			);
			if (!form) return { ok: false, text: "Save item cancelled.", details: { status: "cancelled", profile } };
			const origins = form.origins.split(",").map((s) => s.trim()).filter(Boolean);
			const fields: Record<string, string> = { username: form.username, password: form.password };
			if (form.totp) fields.totp = form.totp;
			const res = await runVaultCtlCall("save", { kind: "login", alias: form.alias, origins, fields }, opts);
			return res.ok
				? { ok: true, text: `Saved login item "${form.alias}" in ${profile}.`, details: { status: "saved", profile, alias: form.alias, id: res.data?.id } }
				: { ok: false, text: res.error ?? "Failed to save item.", details: { status: "error", profile } };
		}
		case "enroll_agent": {
			const form = await ctx.ui.custom<Record<string, string> | null>(
				(_ui, _theme, _kb, done) =>
					createVaultFormOverlayView(
						{
							title: "Register Agent",
							profile,
							description: "Enroll a new registered agent in Agent Vault.",
							fields: [{ name: "name", label: "Display name", required: true, defaultValue: String(defaults.name ?? "omp-agent") }],
						},
						done,
					),
				{ overlay: true, signal: params.signal },
			);
			if (!form) return { ok: false, text: "Enrollment cancelled.", details: { status: "cancelled", profile } };
			const res = await runVaultCtlCall("enroll", { name: form.name }, opts);
			if (!res.ok) return { ok: false, text: res.error ?? "Failed to enroll agent.", details: { status: "error", profile } };
			const agentId = typeof res.data?.agent === "string" ? res.data.agent : undefined;
			let pairMessage = "";
			if (agentId) {
				const shouldPair = await ctx.ui.custom<boolean>(
					(_ui, _theme, _kb, done) =>
						createVaultConfirmOverlayView(
							{
								title: "Pair OMP Client",
								profile,
								message: `Automatically pair OMP with this new ${profile} registration?`,
								confirmLabel: "pair OMP",
							},
							done,
						),
					{ overlay: true, signal: params.signal },
				);
				if (shouldPair) {
					const paired = await runVaultPair("omp", profile, agentId, opts);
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
			const clientChoice = (await ctx.ui.custom<string | null>(
				(_ui, _theme, _kb, done) =>
					createVaultSelectOverlayView(
						{
							title: "Pair Client",
							profile,
							prompt: "Select client to pair:",
							options: PAIR_CLIENTS.map((c) => ({ value: c, label: c })),
						},
						done,
					),
				{ overlay: true, signal: params.signal },
			)) as PairClient | null;
			if (!clientChoice) return { ok: false, text: "Pairing cancelled.", details: { status: "cancelled", profile } };
			const agentsRes = await runVaultCtlRead("agents", opts);
			const agents = Array.isArray(agentsRes.data?.agents) ? (agentsRes.data.agents as Array<Record<string, unknown>>) : [];
			if (agents.length === 0) {
				return { ok: false, text: `No registered agents found in ${profile}. Enroll one first.`, details: { status: "empty", profile } };
			}
			const regId = await ctx.ui.custom<string | null>(
				(_ui, _theme, _kb, done) =>
					createVaultSelectOverlayView(
						{
							title: "Select Registration",
							profile,
							options: agents.map((a) => ({ value: String(a.id ?? a.agent ?? ""), label: String(a.name ?? a.id ?? "agent") })),
						},
						done,
					),
				{ overlay: true, signal: params.signal },
			);
			if (!regId) return { ok: false, text: "Pairing cancelled.", details: { status: "cancelled", profile } };
			const paired = await runVaultPair(clientChoice, profile, regId, opts);
			return { ok: paired.ok, text: paired.message, details: { status: paired.ok ? "paired" : "error", profile, client: clientChoice } };
		}
		case "decide_request": {
			const reqRes = await runVaultCtlRead("requests", opts);
			const requests = Array.isArray(reqRes.data?.requests) ? (reqRes.data.requests as Array<Record<string, unknown>>) : [];
			if (requests.length === 0) {
				return { ok: true, text: `No pending Agent Vault requests in ${profile}.`, details: { status: "empty", profile } };
			}
			const reqId = await ctx.ui.custom<string | null>(
				(_ui, _theme, _kb, done) =>
					createVaultSelectOverlayView(
						{
							title: "Pending Requests",
							profile,
							options: requests.map((r) => ({ value: String(r.id ?? ""), label: `${String(r.operation ?? "request")} · ${String(r.origin ?? r.id ?? "")}` })),
						},
						done,
					),
				{ overlay: true, signal: params.signal },
			);
			if (!reqId) return { ok: false, text: "Decision cancelled.", details: { status: "cancelled", profile } };
			const decision = await ctx.ui.custom<string | null>(
				(_ui, _theme, _kb, done) =>
					createVaultSelectOverlayView(
						{
							title: "Request Decision",
							profile,
							options: [
								{ value: "once", label: "Allow once" },
								{ value: "task", label: "Allow for this task" },
								{ value: "always", label: "Always allow" },
								{ value: "deny", label: "Deny" },
							],
						},
						done,
					),
				{ overlay: true, signal: params.signal },
			);
			if (!decision) return { ok: false, text: "Decision cancelled.", details: { status: "cancelled", profile } };
			const payload: Record<string, unknown> = { id: reqId, decision };
			if (decision !== "deny") {
				const listRes = await runVaultCtlRead("list", opts);
				const items = Array.isArray(listRes.data?.items) ? (listRes.data.items as Array<Record<string, unknown>>) : [];
				if (items.length > 0) {
					const itemId = await ctx.ui.custom<string | null>(
						(_ui, _theme, _kb, done) =>
							createVaultSelectOverlayView(
								{
									title: "Select Account",
									profile,
									options: items.map((i) => ({ value: String(i.id ?? ""), label: String(i.alias ?? i.id ?? "item") })),
								},
								done,
							),
						{ overlay: true, signal: params.signal },
					);
					if (!itemId) return { ok: false, text: "Decision cancelled.", details: { status: "cancelled", profile } };
					payload.item = itemId;
				}
			}
			const res = await runVaultCtlCall("decide", payload, opts);
			return res.ok
				? { ok: true, text: `Recorded decision "${decision}" for request in ${profile}.`, details: { status: "decided", profile, decision } }
				: { ok: false, text: res.error ?? "Failed to decide request.", details: { status: "error", profile } };
		}
		case "revoke": {
			const agentsRes = await runVaultCtlRead("agents", opts);
			const grants = Array.isArray(agentsRes.data?.grants) ? (agentsRes.data.grants as Array<Record<string, unknown>>) : [];
			if (grants.length === 0) {
				return { ok: true, text: `No active grants in ${profile}.`, details: { status: "empty", profile } };
			}
			const grantId = await ctx.ui.custom<string | null>(
				(_ui, _theme, _kb, done) =>
					createVaultSelectOverlayView(
						{
							title: "Revoke Grant",
							profile,
							options: grants.map((g) => ({ value: String(g.id ?? ""), label: `${String(g.operation ?? "grant")} · ${String(g.origin ?? g.id ?? "")}` })),
						},
						done,
					),
				{ overlay: true, signal: params.signal },
			);
			if (!grantId) return { ok: false, text: "Revoke cancelled.", details: { status: "cancelled", profile } };
			const confirmed = await ctx.ui.custom<boolean>(
				(_ui, _theme, _kb, done) =>
					createVaultConfirmOverlayView({ title: "Confirm Revoke", profile, message: `Revoke grant ${grantId}?` }, done),
				{ overlay: true, signal: params.signal },
			);
			if (!confirmed) return { ok: false, text: "Revoke cancelled.", details: { status: "cancelled", profile } };
			const res = await runVaultCtlCall("revoke", { id: grantId }, opts);
			return res.ok
				? { ok: true, text: `Revoked grant in ${profile}.`, details: { status: "revoked", profile } }
				: { ok: false, text: res.error ?? "Failed to revoke grant.", details: { status: "error", profile } };
		}
		default: {
			const res = await runVaultCtlPrompt(params.action, defaults, opts);
			return res.ok
				? { ok: true, text: `Completed "${params.action}" workflow for ${profile}.`, details: { status: "ok", profile, data: res.data } }
				: { ok: false, text: res.error ?? `Failed "${params.action}".`, details: { status: "error", profile } };
		}
	}
}

export default function (pi: ExtensionAPI) {
	const z = pi.zod;

	pi.registerTool({
		name: "tyler_vault_status",
		label: "Tyler Agent Vault Status",
		loadMode: "essential",
		description: "Read non-secret Tyler Agent Vault state (status, items, agents, requests, activity, accounts, invitations, generation) for automation-work or automation-personal.",
		parameters: z.object({
			profile: z.enum(["work", "personal", "automation-work", "automation-personal"]).optional(),
			kind: z.enum(["status", "items", "agents", "requests", "activity", "accounts", "invitations", "generation"]).optional(),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const outcome = await runVaultAction(ctx, {
				action: (params.kind ?? "status") as VaultAction,
				profile: params.profile,
				signal,
			});
			return { content: [{ type: "text", text: outcome.text }], details: outcome.details, isError: !outcome.ok };
		},
		renderCall(args) {
			return renderVaultToolCall("tyler_vault_status", args);
		},
		renderResult(result) {
			return renderVaultToolResult(result);
		},
	});

	pi.registerTool({
		name: "tyler_vault_action",
		label: "Tyler Agent Vault Action",
		loadMode: "essential",
		description: "Initiate any Tyler Agent Vault management workflow via masked in-TUI modals (never pass secrets in defaults).",
		parameters: z.object({
			action: z.enum(VAULT_ACTIONS as unknown as [string, ...string[]]),
			profile: z.enum(["work", "personal", "automation-work", "automation-personal"]).optional(),
			reason: z.string().max(240).optional(),
			defaults: z.record(z.string(), z.unknown()).optional(),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const outcome = await runVaultAction(ctx, {
				action: params.action as VaultAction,
				profile: params.profile,
				reason: params.reason,
				defaults: params.defaults,
				signal,
			});
			return { content: [{ type: "text", text: outcome.text }], details: outcome.details, isError: !outcome.ok };
		},
		renderCall(args) {
			return renderVaultToolCall("tyler_vault_action", args);
		},
		renderResult(result) {
			return renderVaultToolResult(result);
		},
	});

	pi.registerCommand("tyler-vault", {
		description: "Manage Tyler Agent Vault (work/personal) directly inside OMP with masked overlays",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			let profile: string | undefined;
			let action = tokens[0];
			if (action === "work" || action === "personal" || action === "automation-work" || action === "automation-personal") {
				profile = action;
				action = tokens[1];
			}
			if (!action) {
				if (ctx.mode !== "tui" || !ctx.hasUI) {
					const out = await runVaultAction(ctx, { action: "status", profile });
					ctx.ui.notify(out.text, out.ok ? "info" : "error");
					return;
				}
				const prof = resolveProfile(ctx.cwd, profile);
				const picked = await ctx.ui.custom<string | null>(
					(_ui, _theme, _kb, done) =>
						createVaultSelectOverlayView(
							{
								title: "Tyler Agent Vault",
								profile: prof,
								options: [
									{ value: "status", label: "Status" },
									{ value: "unlock", label: "Unlock" },
									{ value: "lock", label: "Lock" },
									{ value: "create", label: "Create vault" },
									{ value: "save_item", label: "Add login item" },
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
					{ overlay: true },
				);
				if (!picked) return;
				action = picked;
			}
			const aliasMap: Record<string, VaultAction> = {
				items: "list",
				add: "save_item",
				enroll: "enroll_agent",
				decide: "decide_request",
				grants: "agents",
			};
			const resolvedAction = aliasMap[action] ?? (action as VaultAction);
			const out = await runVaultAction(ctx, { action: resolvedAction, profile });
			ctx.ui.notify(out.text, out.ok ? "info" : "error");
		},
	});
}
