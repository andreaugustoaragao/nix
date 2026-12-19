/**
 * In-OMP Linux privilege elevation extension.
 *
 * Exposes the `elevate` tool (for agent-requested root actions) and `/elevate`
 * (alias `/sudo`) plus `/nix-apply` slash commands. Every invocation requires
 * explicit human review of the exact POSIX-quoted argv and fresh PAM authentication
 * inside a theme-native OMP TUI modal overlay — no external GUI popup, no NOPASSWD,
 * no cached sudo ticket left behind, and zero credentials in LLM/session state.
 */

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { existsSync, statSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { resolve } from "node:path";
import { buildHostClosure, verifyActivatedSystem } from "./nix-apply.ts";
import {
	createElevateOverlayView,
	renderElevateCall,
	renderElevateResult,
	type ElevationDetails,
} from "./overlay.tsx";
import {
	hasNoNewPrivs,
	parseCommandLine,
	resolveAskpassBinary,
	runElevated,
	type ElevatedRunResult,
} from "./runner.ts";

const MAX_AUTH_ATTEMPTS = 3;
const DEFAULT_TIMEOUT_SEC = 120;
const MAX_TIMEOUT_SEC = 600;

export type { ElevationDetails };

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
			text: "Privilege elevation in OMP is only supported on Linux.",
			details: { status: "unavailable", argv, cwd },
		};
	}

	if (ctx.mode !== "tui" || !ctx.hasUI) {
		return {
			ok: false,
			text: "Privilege elevation requires an interactive OMP TUI session (refused in non-interactive mode).",
			details: { status: "unavailable", argv, cwd },
		};
	}

	if (hasNoNewPrivs(params.procStatusPath)) {
		return {
			ok: false,
			text: "Privilege elevation unavailable: NoNewPrivs is enabled on this process (for example inside buildFHSEnv/bwrap), which blocks setuid sudo from gaining root. Run omp without the FHS bwrap sandbox to use elevate.",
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
		let password: Buffer | null = null;
		try {
			password = await ctx.ui.custom<Buffer | null>(
				(ui, _theme, _kb, done) =>
					createElevateOverlayView(
						ui,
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
					signal: params.signal,
				},
			);
		} catch {
			return {
				ok: false,
				text: "Privilege elevation cancelled.",
				details: { status: "denied", argv, cwd },
			};
		}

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
	const z = pi.zod;

	const elevateSchema = z.object({
		argv: z
			.array(z.string().min(1))
			.min(1)
			.max(128)
			.describe(
				"Exact executable and arguments to run as root (no implicit shell interpolation; pass ['bash', '-lc', '...'] explicitly if a shell is needed).",
			),
		reason: z
			.string()
			.min(1)
			.max(240)
			.describe("Concise human-readable reason why root privileges are needed; shown verbatim in the approval modal."),
		cwd: z
			.string()
			.optional()
			.describe("Working directory (relative to current cwd or absolute). Defaults to the current working directory."),
		timeoutSec: z
			.number()
			.int()
			.min(1)
			.max(MAX_TIMEOUT_SEC)
			.optional()
			.describe("Execution timeout in seconds (default 120, max 600)."),
	});

	pi.registerTool({
		name: "elevate",
		label: "Elevate (root)",
		loadMode: "essential",
		description:
			"Run a single command as root on Linux after explicit human review and in-OMP PAM authentication. Pass exact argv (no implicit shell) and a concise reason. Never pass passwords in arguments or chat.",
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
		renderCall(args) {
			return renderElevateCall(args);
		},
		renderResult(result, options) {
			return renderElevateResult(result, options);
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
		description: "Approve and run a command as root directly inside OMP (PAM via sudo -k -A)",
		handler: handleSlash,
	});
	pi.registerCommand("sudo", {
		description: "Alias for /elevate <command>",
		handler: handleSlash,
	});
	pi.registerCommand("nix-apply", {
		description: "Build NixOS closure unprivileged and activate it directly inside OMP",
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
