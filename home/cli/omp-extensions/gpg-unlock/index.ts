/**
 * In-OMP GPG key unlock extension (`gpg_unlock` tool + `/gpg-unlock` command).
 *
 * Unlocks and caches the signing key passphrase in `gpg-agent` via loopback
 * `--passphrase-fd 0` from a masked TUI modal, so remote/headless `git commit`
 * and `commit.draft().commit()` signing works without GUI pinentry.
 */

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	createGpgUnlockOverlayView,
	renderGpgUnlockCall,
	renderGpgUnlockResult,
	type GpgUnlockDetails,
} from "./overlay.tsx";
import { isKeyUnlocked, resolveSigningKey, unlockGpgKey, type SigningKeyInfo } from "./runner.ts";

const MAX_ATTEMPTS = 3;
let nextBlockedSeq = 0;

export async function withTernBlockedStatus<T>(
	spec: { kind: "auth" | "permission"; title: string; msg: string },
	fn: () => Promise<T>,
	deps?: {
		env?: NodeJS.ProcessEnv;
		write?: (chunk: string) => unknown;
		isTTY?: boolean;
	},
): Promise<T> {
	const env = deps?.env ?? process.env;
	const isTTY = deps?.isTTY ?? Boolean(process.stdout.isTTY);
	const write = deps?.write ?? ((chunk: string) => process.stdout.write(chunk));
	const enabled = Boolean(env.TERN_PANE?.trim()) && isTTY;
	if (!enabled) return fn();
	const id = `omp-gpg-unlock-${++nextBlockedSeq}`;
	const titleB64 = Buffer.from(spec.title, "utf8").toString("base64");
	const msgB64 = Buffer.from(spec.msg, "utf8").toString("base64");
	write(`\x1b]7501;state=blocked:id=${id}:kind=${spec.kind}:title=${titleB64}:msg=${msgB64}\x1b\\`);
	try {
		return await fn();
	} finally {
		write(`\x1b]7501;state=clear:id=${id}\x1b\\`);
	}
}

export interface GpgUnlockOutcome {
	ok: boolean;
	text: string;
	details: GpgUnlockDetails;
}

export async function runInteractiveGpgUnlock(
	ctx: ExtensionContext,
	params: {
		reason: string;
		keyId?: string;
		signal?: AbortSignal;
		gpgBin?: string;
		gitBin?: string;
		gpgConnectAgentBin?: string;
		env?: NodeJS.ProcessEnv;
	},
): Promise<GpgUnlockOutcome> {
	let key: SigningKeyInfo;
	try {
		key = await resolveSigningKey(ctx.cwd, params.keyId, {
			gpgBin: params.gpgBin,
			gitBin: params.gitBin,
			env: params.env,
		});
	} catch (err) {
		return {
			ok: false,
			text: err instanceof Error ? err.message : String(err),
			details: { status: "failed" },
		};
	}

	if (await isKeyUnlocked(key.signingGrip, { gpgConnectAgentBin: params.gpgConnectAgentBin, env: params.env })) {
		return {
			ok: true,
			text: `GPG key ${key.keyId} is already unlocked in gpg-agent.`,
			details: { status: "already_unlocked", keyId: key.keyId, fingerprint: key.fingerprint },
		};
	}

	if (ctx.mode !== "tui" || !ctx.hasUI) {
		return {
			ok: false,
			text: "GPG unlock requires an interactive OMP TUI session (refused in non-interactive mode).",
			details: { status: "unavailable", keyId: key.keyId, fingerprint: key.fingerprint },
		};
	}

	let errorMessage: string | undefined;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		let password: Buffer | null = null;
		try {
			password = await withTernBlockedStatus(
				{ kind: "auth", title: "GPG Unlock", msg: "Unlock GPG signing key" },
				() =>
					ctx.ui.custom<Buffer | null>(
						(ui, _theme, _kb, done) =>
							createGpgUnlockOverlayView(
								ui,
								{
									key,
									reason: params.reason.trim(),
									attempt,
									maxAttempts: MAX_ATTEMPTS,
									errorMessage,
								},
								done,
							),
						{ overlay: true, signal: params.signal },
					),
			);
		} catch {
			return {
				ok: false,
				text: "GPG unlock cancelled.",
				details: { status: "cancelled", keyId: key.keyId, fingerprint: key.fingerprint },
			};
		}

		if (!password) {
			return {
				ok: false,
				text: "GPG unlock cancelled by user.",
				details: { status: "cancelled", keyId: key.keyId, fingerprint: key.fingerprint },
			};
		}

		const res = await unlockGpgKey({
			keyId: key.keyId,
			password,
			gpgBin: params.gpgBin,
			env: params.env,
			signal: params.signal,
		});

		if (res.ok) {
			const cached = await isKeyUnlocked(key.signingGrip, {
				gpgConnectAgentBin: params.gpgConnectAgentBin,
				env: params.env,
			});
			if (!cached) {
				return {
					ok: false,
					text: `GPG passphrase verified for ${key.keyId}, but gpg-agent did not cache keygrip ${key.signingGrip}.`,
					details: { status: "failed", keyId: key.keyId, fingerprint: key.fingerprint },
				};
			}
			return {
				ok: true,
				text: `Unlocked and cached GPG key ${key.keyId}${key.uid ? ` (${key.uid})` : ""} in gpg-agent.`,
				details: { status: "unlocked", keyId: key.keyId, fingerprint: key.fingerprint },
			};
		}

		if (res.badPassphrase) {
			const remaining = MAX_ATTEMPTS - attempt;
			if (remaining > 0) {
				errorMessage = `Bad passphrase — try again (${remaining} ${remaining === 1 ? "attempt" : "attempts"} left).`;
				continue;
			}
			return {
				ok: false,
				text: `GPG passphrase failed after ${MAX_ATTEMPTS} attempts.`,
				details: { status: "bad_passphrase", keyId: key.keyId, fingerprint: key.fingerprint },
			};
		}

		return {
			ok: false,
			text: `Failed to unlock GPG key ${key.keyId}: ${res.error ?? "unknown error"}`,
			details: { status: "failed", keyId: key.keyId, fingerprint: key.fingerprint },
		};
	}

	return {
		ok: false,
		text: "GPG passphrase failed.",
		details: { status: "bad_passphrase", keyId: key.keyId, fingerprint: key.fingerprint },
	};
}

export default function (pi: ExtensionAPI) {
	const z = pi.zod;

	const schema = z.object({
		reason: z
			.string()
			.min(1)
			.max(240)
			.describe("Concise reason why the GPG signing key needs to be unlocked (shown in the prompt modal)."),
		keyId: z
			.string()
			.optional()
			.describe("Optional GPG key ID, fingerprint, or email. Defaults to the repo's git user.signingkey."),
	});

	pi.registerTool({
		name: "gpg_unlock",
		label: "Unlock GPG Key",
		loadMode: "essential",
		description:
			"Prompt the user in-TUI to unlock and cache a GPG signing key in gpg-agent (no GUI pinentry required). Call when git commit or selective commit fails with a GPG pinentry timeout.",
		parameters: schema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const outcome = await runInteractiveGpgUnlock(ctx, {
				reason: params.reason,
				keyId: params.keyId,
				signal,
			});
			return {
				content: [{ type: "text", text: outcome.text }],
				details: outcome.details,
				isError: !outcome.ok,
			};
		},
		renderCall(args) {
			return renderGpgUnlockCall(args);
		},
		renderResult(result) {
			return renderGpgUnlockResult(result);
		},
	});

	pi.registerCommand("gpg-unlock", {
		description: "Unlock and cache your Git/GPG signing key passphrase directly inside OMP",
		handler: async (args, ctx) => {
			const outcome = await runInteractiveGpgUnlock(ctx, {
				reason: "Unlock GPG signing key for this session",
				keyId: args.trim() || undefined,
			});
			ctx.ui.notify(outcome.text, outcome.ok ? "info" : "error");
		},
	});
}
