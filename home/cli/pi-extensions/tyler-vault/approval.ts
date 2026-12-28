import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { runVaultCtlCall, type VaultProfile } from "../../tyler-vault-ext/vault-core.ts";
import { VaultMaskedOverlay } from "./overlay.ts";

export interface ApprovalRequiredPayload {
	status: "approval_required";
	request_id: number;
	tab_id?: number;
	kind?: string;
	summary?: string;
	effect?: string;
	reason?: string;
	origin?: string;
	profile?: string;
	expires_in_secs?: number;
	can_approve_for_task?: boolean;
}

export type ApprovalMode = "prompt" | "auto";
export type ApprovalChoice = "approve" | "approve_session" | "deny";

export interface ApprovalPolicyState {
	mode: ApprovalMode;
	/** Per-session grants formatted as `${effect}::${origin}` */
	sessionGrants: Set<string>;
}

const FINANCIAL_EFFECTS = new Set(["payment or transfer", "payment", "transfer"]);
const NON_TASK_GRANTABLE_EFFECTS = new Set([
	"payment or transfer",
	"payment",
	"transfer",
	"an access change",
	"several possible effects",
]);
export const REAUTH_REQUIRED_RE = /reauth_password is required/i;
const DECIDE_ACTION_TIMEOUT_MS = 35_000;
const MAX_DISPLAY_CHARS = 200;
const UNSAFE_DISPLAY_RE =
	/[\u0000-\u001F\u007F-\u009F\u00AD\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;

export function sanitizeDisplayText(raw: string | undefined): string | undefined {
	if (raw === undefined) return undefined;
	const cleaned = raw
		.replace(/[\r\n\u2028\u2029]+/g, " ")
		.replace(UNSAFE_DISPLAY_RE, "")
		.trim();
	if (!cleaned) return undefined;
	const chars = Array.from(cleaned);
	if (chars.length <= MAX_DISPLAY_CHARS) return cleaned;
	return `${chars.slice(0, MAX_DISPLAY_CHARS - 1).join("")}…`;
}

export function createApprovalPolicyState(): ApprovalPolicyState {
	return { mode: "prompt", sessionGrants: new Set() };
}

export function grantKey(effect: string | undefined, origin: string | undefined): string | null {
	const e = (effect ?? "").trim().toLowerCase();
	const o = (origin ?? "").trim().toLowerCase();
	if (!e || !o) return null;
	return `${e}::${o}`;
}

export function isFinancialEffect(effect: string | undefined): boolean {
	const e = (effect ?? "").trim().toLowerCase();
	return FINANCIAL_EFFECTS.has(e) || e.includes("payment") || e.includes("transfer");
}

export function isTaskGrantableEffect(effect: string | undefined): boolean {
	const e = (effect ?? "").trim().toLowerCase();
	if (!e) return false;
	if (isFinancialEffect(e)) return false;
	return !NON_TASK_GRANTABLE_EFFECTS.has(e);
}

export function canGrantForTask(payload: ApprovalRequiredPayload): boolean {
	if (payload.can_approve_for_task === false) return false;
	return Boolean(grantKey(payload.effect, payload.origin) && isTaskGrantableEffect(payload.effect));
}

export function shouldAutoApprove(
	policy: ApprovalPolicyState,
	payload: ApprovalRequiredPayload,
): { auto: boolean; via?: "session_grant" | "auto_mode" } {
	const key = grantKey(payload.effect, payload.origin);
	if (key && canGrantForTask(payload) && policy.sessionGrants.has(key)) {
		return { auto: true, via: "session_grant" };
	}
	if (policy.mode === "auto" && !isFinancialEffect(payload.effect)) {
		return { auto: true, via: "auto_mode" };
	}
	return { auto: false };
}

export function parseApprovalRequired(raw: unknown): ApprovalRequiredPayload | null {
	let obj: unknown = raw;
	if (typeof raw === "string") {
		try {
			obj = JSON.parse(raw);
		} catch {
			return null;
		}
	}
	if (!obj || typeof obj !== "object") return null;
	const rec = obj as Record<string, unknown>;
	if (rec.status !== "approval_required") return null;
	const reqId = typeof rec.request_id === "number" ? rec.request_id : Number(rec.request_id);
	if (!Number.isInteger(reqId) || reqId <= 0) return null;
	return {
		status: "approval_required",
		request_id: reqId,
		tab_id: typeof rec.tab_id === "number" ? rec.tab_id : undefined,
		kind: typeof rec.kind === "string" ? rec.kind : undefined,
		summary: typeof rec.summary === "string" ? rec.summary : undefined,
		effect: typeof rec.effect === "string" ? rec.effect : undefined,
		reason: typeof rec.reason === "string" ? rec.reason : undefined,
		origin: typeof rec.origin === "string" ? rec.origin : undefined,
		profile: typeof rec.profile === "string" ? rec.profile : undefined,
		expires_in_secs: typeof rec.expires_in_secs === "number" ? rec.expires_in_secs : undefined,
		can_approve_for_task:
			typeof rec.can_approve_for_task === "boolean" ? rec.can_approve_for_task : undefined,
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
	if (!Number.isInteger(reqId) || reqId <= 0) {
		return { ok: false, error: "decide_action requires a positive integer defaults.request_id." };
	}
	return { ok: true, requestId: reqId };
}

export function buildAuthoritativeApprovalPayload(
	pending: Record<string, unknown>,
	fallbackProfile: VaultProfile,
): ApprovalRequiredPayload | null {
	const rawId = pending.request_id;
	const reqId = typeof rawId === "number" ? rawId : Number(rawId);
	if (!Number.isInteger(reqId) || reqId <= 0) return null;
	return {
		status: "approval_required",
		request_id: reqId,
		tab_id: typeof pending.tab_id === "number" && Number.isInteger(pending.tab_id) ? pending.tab_id : undefined,
		kind: typeof pending.kind === "string" ? pending.kind : undefined,
		origin: typeof pending.origin === "string" ? pending.origin : undefined,
		effect: typeof pending.effect === "string" ? pending.effect : undefined,
		summary: typeof pending.summary === "string" ? pending.summary : undefined,
		reason: typeof pending.reason === "string" ? pending.reason : undefined,
		expires_in_secs:
			typeof pending.expires_in_secs === "number" && Number.isFinite(pending.expires_in_secs)
				? pending.expires_in_secs
				: undefined,
		can_approve_for_task:
			typeof pending.can_approve_for_task === "boolean" ? pending.can_approve_for_task : undefined,
		profile: typeof pending.profile === "string" ? pending.profile : fallbackProfile,
	};
}

function normalizeProfile(raw: string | undefined): VaultProfile {
	if (raw === "automation-work" || raw === "work") return "automation-work";
	return "automation-personal";
}

export class TylerApprovalOverlay implements Component {
	private closed = false;
	private onAbort?: () => void;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly payload: ApprovalRequiredPayload;
	private readonly onDone: (choice: ApprovalChoice) => void;
	private readonly signal?: AbortSignal;

	constructor(
		tui: TUI,
		theme: Theme,
		payload: ApprovalRequiredPayload,
		onDone: (choice: ApprovalChoice) => void,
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

	private finish(choice: ApprovalChoice): void {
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
		if (matchesKey(data, "escape") || data === "n" || data === "N") {
			this.finish("deny");
			return;
		}
		if (data === "y" || data === "Y" || matchesKey(data, "return")) {
			this.finish("approve");
			return;
		}
		if ((data === "s" || data === "S") && canGrantForTask(this.payload)) {
			this.finish("approve_session");
			return;
		}
		this.tui.requestRender();
	}

	invalidate(): void {}

	render(width: number): string[] {
		const w = Math.max(36, Math.min(width, 82));
		const inner = w - 4;
		const t = this.theme;
		const line = (text: string) =>
			t.fg("border", "│ ") + truncateToWidth(text, inner, "…", true) + t.fg("border", " │");
		const lines: string[] = [];
		const title = ` Tyler Approval Required `;
		const pad = Math.max(0, w - 2 - title.length);
		const summaryText = sanitizeDisplayText(this.payload.summary) ?? "Action requires approval";
		const originText = sanitizeDisplayText(this.payload.origin);
		const effectText = sanitizeDisplayText(this.payload.effect);
		const reasonText = sanitizeDisplayText(this.payload.reason);
		lines.push(t.fg("border", "╭") + t.fg("accent", t.bold(title)) + t.fg("border", "─".repeat(pad) + "╮"));
		lines.push(line(t.fg("text", t.bold(summaryText))));
		if (originText) {
			lines.push(line(t.fg("muted", "Origin: ") + t.fg("text", originText)));
		}
		if (effectText) {
			lines.push(line(t.fg("muted", "Effect: ") + t.fg("warning", effectText)));
		}
		if (reasonText) {
			lines.push(line(t.fg("muted", "Reason: ") + t.fg("dim", reasonText)));
		}
		lines.push(line(t.fg("muted", `Request #${this.payload.request_id} · expires in ${this.payload.expires_in_secs ?? 120}s`)));
		lines.push(line(""));
		const grantHint = canGrantForTask(this.payload)
			? "  [s] Allow effect+origin for session/task"
			: "";
		lines.push(line(t.fg("success", "[y] Approve") + t.fg("accent", grantHint) + t.fg("error", "  [n/Esc] Deny")));
		lines.push(t.fg("border", "╰" + "─".repeat(Math.max(0, w - 2)) + "╯"));
		return lines;
	}
}

export interface ApprovalHandlerDeps {
	policy: ApprovalPolicyState;
	vaultCtlBin?: string;
	env?: NodeJS.ProcessEnv;
	allowAutoApprove?: boolean;
	precollectedReauth?: string;
}

export async function resolveApprovalRequired(
	ctx: ExtensionContext,
	payload: ApprovalRequiredPayload,
	deps: ApprovalHandlerDeps,
	signal?: AbortSignal,
): Promise<{
	handled: boolean;
	decision: ApprovalChoice | "auto";
	ok: boolean;
	text: string;
	isError: boolean;
	structured?: Record<string, unknown>;
}> {
	const profile = normalizeProfile(payload.profile);
	const allowTaskGrant = canGrantForTask(payload);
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

	const auto =
		deps.allowAutoApprove === false
			? { auto: false as const }
			: shouldAutoApprove(deps.policy, payload);

	let needsReauthAfterPrompt = false;
	if (auto.auto) {
		const autoRes = await callDecideAction({
			request_id: payload.request_id,
			decision: "approve",
		});
		if (autoRes.ok) {
			const data = (autoRes.data ?? {}) as Record<string, unknown>;
			const isError = Boolean(data.is_error);
			if (!isError) {
				ctx.ui?.notify?.(
					`Tyler auto-approved #${payload.request_id} (${sanitizeDisplayText(payload.effect) ?? "action"} on ${sanitizeDisplayText(payload.origin) ?? "unknown"} via ${auto.via})`,
					"info",
				);
			}
			const resultText =
				typeof data.result === "string" ? data.result : JSON.stringify(data.result ?? data);
			return {
				handled: true,
				decision: "auto",
				ok: !isError,
				text: resultText,
				isError,
				structured: data,
			};
		}
		if (REAUTH_REQUIRED_RE.test(autoRes.error ?? "") && ctx.mode === "tui" && ctx.hasUI) {
			// Never prompt for master password blind: show the full approval modal first.
			needsReauthAfterPrompt = true;
		} else {
			return {
				handled: true,
				decision: "auto",
				ok: false,
				text: autoRes.error ?? "Tyler decide_action failed.",
				isError: true,
			};
		}
	}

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

	const choice = await ctx.ui.custom<ApprovalChoice>(
		(tui, theme, _kb, done) => new TylerApprovalOverlay(tui, theme, payload, done, signal),
		{
			overlay: true,
			overlayOptions: { anchor: "center", width: 82, maxHeight: "80%", margin: 1 },
			blocked: { kind: "permission", message: "Tyler approval" },
		},
	);
	const decisionLabel: ApprovalChoice = choice;
	const wireDecision =
		choice === "deny"
			? "deny"
			: choice === "approve_session" && allowTaskGrant
				? "approve_for_task"
				: "approve";

	const promptAndSubmitReauth = async () => {
		const secret = await ctx.ui.custom<Buffer | null>(
			(tui, theme, _kb, done) =>
				new VaultMaskedOverlay(
					tui,
					theme,
					{
						title: "Re-authenticate to Approve",
						profile,
						label: "Master password",
						reason: `Agent Vault master password (${profile}) to approve #${payload.request_id} while screen is locked`,
						signal,
					},
					done,
				),
			{
				overlay: true,
				overlayOptions: { anchor: "center", width: 82, maxHeight: "80%", margin: 1 },
				blocked: { kind: "auth", message: "Tyler re-auth" },
			},
		);
		if (!secret || secret.length === 0 || signal?.aborted) {
			if (secret) secret.fill(0);
			return null;
		}
		let pw = "";
		try {
			pw = secret.toString("utf8");
		} finally {
			secret.fill(0);
		}
		if (!pw) return null;
		try {
			return await callDecideAction({
				request_id: payload.request_id,
				decision: wireDecision,
				reauth_password: pw,
			});
		} finally {
			pw = "";
		}
	};

	let res;
	if (wireDecision === "deny") {
		res = await callDecideAction({ request_id: payload.request_id, decision: "deny" });
	} else if (deps.precollectedReauth) {
		res = await callDecideAction({
			request_id: payload.request_id,
			decision: wireDecision,
			reauth_password: deps.precollectedReauth,
		});
	} else if (needsReauthAfterPrompt) {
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
		res = await callDecideAction({ request_id: payload.request_id, decision: wireDecision });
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
			decision: decisionLabel,
			ok: false,
			text: res.error ?? "Tyler decide_action failed.",
			isError: true,
		};
	}
	const data = (res.data ?? {}) as Record<string, unknown>;
	const isError = Boolean(data.is_error);
	if (!isError && choice === "approve_session" && allowTaskGrant && data.task_grant_applied !== false) {
		const key = grantKey(payload.effect, payload.origin);
		if (key) deps.policy.sessionGrants.add(key);
	}
	const resultText = typeof data.result === "string" ? data.result : JSON.stringify(data.result ?? data);
	return {
		handled: true,
		decision: decisionLabel,
		ok: !isError,
		text: resultText,
		isError,
		structured: data,
	};
}

export function registerTylerApprovalHooks(pi: ExtensionAPI, deps?: Partial<ApprovalHandlerDeps>): void {
	const policy = deps?.policy ?? createApprovalPolicyState();
	let modalChain: Promise<unknown> = Promise.resolve();

	pi.registerCommand("tyler-approval", {
		description: "Control Tyler in-Pi approval policy: status | prompt | auto | reset",
		handler: async (args, ctx) => {
			const sub = args.trim().toLowerCase() || "status";
			if (sub === "auto") {
				policy.mode = "auto";
				ctx.ui.notify(
					"Tyler approval mode: auto (non-financial actions auto-approved; payment/transfer still prompt).",
					"info",
				);
				return;
			}
			if (sub === "prompt") {
				policy.mode = "prompt";
				ctx.ui.notify("Tyler approval mode: prompt.", "info");
				return;
			}
			if (sub === "reset") {
				policy.mode = "prompt";
				policy.sessionGrants.clear();
				ctx.ui.notify("Tyler approval policy reset (mode: prompt, session grants cleared).", "info");
				return;
			}
			const grants = Array.from(policy.sessionGrants).sort();
			ctx.ui.notify(
				`Tyler approval mode: ${policy.mode}\nSession grants (${grants.length}): ${grants.length ? grants.join(", ") : "none"}`,
				"info",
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
			parseApprovalRequired(sc) ??
			parseApprovalRequired(sc?.structuredContent) ??
			parseApprovalRequired(scText) ??
			parseApprovalRequired(firstText);
		if (!payload) return;

		const run = async () =>
			resolveApprovalRequired(
				ctx,
				payload,
				{ policy, vaultCtlBin: deps?.vaultCtlBin, env: deps?.env },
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
