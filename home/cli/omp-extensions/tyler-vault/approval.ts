import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	buildFallbackApprovalDisplayLines,
	parseApprovalPayload,
	REAUTH_REQUIRED_RE,
	resolveProfile,
	runVaultCtlCall,
	runVaultCtlRead,
	type ApprovalDecision,
	type ApprovalPayload,
	type VaultProfile,
} from "../../tyler-vault-ext/vault-core.ts";
import { withTernBlockedStatus } from "./controller.ts";
import { createVaultMaskedOverlayView, createVaultSelectOverlayView } from "./overlay.tsx";

export { REAUTH_REQUIRED_RE, type ApprovalDecision, type ApprovalPayload };

const DECIDE_ACTION_TIMEOUT_MS = 35_000;
const TYLER_CALL_TOOL_RE = /^mcp__tyler(?:_tyler|__tyler)?_call$/;

export function isTylerCallToolName(name: string | undefined): boolean {
	return typeof name === "string" && (name === "mcp__tyler_call" || TYLER_CALL_TOOL_RE.test(name));
}

function resolveApprovalProfile(cwd: string | undefined, raw: string | undefined): VaultProfile {
	const baseCwd = cwd || process.cwd();
	try {
		return resolveProfile(baseCwd, raw);
	} catch {
		return resolveProfile(baseCwd);
	}
}

async function isScreenLocked(opts: {
	profile: VaultProfile;
	vaultCtlBin?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
}): Promise<boolean> {
	try {
		const status = await runVaultCtlRead("status", opts);
		return status.ok && status.data?.screen_locked === true;
	} catch {
		return false;
	}
}

async function withMaskedReauthPassword<T>(
	ctx: ExtensionContext,
	spec: {
		title: string;
		profile: VaultProfile;
		reason: string;
		blockedMsg?: string;
		signal?: AbortSignal;
	},
	submit: (password: string) => Promise<T>,
): Promise<{ cancelled: true } | { cancelled: false; result: T }> {
	let secret: Buffer | null = null;
	let pw = "";
	try {
		secret = await withTernBlockedStatus(
			{ kind: "auth", title: "Tyler Vault", msg: spec.blockedMsg ?? "Re-authenticate" },
			() =>
				ctx.ui.custom<Buffer | null>(
					(ui, _theme, _kb, done) =>
						createVaultMaskedOverlayView(
							ui,
							{
								title: spec.title,
								profile: spec.profile,
								label: "Master password",
								reason: spec.reason,
							},
							done,
						),
					{ overlay: true, signal: spec.signal },
				),
		);
		if (!secret || secret.length === 0 || spec.signal?.aborted) {
			return { cancelled: true };
		}
		pw = secret.toString("utf8");
		secret.fill(0);
		secret = null;
		if (!pw) {
			return { cancelled: true };
		}
		const result = await submit(pw);
		return { cancelled: false, result };
	} finally {
		if (secret) secret.fill(0);
		pw = "";
	}
}

function formatActionGrantsSummary(data: Record<string, unknown>, profile: VaultProfile): string {
	const grants = data.grants;
	if (Array.isArray(grants)) {
		if (grants.length === 0) {
			return `Tyler action grants (${profile}): none`;
		}
		const rows = grants.map((g) => {
			if (typeof g === "string") return g;
			if (g && typeof g === "object") {
				const rec = g as Record<string, unknown>;
				const effect = typeof rec.effect === "string" ? rec.effect : "action";
				const origin = typeof rec.origin === "string" ? rec.origin : "unknown";
				const ttl =
					typeof rec.expires_in_secs === "number"
						? ` (${rec.expires_in_secs}s)`
						: typeof rec.remaining_secs === "number"
							? ` (${rec.remaining_secs}s)`
							: "";
				return `${effect} @ ${origin}${ttl}`;
			}
			return String(g);
		});
		return `Tyler action grants (${profile}) [${rows.length}]:\n${rows.join("\n")}`;
	}
	return `Tyler action grants (${profile}):\n${JSON.stringify(data, null, 2)}`;
}

function parseApprovalCommandArgs(
	args: string,
	cwd: string | undefined,
): { sub: string; profile: VaultProfile } {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	let sub: string | undefined;
	let explicitProfile: string | undefined;
	for (const tok of tokens) {
		const lower = tok.toLowerCase();
		if (
			!explicitProfile &&
			(lower === "work" ||
				lower === "personal" ||
				lower === "automation-work" ||
				lower === "automation-personal")
		) {
			explicitProfile = lower;
		} else if (!sub) {
			sub = lower;
		}
	}
	return {
		sub: sub ?? "status",
		profile: resolveProfile(cwd || process.cwd(), explicitProfile),
	};
}

export interface ApprovalHandlerDeps {
	vaultCtlBin?: string;
	env?: NodeJS.ProcessEnv;
	precollectedReauth?: string;
}

export async function resolveApprovalRequired(
	ctx: ExtensionContext,
	payload: ApprovalPayload,
	deps: ApprovalHandlerDeps = {},
	signal?: AbortSignal,
): Promise<{
	handled: boolean;
	decision: ApprovalDecision;
	ok: boolean;
	text: string;
	isError: boolean;
	structured?: Record<string, unknown>;
}> {
	if (!ctx.hasUI) {
		return {
			handled: false,
			decision: "deny",
			ok: false,
			text: JSON.stringify(payload),
			isError: false,
			structured: payload as unknown as Record<string, unknown>,
		};
	}

	const profile = resolveApprovalProfile(ctx.cwd, payload.profile);
	const allowApprove = payload.allowed_decisions.includes("approve");
	const allowTaskGrant = payload.allowed_decisions.includes("approve_for_task");
	const callDecideAction = async (body: Record<string, unknown>) => {
		try {
			return await runVaultCtlCall("decide_action", body, {
				profile,
				vaultCtlBin: deps.vaultCtlBin,
				env: deps.env,
				signal,
				timeoutMs: DECIDE_ACTION_TIMEOUT_MS,
			});
		} catch (err) {
			return {
				ok: false as const,
				error: signal?.aborted
					? "Approval cancelled."
					: err instanceof Error
						? err.message
						: "Tyler decide_action failed.",
			};
		}
	};

	const buildBody = (decision: ApprovalDecision, reauthPassword?: string): Record<string, unknown> => ({
		request_id: payload.request_id,
		...(payload.approval_nonce ? { approval_nonce: payload.approval_nonce } : {}),
		decision,
		...(reauthPassword !== undefined ? { reauth_password: reauthPassword } : {}),
	});

	// Deny-first: index 0 MUST be "deny" so Enter/Esc both deny by default.
	const options: Array<{ value: ApprovalDecision; label: string; detail?: string }> = [
		{ value: "deny", label: "Deny", detail: "Reject this browser action (default)" },
		...(allowApprove
			? [
					{
						value: "approve" as const,
						label: "Approve once",
						detail: `Allow request #${payload.request_id}`,
					},
				]
			: []),
		...(allowTaskGrant
			? [
					{
						value: "approve_for_task" as const,
						label: "Allow for current task",
						detail: "Grant this action type for the current desktop task (enforced by Tyler)",
					},
				]
			: []),
	];

	const displayLines =
		payload.display_lines.length > 0
			? payload.display_lines
			: buildFallbackApprovalDisplayLines(payload);
	const promptLines = [
		...(payload.is_financial ? ["⚠ HIGH-RISK FINANCIAL ACTION — verify details carefully"] : []),
		...displayLines,
		[
			`Request #${payload.request_id}`,
			`expires in ${payload.expires_in_secs ?? 120}s`,
			...(payload.requires_reauth ? ["re-auth required"] : []),
		].join(" · "),
	];

	// Always show the approval overlay first — never prompt for master password blind.
	const picked = await withTernBlockedStatus(
		{
			kind: "permission",
			title: payload.is_financial ? "Financial Approval" : "Tyler Approval",
			msg: payload.is_financial ? "Approve financial browser action" : "Approve browser action",
		},
		() =>
			ctx.ui.custom<string | null>(
				(_uiHost, _theme, _kb, done) =>
					createVaultSelectOverlayView(
						{
							title: payload.is_financial
								? "⚠ FINANCIAL APPROVAL REQUIRED"
								: "Tyler Approval Required",
							profile,
							prompt: promptLines.join("\n"),
							options,
						},
						done,
					),
				{ overlay: true, signal },
			),
	);

	const decision: ApprovalDecision =
		picked === "approve_for_task" && allowTaskGrant
			? "approve_for_task"
			: picked === "approve" && allowApprove
				? "approve"
				: "deny";

	const promptAndSubmitReauth = async () => {
		const outcome = await withMaskedReauthPassword(
			ctx,
			{
				title: "Re-authenticate to Approve",
				profile,
				reason: `Agent Vault master password (${profile}) to approve #${payload.request_id} while screen is locked`,
				blockedMsg: "Re-authenticate to approve",
				signal,
			},
			(pw) => callDecideAction(buildBody(decision, pw)),
		);
		return outcome.cancelled ? null : outcome.result;
	};

	let res;
	if (decision === "deny") {
		res = await callDecideAction(buildBody("deny"));
	} else if (deps.precollectedReauth) {
		res = await callDecideAction(buildBody(decision, deps.precollectedReauth));
	} else if (payload.requires_reauth) {
		const retried = await promptAndSubmitReauth();
		if (!retried) {
			return {
				handled: true,
				decision: "deny",
				ok: false,
				text: "Approval cancelled.",
				isError: true,
			};
		}
		res = retried;
	} else {
		res = await callDecideAction(buildBody(decision));
		if (!res.ok && REAUTH_REQUIRED_RE.test(res.error ?? "")) {
			const retried = await promptAndSubmitReauth();
			if (!retried) {
				return {
					handled: true,
					decision: "deny",
					ok: false,
					text: "Approval cancelled.",
					isError: true,
				};
			}
			res = retried;
		}
	}

	if (!res.ok) {
		return {
			handled: true,
			decision,
			ok: false,
			text: res.error ?? "Tyler decide_action failed.",
			isError: true,
		};
	}
	const data = (res.data ?? {}) as Record<string, unknown>;
	const isError = Boolean(data.is_error);
	const resultText = typeof data.result === "string" ? data.result : JSON.stringify(data.result ?? data);
	return {
		handled: true,
		decision,
		ok: !isError,
		text: resultText,
		isError,
		structured: data,
	};
}

export function registerTylerApprovalHooks(pi: ExtensionAPI, deps?: Partial<ApprovalHandlerDeps>): void {
	let modalChain: Promise<unknown> = Promise.resolve();

	pi.registerCommand("tyler-approval", {
		description: "Inspect or clear server-side Tyler action grants: status | reset [work|personal]",
		handler: async (args, ctx) => {
			const { sub, profile } = parseApprovalCommandArgs(args, ctx.cwd);
			const signal = (ctx as { signal?: AbortSignal }).signal;
			const opts = { profile, vaultCtlBin: deps?.vaultCtlBin, env: deps?.env, signal };
			const canPromptUI = ctx.hasUI;
			const callSafe = async (
				fn: () => Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }>,
				fallbackError: string,
			): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> => {
				try {
					return await fn();
				} catch (err) {
					return {
						ok: false,
						error: signal?.aborted
							? "Cancelled."
							: err instanceof Error
								? err.message
								: fallbackError,
					};
				}
			};
			if (sub === "reset") {
				let res = await callSafe(
					() => runVaultCtlCall("clear_action_grants", {}, opts),
					"Failed to clear Tyler action grants.",
				);
				if (!res.ok && canPromptUI && REAUTH_REQUIRED_RE.test(res.error ?? "")) {
					const retried = await withMaskedReauthPassword(
						ctx,
						{
							title: "Re-authenticate Agent Vault",
							profile,
							reason: "Screen is locked; enter your master password to clear Tyler action grants.",
							blockedMsg: "Re-authenticate vault",
							signal,
						},
						(pw) =>
							callSafe(
								() => runVaultCtlCall("clear_action_grants", { reauth_password: pw }, opts),
								"Failed to clear Tyler action grants.",
							),
					);
					if (retried.cancelled) {
						ctx.ui.notify("Clear action grants cancelled.", "warning");
						return;
					}
					res = retried.result;
				}
				if (!res.ok) {
					ctx.ui.notify(res.error ?? "Failed to clear Tyler action grants.", "error");
					return;
				}
				const cleared =
					typeof res.data?.cleared === "number" ? ` (${res.data.cleared} cleared)` : "";
				ctx.ui.notify(`Cleared Tyler action grants (${profile})${cleared}.`, "info");
				return;
			}
			if (sub === "status") {
				let res = await callSafe(
					() => runVaultCtlRead("action_grants", opts),
					"Failed to read Tyler action grants.",
				);
				if (
					!res.ok &&
					canPromptUI &&
					(REAUTH_REQUIRED_RE.test(res.error ?? "") || (await isScreenLocked(opts)))
				) {
					const retried = await withMaskedReauthPassword(
						ctx,
						{
							title: "Re-authenticate Agent Vault",
							profile,
							reason: "Screen is locked; enter your master password to inspect Tyler action grants.",
							blockedMsg: "Re-authenticate vault",
							signal,
						},
						(pw) =>
							callSafe(
								() => runVaultCtlCall("action_grants", { reauth_password: pw }, opts),
								"Failed to read Tyler action grants.",
							),
					);
					if (retried.cancelled) {
						ctx.ui.notify("Re-authentication cancelled.", "warning");
						return;
					}
					res = retried.result;
				}
				if (!res.ok) {
					ctx.ui.notify(res.error ?? "Failed to read Tyler action grants.", "error");
					return;
				}
				ctx.ui.notify(formatActionGrantsSummary(res.data ?? {}, profile), "info");
				return;
			}
			ctx.ui.notify(
				'Unsupported /tyler-approval subcommand. Usage: /tyler-approval [status | reset] [work | personal].',
				"warning",
			);
		},
	});

	pi.on?.("tool_result", async (event, ctx) => {
		if (!isTylerCallToolName(event.toolName)) return;
		const firstText = event.content?.find(
			(c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string",
		)?.text;
		const sc = event.structuredContent as Record<string, unknown> | undefined;
		const scContent = Array.isArray(sc?.content) ? sc.content : undefined;
		const scText = scContent?.find(
			(c): c is { type: "text"; text: string } =>
				Boolean(c) &&
				typeof c === "object" &&
				(c as Record<string, unknown>).type === "text" &&
				typeof (c as Record<string, unknown>).text === "string",
		)?.text;
		const payload =
			parseApprovalPayload(sc) ??
			parseApprovalPayload(sc?.structuredContent) ??
			parseApprovalPayload(scText) ??
			parseApprovalPayload(firstText);
		if (!payload) return;

		const signal = (ctx as { signal?: AbortSignal }).signal;
		const run = async () =>
			resolveApprovalRequired(
				ctx,
				payload,
				{ vaultCtlBin: deps?.vaultCtlBin, env: deps?.env },
				signal,
			);
		const resultPromise = modalChain.then(run, run);
		modalChain = resultPromise.catch(() => {});
		const outcome = await resultPromise;
		if (!outcome.handled) return;

		return {
			content: [{ type: "text", text: outcome.text }],
			structuredContent: {
				content: [{ type: "text", text: outcome.text }],
				isError: outcome.isError,
			},
			isError: outcome.isError,
		};
	});
}
