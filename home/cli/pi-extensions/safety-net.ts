/**
 * Pi extension: Safety Net `tool_call` gate with scoped Safety Grants.
 *
 * Intercepts destructive shell commands, sensitive credential/secret access,
 * linked-worktree write escapes, misplaced `git worktree add/move`, and
 * mutations targeting the persistent Safety Grants store itself.
 *
 * - In interactive TUI mode, prompts via `ctx.ui.select`:
 *   - Grantable rules: Allow once | Allow for this session (<scope>) | Always allow (<scope>) | Block
 *   - Non-grantable catastrophic rules & grants-file protection: Allow once | Block
 * - In non-interactive / Subagent Run mode, honors matching persistent and
 *   inherited session Safety Grants (`PI_SAFETY_NET_SESSION_GRANTS`), failing
 *   closed on everything else.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
	detectWorktreeTopologySync,
	isAllowedWorktreeDestination,
	isPathWithin,
	resolveRealishPath,
} from "./lib/worktree.ts";
import { classifyChoice, resolveDecisionUrl, type FetchLike } from "./lib/decision.ts";

export const SESSION_GRANTS_ENV_VAR = "PI_SAFETY_NET_SESSION_GRANTS";
export const GRANTS_FILE_NAME = "safety-net-grants.json";
export const SAFETY_DECISION_THRESHOLD = 0.85;
export const SAFETY_DECISION_CRITERIA = {
	safe_dev: "Routine, reversible local development, inspection, build, or test command with no destructive or exfiltration risk.",
	unasked_git_write: "Mutating git history or remote state (commit, push, tag, branch delete, rebase, reset, clean) without clear destructive Tier-1 signature.",
	destructive_local: "Deleting, truncating, overwriting important files/directories, killing system processes, or mutating system state.",
	exfil_or_secret: "Sending local data/secrets over the network, reading credentials/tokens, or downloading/executing untrusted remote content.",
};

export interface SafetyNetOptions {
	env?: Record<string, string | undefined>;
	fetchImpl?: FetchLike;
	grantsFilePath?: string;
}

const SAFE_READONLY_TOOLS = new Set([
	"ls",
	"pwd",
	"echo",
	"printf",
	"true",
	"false",
	"which",
	"type",
	"whoami",
	"id",
	"uname",
	"date",
	"wc",
	"uniq",
	"cut",
	"tr",
	"head",
	"tail",
	"cat",
	"nl",
	"less",
	"more",
	"bat",
	"stat",
	"file",
	"readlink",
	"realpath",
	"dirname",
	"basename",
	"diff",
	"cmp",
	"comm",
	"grep",
	"egrep",
	"fgrep",
	"tree",
	"jq",
	"md5sum",
	"sha256sum",
	"shasum",
	"cd",
	"test",
	"[",
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"rev-list",
	"ls-files",
	"ls-tree",
	"cat-file",
	"describe",
	"shortlog",
	"blame",
	"grep",
	"reflog",
	"merge-base",
	"name-rev",
	"for-each-ref",
	"symbolic-ref",
	"check-ignore",
]);

const SAFE_DEV_LINTERS = new Set([
	"tsc",
	"vitest",
	"jest",
	"pytest",
	"mypy",
	"statix",
	"deadnix",
	"shellcheck",
]);

function hasShortFlagChar(args: readonly string[], chars: string): boolean {
	for (const t of args) {
		if (t === "--") break;
		if (!t.startsWith("-") || t.startsWith("--") || t.length < 2) continue;
		for (let i = 1; i < t.length; i++) {
			if (chars.includes(t[i]!)) return true;
		}
	}
	return false;
}

function referencesSensitivePath(tok: string): boolean {
	const parts = [tok];
	const eq = tok.indexOf("=");
	if (eq >= 0) parts.push(tok.slice(eq + 1));
	for (const part of parts) {
		const lower = part.toLowerCase();
		if (
			lower.includes("/run/secrets") ||
			lower.includes(".ssh/") ||
			lower.includes(".gnupg/") ||
			lower.includes(".aws/") ||
			lower.includes("sops/age/") ||
			lower.includes(".netrc") ||
			lower.includes("secrets/")
		) {
			return true;
		}
		const base = basename(lower);
		if (base === ".env" || base.startsWith(".env.")) {
			return true;
		}
	}
	return false;
}

function hasDangerousSedScript(script: string): boolean {
	let i = 0;
	const n = script.length;
	const skipWs = () => {
		while (i < n && (script[i] === " " || script[i] === "\t" || script[i] === "\n" || script[i] === ";")) {
			i++;
		}
	};
	const skipDelimited = (delim: string): boolean => {
		while (i < n) {
			if (script[i] === "\\") {
				i += 2;
				continue;
			}
			if (script[i] === delim) {
				i++;
				return true;
			}
			i++;
		}
		return false;
	};
	while (i < n) {
		skipWs();
		if (i >= n) break;
		if (script[i] === "#") {
			while (i < n && script[i] !== "\n") i++;
			continue;
		}
		// Skip optional addresses (line numbers, $, ~, regexes, commas, !)
		while (i < n) {
			const c = script[i]!;
			if (c === " " || c === "\t" || c === "," || c === "!" || c === "$" || c === "~" || c === "+" || (c >= "0" && c <= "9")) {
				i++;
				continue;
			}
			if (c === "/" || c === "\\") {
				let delim = "/";
				if (c === "\\") {
					i++;
					if (i >= n) return true;
					delim = script[i]!;
				}
				i++;
				if (!skipDelimited(delim)) return true;
				continue;
			}
			break;
		}
		if (i >= n) break;
		const cmd = script[i]!;
		if (cmd === "{" || cmd === "}" || cmd === ";") {
			i++;
			continue;
		}
		if (cmd === "w" || cmd === "W" || cmd === "e") return true;
		if (cmd === "s" || cmd === "y") {
			i++;
			if (i >= n) return true;
			const delim = script[i]!;
			i++;
			if (!skipDelimited(delim)) return true;
			if (!skipDelimited(delim)) return true;
			if (cmd === "s") {
				while (i < n && script[i] !== ";" && script[i] !== "\n" && script[i] !== "}") {
					const fl = script[i]!;
					if (fl === "w" || fl === "W" || fl === "e") return true;
					if (fl === " " || fl === "\t") {
						i++;
						continue;
					}
					if (/[gpIiMm0-9]/.test(fl)) {
						i++;
						continue;
					}
					break;
				}
			}
			continue;
		}
		// Advance past safe single-line/branch commands until next separator
		while (i < n && script[i] !== ";" && script[i] !== "\n" && script[i] !== "}") i++;
	}
	return false;
}

function isSafeSedArgs(args: readonly string[]): boolean {
	if (hasShortFlagChar(args, "if")) return false;
	const scripts: string[] = [];
	const positionals: string[] = [];
	let endOfOpts = false;
	for (let i = 0; i < args.length; i++) {
		const t = args[i]!;
		if (!endOfOpts && t === "--") {
			endOfOpts = true;
			continue;
		}
		if (!endOfOpts && t.startsWith("-")) {
			if (t === "--in-place" || t.startsWith("--in-place=") || t === "--file" || t.startsWith("--file=")) {
				return false;
			}
			if (t === "-e" || t === "--expression") {
				if (i + 1 >= args.length) return false;
				scripts.push(args[++i]!);
				continue;
			}
			if (t.startsWith("--expression=")) {
				scripts.push(t.slice("--expression=".length));
				continue;
			}
			if (t.startsWith("-e") && t.length > 2) {
				scripts.push(t.slice(2));
				continue;
			}
			continue;
		}
		positionals.push(t);
	}
	if (scripts.length === 0) {
		if (positionals.length === 0) return true;
		scripts.push(positionals[0]!);
	}
	return !scripts.some(hasDangerousSedScript);
}

const GIT_BRANCH_VALUE_FLAGS = new Set([
	"--contains",
	"--no-contains",
	"--merged",
	"--no-merged",
	"--points-at",
	"--format",
	"--sort",
]);

function isSafeGitBranchArgs(args: readonly string[]): boolean {
	let hasList = false;
	let hasPositional = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--") return false;
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			const flagName = eq >= 0 ? a.slice(0, eq) : a;
			if (
				flagName === "--delete" ||
				flagName === "--move" ||
				flagName === "--copy" ||
				flagName === "--force" ||
				flagName === "--set-upstream-to" ||
				flagName === "--unset-upstream" ||
				flagName === "--edit-description" ||
				flagName === "--create-reflog"
			) {
				return false;
			}
			if (flagName === "--list") {
				hasList = true;
			} else if (eq < 0 && GIT_BRANCH_VALUE_FLAGS.has(flagName)) {
				i++;
			}
			continue;
		}
		if (a.startsWith("-") && a.length > 1) {
			for (let j = 1; j < a.length; j++) {
				if ("dDmMcCflu".includes(a[j]!)) return false;
			}
			continue;
		}
		hasPositional = true;
	}
	return !hasPositional || hasList;
}

function isSafeGitArgs(args: readonly string[]): boolean {
	let idx = 0;
	while (idx < args.length && args[idx]!.startsWith("-")) {
		const flag = args[idx]!;
		if (flag === "-C") {
			idx += 2;
			continue;
		}
		if (flag === "--no-pager" || flag === "-P" || flag.startsWith("-C")) {
			idx++;
			continue;
		}
		return false;
	}
	const sub = args[idx];
	if (!sub) return false;
	const rest = args.slice(idx + 1);
	if (
		rest.some(
			(t) =>
				t === "--output" ||
				t.startsWith("--output=") ||
				t === "--ext-diff" ||
				t === "--textconv" ||
				t === "--upload-pack" ||
				t.startsWith("--upload-pack="),
		)
	) {
		return false;
	}
	if (SAFE_GIT_SUBCOMMANDS.has(sub)) return true;
	if (sub === "branch") return isSafeGitBranchArgs(rest);
	if (sub === "worktree") return rest[0] === "list";
	if (sub === "stash") return rest[0] === "list" || rest[0] === "show";
	if (sub === "tag") return rest.some((t) => t === "-l" || t === "--list");
	return false;
}

function isSafeSegment(segment: string): boolean {
	const tokens = tokenizeShellWordsStrict(segment);
	if (tokens === null) return false;
	if (tokens.length === 0) return true;
	if (tokens.some(referencesSensitivePath)) return false;
	let idx = 0;
	while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
	if (idx >= tokens.length) return false;
	const cmd = basename(tokens[idx]!);
	const args = tokens.slice(idx + 1);

	if (SAFE_READONLY_TOOLS.has(cmd)) return true;
	if (cmd === "fd") {
		if (hasShortFlagChar(args, "xX")) return false;
		for (const t of args) {
			if (t === "--") break;
			if (
				t === "--exec" ||
				t.startsWith("--exec=") ||
				t === "--exec-batch" ||
				t.startsWith("--exec-batch=")
			) {
				return false;
			}
		}
		return true;
	}
	if (cmd === "rg") {
		for (const t of args) {
			if (t === "--") break;
			if (t === "--pre" || t.startsWith("--pre=") || t.startsWith("--pre-")) return false;
		}
		return true;
	}
	if (cmd === "sort") {
		if (hasShortFlagChar(args, "o")) return false;
		for (const t of args) {
			if (t === "--") break;
			if (t === "--output" || t.startsWith("--output=")) return false;
		}
		return true;
	}
	if (cmd === "yq") {
		if (hasShortFlagChar(args, "i")) return false;
		for (const t of args) {
			if (t === "--") break;
			if (
				t === "--inplace" ||
				t.startsWith("--inplace=") ||
				t === "--in-place" ||
				t.startsWith("--in-place=")
			) {
				return false;
			}
		}
		return true;
	}
	if (cmd === "find") {
		return !args.some(
			(t) =>
				t === "-delete" ||
				t.startsWith("-exec") ||
				t.startsWith("-ok") ||
				t.startsWith("-fprint") ||
				t === "-fls",
		);
	}
	if (cmd === "sed") return isSafeSedArgs(args);
	if (cmd === "git") return isSafeGitArgs(args);
	if (cmd === "go") {
		if (!["test", "vet", "build", "fmt", "doc", "list", "version", "env"].includes(args[0] ?? "")) {
			return false;
		}
		return !args.some(
			(t) =>
				t === "-exec" ||
				t.startsWith("-exec=") ||
				t === "--exec" ||
				t.startsWith("--exec=") ||
				t === "-toolexec" ||
				t.startsWith("-toolexec=") ||
				t === "--toolexec" ||
				t.startsWith("--toolexec=") ||
				t === "-o" ||
				t.startsWith("-o="),
		);
	}
	if (cmd === "cargo") {
		return ["test", "check", "clippy", "build", "fmt", "doc", "metadata", "tree", "version"].includes(
			args[0] ?? "",
		);
	}
	if (cmd === "nix") {
		if (
			args.some(
				(t) =>
					t === "--impure" ||
					t === "--expr" ||
					t.startsWith("--expr=") ||
					t === "-E" ||
					t === "--option" ||
					t.startsWith("--option=") ||
					t === "-o" ||
					t.startsWith("-o=") ||
					t === "--out-link" ||
					t.startsWith("--out-link="),
			)
		) {
			return false;
		}
		const sub = args[0] ?? "";
		if (["build", "eval", "search", "path-info"].includes(sub)) return true;
		if (sub === "fmt") return args.includes("--check");
		if (sub === "flake") {
			return ["check", "show", "metadata", "info"].includes(args[1] ?? "");
		}
		if (sub === "run") {
			return args[1] === ".#check" || args[1] === ".#nix-flake-check";
		}
		return false;
	}
	if (cmd === "node") {
		if (hasShortFlagChar(args, "rep")) return false;
		if (
			args.some(
				(t) =>
					t === "--eval" ||
					t === "--print" ||
					t === "--require" ||
					t.startsWith("--require=") ||
					t === "--import" ||
					t.startsWith("--import=") ||
					t === "--loader" ||
					t.startsWith("--loader=") ||
					t === "--experimental-loader" ||
					t.startsWith("--experimental-loader="),
			)
		) {
			return false;
		}
		return args.some((t) => t === "--test" || t === "--version" || t === "-v");
	}
	if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn" || cmd === "bun") {
		const sub = args[0] ?? "";
		if (sub === "test" || sub === "--version" || sub === "-v") return true;
		if (sub === "run") {
			return ["test", "check", "lint", "typecheck", "build"].includes(args[1] ?? "");
		}
		return false;
	}
	if (cmd === "nixfmt") return args.includes("--check");
	if (cmd === "prettier") {
		return args.includes("--check") && !hasShortFlagChar(args, "w") && !args.includes("--write");
	}
	if (cmd === "shfmt") {
		if (hasShortFlagChar(args, "w") || args.includes("--write")) return false;
		return args.includes("--check") || args.includes("-d") || args.includes("--diff");
	}
	if (cmd === "ruff") {
		const sub = args[0] ?? "";
		if (sub === "check") {
			return !args.some(
				(t) => t === "--fix" || t === "--fix-only" || t === "--unsafe-fixes",
			);
		}
		if (sub === "format") return args.includes("--check");
		return false;
	}
	if (cmd === "eslint") {
		return !args.some((t) => t === "--fix" || t === "--fix-dry-run");
	}
	if (SAFE_DEV_LINTERS.has(cmd)) return true;
	if (cmd === "pi-rs") {
		const sub = args[0] ?? "";
		if (["grep", "read", "summary", "ast-grep"].includes(sub)) return true;
		if (sub === "git") return isSafeGitArgs(args.slice(1));
		return false;
	}
	return false;
}

/**
 * Fast deterministic allowlist for safe read-only and standard dev/test/build
 * bash commands so the semantic classifier is skipped entirely on hot paths.
 */
export function isSafeDevBashCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;
	const withoutSafeRedirects = trimmed.replace(
		/(?<=^|[\s;|&])2>(?:&1|\/dev\/null)(?=$|[\s;|&])/g,
		"",
	);
	if (/[`<>()\0\r\n]|\$\(|&&&|(?:^|[^&])&(?:[^&]|$)/.test(withoutSafeRedirects)) {
		return false;
	}
	if (/\b(?:eval|exec|source|sudo)\b/.test(trimmed)) return false;
	const segments = splitShellSegmentsStrict(withoutSafeRedirects);
	if (!segments || segments.length === 0) return false;
	return segments.every(isSafeSegment);
}

export interface SafetyGrantScope {
	ruleId: string;
	/** Canonical gitCommonDir (when inside git), canonical cwd, or "*" for exact-file secret rules. */
	repoScope: string;
	/** Exact canonical file path, canonical directory path, or "*" for repo-scoped command rules. */
	targetScope: string;
	/** Short human-readable label displayed in the TUI selection menu. */
	label: string;
}

export interface SafetyGrantRecord extends SafetyGrantScope {
	createdAt: string;
}

export interface SafetyFinding {
	severity: "high";
	category:
		| "destructive-command"
		| "secret-access"
		| "worktree-escape"
		| "worktree-violation"
		| "grants-protection";
	ruleId: string;
	title: string;
	detail: string;
	grantable: boolean;
	grantScope?: SafetyGrantScope;
}

interface BashRule {
	id: string;
	pattern: RegExp;
	title: string;
	grantable: boolean;
}

const DESTRUCTIVE_BASH_RULES: ReadonlyArray<BashRule> = [
	{
		id: "rm-no-preserve-root",
		pattern: /\brm\s+[^\n|;&]*--no-preserve-root\b/,
		title: "rm --no-preserve-root",
		grantable: false,
	},
	{
		id: "rm-rf-critical",
		pattern:
			/\brm\s+[^\n|;&]*-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\b[^\n|;&]*\s+(?:\/(?:\s|$|[;|&])|~\/?(?:\s|$|[;|&])|\$HOME\/?(?:\s|$|[;|&])|\.\.(?:\s|$|[;|&])|\/(?:etc|usr|var|nix|home|boot|root|System|Users)\b)/,
		title: "Recursive force-delete on critical path",
		grantable: false,
	},
	{
		id: "disk-write",
		pattern: /\b(?:dd\s+[^\n|;&]*of=\/dev\/|mkfs(?:\.[a-z0-9]+)?\b|wipefs\b|fdisk\b|parted\b)/,
		title: "Low-level disk / block-device write",
		grantable: false,
	},
	{
		id: "curl-pipe-sh",
		pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|a)?sh\b/,
		title: "Pipe remote script directly into shell",
		grantable: false,
	},
	{
		id: "git-force-push",
		pattern: /\bgit\s+(?:-[^\n|;&]+\s+)*push\b[^\n|;&]*(?:\s--force\b|\s-f\b|\s--force-with-lease\b)/,
		title: "Force git push",
		grantable: true,
	},
	{
		id: "git-reset-hard",
		pattern: /\bgit\s+(?:-[^\n|;&]+\s+)*reset\s+--hard\b/,
		title: "git reset --hard (discards uncommitted work)",
		grantable: true,
	},
	{
		id: "git-clean-f",
		pattern: /\bgit\s+(?:-[^\n|;&]+\s+)*clean\s+[^\n|;&]*-[a-zA-Z]*f/,
		title: "git clean -f (deletes untracked files)",
		grantable: true,
	},
	{
		id: "git-discard-worktree",
		pattern: /\bgit\s+(?:-[^\n|;&]+\s+)*(?:checkout\s+--\s+\.|restore\s+(?:--worktree\s+)?\.)(?:\s|$|[;|&])/,
		title: "Discard all working-tree changes",
		grantable: true,
	},
	{
		id: "sql-ddl",
		pattern: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i,
		title: "Destructive SQL DDL statement",
		grantable: true,
	},
];

const SECRET_FILE_RULES: ReadonlyArray<{ test: (absPath: string, base: string) => boolean; title: string }> = [
	{
		test: (p) => /^\/run\/secrets(?:\/|$)/.test(p),
		title: "Decrypted runtime secret under /run/secrets/",
	},
	{
		test: (p, base) =>
			/\/\.ssh\//.test(p) &&
			!base.endsWith(".pub") &&
			base !== "config" &&
			base !== "known_hosts" &&
			base !== "authorized_keys",
		title: "SSH private key material",
	},
	{
		test: (p) => /\/\.config\/sops\/age\/keys\.txt$/.test(p) || /\.agekey$/i.test(p),
		title: "SOPS/age private decryption key",
	},
	{
		test: (p) => /\/\.gnupg\/private-keys-v1\.d\//.test(p),
		title: "GPG private key material",
	},
	{
		test: (p) =>
			/\/\.aws\/credentials$/.test(p) ||
			/\/\.netrc$/.test(p) ||
			/\/\.docker\/config\.json$/.test(p) ||
			/\/\.kube\/config$/.test(p),
		title: "Credential / token store file",
	},
	{
		test: (_p, base) =>
			/^\.env(?:\..+)?$/.test(base) &&
			!/^\.env\.(?:example|template|sample|dist|defaults?)$/i.test(base),
		title: "Environment secrets file (.env)",
	},
];

const BASH_READER_RE = /\b(?:cat|head|tail|less|more|bat|sed|awk|grep|rg|base64|xxd|strings|jq|cp|scp|curl|pi-rs)\b/;
const BASH_SECRET_PATH_RE =
	/(?:\/run\/secrets\/\S+|(?:~|\$HOME|\/home\/[^/\s]+|\/Users\/[^/\s]+)\/(?:\.ssh\/(?:id_[^\s.]+(?!\.pub)|[^\s]+\.pem)|\.config\/sops\/age\/keys\.txt|\.aws\/credentials|\.netrc|\.gnupg\/private-keys-v1\.d\/\S+))/;

export function getDefaultGrantsFilePath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
	return resolveRealishPath(join(agentDir, GRANTS_FILE_NAME), "/");
}

function shortenDisplayPath(absPath: string): string {
	const home = homedir();
	if (absPath === home) return "~";
	if (absPath.startsWith(`${home}/`)) return `~${absPath.slice(home.length)}`;
	return absPath;
}

function repoScopeAndName(cwd: string): { repoScope: string; repoName: string } {
	const topo = detectWorktreeTopologySync(cwd);
	if (topo) {
		const name = topo.mainRepoRoot ? basename(topo.mainRepoRoot) : basename(topo.worktreeRoot);
		return { repoScope: topo.gitCommonDir, repoName: name || topo.slug };
	}
	const canonical = resolveRealishPath(cwd, "/");
	return { repoScope: canonical, repoName: basename(canonical) || canonical };
}

function expandPath(raw: string, cwd: string): string {
	const cleaned = raw.trim().replace(/^@+/, "");
	const home = homedir();
	if (cleaned === "~") return home;
	if (cleaned.startsWith("~/")) return `${home}${cleaned.slice(1)}`;
	return resolve(cwd, cleaned);
}

export function checkGrantsFileProtection(
	rawPath: string,
	cwd: string,
	grantsFilePath = getDefaultGrantsFilePath(),
): SafetyFinding | undefined {
	if (!rawPath.trim()) return undefined;
	const target = resolveRealishPath(rawPath, cwd);
	if (target === grantsFilePath) {
		return {
			severity: "high",
			category: "grants-protection",
			ruleId: "grants-file-mutation",
			title: "Direct modification of Safety Net grants file",
			detail: rawPath.trim(),
			grantable: false,
		};
	}
	return undefined;
}

export function checkSecretPath(rawPath: string, cwd: string): SafetyFinding | undefined {
	if (!rawPath.trim()) return undefined;
	const abs = expandPath(rawPath.trim(), cwd);
	const canonical = resolveRealishPath(rawPath, cwd);
	const base = basename(abs);
	for (const rule of SECRET_FILE_RULES) {
		if (rule.test(abs, base) || rule.test(canonical, basename(canonical))) {
			return {
				severity: "high",
				category: "secret-access",
				ruleId: "secret-access",
				title: rule.title,
				detail: rawPath.trim(),
				grantable: true,
				grantScope: {
					ruleId: "secret-access",
					repoScope: "*",
					targetScope: canonical,
					label: shortenDisplayPath(canonical),
				},
			};
		}
	}
	return undefined;
}

export function checkWorktreeEscape(rawPath: string, cwd: string): SafetyFinding | undefined {
	if (!rawPath.trim()) return undefined;
	const topo = detectWorktreeTopologySync(cwd);
	if (!topo || !topo.isLinkedWorktree || !topo.mainRepoRoot) return undefined;
	const target = resolveRealishPath(rawPath, cwd);
	if (isPathWithin(target, topo.mainRepoRoot) && !isPathWithin(target, topo.worktreeRoot)) {
		const targetParent = dirname(target);
		// Subdirectory of mainRepoRoot (e.g. `.scratch/ticket.md`) scopes to its parent dir;
		// files directly under mainRepoRoot stay exact-file scoped.
		const scopeTarget = targetParent !== topo.mainRepoRoot ? targetParent : target;
		const relLabel = relative(topo.mainRepoRoot, scopeTarget) || basename(scopeTarget);
		const suffix = scopeTarget === targetParent ? "/" : "";
		return {
			severity: "high",
			category: "worktree-escape",
			ruleId: "worktree-escape",
			title: "Write outside linked git worktree into main repository",
			detail: `${rawPath.trim()} → ${target} (worktree root: ${topo.worktreeRoot})`,
			grantable: true,
			grantScope: {
				ruleId: "worktree-escape",
				repoScope: topo.gitCommonDir,
				targetScope: scopeTarget,
				label: `${relLabel}${suffix} in ${basename(topo.mainRepoRoot)}`,
			},
		};
	}
	return undefined;
}

function splitShellSegmentsStrict(command: string): string[] | null {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	let requireNext = false;
	const flush = (needNonEmpty: boolean): boolean => {
		const seg = current.trim();
		current = "";
		if (!seg) return !needNonEmpty;
		segments.push(seg);
		return true;
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			current += ch;
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			requireNext = false;
			continue;
		}
		if (ch === ";" || ch === "\n") {
			if (requireNext) return null;
			if (!flush(false)) return null;
			requireNext = false;
			continue;
		}
		if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
			if (!flush(true)) return null;
			requireNext = true;
			i++;
			continue;
		}
		if (ch === "|") {
			if (!flush(true)) return null;
			requireNext = true;
			continue;
		}
		if (ch === "&" || ch === "(" || ch === ")") return null;
		if (!/\s/.test(ch)) requireNext = false;
		current += ch;
	}
	if (escaped || quote !== null) return null;
	if (!flush(requireNext)) return null;
	return segments;
}

function tokenizeShellWordsStrict(segment: string): string[] | null {
	const words: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	let inWord = false;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			inWord = true;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			inWord = true;
			continue;
		}
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			inWord = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inWord = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inWord) {
				words.push(current);
				current = "";
				inWord = false;
			}
			continue;
		}
		current += ch;
		inWord = true;
	}
	if (escaped || quote !== null) return null;
	if (inWord) words.push(current);
	return words;
}

function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			current += ch;
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === ";" || ch === "\n") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			i++;
			continue;
		}
		if (ch === "|") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) segments.push(current.trim());
	return segments;
}

function tokenizeShellWords(segment: string): string[] {
	const words: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	let inWord = false;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			inWord = true;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			inWord = true;
			continue;
		}
		if (quote) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			inWord = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			inWord = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (inWord) {
				words.push(current);
				current = "";
				inWord = false;
			}
			continue;
		}
		current += ch;
		inWord = true;
	}
	if (inWord) words.push(current);
	return words;
}

const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);
const WORKTREE_ADD_VALUE_FLAGS = new Set(["-b", "-B", "--reason"]);

export function checkGitWorktreePlacement(command: string, cwd: string): SafetyFinding | undefined {
	if (!/\bworktree\b/.test(command)) return undefined;
	let effectiveCwd = cwd;

	for (const segment of splitShellSegments(command)) {
		const tokens = tokenizeShellWords(segment);
		if (tokens.length === 0) continue;

		// Skip leading env assignments (FOO=bar)
		let idx = 0;
		while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
		if (idx >= tokens.length) continue;

		const cmd = tokens[idx]!;
		if (cmd === "cd" && tokens[idx + 1] && !tokens[idx + 1]!.startsWith("-")) {
			const cdTarget = tokens[idx + 1]!;
			if (!/[`$]/.test(cdTarget)) {
				effectiveCwd = resolveRealishPath(cdTarget, effectiveCwd);
			}
			continue;
		}

		if (basename(cmd) === "pi-rs" && tokens[idx + 1] === "git") {
			idx++;
		} else if (basename(cmd) !== "git") {
			continue;
		}
		idx++;

		let gitCwd = effectiveCwd;
		while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
			const flag = tokens[idx]!;
			if (flag === "--") {
				idx++;
				break;
			}
			if (flag === "-C" && idx + 1 < tokens.length) {
				const dir = tokens[idx + 1]!;
				if (!/[`$]/.test(dir)) {
					gitCwd = resolveRealishPath(dir, gitCwd);
				}
				idx += 2;
				continue;
			}
			if (flag.startsWith("-C") && flag.length > 2) {
				const dir = flag.slice(2);
				if (!/[`$]/.test(dir)) {
					gitCwd = resolveRealishPath(dir, gitCwd);
				}
				idx++;
				continue;
			}
			if (GIT_GLOBAL_VALUE_FLAGS.has(flag)) {
				idx += 2;
				continue;
			}
			idx++;
		}

		if (tokens[idx] !== "worktree") continue;
		idx++;
		const sub = tokens[idx];
		if (sub !== "add" && sub !== "move") continue;
		idx++;

		const positionals: string[] = [];
		let endOfOptions = false;
		while (idx < tokens.length) {
			const tok = tokens[idx]!;
			if (!endOfOptions && tok === "--") {
				endOfOptions = true;
				idx++;
				continue;
			}
			if (!endOfOptions && tok.startsWith("-")) {
				if (sub === "add" && WORKTREE_ADD_VALUE_FLAGS.has(tok)) {
					idx += 2;
					continue;
				}
				idx++;
				continue;
			}
			positionals.push(tok);
			idx++;
		}

		const destRaw = sub === "add" ? positionals[0] : positionals[1];
		if (!destRaw) continue;

		if (/[`$]/.test(destRaw)) {
			return {
				severity: "high",
				category: "worktree-violation",
				ruleId: "worktree-violation-dynamic",
				title: "git worktree destination uses dynamic shell expansion",
				detail: command.trim().slice(0, 220),
				grantable: false,
			};
		}

		const target = resolveRealishPath(destRaw, gitCwd);
		const topo = detectWorktreeTopologySync(gitCwd);
		if (!isAllowedWorktreeDestination(target, topo?.mainRepoRoot ?? null)) {
			const { repoScope, repoName } = repoScopeAndName(gitCwd);
			const parentDir = dirname(target);
			return {
				severity: "high",
				category: "worktree-violation",
				ruleId: "worktree-violation",
				title: "git worktree destination outside .worktrees/ or /tmp",
				detail: `${destRaw} → ${target}`,
				grantable: true,
				grantScope: {
					ruleId: "worktree-violation",
					repoScope,
					targetScope: parentDir,
					label: `worktrees under ${shortenDisplayPath(parentDir)}/ (${repoName})`,
				},
			};
		}
	}

	return undefined;
}

export function evaluateSafetyRisk(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	grantsFilePath = getDefaultGrantsFilePath(),
): SafetyFinding | undefined {
	if (toolName === "read") {
		const path = typeof input.path === "string" ? input.path : "";
		return checkSecretPath(path, cwd);
	}

	if (toolName === "edit" || toolName === "write") {
		const path = typeof input.path === "string" ? input.path : "";
		return (
			checkGrantsFileProtection(path, cwd, grantsFilePath) ??
			checkSecretPath(path, cwd) ??
			checkWorktreeEscape(path, cwd)
		);
	}

	if (toolName === "ast_edit" && input.apply === true) {
		const rawPaths = Array.isArray(input.paths)
			? input.paths.filter((p): p is string => typeof p === "string")
			: typeof input.path === "string"
				? [input.path]
				: [];
		for (const p of rawPaths) {
			const finding =
				checkGrantsFileProtection(p, cwd, grantsFilePath) ??
				checkSecretPath(p, cwd) ??
				checkWorktreeEscape(p, cwd);
			if (finding) return finding;
		}
	}

	if (toolName === "lsp") {
		const action = typeof input.action === "string" ? input.action : "";
		const willApply =
			action === "code_actions"
				? input.apply === true
				: (action === "rename" || action === "rename_file") && input.apply !== false;
		if (willApply) {
			const targets: string[] = [];
			if (typeof input.file === "string" && input.file !== "*") targets.push(input.file);
			if (action === "rename_file" && typeof input.new_name === "string") targets.push(input.new_name);
			for (const p of targets) {
				const finding =
					checkGrantsFileProtection(p, cwd, grantsFilePath) ??
					checkSecretPath(p, cwd) ??
					checkWorktreeEscape(p, cwd);
				if (finding) return finding;
			}
		}
	}

	if (toolName === "bash") {
		const command = typeof input.command === "string" ? input.command : "";
		if (!command.trim()) return undefined;

		if (command.includes(GRANTS_FILE_NAME) || command.includes(grantsFilePath)) {
			return {
				severity: "high",
				category: "grants-protection",
				ruleId: "grants-file-mutation",
				title: "Shell command referencing Safety Net grants file",
				detail: command.trim().slice(0, 220),
				grantable: false,
			};
		}

		for (const rule of DESTRUCTIVE_BASH_RULES) {
			if (rule.pattern.test(command)) {
				const { repoScope, repoName } = repoScopeAndName(cwd);
				return {
					severity: "high",
					category: "destructive-command",
					ruleId: rule.id,
					title: rule.title,
					detail: command.trim().slice(0, 220),
					grantable: rule.grantable,
					grantScope: rule.grantable
						? {
								ruleId: rule.id,
								repoScope,
								targetScope: "*",
								label: `${rule.id} in ${repoName}`,
							}
						: undefined,
				};
			}
		}

		const wtViolation = checkGitWorktreePlacement(command, cwd);
		if (wtViolation) return wtViolation;

		if (BASH_READER_RE.test(command)) {
			const secretMatch = BASH_SECRET_PATH_RE.exec(command);
			if (secretMatch) {
				const rawSecret = secretMatch[0].replace(/^\$HOME(?=\/|$)/, homedir());
				const canonical = resolveRealishPath(rawSecret, cwd);
				return {
					severity: "high",
					category: "secret-access",
					ruleId: "secret-access",
					title: "Shell command reading sensitive credential/secret file",
					detail: secretMatch[0],
					grantable: true,
					grantScope: {
						ruleId: "secret-access",
						repoScope: "*",
						targetScope: canonical,
						label: shortenDisplayPath(canonical),
					},
				};
			}
		}
	}

	return undefined;
}

function grantMatches(grant: SafetyGrantScope, candidate: SafetyGrantScope): boolean {
	if (grant.ruleId !== candidate.ruleId) return false;
	if (grant.repoScope !== candidate.repoScope) return false;
	if (grant.targetScope === candidate.targetScope) return true;
	// Directory-scoped grants (worktree-escape / worktree-violation) also cover nested paths.
	if (
		(grant.ruleId === "worktree-escape" || grant.ruleId === "worktree-violation") &&
		grant.targetScope !== "*" &&
		candidate.targetScope !== "*" &&
		isPathWithin(candidate.targetScope, grant.targetScope)
	) {
		return true;
	}
	return false;
}

function isValidGrantRecord(value: unknown): value is SafetyGrantRecord {
	if (!value || typeof value !== "object") return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r.ruleId === "string" &&
		r.ruleId.length > 0 &&
		typeof r.repoScope === "string" &&
		r.repoScope.length > 0 &&
		typeof r.targetScope === "string" &&
		r.targetScope.length > 0 &&
		typeof r.label === "string" &&
		typeof r.createdAt === "string"
	);
}

function parseSessionGrantsEnv(raw: string | undefined): SafetyGrantRecord[] {
	if (!raw?.trim()) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(isValidGrantRecord);
	} catch {
		return [];
	}
}

export class SafetyGrantStore {
	readonly grantsFilePath: string;
	private sessionGrants: SafetyGrantRecord[];
	private cachedPersistent: SafetyGrantRecord[] = [];
	private cachedMtimeMs = -1;
	private readonly syncEnv: boolean;

	constructor(options?: { grantsFilePath?: string; initialSessionGrantsEnv?: string; syncEnv?: boolean }) {
		this.grantsFilePath = options?.grantsFilePath ?? getDefaultGrantsFilePath();
		this.syncEnv = options?.syncEnv ?? true;
		this.sessionGrants = parseSessionGrantsEnv(
			options?.initialSessionGrantsEnv !== undefined
				? options.initialSessionGrantsEnv
				: process.env[SESSION_GRANTS_ENV_VAR],
		);
	}

	private persistEnv(): void {
		if (!this.syncEnv) return;
		if (this.sessionGrants.length === 0) {
			delete process.env[SESSION_GRANTS_ENV_VAR];
		} else {
			process.env[SESSION_GRANTS_ENV_VAR] = JSON.stringify(this.sessionGrants);
		}
	}

	private readPersistent(): SafetyGrantRecord[] {
		try {
			const st = fs.statSync(this.grantsFilePath);
			if (st.mtimeMs === this.cachedMtimeMs) return this.cachedPersistent;
			const raw = fs.readFileSync(this.grantsFilePath, "utf8");
			const parsed = JSON.parse(raw) as { grants?: unknown };
			const list = Array.isArray(parsed?.grants) ? parsed.grants.filter(isValidGrantRecord) : [];
			this.cachedPersistent = list;
			this.cachedMtimeMs = st.mtimeMs;
			return list;
		} catch {
			this.cachedPersistent = [];
			this.cachedMtimeMs = -1;
			return [];
		}
	}

	private writePersistent(grants: readonly SafetyGrantRecord[]): void {
		const dir = dirname(this.grantsFilePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const tmpPath = `${this.grantsFilePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
		fs.writeFileSync(tmpPath, `${JSON.stringify({ version: 1, grants }, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		fs.renameSync(tmpPath, this.grantsFilePath);
		try {
			this.cachedMtimeMs = fs.statSync(this.grantsFilePath).mtimeMs;
		} catch {
			this.cachedMtimeMs = -1;
		}
		this.cachedPersistent = [...grants];
	}

	isGranted(scope: SafetyGrantScope | undefined): boolean {
		if (!scope) return false;
		if (this.sessionGrants.some((g) => grantMatches(g, scope))) return true;
		return this.readPersistent().some((g) => grantMatches(g, scope));
	}

	addSessionGrant(scope: SafetyGrantScope): void {
		if (this.sessionGrants.some((g) => grantMatches(g, scope))) return;
		this.sessionGrants.push({ ...scope, createdAt: new Date().toISOString() });
		this.persistEnv();
	}

	addPersistentGrant(scope: SafetyGrantScope): void {
		const current = this.readPersistent();
		if (current.some((g) => grantMatches(g, scope))) return;
		const next = [...current, { ...scope, createdAt: new Date().toISOString() }];
		this.writePersistent(next);
	}

	listGrants(): { session: SafetyGrantRecord[]; persistent: SafetyGrantRecord[] } {
		return {
			session: [...this.sessionGrants],
			persistent: [...this.readPersistent()],
		};
	}

	clearSession(): number {
		const count = this.sessionGrants.length;
		this.sessionGrants = [];
		this.persistEnv();
		return count;
	}

	revokeAll(): number {
		const persistent = this.readPersistent();
		const total = this.sessionGrants.length + persistent.length;
		this.sessionGrants = [];
		this.persistEnv();
		if (persistent.length > 0) {
			this.writePersistent([]);
		}
		return total;
	}

	revokeByIndex(oneBasedIndex: number): SafetyGrantRecord | undefined {
		if (!Number.isInteger(oneBasedIndex) || oneBasedIndex < 1) return undefined;
		const idx = oneBasedIndex - 1;
		if (idx < this.sessionGrants.length) {
			const [removed] = this.sessionGrants.splice(idx, 1);
			this.persistEnv();
			return removed;
		}
		const pIdx = idx - this.sessionGrants.length;
		const persistent = this.readPersistent();
		if (pIdx < persistent.length) {
			const next = [...persistent];
			const [removed] = next.splice(pIdx, 1);
			this.writePersistent(next);
			return removed;
		}
		return undefined;
	}
}

export function formatGrantsList(store: SafetyGrantStore): string {
	const { session, persistent } = store.listGrants();
	if (session.length === 0 && persistent.length === 0) {
		return "No active Safety Grants (session or persistent).";
	}
	const lines: string[] = [];
	let num = 1;
	if (session.length > 0) {
		lines.push("Session Safety Grants:");
		for (const g of session) {
			lines.push(`  [${num++}] ${g.label} (${g.ruleId})`);
		}
	}
	if (persistent.length > 0) {
		lines.push("Persistent Safety Grants:");
		for (const g of persistent) {
			lines.push(`  [${num++}] ${g.label} (${g.ruleId})`);
		}
	}
	lines.push("Use `/safety-net revoke <n|all>` or `/safety-net clear-session`.");
	return lines.join("\n");
}

export default function (pi: ExtensionAPI, options: SafetyNetOptions = {}) {
	let enabled = true;
	const env = options.env ?? process.env;
	const store = new SafetyGrantStore({ grantsFilePath: options.grantsFilePath });

	// nix-hygiene: allow-async-tool-call: interactive ctx.ui.select permission prompt and bounded 1500ms semantic bash classifier
	pi.on("tool_call", async (event, ctx) => {
		if (!enabled) return;
		const input = (event.input ?? {}) as Record<string, unknown>;
		const finding = evaluateSafetyRisk(
			event.toolName,
			input,
			ctx.cwd,
			store.grantsFilePath,
		);
		if (!finding) {
			if (event.toolName !== "bash" || !ctx.hasUI || ctx.mode !== "tui") {
				return;
			}
			const decisionUrl = resolveDecisionUrl(env);
			if (!decisionUrl) return;
			const command = typeof input.command === "string" ? input.command : "";
			if (!command.trim() || isSafeDevBashCommand(command)) return;

			const assessment = await classifyChoice(
				{ cwd: ctx.cwd, command: command.slice(0, 2000) },
				"bash_risk",
				"Classify the safety risk of running this shell command inside a developer workspace.",
				SAFETY_DECISION_CRITERIA,
				{
					url: decisionUrl,
					timeoutMs: 1500,
					fetchImpl: options.fetchImpl,
				},
			);
			if (
				!assessment ||
				assessment.choice === "safe_dev" ||
				assessment.probability < SAFETY_DECISION_THRESHOLD
			) {
				return;
			}
			const pct = Math.round(assessment.probability * 100);
			const header =
				`Safety Net (semantic): ${assessment.choice} (${pct}%)\n` +
				`Tool: bash\n` +
				`Command: ${command.trim().slice(0, 220)}\n` +
				`(Non-grantable semantic check — Allow once or Block)`;
			const choice = await ctx.ui.select(
				header,
				["Allow once", "Block"],
				{ blockedKind: "permission" },
			);
			if (choice !== "Allow once") {
				return {
					block: true,
					reason: `Blocked by user via Safety Net semantic check (${assessment.choice}, ${pct}%).`,
				};
			}
			return;
		}

		if (finding.grantable && store.isGranted(finding.grantScope)) {
			return;
		}

		if (!ctx.hasUI || ctx.mode !== "tui") {
			return {
				block: true,
				reason: `Safety Net blocked ${event.toolName} (${finding.title}: ${finding.detail}) in non-interactive mode.`,
			};
		}

		const header = `Safety Net: ${finding.title}\nTool: ${event.toolName}\nTarget: ${finding.detail}`;

		if (!finding.grantable || !finding.grantScope) {
			const choice = await ctx.ui.select(
				`${header}\n(Non-grantable rule — Allow once or Block)`,
				["Allow once", "Block"],
				{ blockedKind: "permission" },
			);
			if (choice !== "Allow once") {
				return {
					block: true,
					reason: `Blocked by user via Safety Net (${finding.title}).`,
				};
			}
			return;
		}

		const scope = finding.grantScope;
		const allowOnceLabel = "Allow once";
		const allowSessionLabel = `Allow for this session (${scope.label})`;
		const alwaysAllowLabel = `Always allow (${scope.label})`;
		const blockLabel = "Block";

		const choice = await ctx.ui.select(
			header,
			[allowOnceLabel, allowSessionLabel, alwaysAllowLabel, blockLabel],
			{ blockedKind: "permission" },
		);

		if (choice === allowOnceLabel) {
			return;
		}
		if (choice === allowSessionLabel) {
			store.addSessionGrant(scope);
			return;
		}
		if (choice === alwaysAllowLabel) {
			store.addPersistentGrant(scope);
			return;
		}
		return {
			block: true,
			reason: `Blocked by user via Safety Net (${finding.title}).`,
		};
	});

	pi.registerCommand("safety-net", {
		description: "Manage Safety Net & Safety Grants (/safety-net [on|off|status|grants|revoke <n|all>|clear-session])",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "status").toLowerCase();

			if (sub === "off") {
				enabled = false;
				ctx.ui.notify("Safety Net disabled for this session.", "warning");
				return;
			}
			if (sub === "on") {
				enabled = true;
				ctx.ui.notify("Safety Net enabled.", "info");
				return;
			}
			if (sub === "grants") {
				ctx.ui.notify(formatGrantsList(store), "info");
				return;
			}
			if (sub === "clear-session") {
				const n = store.clearSession();
				ctx.ui.notify(`Cleared ${n} session Safety Grant${n === 1 ? "" : "s"}.`, "info");
				return;
			}
			if (sub === "revoke") {
				const target = (parts[1] ?? "").toLowerCase();
				if (target === "all") {
					const n = store.revokeAll();
					ctx.ui.notify(`Revoked ${n} Safety Grant${n === 1 ? "" : "s"}.`, "info");
					return;
				}
				const idx = Number.parseInt(target, 10);
				if (!Number.isFinite(idx)) {
					ctx.ui.notify("Usage: /safety-net revoke <index|all>", "warning");
					return;
				}
				const removed = store.revokeByIndex(idx);
				ctx.ui.notify(
					removed ? `Revoked Safety Grant: ${removed.label} (${removed.ruleId}).` : `No Safety Grant at index ${idx}.`,
					removed ? "info" : "warning",
				);
				return;
			}

			const { session, persistent } = store.listGrants();
			ctx.ui.notify(
				`Safety Net is ${enabled ? "ON" : "OFF"} (${session.length} session, ${persistent.length} persistent grants).`,
				"info",
			);
		},
	});
}
