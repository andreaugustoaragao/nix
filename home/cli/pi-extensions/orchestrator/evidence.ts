import { basename, relative, resolve } from "node:path";
import { deployment } from "./check-deployment.ts";
import { filePath, ReadCoverage } from "./check-read.ts";
import { isReadOnlySegment, parseAndOnlyShell, parseReadOnlyShell, resolveGitSub, type HandoffPayload } from "./protocol.ts";

export { deployment };

// In-memory only. Never include authorization details, file contents, or the
// identity itself in snapshots or telemetry. A different target isn't a retry.
export function operation(name: string, args: Record<string, unknown>): string {
	return JSON.stringify([name, args.cwd, args.command, args.argv, args.path]);
}

export const AUDIT = "orchestrator.audit.v1";
type Brief = Extract<HandoffPayload, { action: "execute" }>;
export type EvidenceState = "missing" | "passed" | "failed" | "blocked";
type State = EvidenceState;
export type CheckKind = "bash" | "read" | "runtime" | "manual";
type Invalidator = "edit" | "unknown" | "other";
type Result = {
	status: State;
	lastAttempt?: { status: State; revision: number };
	stale?: boolean;
	invalidator?: Invalidator;
};
type Check = Result & { kind: CheckKind; target: string; expected?: string; since: number; pages?: ReadCoverage };

function record(result: Result, status: State, revision: number) {
	result.status = status;
	result.lastAttempt = { status, revision };
	result.stale = false;
	result.invalidator = undefined;
}

// Invalidation revokes a pass, not the history of a failure or a denial.
function invalidate(result: Result, reason: Invalidator) {
	if (result.status !== "passed") return;
	result.status = "missing";
	result.stale = true;
	result.invalidator = reason;
}

function auditResult(result: Result) {
	return { ...result.lastAttempt, stale: Boolean(result.stale), invalidator: result.invalidator };
}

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
	const clean = text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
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
	return { kind, target: kind === "read" ? filePath(cwd, target) : target, expected, status: "missing", since: 0 };
}

export function validateCheck(label: string): string | undefined {
	const check = requirement(label, "/");
	if (check.kind === "read") {
		if (/[\r\n]/.test(label)) return "multiline read check is not allowed";
		if (label.startsWith("read:") || /^read \S+$/.test(label)) return undefined;
		return "use 'read: <path>'";
	}
	if (check.kind === "manual") return "missing 'bash:', 'read:', or 'runtime:' prefix (no prose)";
	if (deployment("bash", { command: check.target })) return "deployment/activation command is not allowed as a check";
	const words = argv(check.target);
	if (words.some(w => /^--(?:help|version|dry-run)\b/.test(w))) return "--help/--version/--dry-run is not a valid check";
	if (/^(?:!|true|echo|printf|exit|:|false)$/.test(basename(words[0] ?? ""))) return "no-op command is not a valid check";
	if (!words.length) return "must be a single standalone command (no pipes, chains, or unsafe redirects)";
	if (check.kind === "runtime") {
		if (!check.expected?.trim() || label.split(" => ").length !== 2) {
			return "runtime check must use 'runtime: <command> => <exact output line>'";
		}
		return undefined;
	}
	const { sub, rest } = resolveGitSub(words.slice(1));
	if (basename(words[0]!) === "git" && (sub === "status" || (sub === "diff" && rest.some(w => /^--(?:stat|shortstat|numstat|name-only|name-status)\b/.test(w))))) {
		return "status/stat-only git command is not a verification check";
	}
	return undefined;
}

export function validCheck(label: string): boolean {
	return validateCheck(label) === undefined;
}

// The managed pi-rs tool_call hook wraps commands and shell-quotes arguments.
// Match a single argv, never substrings of compound shell commands.
function argv(command: string): string[] {
	const parts = parseAndOnlyShell(command);
	return parts?.length === 1 ? stripPiRs(parts[0]!) : [];
}

function exact(a: readonly string[], b: readonly string[]): boolean {
	return a.length > 0 && a.length === b.length && a.every((w, i) => w === b[i]);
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
		const args: string[] = [];
		let hasRace = false;
		let hasCount1 = false;
		for (let i = 2; i < words.length; i++) {
			const w = words[i]!;
			if (["--help", "-h", "-n", "-args", "--"].includes(w)) return undefined;
			if (["-run", "-skip", "-C"].includes(w)) {
				if (i + 1 >= words.length) return undefined;
				args.push(w, words[++i]!);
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
			// Unknown options can consume the next word; do not guess at
			// equivalence. Exact argv still matches via sameCommandWords.
			if (w.startsWith("-") && !/^-(?:run=|skip=|short$)/.test(w)) return undefined;
			args.push(w);
		}
		return { args, hasRace, hasCount1 };
	};
	const a = parse(actualWords);
	const e = parse(expectedWords);
	if (!a || !e) return false;
	if (e.hasRace && !a.hasRace) return false;
	if (e.hasCount1 && !a.hasCount1) return false;
	return a.args.length === e.args.length && a.args.every((arg, i) => arg === e.args[i]);
}

function stripPiRs(words: readonly string[]): string[] {
	return words[0] === "pi-rs" ? words.slice(1) : [...words];
}

function isSafeCdToCwd(words: readonly string[], cwd?: string): boolean {
	return Boolean(cwd && words.length === 2 && words[0] === "cd" && resolve(cwd, words[1]!) === resolve(cwd));
}

function sameCommandWords(actualWords: readonly string[], expectedWords: readonly string[], cwd?: string): boolean {
	if (actualWords.length === 0 || expectedWords.length === 0) return false;
	if (exact(actualWords, expectedWords)) return true;
	if (sameNixBuild(actualWords, expectedWords, cwd)) return true;
	if (sameGoTest(actualWords, expectedWords)) return true;
	return false;
}

// A stronger invocation can discharge a weaker obligation, but cannot turn
// its prior result into evidence for a stronger replan. Identity is symmetric.
function equivalent(a: Check, b: Check, cwd: string): boolean {
	if (a.kind !== b.kind || a.expected !== b.expected) return false;
	if (a.target === b.target) return true;
	if (a.kind !== "bash" && a.kind !== "runtime") return false;
	const left = argv(a.target);
	const right = argv(b.target);
	if (a.kind === "runtime") return exact(left, right);
	return sameCommandWords(left, right, cwd) && sameCommandWords(right, left, cwd);
}

// Return normalized argv segments for a safe standalone command or `&&`-only chain
// where no segment is a deployment command and every segment is either `cd <cwd>`,
// read-only, a validation command, or a declared bash check.
function andChainSegments(command: string, cwd?: string, bashTargets: readonly string[][] = []): string[][] | undefined {
	if (deployment("bash", { command })) return undefined;
	const raw = parseAndOnlyShell(command);
	if (!raw || raw.length === 0) return undefined;
	const segments = raw.map(stripPiRs);
	if (segments.some(seg => seg.length === 0)) return undefined;
	if (segments.length === 1) return segments;
	const ok = segments.every(
		seg =>
			isSafeCdToCwd(seg, cwd) ||
			isObserver(seg) ||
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
	if (sub === "add") return true;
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
	if (words[0] === "node" && words[1] === "--experimental-strip-types" && words[2] === "--test") return true;
	if (words[0] === "go") return ["test", "vet"].includes(words[1]!) && !words.some(w => /^--?(?:exec|o|toolexec|vettool)(?:=|$)/.test(w));
	if (words[0] === "cargo") return ["test", "check", "clippy"].includes(words[1]!);
	return words[0] === "node" && words[1] === "--test" || words[0] === "pytest" ||
		words[0] === "python3" && words[1] === "-m" && words[2] === "unittest";
}

function isObserver(words: readonly string[]): boolean {
	// Only lone print ranges. Arbitrary sed programs can write or execute.
	if (words[0] === "sed") return words.length === 3 && words[1] === "-n" && /^\d+(?:,\d+)?p$/.test(words[2]!);
	if (words[0] === "gofmt") return words.slice(1).every(w => !w.startsWith("-") || ["-d", "-l", "-s"].includes(w));
	if (words[0] === "nixfmt") return words[1] === "--check" && words.slice(2).every(w => !w.startsWith("-"));
	if (words[0] === "git" && words.some(w => w === "--ext-diff" || w === "--textconv")) return false;
	return isReadOnlySegment(words);
}

// Staging and closure preparation preserve source evidence, but are not
// observers eligible for read-only Planner review or a validation chain.
function preparation(words: readonly string[]): boolean {
	if (words[0] === "git") return isNonInvalidatingGit(words.slice(1));
	if (words[0] !== "mkdir") return false;
	const dirs = words.slice(1).filter(a => a !== "-p");
	return dirs.length > 0 && dirs.every(safeStateDir);
}

function safeSegments(command: string, cwd?: string, allowPreparation = false): string[][] | undefined {
	const segments = parseReadOnlyShell(command);
	if (!segments?.length || deployment("bash", { command })) return;
	return segments.every(seg => isSafeCdToCwd(stripPiRs(seg), cwd) || isObserver(seg) || isValidationSegment(seg) ||
		(allowPreparation && preparation(seg))) ? segments : undefined;
}

export function nonInvalidatingBash(command: string, cwd?: string): boolean {
	return Boolean(safeSegments(command, cwd));
}

function extensionBuildWords(words: readonly string[]): boolean {
	if (words.length === 0) return false;
	if (words.some(w => w === "--dry-run" || w === "--help" || w === "--version")) return false;
	if (words[0] === "nix" && words[1] === "build") {
		return isSafeNixValidation(words) && words.some(word => /^(?:\.|\/[^\s#]+)#checks\.[\w-]+\.pi-extensions$/.test(word));
	}
	if (words[0] === "nix" && words[1] === "run" && words[2] === ".#check" && words[3] === "--" && words[4] === "pi-ext" && words.length === 5) {
		return true;
	}
	return isTscNoEmit(words);
}

function editedFiles(name: string, path: string | undefined, details: unknown, cwd: string): string[] | undefined {
	if ((name === "edit" || name === "write") && path) return [path];
	// A rename, workspace edit or directory/glob target has unknown scope.
	if (name !== "ast_edit") return;
	const d = details as { applied?: boolean; truncated?: boolean; filesTouched?: number; fileChanges?: { path?: string }[] } | undefined;
	if (!d?.applied || d.truncated || !Array.isArray(d.fileChanges) || !d.filesTouched || d.fileChanges.length !== d.filesTouched) return;
	if (d.fileChanges.every(f => typeof f?.path === "string" && f.path)) return d.fileChanges.map(f => filePath(cwd, f.path!));
}

export class Evidence {
	cwd: string;
	checks: Check[] = [];
	changed = new Set<string>();
	reviewed = false;
	revision = 0;
	private extensionCheck = false;
	private extension: Result = { status: "missing" };
	private attempted = false;
	private deployStatus?: State;
	private failedDeployments = new Set<string>();
	private runtimeRequired = false;

	constructor(cwd: string) { this.cwd = cwd; }

	add(brief: Brief, options?: { replan?: boolean }) {
		const next: Check[] = options?.replan ? [] : this.checks;
		for (const label of brief.verification) {
			const check = requirement(label, this.cwd);
			check.since = this.revision;
			const match = (c: Check) => equivalent(c, check, this.cwd);
			if (!next.some(match)) next.push(this.checks.find(match) ?? check);
		}
		this.checks = next;
		if (options?.replan && this.deployStatus === "blocked") this.deployStatus = undefined;
		this.runtimeRequired ||= this.checks.some(c => c.kind === "runtime");
	}

	get hasWork(): boolean { return this.attempted || this.revision > 0; }
	get requiresReview(): boolean { return this.runtimeRequired; }
	private get extensionStatus(): State { return this.extension.status; }
	private get obligations(): Result[] { return this.extensionCheck ? [...this.checks, this.extension] : this.checks; }
	private get runtimeMissing(): boolean { return this.runtimeRequired && !this.checks.some(c => c.kind === "runtime"); }

	get staleOnly(): boolean {
		const pending = this.obligations.filter(c => c.status !== "passed");
		// A successful action isn't a gap. After an opaque follow-up, recheck
		// the observations, never the deployment. Actual source changes below
		// require a new deployment decision for the changed revision.
		return (!this.deployStatus || this.deployStatus === "passed") && !this.runtimeMissing &&
			pending.length > 0 && pending.every(c => c.stale);
	}

	// Context labels only. This is not an argv or an execution queue.
	get recheck(): string[] {
		const labels = this.checks.flatMap(c => c.stale ? [formatCheckLabel(c, this.cwd)] : []);
		if (this.extensionCheck && this.extension.stale) labels.push("pi-extensions TypeScript build");
		return labels;
	}

	get status(): State {
		for (const state of ["failed", "blocked", "missing"] as const) {
			if (this.deployStatus === state || this.obligations.some(c => c.status === state)) return state;
		}
		if (this.runtimeMissing) return "missing";
		return "passed";
	}

	private get preDeployReady(): boolean {
		return !this.runtimeMissing && this.obligations.every(c => c.status === "passed");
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
			runtimeMissing: this.runtimeMissing,
		};
	}

	get gaps(): string {
		const pending = this.checks.flatMap((c) =>
			c.status === "passed" ? [] : [`${formatCheckLabel(c, this.cwd)} (${c.stale ? "stale" : c.status})`],
		);
		if (this.extensionCheck && this.extensionStatus !== "passed") pending.push(`pi-extensions TypeScript build ${this.extensionStatus}`);
		if (this.deployStatus && this.deployStatus !== "passed") pending.push(`deployment ${this.deployStatus}`);
		if (this.runtimeMissing) pending.push("runtime acceptance command required");
		return pending.join(", ");
	}

	audit(final: boolean) {
		const stale = this.obligations.filter(c => c.stale);
		const reasons = new Set(stale.map(c => c.invalidator));
		return {
			kind: "verification", status: this.status, final, revision: this.revision,
			checks: this.checks.map(c => c.status), attempts: this.checks.map(auditResult),
			extensionBuild: this.extensionCheck ? this.extensionStatus : undefined,
			extensionAttempt: this.extensionCheck ? auditResult(this.extension) : undefined,
			deployment: this.deployStatus, staleCount: stale.length,
			...(stale.length ? { invalidator: reasons.size === 1 ? stale[0]!.invalidator : "other" as const } : {}),
		};
	}

	matchesDeclaredBash(command: string): boolean {
		const { matched, build } = this.matchBash(command);
		return matched.length > 0 || (this.extensionCheck && build);
	}

	private matchBash(command: string) {
		const targets = this.checks.filter(c => c.kind === "bash").map(c => argv(c.target));
		const segments = andChainSegments(command, this.cwd, targets) ?? [];
		const matched = this.checks.filter(c => {
			if (c.kind === "runtime") return segments.length === 1 && exact(segments[0]!, argv(c.target));
			if (c.kind !== "bash") return false;
			const target = argv(c.target);
			return segments.some(seg => sameCommandWords(seg, target, this.cwd));
		});
		return { matched, build: segments.some(extensionBuildWords) };
	}

	guard(name: string, args: Record<string, unknown>): string | undefined {
		const kind = deployment(name, args);
		if (!kind) return;
		if (kind === "binary") this.runtimeRequired = true;
		if (!this.preDeployReady) {
			this.attempted = true;
			if (this.deployStatus !== "failed") this.deployStatus = "blocked";
			return `Orchestrator blocked deployment: ${this.gaps}. Run each required check separately first; replan if blocked.`;
		}
		if (this.deployStatus === "blocked") this.deployStatus = undefined;
	}

	private change(files: string[] | undefined, hint: string, sourceEdit: boolean) {
		this.revision++;
		this.reviewed = false;
		if (sourceEdit && this.deployStatus === "passed") this.deployStatus = "missing";
		// Keep unknown write scope visible in the audit even for a known editor.
		const reason = files ? "edit" : "unknown";
		for (const file of files ?? []) this.changed.add(file);
		if ((files ?? [hint]).some(path => /home\/cli\/(?:pi-extensions\/|[^/]*extension\.ts)/.test(path))) this.extensionCheck = true;
		invalidate(this.extension, reason);
		for (const check of this.checks) {
			// Only a file read has a closed dependency set. Builds, tests and
			// external probes may depend on any file, even with path-like argv.
			if (check.kind === "read" && files && !files.includes(check.target)) continue;
			check.since = this.revision;
			check.pages = undefined;
			invalidate(check, reason);
		}
	}

	observe(name: string, args: Record<string, unknown>, ok: boolean, mutating: boolean, review: boolean, output: string,
		startedAt = this.revision, truncated = false, details?: unknown) {
		const cmd = name === "bash" && typeof args.command === "string" ? args.command : "";
		const path = typeof args.path === "string" && args.path ? filePath(this.cwd, args.path) : undefined;
		const { matched, build } = cmd ? this.matchBash(cmd) : { matched: [], build: false };
		const singleFileEdit = name === "edit" || name === "write";
		const sourceEdit = singleFileEdit || (mutating && (name === "ast_edit" || name === "lsp"));
		const deploy = deployment(name, args);
		const safe = cmd ? safeSegments(cmd, this.cwd, true) : undefined;
		this.attempted ||= Boolean(deploy || matched.length || build || safe?.some(isValidationSegment));
		if (deploy) {
			this.runtimeRequired ||= deploy === "binary";
			const id = operation(name, args);
			if (!ok) this.failedDeployments.add(id);
			else if (this.preDeployReady && deployment(name, args, true) === deploy) this.failedDeployments.delete(id);
			this.deployStatus = this.failedDeployments.size ? "failed" : "passed";
		}
		// A failed opaque operation may have made partial changes. A declared
		// probe or known validator is an observation, not a source mutation.
		if (singleFileEdit ? ok && !deploy : mutating && !deploy && !safe && !matched.length && !build) {
			this.change(editedFiles(name, path, details, this.cwd), path ?? cmd, sourceEdit);
		}
		const current = startedAt === this.revision;
		if (this.extensionCheck && build && current) record(this.extension, ok ? "passed" : "failed", startedAt);
		if (name === "read" && path) {
			const read = this.checks.find(c => c.kind === "read" && c.target === path);
			if (read && read.since <= startedAt && startedAt <= this.revision) {
				if (!ok || (read.pages ??= new ReadCoverage()).add(args, output, truncated, details)) {
					read.pages = undefined;
					matched.push(read);
				}
			}
		}
		for (const check of matched) {
			if (startedAt < check.since || startedAt > this.revision) continue;
			const cut = details as { truncation?: unknown; fullOutputPath?: unknown } | undefined;
			const accepted = check.kind !== "runtime" || (!truncated && !cut?.truncation && !cut?.fullOutputPath &&
				output.split(/\r?\n/).some(line => line === check.expected));
			record(check, ok && accepted ? "passed" : "failed", startedAt);
		}
		if (current && review && ok) {
			const paths = [...output.matchAll(/^(?:--- a|\+\+\+ b)\/(.+)$/gm)].map(m => m[1]!);
			const relevant = !this.changed.size || paths.some(file => [...this.changed].some(p => p.endsWith(`/${file}`)));
			const patch = safe?.some(seg => {
				const [bin, ...args] = stripPiRs(seg);
				return basename(bin ?? "") === "git" && resolveGitSub(args).sub === "diff";
			}) && /^@@ .+ @@/m.test(output) && relevant;
			const inspected = name === "read" && path && this.changed.has(path) && !truncated && output.trim().length > 0;
			// Brief validation already limits matched commands to test/acceptance probes.
			const independent = matched.some(c => c.status === "passed" && (c.kind !== "read" || !this.changed.size));
			if (patch || inspected || independent || build) this.reviewed = true;
		}
		return sourceEdit && ok;
	}

	blocked(name: string, args: Record<string, unknown>) {
		const deploy = deployment(name, args);
		if (deploy) {
			this.attempted = true;
			this.runtimeRequired ||= deploy === "binary";
			if (this.deployStatus !== "failed") this.deployStatus = "blocked";
		}
		if (name === "read" && typeof args.path === "string") {
			const path = filePath(this.cwd, args.path);
			const read = this.checks.find(c => c.kind === "read" && c.target === path);
			if (read) {
				read.pages = undefined;
				record(read, "blocked", this.revision);
			}
		}
		if (name !== "bash" || typeof args.command !== "string") return;
		const { matched, build } = this.matchBash(args.command);
		this.attempted ||= Boolean(matched.length || build || safeSegments(args.command, this.cwd)?.some(isValidationSegment));
		if (this.extensionCheck && build) record(this.extension, "blocked", this.revision);
		for (const check of matched) record(check, "blocked", this.revision);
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
