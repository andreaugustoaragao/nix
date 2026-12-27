import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { runVaultCtlCall, type VaultProfile } from "../../tyler-vault-ext/vault-core.ts";
import { withTernBlockedStatus } from "./controller.ts";
import { createVaultSelectOverlayView } from "./overlay.tsx";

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
const TYLER_CALL_TOOL_RE = /^mcp__tyler(?:_tyler|__tyler)?_call$/;
const BASH_TYLER_CALL_RE =
	/(?:^|[;&|(\n`]\s*|\$\(\s*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)*)(?:(?:if|then|else|elif|do|!|time)\s+|timeout\s+\S+\s+)*mcp__tyler(?:_tyler|__tyler)?_call(?=\s|$)/;

export function isTylerCallToolName(name: string | undefined): boolean {
	return typeof name === "string" && (name === "mcp__tyler_call" || TYLER_CALL_TOOL_RE.test(name));
}

export function isTylerCallEvent(event: { toolName?: unknown; input?: unknown }): boolean {
	const toolName = typeof event.toolName === "string" ? event.toolName : undefined;
	if (isTylerCallToolName(toolName)) return true;
	if (toolName !== "bash") return false;
	const input = event.input;
	if (!input || typeof input !== "object") return false;
	const command = (input as Record<string, unknown>).command;
	return typeof command === "string" && BASH_TYLER_CALL_RE.test(command);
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

function parseApprovalRequiredObject(obj: unknown): ApprovalRequiredPayload | null {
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

function extractApprovalFromText(raw: string): { payload: ApprovalRequiredPayload; lineIndex?: number } | null {
	try {
		const parsed = parseApprovalRequiredObject(JSON.parse(raw));
		if (parsed) return { payload: parsed };
	} catch {
		// Fall through to line-by-line scan for multi-line bash output.
	}
	if (!raw.includes('"approval_required"')) return null;
	const lines = raw.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = lines[i]!.trim();
		if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
		try {
			const parsed = parseApprovalRequiredObject(JSON.parse(trimmed));
			if (parsed) return { payload: parsed, lineIndex: i };
		} catch {
			continue;
		}
	}
	return null;
}

export function parseApprovalRequired(raw: unknown): ApprovalRequiredPayload | null {
	if (typeof raw === "string") {
		return extractApprovalFromText(raw)?.payload ?? null;
	}
	return parseApprovalRequiredObject(raw);
}

function normalizeProfile(raw: string | undefined): VaultProfile {
	if (raw === "automation-work" || raw === "work") return "automation-work";
	return "automation-personal";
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
		const canGrantTask = Boolean(grantKey(payload.effect, payload.origin) && !isFinancialEffect(payload.effect));
		const options: Array<{ value: ApprovalChoice; label: string; detail?: string }> = [
			{ value: "approve", label: "Approve once", detail: `Allow request #${payload.request_id} on ${payload.origin ?? "page"}` },
			...(canGrantTask
				? [
						{
							value: "approve_session" as const,
							label: `Allow ${payload.effect} on ${payload.origin} for task/session`,
							detail: "Grants this origin + effect for the current desktop task and OMP session",
						},
					]
				: []),
			{ value: "deny", label: "Deny", detail: "Reject this browser action" },
		];
		const detailParts = [
			payload.summary ?? "Action requires approval",
			payload.origin ? `Origin: ${payload.origin}` : null,
			payload.effect ? `Effect: ${payload.effect}` : null,
			payload.reason ? `Reason: ${payload.reason}` : null,
			`Request #${payload.request_id} · expires in ${payload.expires_in_secs ?? 120}s`,
		].filter((part): part is string => Boolean(part));

		const profile = normalizeProfile(payload.profile);
		const picked = await withTernBlockedStatus(
			{ kind: "permission", title: "Tyler Approval", msg: "Approve browser action" },
			() =>
				ctx.ui.custom<string | null>(
					(_uiHost, _theme, _kb, done) =>
						createVaultSelectOverlayView(
							{
								title: "Tyler Approval Required",
								profile,
								prompt: detailParts.join(" · "),
								options,
							},
							done,
						),
					{ overlay: true, signal },
				),
		);
		choice = (picked as ApprovalChoice | null) ?? "deny";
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
		description: "Control Tyler in-OMP approval policy: status | prompt | auto | reset",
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

	pi.on?.("tool_result", async (event, ctx) => {
		if (!isTylerCallEvent(event as { toolName?: unknown; input?: unknown })) return;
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
		const textMatch = typeof firstText === "string" ? extractApprovalFromText(firstText) : null;
		const payload =
			parseApprovalRequired(sc) ??
			parseApprovalRequired(sc?.structuredContent) ??
			parseApprovalRequired(scText) ??
			textMatch?.payload ??
			null;
		if (!payload) return;

		const run = async () =>
			resolveApprovalRequired(
				ctx,
				payload,
				{ policy, vaultCtlBin: deps?.vaultCtlBin, env: deps?.env },
			);
		const resultPromise = modalChain.then(run, run);
		modalChain = resultPromise.catch(() => {});
		const outcome = await resultPromise;
		if (!outcome.handled) return;

		let text = outcome.text;
		if (event.toolName === "bash" && typeof firstText === "string" && textMatch?.lineIndex !== undefined) {
			const lines = firstText.split(/\r?\n/);
			lines[textMatch.lineIndex] = outcome.text;
			text = lines.join("\n");
		}

		return {
			content: [{ type: "text", text }],
			isError: outcome.isError,
		};
	});
}
