import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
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
import { VaultMaskedOverlay } from "./overlay.ts";

export { REAUTH_REQUIRED_RE, type ApprovalDecision, type ApprovalPayload };

const DECIDE_ACTION_TIMEOUT_MS = 35_000;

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
		blockedMessage?: string;
		signal?: AbortSignal;
	},
	submit: (password: string) => Promise<T>,
): Promise<{ cancelled: true } | { cancelled: false; result: T }> {
	let secret: Buffer | null = null;
	let pw = "";
	try {
		secret = await ctx.ui.custom<Buffer | null>(
			(tui, theme, _kb, done) =>
				new VaultMaskedOverlay(
					tui,
					theme,
					{
						title: spec.title,
						profile: spec.profile,
						label: "Master password",
						reason: spec.reason,
						signal: spec.signal,
					},
					done,
				),
			{
				overlay: true,
				overlayOptions: { anchor: "center", width: 82, maxHeight: "80%", margin: 1 },
				blocked: { kind: "auth", message: spec.blockedMessage ?? "Tyler re-auth" },
			},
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

export class TylerApprovalOverlay implements Component {
	private closed = false;
	private onAbort?: () => void;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly payload: ApprovalPayload;
	private readonly onDone: (choice: ApprovalDecision) => void;
	private readonly signal?: AbortSignal;

	constructor(
		tui: TUI,
		theme: Theme,
		payload: ApprovalPayload,
		onDone: (choice: ApprovalDecision) => void,
		signal?: AbortSignal,
	) {
		this.tui = tui;
		this.theme = theme;
		this.payload = payload;
		this.onDone = onDone;
		this.signal = signal;
		if (signal) {
			if (signal.aborted) {
				this.finish("deny");
				return;
			}
			this.onAbort = () => this.finish("deny");
			signal.addEventListener("abort", this.onAbort, { once: true });
		}
	}

	private finish(choice: ApprovalDecision): void {
		if (this.closed) return;
		this.closed = true;
		if (this.signal && this.onAbort) {
			this.signal.removeEventListener("abort", this.onAbort);
			this.onAbort = undefined;
		}
		this.onDone(choice);
	}

	dispose(): void {
		this.finish("deny");
	}

	handleInput(data: string): void {
		if (this.closed) return;
		// Deny-first: Enter, Esc, Ctrl+C, and 'n' all deny.
		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "ctrl+c") ||
			matchesKey(data, "return") ||
			matchesKey(data, "enter") ||
			data === "\r" ||
			data === "\n" ||
			data === "n" ||
			data === "N"
		) {
			this.finish("deny");
			return;
		}
		if ((data === "y" || data === "Y") && this.payload.allowed_decisions.includes("approve")) {
			this.finish("approve");
			return;
		}
		if (
			(data === "s" || data === "S") &&
			this.payload.allowed_decisions.includes("approve_for_task")
		) {
			this.finish("approve_for_task");
			return;
		}
		this.tui.requestRender();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const w = Math.max(36, Math.min(width, 82));
		const inner = w - 4;
		const t = this.theme;
		const isFinancial = this.payload.is_financial;
		const borderColor = isFinancial ? "error" : "border";
		const titleColor = isFinancial ? "error" : "accent";
		const line = (text: string) =>
			t.fg(borderColor, "│ ") + truncateToWidth(text, inner, "…", true) + t.fg(borderColor, " │");
		const lines: string[] = [];
		const title = isFinancial ? " ⚠ FINANCIAL APPROVAL REQUIRED " : " Tyler Approval Required ";
		const pad = Math.max(0, w - 2 - title.length);
		const displayLines =
			this.payload.display_lines.length > 0
				? this.payload.display_lines
				: buildFallbackApprovalDisplayLines(this.payload);

		lines.push(
			t.fg(borderColor, "╭") +
				t.fg(titleColor, t.bold(title)) +
				t.fg(borderColor, "─".repeat(pad) + "╮"),
		);
		if (isFinancial) {
			lines.push(
				line(t.fg("error", t.bold("HIGH-RISK FINANCIAL ACTION — verify details carefully"))),
			);
		}
		for (let i = 0; i < displayLines.length; i++) {
			const text = displayLines[i]!;
			if (i === 0) {
				lines.push(line(t.fg(isFinancial ? "warning" : "text", t.bold(text))));
			} else {
				lines.push(line(t.fg("text", text)));
			}
		}
		const metaParts = [
			`Request #${this.payload.request_id}`,
			`expires in ${this.payload.expires_in_secs ?? 120}s`,
			...(this.payload.requires_reauth ? ["re-auth required"] : []),
		];
		lines.push(line(t.fg("muted", metaParts.join(" · "))));
		lines.push(line(""));
		const allowApprove = this.payload.allowed_decisions.includes("approve");
		const allowTaskGrant = this.payload.allowed_decisions.includes("approve_for_task");
		const hints = [
			t.fg("error", t.bold("[Enter/Esc/n] Deny")),
			...(allowApprove ? [t.fg("success", "[y] Approve")] : []),
			...(allowTaskGrant ? [t.fg("accent", "[s] Allow for task")] : []),
		];
		lines.push(line(hints.join("  ")));
		lines.push(t.fg(borderColor, "╰" + "─".repeat(Math.max(0, w - 2)) + "╯"));
		return lines;
	}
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
	if (ctx.mode !== "tui" || !ctx.hasUI) {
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

	// Always show the approval overlay first — never prompt for master password blind.
	const rawChoice = await ctx.ui.custom<ApprovalDecision>(
		(tui, theme, _kb, done) => new TylerApprovalOverlay(tui, theme, payload, done, signal),
		{
			overlay: true,
			overlayOptions: { anchor: "center", width: 82, maxHeight: "80%", margin: 1 },
			blocked: { kind: "permission", message: "Tyler approval" },
		},
	);
	const decision: ApprovalDecision =
		rawChoice === "approve_for_task" && payload.allowed_decisions.includes("approve_for_task")
			? "approve_for_task"
			: rawChoice === "approve" && payload.allowed_decisions.includes("approve")
				? "approve"
				: "deny";

	const promptAndSubmitReauth = async () => {
		const outcome = await withMaskedReauthPassword(
			ctx,
			{
				title: "Re-authenticate to Approve",
				profile,
				reason: `Agent Vault master password (${profile}) to approve #${payload.request_id} while screen is locked`,
				blockedMessage: "Tyler re-auth",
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
			const signal = ctx.signal;
			const opts = { profile, vaultCtlBin: deps?.vaultCtlBin, env: deps?.env, signal };
			const canPromptUI = ctx.mode === "tui" && ctx.hasUI;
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
							blockedMessage: "Tyler re-auth",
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
							blockedMessage: "Tyler re-auth",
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

	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "mcp__tyler__tyler_call") return;
		const firstText = event.content?.find((c): c is { type: "text"; text: string } => c.type === "text")?.text;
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

		const run = async () =>
			resolveApprovalRequired(
				ctx,
				payload,
				{ vaultCtlBin: deps?.vaultCtlBin, env: deps?.env },
				ctx.signal,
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
