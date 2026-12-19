/**
 * In-Pi Linux privilege elevation extension.
 *
 * Exposes the `elevate` tool (for agent-requested root actions) and `/elevate`
 * (alias `/sudo`) slash commands. Every invocation requires explicit human
 * review of the exact POSIX-quoted argv and fresh PAM authentication inside a
 * theme-native Pi TUI modal overlay — no external GUI popup, no NOPASSWD, no
 * cached sudo ticket left behind, and zero credentials in LLM/session state.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { existsSync, statSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { resolve } from "node:path";
import { Type } from "typebox";
import { buildHostClosure, verifyActivatedSystem } from "./nix-apply.ts";
import { ElevateOverlay } from "./overlay.ts";
import {
	formatShellArgv,
	hasNoNewPrivs,
	parseCommandLine,
	resolveAskpassBinary,
	runElevated,
	type ElevatedRunResult,
} from "./runner.ts";

const MAX_AUTH_ATTEMPTS = 3;
const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 600;

const elevateSchema = Type.Object({
	argv: Type.Array(Type.String({ minLength: 1 }), {
		minItems: 1,
		maxItems: 128,
		description:
			"Exact executable and arguments to run as root (no implicit shell interpolation; pass ['bash', '-lc', '...'] explicitly if a shell is needed).",
	}),
	reason: Type.String({
		minLength: 1,
		maxLength: 240,
		description: "Concise human-readable reason why root privileges are needed; shown verbatim in the approval modal.",
	}),
	cwd: Type.Optional(
		Type.String({
			description: "Working directory (relative to current cwd or absolute). Defaults to the current working directory.",
		}),
	),
	timeoutSec: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: MAX_TIMEOUT_SEC,
			description: "Execution timeout in seconds (default 120, max 600).",
		}),
	),
});

export interface ElevationDetails {
	status: "ok" | "failed" | "denied" | "auth_failed" | "unavailable";
	argv: string[];
	cwd: string;
	exitCode?: number | null;
	wallTimeSec?: number;
	truncated?: boolean;
	fullOutputPath?: string;
}

export interface ElevationOutcome {
	ok: boolean;
	text: string;
	details: ElevationDetails;
}

export async function runInteractiveElevation(
	ctx: ExtensionContext,
	params: {
		argv: string[];
		reason: string;
		cwd?: string;
		timeoutSec?: number;
		signal?: AbortSignal;
		onStream?: (preview: string) => void;
		sudoBin?: string;
		runtimeBaseDir?: string;
		procStatusPath?: string;
	},
): Promise<ElevationOutcome> {
	const argv = params.argv;
	const cwd = resolve(ctx.cwd, params.cwd ?? ".");

	if (process.platform !== "linux") {
		return {
			ok: false,
			text: "Privilege elevation in Pi is only supported on Linux.",
			details: { status: "unavailable", argv, cwd },
		};
	}

	if (ctx.mode !== "tui") {
		return {
			ok: false,
			text: "Privilege elevation requires an interactive Pi TUI session (refused in non-interactive mode).",
			details: { status: "unavailable", argv, cwd },
		};
	}

	if (hasNoNewPrivs(params.procStatusPath)) {
		return {
			ok: false,
			text: "Privilege elevation unavailable: NoNewPrivs is enabled on this process, which blocks setuid sudo from gaining root.",
			details: { status: "unavailable", argv, cwd },
		};
	}

	if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
		return {
			ok: false,
			text: `Working directory does not exist: ${cwd}`,
			details: { status: "failed", argv, cwd },
		};
	}

	let askpassBin: string;
	try {
		askpassBin = resolveAskpassBinary();
	} catch (err) {
		return {
			ok: false,
			text: err instanceof Error ? err.message : String(err),
			details: { status: "unavailable", argv, cwd },
		};
	}

	const timeoutMs = Math.min(MAX_TIMEOUT_SEC, Math.max(1, params.timeoutSec ?? DEFAULT_TIMEOUT_SEC)) * 1000;
	let errorMessage: string | undefined;

	for (let attempt = 1; attempt <= MAX_AUTH_ATTEMPTS; attempt++) {
		const password = await ctx.ui.custom<Buffer | null>(
			(tui, theme, _kb, done) =>
				new ElevateOverlay(
					tui,
					theme,
					{
						argv,
						cwd,
						reason: params.reason.trim(),
						attempt,
						maxAttempts: MAX_AUTH_ATTEMPTS,
						errorMessage,
					},
					done,
				),
			{
				overlay: true,
				overlayOptions: {
					anchor: "center",
					width: "74%",
					minWidth: 46,
					maxHeight: 24,
				},
			},
		);

		if (!password) {
			return {
				ok: false,
				text: "Privilege elevation denied by user.",
				details: { status: "denied", argv, cwd },
			};
		}

		let tail = "";
		let result: ElevatedRunResult;
		try {
			result = await runElevated({
				argv,
				cwd,
				password,
				askpassBin,
				sudoBin: params.sudoBin,
				runtimeBaseDir: params.runtimeBaseDir,
				timeoutMs,
				signal: params.signal,
				onOutput: (chunk) => {
					tail = (tail + chunk).slice(-4000);
					params.onStream?.(tail);
				},
			});
		} catch (err) {
			password.fill(0);
			return {
				ok: false,
				text: `Failed to spawn sudo: ${err instanceof Error ? err.message : String(err)}`,
				details: { status: "failed", argv, cwd },
			};
		}

		if (result.authRejected) {
			const remaining = MAX_AUTH_ATTEMPTS - attempt;
			if (remaining > 0) {
				errorMessage = `Authentication failed — try again (${remaining} ${remaining === 1 ? "attempt" : "attempts"} left).`;
				continue;
			}
			return {
				ok: false,
				text: `Authentication failed after ${MAX_AUTH_ATTEMPTS} attempts; command was not executed.`,
				details: { status: "auth_failed", argv, cwd },
			};
		}

		const headerParts = [
			result.timedOut
				? `Timed out after ${Math.round(timeoutMs / 1000)}s`
				: result.aborted
					? "Cancelled by user"
					: `exit ${result.exitCode ?? (result.signal ? `signal ${result.signal}` : "unknown")}`,
			`${result.wallTimeSec.toFixed(2)}s`,
		];
		const body = result.output.trimEnd();
		const truncNote = result.truncated
			? `\n\n[Output truncated${result.fullOutputPath ? `; full log saved to ${result.fullOutputPath}` : ""}]`
			: "";
		const text = `[${headerParts.join(" · ")}]\n${body || "(no output)"}${truncNote}`;
		const ok = result.exitCode === 0 && !result.timedOut && !result.aborted;
		return {
			ok,
			text,
			details: {
				status: ok ? "ok" : "failed",
				argv,
				cwd,
				exitCode: result.exitCode,
				wallTimeSec: result.wallTimeSec,
				truncated: result.truncated,
				fullOutputPath: result.fullOutputPath,
			},
		};
	}

	return {
		ok: false,
		text: "Authentication failed.",
		details: { status: "auth_failed", argv, cwd },
	};
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "elevate",
		label: "Elevate (root)",
		promptSnippet: "Run a single reviewed command as root on Linux with in-Pi PAM authentication",
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: false,
			openWorldHint: false,
		},
		description:
			"Run a single command as root on Linux after explicit human review and in-Pi PAM authentication. Pass exact argv (no implicit shell) and a concise reason. Never pass passwords in arguments or chat.",
		parameters: elevateSchema,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const outcome = await runInteractiveElevation(ctx, {
				argv: params.argv,
				reason: params.reason,
				cwd: params.cwd,
				timeoutSec: params.timeoutSec,
				signal,
				onStream: (preview) => {
					onUpdate?.({
						content: [{ type: "text", text: preview }],
						details: { status: "ok", argv: params.argv, cwd: resolve(ctx.cwd, params.cwd ?? ".") },
					});
				},
			});
			return {
				content: [{ type: "text", text: outcome.text }],
				details: outcome.details,
				isError: !outcome.ok,
			};
		},
		renderCall(args, theme) {
			const cmd = Array.isArray(args.argv) ? formatShellArgv(args.argv) : "";
			const reason = typeof args.reason === "string" ? args.reason : "";
			let line = theme.fg("warning", theme.bold("elevate ")) + theme.fg("text", cmd);
			if (reason) line += "\n" + theme.fg("dim", `  ${reason}`);
			return new Text(line, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) {
				const first = result.content[0];
				const preview = first && first.type === "text" ? first.text.split("\n").slice(-6).join("\n") : "Running…";
				return new Text(theme.fg("warning", "Running as root…") + (preview ? "\n" + theme.fg("dim", preview) : ""), 0, 0);
			}
			const details = result.details as ElevationDetails | undefined;
			const first = result.content[0];
			const body = first && first.type === "text" ? first.text : "";
			if (details?.status === "denied") {
				return new Text(theme.fg("warning", "✗ Elevation denied by user"), 0, 0);
			}
			if (details?.status === "auth_failed") {
				return new Text(theme.fg("error", "✗ Authentication failed"), 0, 0);
			}
			if (details?.status === "unavailable") {
				return new Text(theme.fg("error", `✗ ${body}`), 0, 0);
			}
			const ok = details?.status === "ok";
			const badge = ok
				? theme.fg("success", `✓ root exit 0 (${(details?.wallTimeSec ?? 0).toFixed(2)}s)`)
				: theme.fg("error", `✗ root exit ${details?.exitCode ?? "?"} (${(details?.wallTimeSec ?? 0).toFixed(2)}s)`);
			if (!expanded) {
				const lines = body.split("\n").filter(Boolean);
				const summary = lines.length > 1 ? lines.slice(1, 5).join("\n") : "";
				return new Text(badge + (summary ? "\n" + theme.fg("dim", summary) : ""), 0, 0);
			}
			return new Text(badge + (body ? "\n" + theme.fg("toolOutput", body) : ""), 0, 0);
		},
	});

	const handleSlash = async (args: string, ctx: ExtensionContext) => {
		const trimmed = args.trim();
		if (!trimmed) {
			ctx.ui.notify("Usage: /elevate <command> [args...]", "info");
			return;
		}
		let argv: string[];
		try {
			argv = parseCommandLine(trimmed);
		} catch (err) {
			ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
			return;
		}
		if (argv.length === 0) {
			ctx.ui.notify("Usage: /elevate <command> [args...]", "info");
			return;
		}
		const outcome = await runInteractiveElevation(ctx, {
			argv,
			reason: "Direct /elevate command requested by user",
		});
		ctx.ui.notify(outcome.text, outcome.ok ? "info" : "error");
	};

	pi.registerCommand("elevate", {
		description: "Approve and run a command as root directly inside Pi (PAM via sudo -k -A)",
		handler: handleSlash,
	});
	pi.registerCommand("sudo", {
		description: "Alias for /elevate <command>",
		handler: handleSlash,
	});
	pi.registerCommand("nix-apply", {
		description: "Build NixOS closure unprivileged and activate it directly inside Pi",
		handler: async (args, ctx) => {
			if (process.platform !== "linux") {
				ctx.ui.notify("/nix-apply is only supported on Linux.", "error");
				return;
			}
			const host = args.trim() || osHostname();
			ctx.ui.notify(`Building NixOS closure for ${host} (unprivileged)…`, "info");
			let closure: string;
			try {
				closure = await buildHostClosure({ repoDir: ctx.cwd, hostname: host });
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				return;
			}
			const outcome = await runInteractiveElevation(ctx, {
				argv: ["/run/current-system/sw/bin/nixos-rebuild", "switch", "--store-path", closure, "--no-reexec"],
				reason: `Activate built NixOS closure for ${host}`,
				cwd: ctx.cwd,
				timeoutSec: 300,
			});
			if (!outcome.ok) {
				ctx.ui.notify(outcome.text, "error");
				return;
			}
			try {
				const verified = verifyActivatedSystem(closure);
				if (!verified.matched) {
					ctx.ui.notify(
						`Activation exited 0 but /run/current-system points to ${verified.activeSystem} instead of ${closure}.`,
						"error",
					);
					return;
				}
				ctx.ui.notify(`Activated ${closure}`, "info");
			} catch (err) {
				ctx.ui.notify(
					`Activated closure, but failed to verify /run/current-system: ${err instanceof Error ? err.message : String(err)}`,
					"error",
				);
			}
		},
	});
}
