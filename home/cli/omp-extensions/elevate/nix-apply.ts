/**
 * Unprivileged NixOS closure build and safety guards for in-OMP activation.
 *
 * Mirrors `noctalia-nix-rebuild.py` invariants:
 * - Builds strictly as the unprivileged user (`nix build --json --no-write-lock-file`).
 * - Validates that the build produced exactly one host-matching system closure.
 * - Rejects live `tmp.mount` transitions that could tear down D-Bus/logind.
 * - Verifies `realpath("/run/current-system") === builtClosure` after activation.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Parse and strictly validate the single NixOS system store path from `nix build --json`. */
export function parseBuiltClosure(stdout: string, hostname: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new Error("Build did not emit valid JSON output.");
	}
	if (!Array.isArray(parsed) || parsed.length !== 1) {
		throw new Error("Build did not return exactly one system closure for this host.");
	}
	const entry = parsed[0] as { outputs?: Record<string, unknown> } | null;
	const outPath = entry?.outputs?.out;
	const pattern = new RegExp(`^/nix/store/[0-9a-z]{32}-nixos-system-${escapeRegExp(hostname)}-[^/\\s]+$`);
	if (typeof outPath !== "string" || !pattern.test(outPath)) {
		throw new Error(`Build output is not a valid system closure for host "${hostname}".`);
	}
	return outPath;
}

function isRegularFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** Reject live activation if `/tmp` storage (`tmp.mount`) differs between active and target closures. */
export function assertTmpMountUnchanged(
	targetClosure: string,
	currentSystem = "/run/current-system",
): void {
	const activeTmp = isRegularFile(join(currentSystem, "etc/systemd/system/tmp.mount"));
	const targetTmp = isRegularFile(join(targetClosure, "etc/systemd/system/tmp.mount"));
	if (activeTmp !== targetTmp) {
		throw new Error(
			"Changing /tmp storage requires a boot-only update and reboot; refusing a live switch that could interrupt D-Bus and the desktop.",
		);
	}
}

/** Verify `/run/current-system` actually resolved to the exact built closure after switch. */
export function verifyActivatedSystem(
	targetClosure: string,
	currentSystem = "/run/current-system",
): { matched: boolean; activeSystem: string } {
	const activeSystem = realpathSync(currentSystem);
	return { matched: activeSystem === targetClosure, activeSystem };
}

export function defaultResultLink(env: NodeJS.ProcessEnv = process.env): string {
	const stateBase = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	const stateDir = join(stateBase, "pi-nix-apply");
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	return join(stateDir, "result");
}

export interface BuildClosureOptions {
	repoDir: string;
	hostname: string;
	outLink?: string;
	nixBin?: string;
	signal?: AbortSignal;
	onLog?: (chunk: string) => void;
}

/** Build the host's NixOS toplevel closure strictly as the logged-in unprivileged user. */
export async function buildHostClosure(options: BuildClosureOptions): Promise<string> {
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		throw new Error("Run the Nix build as your normal user, not root.");
	}
	if (!existsSync(join(options.repoDir, "flake.nix"))) {
		throw new Error(`No flake.nix found in ${options.repoDir}.`);
	}
	const outLink = options.outLink ?? defaultResultLink();
	const target = `${options.repoDir}#nixosConfigurations.${options.hostname}.config.system.build.toplevel`;
	const nixBin = options.nixBin ?? "nix";

	const { code, stdout, stderr } = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
		(resolve, reject) => {
			const child = spawn(
				nixBin,
				["build", "--json", "--no-write-lock-file", "--print-build-logs", "--out-link", outLink, target],
				{ cwd: options.repoDir, stdio: ["ignore", "pipe", "pipe"] },
			);
			const outChunks: string[] = [];
			const errChunks: string[] = [];
			child.stdout.on("data", (buf: Buffer) => outChunks.push(buf.toString("utf8")));
			child.stderr.on("data", (buf: Buffer) => {
				const text = buf.toString("utf8");
				errChunks.push(text);
				options.onLog?.(text);
			});

			const onAbort = () => child.kill("SIGTERM");
			if (options.signal) {
				if (options.signal.aborted) onAbort();
				else options.signal.addEventListener("abort", onAbort, { once: true });
			}
			child.once("error", (err) => {
				options.signal?.removeEventListener("abort", onAbort);
				reject(err);
			});
			child.once("close", (exitCode) => {
				options.signal?.removeEventListener("abort", onAbort);
				resolve({ code: exitCode, stdout: outChunks.join(""), stderr: errChunks.join("") });
			});
		},
	);

	if (code !== 0) {
		const tail = stderr.trim().split("\n").slice(-15).join("\n");
		throw new Error(`Nix build failed (exit ${code ?? "?"})${tail ? `:\n${tail}` : ""}`);
	}

	const closure = parseBuiltClosure(stdout, options.hostname);
	assertTmpMountUnchanged(closure);
	return closure;
}
