import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { runVaultCtlCall, type VaultProfile } from "../../tyler-vault-ext/vault-core.ts";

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
}

export type ApprovalMode = "prompt" | "auto";
export type ApprovalChoice = "approve" | "approve_session" | "deny";

export interface ApprovalPolicyState {
	mode: ApprovalMode;
	/** Per-session grants formatted as `${effect}::${origin}` */
	sessionGrants: Set<string>;
}

const FINANCIAL_EFFECTS = new Set(["payment or transfer", "payment", "transfer"]);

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

export function shouldAutoApprove(
	policy: ApprovalPolicyState,
	payload: ApprovalRequiredPayload,
): { auto: boolean; via?: "session_grant" | "auto_mode" } {
	const key = grantKey(payload.effect, payload.origin);
	if (key && policy.sessionGrants.has(key)) {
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
	};
}

export function parseApprovalActionDefaults(
	defaults: Record<string, unknown>,
	profile: VaultProfile,
	fallbackReason?: string,
): { ok: true; payload: ApprovalRequiredPayload } | { ok: false; error: string } {
	if ("decision" in defaults && defaults.decision !== undefined) {
		return { ok: false, error: 'Never pass "decision" in defaults; the owner chooses in the overlay.' };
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
	const tabId = typeof defaults.tab_id === "number" && Number.isInteger(defaults.tab_id) ? defaults.tab_id : undefined;
	const expires =
		typeof defaults.expires_in_secs === "number" && Number.isFinite(defaults.expires_in_secs)
			? defaults.expires_in_secs
			: undefined;
	return {
		ok: true,
		payload: {
			status: "approval_required",
			request_id: reqId,
			tab_id: tabId,
			kind: typeof defaults.kind === "string" ? defaults.kind : undefined,
			summary: typeof defaults.summary === "string" ? defaults.summary : undefined,
			effect: typeof defaults.effect === "string" ? defaults.effect : undefined,
			reason: typeof defaults.reason === "string" ? defaults.reason : fallbackReason,
			origin: typeof defaults.origin === "string" ? defaults.origin : undefined,
			profile,
			expires_in_secs: expires,
		},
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
		if (data === "s" || data === "S") {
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
		lines.push(t.fg("border", "╭") + t.fg("accent", t.bold(title)) + t.fg("border", "─".repeat(pad) + "╮"));
		lines.push(line(t.fg("text", t.bold(this.payload.summary ?? "Action requires approval"))));
		if (this.payload.origin) {
			lines.push(line(t.fg("muted", "Origin: ") + t.fg("text", this.payload.origin)));
		}
		if (this.payload.effect) {
			lines.push(line(t.fg("muted", "Effect: ") + t.fg("warning", this.payload.effect)));
		}
		if (this.payload.reason) {
			lines.push(line(t.fg("muted", "Reason: ") + t.fg("dim", this.payload.reason)));
		}
		lines.push(line(t.fg("muted", `Request #${this.payload.request_id} · expires in ${this.payload.expires_in_secs ?? 120}s`)));
		lines.push(line(""));
		const grantHint =
			grantKey(this.payload.effect, this.payload.origin) && !isFinancialEffect(this.payload.effect)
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
	const auto = shouldAutoApprove(deps.policy, payload);
	let choice: ApprovalChoice;
	let decisionLabel: ApprovalChoice | "auto";

	if (auto.auto) {
		choice = "approve";
		decisionLabel = "auto";
		ctx.ui?.notify?.(
			`Tyler auto-approved #${payload.request_id} (${payload.effect ?? "action"} on ${payload.origin ?? "unknown"} via ${auto.via})`,
			"info",
		);
	} else {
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
		choice = await ctx.ui.custom<ApprovalChoice>(
			(tui, theme, _kb, done) =>
				new TylerApprovalOverlay(tui, theme, payload, done, signal),
			{
				overlay: true,
				overlayOptions: { anchor: "center", width: 82, maxHeight: "80%", margin: 1 },
				blocked: { kind: "permission", message: "Tyler approval" },
			},
		);
		decisionLabel = choice;
		if (choice === "approve_session" && !isFinancialEffect(payload.effect)) {
			const key = grantKey(payload.effect, payload.origin);
			if (key) deps.policy.sessionGrants.add(key);
		}
	}

	const profile = normalizeProfile(payload.profile);
	const wireDecision =
		choice === "deny"
			? "deny"
			: choice === "approve_session" && !isFinancialEffect(payload.effect)
				? "approve_for_task"
				: "approve";
	const res = await runVaultCtlCall(
		"decide_action",
		{ request_id: payload.request_id, decision: wireDecision },
		{ profile, vaultCtlBin: deps.vaultCtlBin, env: deps.env, signal },
	);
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
