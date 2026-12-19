/**
 * In-Pi GPG key unlock extension (`gpg_unlock` tool + `/gpg-unlock` command).
 *
 * Unlocks and caches the signing key passphrase in `gpg-agent` via loopback
 * `--passphrase-fd 0` from a masked TUI modal, so remote/headless `git commit`
 * signing works without GUI pinentry.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { GpgUnlockOverlay } from "./overlay.ts";
import { isKeyUnlocked, resolveSigningKey, unlockGpgKey, type SigningKeyInfo } from "./runner.ts";

const MAX_ATTEMPTS = 3;

const gpgUnlockSchema = Type.Object({
	reason: Type.String({
		minLength: 1,
		maxLength: 240,
		description: "Concise reason why the GPG signing key needs to be unlocked (shown in the prompt modal).",
	}),
	keyId: Type.Optional(
		Type.String({
			description: "Optional GPG key ID, fingerprint, or email. Defaults to the repo's git user.signingkey.",
		}),
	),
});

export interface GpgUnlockDetails {
	status: "unlocked" | "already_unlocked" | "cancelled" | "bad_passphrase" | "failed" | "unavailable";
	keyId?: string;
	fingerprint?: string;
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

	if (ctx.mode !== "tui") {
		return {
			ok: false,
			text: "GPG unlock requires an interactive Pi TUI session (refused in non-interactive mode).",
			details: { status: "unavailable", keyId: key.keyId, fingerprint: key.fingerprint },
		};
	}

	let errorMessage: string | undefined;
	for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
		const password = await ctx.ui.custom<Buffer | null>(
			(tui, theme, _kb, done) =>
				new GpgUnlockOverlay(
					tui,
					theme,
					{
						key,
						reason: params.reason.trim(),
						attempt,
						maxAttempts: MAX_ATTEMPTS,
						errorMessage,
					},
					done,
				),
			{
				overlay: true,
				overlayOptions: {
					anchor: "center",
					width: 82,
					maxHeight: "75%",
					margin: 1,
				},
			},
		);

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
	pi.registerTool({
		name: "gpg_unlock",
		label: "Unlock GPG Key",
		description:
			"Prompt the user in-Pi to unlock and cache a GPG signing key in gpg-agent (no GUI pinentry required). Call when git commit fails with a GPG pinentry timeout.",
		parameters: gpgUnlockSchema,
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
		renderCall(args, theme) {
			const keyId = typeof args.keyId === "string" && args.keyId ? args.keyId : "git signing key";
			const reason = typeof args.reason === "string" ? args.reason : "";
			let line = theme.fg("accent", theme.bold("gpg_unlock ")) + theme.fg("text", keyId);
			if (reason) line += "\n" + theme.fg("dim", `  ${reason}`);
			return new Text(line, 0, 0);
		},
		renderResult(result, _options, theme) {
			const first = result.content[0];
			const body = first && first.type === "text" ? first.text : "";
			const details = result.details as GpgUnlockDetails | undefined;
			const status = details?.status;
			if (status === "unlocked" || status === "already_unlocked") {
				return new Text(theme.fg("success", `✓ ${body}`), 0, 0);
			}
			if (status === "cancelled") {
				return new Text(theme.fg("warning", `✗ ${body}`), 0, 0);
			}
			return new Text(theme.fg("error", `✗ ${body}`), 0, 0);
		},
	});

	pi.registerCommand("gpg-unlock", {
		description: "Unlock and cache your Git/GPG signing key passphrase directly inside Pi",
		handler: async (args, ctx) => {
			const outcome = await runInteractiveGpgUnlock(ctx, {
				reason: "Unlock GPG signing key for this session",
				keyId: args.trim() || undefined,
			});
			ctx.ui.notify(outcome.text, outcome.ok ? "info" : "error");
		},
	});
}
