import { relative, resolve } from "node:path";
import { isReadOnlySegment, parseAndOnlyShell, parseReadOnlyShell, resolveGitSub, type HandoffPayload } from "./protocol.ts";

export const AUDIT = "orchestrator.audit.v1";
type Brief = Extract<HandoffPayload, { action: "execute" }>;
export type EvidenceState = "missing" | "passed" | "failed" | "blocked";
type State = EvidenceState;
export type CheckKind = "bash" | "read" | "runtime" | "manual";
type Check = { kind: CheckKind; target: string; expected?: string; status: State; stale?: boolean };

export interface EvidenceCheckSnapshot {
	kind: CheckKind;
	label: string;
	target: string;
	expected?: string;
	status: EvidenceState;
	stale?: boolean;
}

export interface EvidenceSnapshot {
	status: EvidenceState;
	checks: EvidenceCheckSnapshot[];
	extensionCheck: boolean;
	extensionStatus: EvidenceState;
	deployStatus?: EvidenceState;
	runtimeRequired: boolean;
	runtimeMissing: boolean;
}

function clipLabel(text: string, max = 48): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= max) return clean;
	return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

export function formatCheckLabel(check: Pick<Check, "kind" | "target" | "expected">, cwd: string, max = 48): string {
	if (check.kind === "read") {
		const rel = relative(cwd, check.target);
		const display = rel && !rel.startsWith("..") && !rel.startsWith("/") ? rel : check.target;
		return `read ${clipLabel(display, max)}`;
	}
	return clipLabel(check.target, max);
}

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

// Strip a single safe leading `cd <dir> &&` when `<dir>` resolves to cwd.
function stripLeadingCd(command: string, cwd?: string): string | undefined {
	if (!cwd) return undefined;
	const parts = parseReadOnlyShell(command);
	if (!parts || parts.length !== 2) return undefined;
	const [first, second] = parts;
	if (!first || !second || first.length !== 2 || first[0] !== "cd") return undefined;
	if (!/&&/.test(command) || /[;|]/.test(command)) return undefined;
	if (resolve(cwd, first[1]!) !== resolve(cwd)) return undefined;
	const match = /^\s*cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*&&\s*([\s\S]+)$/.exec(command);
	return match?.[1]?.trim();
}

function normalizeFlakeRef(token: string, cwd?: string): string {
	const hash = token.indexOf("#");
	if (hash < 0 || !cwd) return token;
	const base = token.slice(0, hash);
	const attr = token.slice(hash);
	if (base === "." || resolve(cwd, base) === resolve(cwd)) return `.${attr}`;
	return token;
}

function sameNixBuild(actualWords: readonly string[], expectedWords: readonly string[], cwd?: string): boolean {
	if (actualWords[0] !== "nix" || actualWords[1] !== "build" || expectedWords[0] !== "nix" || expectedWords[1] !== "build") {
		return false;
	}
	const nonWeakeningFlags = new Set(["--no-link", "-L", "--print-build-logs", "--no-write-lock-file"]);
	const parse = (words: readonly string[]) => {
		const pos: string[] = [];
		const otherFlags: string[] = [];
		let sawNoLink = false;
		for (let i = 2; i < words.length; i++) {
			const w = words[i]!;
			if (w === "--dry-run" || w === "--help" || w === "--version" || w === "--update-input" || w === "--recreate-lock-file") {
				return undefined;
			}
			if (w === "--no-link") {
				sawNoLink = true;
				continue;
			}
			if (w === "--builders") {
				if (i + 1 >= words.length) return undefined;
				i++;
				continue;
			}
			if (w.startsWith("--builders=")) continue;
			if (nonWeakeningFlags.has(w)) continue;
			if (w.startsWith("-")) {
				otherFlags.push(w);
				if ((w === "-o" || w === "--out-link" || w === "--option" || w === "--store") && i + 1 < words.length) {
					otherFlags.push(words[++i]!);
					if (w === "--option" && i + 1 < words.length) otherFlags.push(words[++i]!);
				}
				continue;
			}
			pos.push(normalizeFlakeRef(w, cwd));
		}
		return { pos, otherFlags, sawNoLink };
	};
	const a = parse(actualWords);
	const e = parse(expectedWords);
	if (!a || !e) return false;
	if (a.pos.length === 0 || a.pos.length !== e.pos.length) return false;
	if (!a.pos.every((p, i) => p === e.pos[i])) return false;
	// Allow adding --no-link, never dropping an explicit out-link or altering other flags.
	if (e.sawNoLink && !a.sawNoLink) return false;
	return a.otherFlags.length === e.otherFlags.length && a.otherFlags.every((f, i) => f === e.otherFlags[i]);
}

function sameGoTest(actualWords: readonly string[], expectedWords: readonly string[]): boolean {
	if (actualWords[0] !== "go" || actualWords[1] !== "test" || expectedWords[0] !== "go" || expectedWords[1] !== "test") {
		return false;
	}
	const parse = (words: readonly string[]) => {
		const pos: string[] = [];
		const flags: string[] = [];
		let hasRace = false;
		let hasCount1 = false;
		for (let i = 2; i < words.length; i++) {
			const w = words[i]!;
			if (w === "--help" || w === "-h" || w === "-n") return undefined;
			if (w === "-run" || w.startsWith("-run=") || w === "-skip" || w.startsWith("-skip=") || w === "-short" || w === "--short") {
				// Keep narrowing flags exact so actual can never be narrower than expected.
				flags.push(w);
				if ((w === "-run" || w === "-skip") && i + 1 < words.length) flags.push(words[++i]!);
				continue;
			}
			if (w === "-v") continue;
			if (w === "-race") {
				hasRace = true;
				continue;
			}
			if (w === "-count=1") {
				hasCount1 = true;
				continue;
			}
			if (w === "-count" && words[i + 1] === "1") {
				hasCount1 = true;
				i++;
				continue;
			}
			if (w.startsWith("-")) {
				flags.push(w);
				continue;
			}
			pos.push(w);
		}
		return { pos, flags, hasRace, hasCount1 };
	};
	const a = parse(actualWords);
	const e = parse(expectedWords);
	if (!a || !e) return false;
	if (e.hasRace && !a.hasRace) return false;
	if (e.hasCount1 && !a.hasCount1) return false;
	if (a.pos.length !== e.pos.length || !a.pos.every((p, i) => p === e.pos[i])) return false;
	return a.flags.length === e.flags.length && a.flags.every((f, i) => f === e.flags[i]);
}

function stripPiRs(words: readonly string[]): string[] {
	return words[0] === "pi-rs" ? words.slice(1) : [...words];
}

function isSafeCdToCwd(words: readonly string[], cwd?: string): boolean {
	return Boolean(cwd && words.length === 2 && words[0] === "cd" && resolve(cwd, words[1]!) === resolve(cwd));
}

function sameCommandWords(actualWords: readonly string[], expectedWords: readonly string[], cwd?: string): boolean {
	if (actualWords.length === 0 || expectedWords.length === 0) return false;
	if (actualWords.length === expectedWords.length && actualWords.every((word, i) => word === expectedWords[i])) return true;
	if (sameNixBuild(actualWords, expectedWords, cwd)) return true;
	if (sameGoTest(actualWords, expectedWords)) return true;
	return false;
}

function sameCommand(actual: string, target: string, cwd?: string): boolean {
	const unwrapped = stripLeadingCd(actual, cwd) ?? actual;
	if (unwrapped === target || actual === target) return true;
	if (!standalone(unwrapped) || !standalone(target)) return false;
	return sameCommandWords(argv(unwrapped), argv(target), cwd);
}

// Return normalized argv segments for a safe standalone command or `&&`-only chain
// where no segment is a deployment command and every segment is either `cd <cwd>`,
// read-only, a validation command, or a declared bash check.
function andChainSegments(command: string, cwd?: string, bashTargets: readonly string[][] = []): string[][] | undefined {
	if (activation(command) || replacement(command)) return undefined;
	const raw = parseAndOnlyShell(command);
	if (!raw || raw.length === 0) return undefined;
	const segments = raw.map(stripPiRs);
	if (segments.some(seg => seg.length === 0)) return undefined;
	if (segments.length === 1) return segments;
	const ok = segments.every(
		seg =>
			isSafeCdToCwd(seg, cwd) ||
			isReadOnlySegment(seg) ||
			isValidationSegment(seg) ||
			bashTargets.some(target => sameCommandWords(seg, target, cwd)),
	);
	return ok ? segments : undefined;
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
	if (pos[0] === "run" && pos[1] === ".#nix-flake-check") return true;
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
	return /^(?:go (?:test|vet)|cargo (?:test|check|clippy)|node --test|python3 -m unittest|pytest)(?:\s|$)/.test(words.join(" "));
}

export function nonInvalidatingBash(command: string, cwd?: string): boolean {
	const segments = parseReadOnlyShell(command);
	return Boolean(
		segments &&
			segments.length > 0 &&
			segments.every(seg => isSafeCdToCwd(stripPiRs(seg), cwd) || isReadOnlySegment(seg) || isValidationSegment(seg)),
	);
}

function extensionBuildWords(words: readonly string[]): boolean {
	if (words.length === 0) return false;
	if (words.some(w => w === "--dry-run" || w === "--help" || w === "--version")) return false;
	if (words[0] === "nix" && words[1] === "build") {
		return words.some(word => /^(?:\.|\/[^\s#]+)#checks\.[\w-]+\.pi-extensions$/.test(word));
	}
	if (words[0] === "nix" && words[1] === "run" && words[2] === ".#check" && words[3] === "--" && words[4] === "pi-ext" && words.length === 5) {
		return true;
	}
	return isTscNoEmit(words);
}

function extensionBuild(command: string): boolean {
	return standalone(command) && extensionBuildWords(argv(command));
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

	add(brief: Brief, options?: { replan?: boolean }) {
		if (options?.replan) {
			const next: Check[] = [];
			for (const label of brief.verification) {
				const check = requirement(label, this.cwd);
				const match = (c: Check) => c.kind === check.kind && c.target === check.target && c.expected === check.expected;
				if (next.some(match)) continue;
				const existing = this.checks.find(match);
				next.push(existing ?? check);
			}
			this.checks = next;
			if (this.deployStatus === "blocked") this.deployStatus = undefined;
		} else {
			for (const label of brief.verification) {
				const check = requirement(label, this.cwd);
				if (!this.checks.some(c => c.kind === check.kind && c.target === check.target && c.expected === check.expected)) this.checks.push(check);
			}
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

	snapshot(): EvidenceSnapshot {
		return {
			status: this.status,
			checks: this.checks.map((c) => ({
				kind: c.kind,
				label: formatCheckLabel(c, this.cwd),
				target: c.target,
				...(c.expected !== undefined ? { expected: c.expected } : {}),
				status: c.status,
				...(c.stale ? { stale: true } : {}),
			})),
			extensionCheck: this.extensionCheck,
			extensionStatus: this.extensionStatus,
			...(this.deployStatus !== undefined ? { deployStatus: this.deployStatus } : {}),
			runtimeRequired: this.runtimeRequired,
			runtimeMissing: this.runtimeRequired && !this.checks.some((c) => c.kind === "runtime"),
		};
	}

	get gaps(): string {
		const pending = this.checks.flatMap((c) =>
			c.status === "passed" ? [] : [`${formatCheckLabel(c, this.cwd)} (${c.stale ? "stale" : c.status})`],
		);
		if (this.extensionCheck && this.extensionStatus !== "passed") pending.push(`pi-extensions TypeScript build ${this.extensionStatus}`);
		if (this.deployStatus && this.deployStatus !== "passed") pending.push(`deployment ${this.deployStatus}`);
		if (this.runtimeRequired && !this.checks.some(c => c.kind === "runtime")) pending.push("runtime acceptance command required");
		return pending.join(", ");
	}

	audit(final: boolean) {
		return { kind: "verification", status: this.status, final, revision: this.revision,
			checks: this.checks.map(c => c.status), extensionBuild: this.extensionCheck ? this.extensionStatus : undefined, deployment: this.deployStatus };
	}

	matchesDeclaredBash(command: string): boolean {
		const cmd = command.trim();
		if (!cmd) return false;
		const bashTargets = this.checks
			.filter(c => c.kind === "bash" || c.kind === "runtime")
			.map(c => argv(c.target));
		if (bashTargets.length === 0) return false;
		const segments = andChainSegments(cmd, this.cwd, bashTargets);
		if (!segments) return false;
		return segments.some(seg => bashTargets.some(target => sameCommandWords(seg, target, this.cwd)));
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
		const effectiveCmd = stripLeadingCd(cmd, this.cwd) ?? cmd;
		const single = name === "bash" && standalone(effectiveCmd);
		const bashTargets = this.checks
			.filter(c => c.kind === "bash" && standalone(c.target))
			.map(c => argv(c.target));
		const chainSegs = name === "bash" ? andChainSegments(cmd, this.cwd, bashTargets) : undefined;
		const build = name === "bash" && (extensionBuild(effectiveCmd) || Boolean(chainSegs?.some(extensionBuildWords)));
		const matched = this.checks.filter(c => {
			if (c.kind === "read") return read && path === c.target;
			if (c.kind === "runtime") return single && sameCommand(cmd, c.target, this.cwd);
			if (c.kind === "bash") {
				if (single && sameCommand(cmd, c.target, this.cwd)) return true;
				if (chainSegs && standalone(c.target)) {
					const expected = argv(c.target);
					return chainSegs.some(seg => sameCommandWords(seg, expected, this.cwd));
				}
			}
			return false;
		});
		const sourceEdit = ["edit", "write", "ast_edit"].includes(name) || (name === "lsp" && mutating);
		const deploy = deployment(name, args);
		const privilegedRecovery = !deploy && name === "elevate" && this.deployStatus === "failed" && ok && this.preDeployReady;
		if (deploy) this.deployStatus = ok ? "passed" : "failed";
		else if (privilegedRecovery) this.deployStatus = "passed";
		const validation = name === "bash" && nonInvalidatingBash(effectiveCmd, this.cwd);
		// Unknown mutators may have changed the tree even on partial failure. A bound
		// test command or extension type-check is a check, not an edit; don't clear its sibling checks.
		if (mutating && !deploy && !privilegedRecovery && !validation && !matched.length && !build && (!sourceEdit || ok)) {
			this.revision++;
			this.reviewed = false;
			this.extensionStatus = "missing";
			for (const check of this.checks) {
				if (check.status === "passed") check.stale = true;
				check.status = "missing";
			}
			if (path) this.changed.add(path);
			if (/home\/cli\/(?:pi-extensions\/|[^/]*extension\.ts)/.test(path ?? cmd)) this.extensionCheck = true;
		}
		// A test that started before the latest edit cannot certify that edit.
		if (!current && (matched.length || build || review)) return false;
		if (build) this.extensionStatus = ok ? "passed" : "failed";
		for (const check of matched) {
			const accepted = check.kind !== "runtime" || output.split(/\r?\n/).some(line => line.trim() === check.expected);
			check.status = ok && accepted ? "passed" : "failed";
			check.stale = false;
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
		const bashTargets = this.checks
			.filter(c => c.kind === "bash" && standalone(c.target))
			.map(c => argv(c.target));
		const chainSegs = name === "bash" ? andChainSegments(command, this.cwd, bashTargets) : undefined;
		if (extensionBuild(command) || chainSegs?.some(extensionBuildWords)) this.extensionStatus = "blocked";
		for (const check of this.checks) {
			if (name === "read" && check.kind === "read" && check.target === resolve(this.cwd, String(args.path))) {
				check.status = "blocked";
				check.stale = false;
			} else if (name === "bash" && check.kind !== "read") {
				const singleMatch = sameCommand(command, check.target, this.cwd);
				const chainMatch =
					check.kind === "bash" &&
					chainSegs !== undefined &&
					standalone(check.target) &&
					chainSegs.some(seg => sameCommandWords(seg, argv(check.target), this.cwd));
				if (singleMatch || chainMatch) {
					check.status = "blocked";
					check.stale = false;
				}
			}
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
