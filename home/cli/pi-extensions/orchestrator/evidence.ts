import { resolve } from "node:path";
import { isReadOnlySegment, parseReadOnlyShell, resolveGitSub, type HandoffPayload } from "./protocol.ts";

export const AUDIT = "orchestrator.audit.v1";
type Brief = Extract<HandoffPayload, { action: "execute" }>;
type State = "missing" | "passed" | "failed" | "blocked";
type Check = { kind: "bash" | "read" | "runtime" | "manual"; target: string; expected?: string; status: State };

// Never execute a string from a brief. Only correlate an independently observed call.
function requirement(label: string, cwd: string): Check {
	const match = /^(read|bash|runtime)(?::\s*|\s+)(\S.*)$/.exec(label);
	const kind = (match?.[1] ?? "manual") as Check["kind"];
	const value = (match?.[2] ?? label).trim();
	const [target, expected] = kind === "runtime" ? value.split(" => ") : [value];
	return { kind, target: kind === "read" ? resolve(cwd, target) : target, expected, status: "missing" };
}

export function validateCheck(label: string): string | undefined {
	const check = requirement(label, "/");
	if (check.kind === "read") {
		if (/[\r\n]/.test(label)) return "multiline read check is not allowed";
		if (label.startsWith("read:") || /^read \S+$/.test(label)) return undefined;
		return "use 'read: <path>'";
	}
	if (check.kind === "manual") return "missing 'bash:', 'read:', or 'runtime:' prefix (no prose)";
	if (activation(check.target) || replacement(check.target)) return "deployment/activation command is not allowed as a check";
	if (/\s--(?:help|version|dry-run)\b/.test(check.target)) return "--help/--version/--dry-run is not a valid check";
	if (/^(?:!|true|echo|printf|exit|:|false)(?:\s|$)/.test(check.target)) return "no-op command is not a valid check";
	if (!standalone(check.target)) return "must be a single standalone command (no pipes, chains, or unsafe redirects)";
	if (check.kind === "runtime") {
		if (!check.expected?.trim() || label.split(" => ").length !== 2) {
			return "runtime check must use 'runtime: <command> => <exact output line>'";
		}
		return undefined;
	}
	if (/^git(?:\s+-C\s+\S+)?\s+(?:status\b|diff\b.*\s--(?:stat|shortstat|numstat|name-only|name-status)\b)/.test(check.target)) {
		return "status/stat-only git command is not a verification check";
	}
	return undefined;
}

export function validCheck(label: string): boolean {
	return validateCheck(label) === undefined;
}

function standalone(command: string): boolean {
	const parts = parseReadOnlyShell(command);
	return parts?.length === 1 && !/^(?:!|true|echo|printf|exit|:|false)(?:\s|$)/.test(command);
}

// The managed pi-rs tool_call hook wraps commands and shell-quotes arguments.
// Match a single argv, never substrings of compound shell commands.
function argv(command: string): string[] {
	const words = parseReadOnlyShell(command)?.[0] ?? [];
	return words[0] === "pi-rs" ? words.slice(1) : words;
}

function sameCommand(actual: string, target: string): boolean {
	if (actual === target) return true;
	if (!standalone(actual) || !standalone(target)) return false;
	const words = argv(actual);
	const expected = argv(target);
	return words.length === expected.length && words.every((word, i) => word === expected[i]);
}

function safeOutLink(value: string): boolean {
	return !value.split("/").includes("..") && /^(?:result|\/tmp\/.+|(?:\/home\/[^/\s]+|\$HOME)\/\.local\/state\/.+)$/.test(value);
}

function safeStateDir(value: string): boolean {
	return !value.split("/").includes("..") && /^(?:\/tmp(?:\/.*)?|(?:\/home\/[^/\s]+|\$HOME)\/\.local\/state\/pi-nix-apply(?:\/.*)?)$/.test(value);
}

function isSafeNixValidation(words: readonly string[]): boolean {
	const args = words.slice(1);
	const pos: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (
			a === "--write-to" ||
			a.startsWith("--write-to=") ||
			a === "--update-input" ||
			a === "--recreate-lock-file" ||
			a === "--commit-lock-file"
		) {
			return false;
		}
		if (a === "-o" || a === "--out-link") {
			const next = args[i + 1];
			if (!next || !safeOutLink(next)) return false;
			i++;
			continue;
		}
		if (a.startsWith("--out-link=")) {
			if (!safeOutLink(a.slice("--out-link=".length))) return false;
			continue;
		}
		if (a === "--option") {
			i += 2;
			continue;
		}
		if (a === "--builders" || a === "--extra-experimental-features" || a === "--store") {
			i += 1;
			continue;
		}
		if (a === "--") {
			pos.push("--");
			break;
		}
		if (!a.startsWith("-")) pos.push(a);
	}
	if (pos[0] === "build") return true;
	if (pos[0] === "flake" && pos[1] === "check") return true;
	if (pos[0] === "run" && pos[1] === ".#check" && pos[2] === "--") return true;
	return false;
}

function isNonInvalidatingGit(args: readonly string[]): boolean {
	if (
		args.some(
			(a) =>
				a === "-c" ||
				a.startsWith("-c") ||
				a === "--exec-path" ||
				a.startsWith("--exec-path=") ||
				a === "--output" ||
				a.startsWith("--output="),
		)
	) {
		return false;
	}
	const { sub, rest } = resolveGitSub(args);
	if (!sub) return false;
	if (sub === "add" || sub === "commit" || sub === "push") return true;
	if (sub === "restore") {
		let staged = false;
		for (const a of rest) {
			if (a === "--") break;
			if (a === "--worktree" || a === "-W" || (/^-[^-]+$/.test(a) && a.includes("W"))) return false;
			if (a === "--staged" || a === "-S" || (/^-[^-]+$/.test(a) && a.includes("S"))) staged = true;
		}
		return staged;
	}
	return false;
}

function isDirectTscNoEmit(words: readonly string[]): boolean {
	if (words.length === 0) return false;
	const bin = words[0]!;
	if ((bin === "tsc" || bin.endsWith("/tsc")) && words.includes("--noEmit")) return true;
	if (bin === "npx" && words[1] === "tsc" && words.includes("--noEmit")) return true;
	if ((bin === "npm" || bin === "pnpm" || bin === "bun") && words[1] === "run" && words[2] === "typecheck") return true;
	return false;
}

function isTscNoEmit(words: readonly string[]): boolean {
	if (isDirectTscNoEmit(words)) return true;
	if (words[0] === "nix" && (words[1] === "develop" || words[1] === "shell")) {
		const cIdx = words.findIndex((w, i) => i >= 2 && (w === "-c" || w === "--command"));
		if (cIdx !== -1) return isDirectTscNoEmit(words.slice(cIdx + 1));
	}
	if (words[0] === "nix" && words[1] === "run") {
		const sepIdx = words.indexOf("--", 2);
		if (sepIdx !== -1) {
			const target = words.slice(2, sepIdx).find(w => !w.startsWith("-"));
			if (target && /#typescript$/.test(target) && words.slice(sepIdx + 1).includes("--noEmit")) return true;
		}
	}
	return false;
}

function isValidationSegment(rawSeg: readonly string[]): boolean {
	const words = rawSeg[0] === "pi-rs" ? rawSeg.slice(1) : rawSeg;
	if (words.length === 0) return false;
	if (isTscNoEmit(words)) return true;
	if (words[0] === "nix") return isSafeNixValidation(words);
	if (words[0] === "git") return isNonInvalidatingGit(words.slice(1));
	if (words[0] === "mkdir") {
		const args = words.slice(1);
		const dirs = args.filter(a => a !== "-p");
		return dirs.length > 0 && args.every(a => a === "-p" || safeStateDir(a));
	}
	return /^(?:go test|cargo test|node --test)(?:\s|$)/.test(words.join(" "));
}

export function nonInvalidatingBash(command: string): boolean {
	const segments = parseReadOnlyShell(command);
	return Boolean(segments && segments.length > 0 && segments.every(seg => isReadOnlySegment(seg) || isValidationSegment(seg)));
}

function extensionBuild(command: string): boolean {
	const words = argv(command);
	if (!standalone(command) || /--dry-run|--help|--version/.test(command)) return false;
	if (words[0] === "nix" && words[1] === "build") {
		return words.some(word => /^(?:\.|\/[^\s#]+)#checks\.[\w-]+\.pi-extensions$/.test(word));
	}
	if (words[0] === "nix" && words[1] === "run" && words[2] === ".#check" && words[3] === "--" && words[4] === "pi-ext" && words.length === 5) {
		return true;
	}
	return isTscNoEmit(words);
}

function activation(command: string): boolean {
	return /\b(?:nixos-rebuild|darwin-rebuild|switch-to-configuration)\s+switch\b|\bdarwin-nix-rebuild\s+start\b|\bhome-manager\s+switch\b|\bsystemctl\s+(?:restart|reload|start|enable|daemon-reload)\b|\bservice\s+[\w.-]+\s+(?:restart|reload|start)\b|\bdocker\s+compose\s+up\b|\bhelm\s+upgrade\b|\bkubectl\s+apply\b/.test(command);
}

function replacement(command: string): boolean {
	return /(?:^|[\s/])(?:cp|mv|install|ln|rsync)\s+[^\n;]*(?:\/(?:s?bin)\/|\/\.local\/share\/[^/\s]+\/build\/)/.test(command);
}

export function deployment(name: string, args: Record<string, unknown>): "binary" | "activation" | undefined {
	const cmd = commandFor(name, args);
	if (replacement(cmd) || (["write", "edit"].includes(name) && /\/(?:s?bin|\.local\/share\/[^/]+\/build)\//.test(String(args.path)))) return "binary";
	return activation(cmd) ? "activation" : undefined;
}

function commandFor(name: string, args: Record<string, unknown>): string {
	if (name === "elevate" && Array.isArray(args.argv)) return args.argv.join(" ");
	return name === "bash" && typeof args.command === "string" ? args.command.trim() : "";
}

export class Evidence {
	cwd: string;
	checks: Check[] = [];
	changed = new Set<string>();
	reviewed = false;
	revision = 0;
	private extensionCheck = false;
	private extensionStatus: State = "missing";
	private deployStatus?: State;
	private runtimeRequired = false;

	constructor(cwd: string) { this.cwd = cwd; }

	add(brief: Brief) {
		for (const label of brief.verification) {
			const check = requirement(label, this.cwd);
			if (!this.checks.some(c => c.kind === check.kind && c.target === check.target && c.expected === check.expected)) this.checks.push(check);
		}
		this.runtimeRequired ||= this.checks.some(c => c.kind === "runtime");
	}

	get status(): State {
		for (const state of ["failed", "blocked", "missing"] as const) {
			if (this.checks.some(c => c.status === state) || this.deployStatus === state || (this.extensionCheck && this.extensionStatus === state)) return state;
		}
		if (this.runtimeRequired && !this.checks.some(c => c.kind === "runtime")) return "missing";
		return "passed";
	}

	private get preDeployReady(): boolean {
		if (this.checks.some(c => c.status !== "passed")) return false;
		if (this.extensionCheck && this.extensionStatus !== "passed") return false;
		if (this.runtimeRequired && !this.checks.some(c => c.kind === "runtime")) return false;
		return true;
	}

	get reviewable(): boolean {
		return this.changed.size > 0 || this.checks.length > 0 || this.extensionCheck;
	}

	get gaps(): string {
		const pending = this.checks.flatMap((c, i) => c.status === "passed" ? [] : [`#${i + 1} ${c.status}`]);
		if (this.extensionCheck && this.extensionStatus !== "passed") pending.push(`pi-extensions TypeScript build ${this.extensionStatus}`);
		if (this.deployStatus && this.deployStatus !== "passed") pending.push(`deployment ${this.deployStatus}`);
		if (this.runtimeRequired && !this.checks.some(c => c.kind === "runtime")) pending.push("runtime acceptance command required");
		return pending.join(", ");
	}

	audit(final: boolean) {
		return { kind: "verification", status: this.status, final, revision: this.revision,
			checks: this.checks.map(c => c.status), extensionBuild: this.extensionCheck ? this.extensionStatus : undefined, deployment: this.deployStatus };
	}

	guard(name: string, args: Record<string, unknown>): string | undefined {
		const kind = deployment(name, args);
		if (!kind) return;
		if (kind === "binary") this.runtimeRequired = true;
		this.deployStatus = undefined;
		if (this.status !== "passed") {
			this.deployStatus = "blocked";
			return `Orchestrator blocked deployment: ${this.gaps}. Run each required check separately first; replan if blocked.`;
		}
	}

	observe(name: string, args: Record<string, unknown>, ok: boolean, mutating: boolean, review: boolean, output: string,
		startedAt = this.revision, truncated = false) {
		const cmd = commandFor(name, args);
		const path = typeof args.path === "string" ? resolve(this.cwd, args.path) : undefined;
		const current = startedAt === this.revision;
		const read = name === "read" && path && args.limit === undefined && args.offset === undefined && !truncated;
		const single = name === "bash" && standalone(cmd);
		const build = name === "bash" && extensionBuild(cmd);
		const matched = this.checks.filter(c => c.kind === "read" ? read && path === c.target :
			(c.kind === "bash" || c.kind === "runtime") && single && sameCommand(cmd, c.target));
		const sourceEdit = ["edit", "write", "ast_edit"].includes(name) || (name === "lsp" && mutating);
		const deploy = deployment(name, args);
		const privilegedRecovery = !deploy && name === "elevate" && this.deployStatus === "failed" && ok && this.preDeployReady;
		if (deploy) this.deployStatus = ok ? "passed" : "failed";
		else if (privilegedRecovery) this.deployStatus = "passed";
		const validation = name === "bash" && nonInvalidatingBash(cmd);
		// Unknown mutators may have changed the tree even on partial failure. A bound
		// test command or extension type-check is a check, not an edit; don't clear its sibling checks.
		if (mutating && !deploy && !privilegedRecovery && !validation && !matched.length && !build && (!sourceEdit || ok)) {
			this.revision++;
			this.reviewed = false;
			this.extensionStatus = "missing";
			for (const check of this.checks) check.status = "missing";
			if (path) this.changed.add(path);
			if (/home\/cli\/(?:pi-extensions\/|[^/]*extension\.ts)/.test(path ?? cmd)) this.extensionCheck = true;
		}
		// A test that started before the latest edit cannot certify that edit.
		if (!current && (matched.length || build || review)) return false;
		if (build) this.extensionStatus = ok ? "passed" : "failed";
		for (const check of matched) {
			const accepted = check.kind !== "runtime" || output.split(/\r?\n/).some(line => line.trim() === check.expected);
			check.status = ok && accepted ? "passed" : "failed";
		}
		if (review && ok) {
			const paths = [...output.matchAll(/^(?:--- a|\+\+\+ b)\/(.+)$/gm)].map(m => m[1]!);
			const relevant = !this.changed.size || paths.some(file => [...this.changed].some(p => p.endsWith(`/${file}`)));
			const patch = name === "bash" && /\bgit\b.*\bdiff\b/.test(cmd) && /^@@ .+ @@/m.test(output) && relevant;
			const inspected = name === "read" && path && this.changed.has(path) && !truncated && output.trim().length > 0;
			// Brief validation already limits matched commands to test/acceptance probes.
			const independent = matched.some(c => c.status === "passed" && (c.kind !== "read" || !this.changed.size));
			if (patch || inspected || independent || build) this.reviewed = true;
		}
		return sourceEdit && mutating && ok;
	}

	blocked(name: string, args: Record<string, unknown>) {
		const command = commandFor(name, args);
		if (deployment(name, args)) this.deployStatus = "blocked";
		if (extensionBuild(command)) this.extensionStatus = "blocked";
		for (const check of this.checks) {
			if ((name === "bash" && check.kind !== "read" && sameCommand(command, check.target)) ||
				(name === "read" && check.kind === "read" && check.target === resolve(this.cwd, String(args.path)))) check.status = "blocked";
		}
	}
}

// This is telemetry, never a routing instruction. A cold, deep session needs
// substantially more independent work to justify sending its entire history.
export function shadow(contextTokens: number, cacheHitPct: number | null, brief?: Brief, edits = 0) {
	const plannedEdits = brief ? brief.steps.filter(step => /\b(?:add|edit|change|fix|write|update|implement|replace|create|modify|remove|migrate)\b/i.test(step)).length : edits;
	const plannedChecks = brief?.verification.length ?? 0;
	const large = plannedEdits + plannedChecks >= 4 || plannedEdits >= 3;
	const warm = cacheHitPct !== null && cacheHitPct >= 75;
	const deep = contextTokens >= 200_000;
	const recommendation = deep && !warm ? (large ? "isolated" : "planner") :
		large || (warm && plannedEdits > 0) ? "executor" : "planner";
	return { kind: "routing", recommendation, actual: brief ? "executor" : "planner", contextTokens, cacheHitPct, plannedEdits, plannedChecks };
}
