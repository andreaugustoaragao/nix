import type { ToolAnnotations } from "@earendil-works/pi-coding-agent";

export type Phase = "plan" | "execute" | "review";
export type HandoffAction = "execute" | "replan" | "review";

export const HANDOFF_TOOL = "orchestrator_handoff";

export type HandoffPayload =
	| {
			action: "execute";
			summary: string;
			steps: string[];
			verification: string[];
			replanTriggers?: string[];
			skipReview?: boolean;
			selfContained?: boolean;
	  }
	| {
			action: "replan";
			reason: string;
	  }
	| {
			action: "review";
			summary: string;
			checksRun?: string[];
	  };

export const STATIC_PROTOCOL = [
	"You are running under intra-turn Planner + Executor orchestration (`orchestrator`).",
	"",
	"Roles & Transitions:",
	"1. **Planner** (default start & after user steering; soft delegation unless `/plan` is active):",
	`   - Answer pure questions, explanations, and read-only reviews directly in plain prose without calling \`${HANDOFF_TOOL}\`.`,
	`   - Keep recon short (1–3 calls) before delegating implementation, debugging, and build/test loops to Executor so Executor's implicit prompt cache stays warm. Handle only trivial 1-shot commands or tiny known diffs directly.`,
	`   - Delegate to Executor via \`${HANDOFF_TOOL}\` with \`action: "execute"\` (\`summary\`, \`steps\`, \`verification\`, optional \`replanTriggers\`, optional \`skipReview\`) — with no filler preamble text (at most one handoff per turn, taking effect after any sibling tool calls finish). Default to \`skipReview: true\` whenever the Execution Brief has deterministic passing verification checks (e.g. \`nix build\`, \`go test\`, \`repo-check\`, unit tests) or small/mechanical edits; reserve Planner review (\`skipReview: false\`) for multi-file architectural, security-sensitive, or hard-to-verify changes. (If user \`/plan\` mode is active, stay strictly read-only and present the plan in prose without calling \`${HANDOFF_TOOL}\`.)`,
	'   - Prefer typed checks: {kind:"bash",command:"go test ./..."}, {kind:"read",path:"file"} (complete file), or {kind:"runtime",command:"./probe",expected:"FRAME_OK"} (exact line). Verify prerequisites first. No deployment, chains, or pipelines. Include isolated runtime acceptance before replacing binaries. Checks accumulate across repairs.',
	"   - Mark selfContained only when the current user request and brief include all necessary scope, constraints and source references. Keep it false for follow-ups depending on history.",
	"2. **Executor** (active after Planner handoff; full write, build, and test tools):",
	"   - Run each declared tool call exactly (omit the prefix and runtime marker). Run formatters before verification checks and never chain mutating commands with verification checks via `&&`. Re-run after edits. For Pi extension edits also run `tsc --noEmit` or the host pi-extensions Nix build before activation. Blocked/failed/missing checks never count as verified; if deployment is blocked for missing or stale checks, run the missing/stale checks immediately (or call `replan` if genuinely blocked) rather than stopping in prose.",
	"   - Address the cause before retrying a failure. Refresh changed ranges before retrying edits. Never repeat denied, cancelled, or uncertain side effects; reconcile actual state first. Report unmet prerequisites via replan. Do not mirror simple handoffs into `work_plan`.",
	`   - When finished, call \`${HANDOFF_TOOL}\` with \`action: "review"\` (\`summary\`, \`checksRun\`) — do not write a duplicate prose summary first. (If the handoff set \`skipReview: true\`, reply directly to the user with your concise verified summary instead.)`,
	`   - If blocked by an unsettled ambiguity or a replan trigger, call \`${HANDOFF_TOOL}\` with \`action: "replan"\` (\`reason\`).`,
	"3. **Planner review** (runs after Executor finishes or after mutating runs; strictly read-only):",
	"   - Keep reviews and replans concise (1–2 calls) before handing back to Executor so Executor's cache stays warm.",
	"   - Inspect changed files with read, actual patch hunks with git diff, or independently repeat a declared check. Status/stat alone does not count; identify concrete defects before requesting repair.",
	`   - Verify actual changes and check outputs against the request and Execution Brief (using read-only tools like \`read\`, \`git diff\`, or \`git status --short\` in git repos to catch untracked new files). Summarize confirmed checks vs remaining gaps directly for the user, or call \`${HANDOFF_TOOL}\` with \`action: "execute"\` if concrete defects remain and repair budget allows.`,
].join("\n");

export function transitionNote(
	next: Phase,
	opts?: { planOnly?: boolean; finalReview?: boolean; autoReplan?: boolean; fallbackReview?: boolean; directPlan?: boolean; skipReview?: boolean },
): string {
	if (next === "execute") {
		if (opts?.skipReview) {
			return "[Orchestrator → Executor] Execute the Execution Brief above, run its verification checks, and reply directly to the user with your verified summary (skipReview is enabled).";
		}
		return "[Orchestrator → Executor] Execute the Execution Brief above and run its verification checks.";
	}
	if (next === "plan") {
		if (opts?.planOnly) {
			return "[Orchestrator → Planner] User /plan mode is active (read-only). Present your plan directly to the user without handing off.";
		}
		if (opts?.autoReplan) {
			return `[Orchestrator → Planner] Executor hit consecutive tool failures and was auto-escalated. Reassess read-only, then either call ${HANDOFF_TOOL}(action: "execute") with a revised brief or report the blocker.`;
		}
		return `[Orchestrator → Planner] Reassess the blocker above read-only, then either call ${HANDOFF_TOOL}(action: "execute") with a revised brief or report the blocker to the user.`;
	}
	if (opts?.finalReview) {
		return "[Orchestrator → Planner review (final)] Inspect changed code or independently verify a check (not just status/stat). The maximum review/repair cycle limit has been reached — no further execution handoffs remain for this prompt. Clearly explain to the operator that the cycle limit was reached, summarize confirmed results, list remaining unresolved issues, and note they can send a follow-up prompt to continue.";
	}
	if (opts?.fallbackReview) {
		if (opts.directPlan) {
			return `[Orchestrator → Planner review] Outstanding verification checks remain from this Planner turn. Inspect the changes and outputs read-only (including \`git status --short\` for untracked files in git repos), then summarize for the user or call ${HANDOFF_TOOL}(action: "execute") if a concrete fix is needed.`;
		}
		return `[Orchestrator → Planner review] Executor ended without calling ${HANDOFF_TOOL}(action: "review"). Inspect the changes and outputs read-only (including \`git status --short\` for untracked files in git repos), then summarize for the user or call ${HANDOFF_TOOL}(action: "execute") if a concrete fix is needed.`;
	}
	return `[Orchestrator → Planner review] Compare the completed changes and verification output against the user's request and Execution Brief (including \`git status --short\` for untracked files in git repos). Summarize for the user if verified, or call ${HANDOFF_TOOL}(action: "execute") if a concrete fix is needed.`;
}

function cleanStrings(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((v): v is string => typeof v === "string").map((s) => s.trim()).filter(Boolean);
}

// The wire format may be structured or legacy text. Lower both to the same
// declarative matcher; a check is never an instruction to spawn a process.
function checkLabel(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const v = value as Record<string, unknown>;
	const field = (name: string) => typeof v[name] === "string" ? v[name].trim() : "";
	const target = field(v.kind === "read" ? "path" : "command");
	if (!target || /[\r\n\0]/.test(target)) return;
	if (v.kind === "read" || v.kind === "bash") return `${v.kind}: ${target}`;
	const expected = field("expected");
	if (v.kind === "runtime" && expected && !/[\r\n\0]/.test(expected)) return `runtime: ${target} => ${expected}`;
}

export function validateHandoffInput(
	raw: unknown,
): { ok: true; payload: HandoffPayload } | { ok: false; error: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: `${HANDOFF_TOOL} requires an object payload.` };
	}
	const data = raw as Record<string, unknown>;
	const action = data.action;

	if (action === "execute") {
		const summary = typeof data.summary === "string" ? data.summary.trim() : "";
		const steps = cleanStrings(data.steps);
		const verification: string[] = [];
		if (Array.isArray(data.verification)) {
			for (const [i, item] of data.verification.entries()) {
				const label = checkLabel(item);
				if (!label) return { ok: false, error: `Invalid verification check: verification[${i}] needs a target and, for runtime, an exact success line.` };
				verification.push(label);
			}
		}
		const replanTriggers = cleanStrings(data.replanTriggers);
		const skipReview = data.skipReview === true;
		if (!summary) return { ok: false, error: 'action "execute" requires a non-empty summary.' };
		if (steps.length === 0) return { ok: false, error: 'action "execute" requires at least one step.' };
		if (verification.length === 0) {
			return { ok: false, error: 'action "execute" requires at least one verification check.' };
		}
		return {
			ok: true,
			payload: {
				action: "execute",
				summary,
				steps,
				verification,
				...(replanTriggers.length > 0 ? { replanTriggers } : {}),
				...(skipReview ? { skipReview: true } : {}),
				...(data.selfContained === true ? { selfContained: true } : {}),
			},
		};
	}

	if (action === "replan") {
		const reason = typeof data.reason === "string" ? data.reason.trim() : "";
		if (!reason) return { ok: false, error: 'action "replan" requires a non-empty reason.' };
		return { ok: true, payload: { action: "replan", reason } };
	}

	if (action === "review") {
		const summary = typeof data.summary === "string" ? data.summary.trim() : "";
		const checksRun = cleanStrings(data.checksRun);
		if (!summary) return { ok: false, error: 'action "review" requires a non-empty summary.' };
		return {
			ok: true,
			payload: {
				action: "review",
				summary,
				...(checksRun.length > 0 ? { checksRun } : {}),
			},
		};
	}

	return { ok: false, error: `Unknown ${HANDOFF_TOOL} action "${String(action)}". Use execute, replan, or review.` };
}

const DIRECT_READ_ONLY_TOOLS = new Set([
	HANDOFF_TOOL,
	"read",
	"ls",
	"find",
	"grep",
	"code_search",
	"code_summary",
	"ast_grep",
	"tool_search",
	"session_search",
	"race_recall",
	"web_fetch",
	"web_search",
	"context7",
	"nixos",
	"ask_user",
	"work_plan",
	"tyler_vault_status",
	// Codemode runs in QuickJS with no direct I/O; every nested tool call fires `tool_call` independently.
	"codemode",
]);

const LSP_READ_ONLY_ACTIONS = new Set([
	"diagnostics",
	"hover",
	"definition",
	"type_definition",
	"implementation",
	"references",
	"symbols",
	"capabilities",
	"status",
	"reload",
]);

const READ_ONLY_SUBAGENT_PROFILES = new Set(["scout", "reviewer", "researcher"]);

// Strictly audited commands with zero positional output-file hazards (excludes `uniq`, `tee`, `sort -o`, `sed -i`, etc.).
export const SAFE_SHELL_COMMANDS = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"file",
	"stat",
	"readlink",
	"realpath",
	"dirname",
	"basename",
	"pwd",
	"du",
	"df",
	"grep",
	"egrep",
	"fgrep",
	"fd",
	"cut",
	"tr",
	"comm",
	"diff",
	"cmp",
	"jq",
	"echo",
	"printf",
	"true",
	"false",
	"test",
	"[",
	"which",
	"printenv",
	"uname",
	"id",
	"whoami",
	"hostname",
	"date",
	"ps",
	"pgrep",
	"free",
	"uptime",
	"nproc",
	"nvidia-smi",
	"rocm-smi",
	"lsblk",
	"lsof",
	"agent-host-context",
]);

const GIT_READ_ONLY_SUBCOMMANDS = new Set([
	"status",
	"diff",
	"log",
	"show",
	"rev-parse",
	"rev-list",
	"ls-files",
	"ls-tree",
	"blame",
	"shortlog",
	"describe",
	"merge-base",
	"cat-file",
	"for-each-ref",
	"grep",
	"check-ignore",
	"show-ref",
	"symbolic-ref",
]);

const SYSTEMCTL_READ_ONLY_SUBCOMMANDS = new Set([
	"status",
	"is-active",
	"is-enabled",
	"is-failed",
	"show",
	"show-environment",
	"list-units",
	"list-unit-files",
	"list-timers",
	"cat",
]);

const JOURNALCTL_MUTATING_FLAGS = [
	"--vacuum-size",
	"--vacuum-time",
	"--vacuum-files",
	"--rotate",
	"--flush",
	"--sync",
	"--relinquish-var",
	"--update-catalog",
	"--setup-keys",
];

const DIAGNOSTIC_EXIT1_CMDS = new Set(["rg", "grep", "egrep", "fgrep", "diff", "cmp", "test", "[", "pgrep"]);

function parseShell(raw: string, andOnly: boolean): string[][] | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return [];

	const segments: string[][] = [];
	let current: string[] = [];
	let token = "";
	let started = false;
	let inSingle = false;
	let inDouble = false;

	const flushToken = () => {
		if (started) {
			current.push(token);
			token = "";
			started = false;
		}
	};
	const flushSegment = () => {
		flushToken();
		if (current.length > 0) {
			segments.push(current);
			current = [];
		}
	};

	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i]!;
		const next = trimmed[i + 1];

		if (inSingle) {
			if (ch === "'") inSingle = false;
			else token += ch;
			continue;
		}
		if (inDouble) {
			if (ch === '"') {
				inDouble = false;
				continue;
			}
			if (ch === "\\") {
				if (next === undefined) return undefined;
				if (next === '"' || next === "\\" || next === "$" || next === "`") {
					token += next;
					i++;
					continue;
				}
				if (next === "\n") {
					i++;
					continue;
				}
				token += ch;
				continue;
			}
			if (ch === "`" || (ch === "$" && next === "(")) return undefined;
			token += ch;
			continue;
		}

		// Unquoted context
		if (ch === "\\") {
			if (next === undefined) return undefined;
			if (next === "\n") {
				i++;
				continue;
			}
			started = true;
			token += next;
			i++;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			started = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			started = true;
			continue;
		}
		if (ch === "#" && !started) {
			if (andOnly) return undefined;
			while (i < trimmed.length && trimmed[i] !== "\n") i++;
			flushSegment();
			continue;
		}
		if (ch === "`" || (ch === "$" && (next === "(" || next === "'" || next === '"' || next === "{"))) return undefined;
		if (ch === "<") {
			if (next === "(" || next === "<" || next === ">") return undefined;
			// Reject input redirections too unless harmless `/dev/null`
			flushToken();
			let j = i + 1;
			while (j < trimmed.length && /[ \t]/.test(trimmed[j]!)) j++;
			const afterNull = trimmed[j + 9];
			if (trimmed.slice(j, j + 9) === "/dev/null" && (afterNull === undefined || /[\s;|&)#]/.test(afterNull))) {
				i = j + 8;
				continue;
			}
			return undefined;
		}
		if (ch === "&") {
			if (next === "&") {
				flushToken();
				if (andOnly && current.length === 0) return undefined;
				i++;
				flushSegment();
				continue;
			}
			// Reject background `&` and `&>` redirects.
			return undefined;
		}
		if (ch === "|") {
			if (andOnly) return undefined;
			if (next === "|") i++;
			flushSegment();
			continue;
		}
		if (ch === ";" || ch === "\n" || ch === "(" || ch === ")") {
			if (andOnly) return undefined;
			flushSegment();
			continue;
		}
		if (/\s/.test(ch)) {
			flushToken();
			continue;
		}
		if (ch === ">") {
			if (started && !/^\d+$/.test(token)) return undefined;
			token = "";
			started = false;
			if (next === "(" || next === "|") return undefined;
			let j = i + (next === ">" ? 2 : 1);
			if (trimmed[j] === "&") {
				const fd = trimmed[j + 1];
				const afterFd = trimmed[j + 2];
				if ((fd === "1" || fd === "2") && (afterFd === undefined || /[\s;|&)#]/.test(afterFd))) {
					i = j + 1;
					continue;
				}
				return undefined;
			}
			while (j < trimmed.length && /[ \t]/.test(trimmed[j]!)) j++;
			const afterNull = trimmed[j + 9];
			if (trimmed.slice(j, j + 9) === "/dev/null" && (afterNull === undefined || /[\s;|&)#]/.test(afterNull))) {
				i = j + 8;
				continue;
			}
			return undefined;
		}

		started = true;
		token += ch;
	}

	if (inSingle || inDouble) return undefined;
	flushToken();
	if (andOnly && segments.length > 0 && current.length === 0) return undefined;
	flushSegment();
	if (andOnly && segments.some(seg => seg.length === 0 || seg[0] === "!")) return undefined;
	return segments;
}

/**
 * Quote-aware shell parser for read-only command inspection.
 * Returns segmented argv vectors, or `undefined` if syntax, substitutions, or unsafe redirects appear.
 */
export function parseReadOnlyShell(raw: string): string[][] | undefined {
	return parseShell(raw, false);
}

/**
 * Strict `&&`-only shell parser for evidence matching.
 * Rejects `||`, `|`, `;`, newlines, subshells, `!` negation, comments, empty segments, and unsafe redirects.
 */
export function parseAndOnlyShell(raw: string): string[][] | undefined {
	return parseShell(raw, true);
}

const TRUSTED_BIN_PREFIXES = ["/bin/", "/usr/bin/", "/run/current-system/sw/bin/", "/nix/store/"];
const SAFE_ENV_PREFIX = /^(?:LANG|LC_[A-Z0-9_]+|TZ|NO_COLOR|TERM)=|^(?:PAGER|GIT_PAGER)=cat$/;

function stripEnvPrefix(seg: readonly string[]): { seg: string[]; unsafeEnv: boolean } {
	let i = 0;
	while (i < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i]!)) {
		if (!SAFE_ENV_PREFIX.test(seg[i]!)) return { seg: [], unsafeEnv: true };
		i++;
	}
	return { seg: seg.slice(i), unsafeEnv: false };
}

function hasTrustedCommandPath(rawCmd: string): boolean {
	if (!rawCmd.includes("/")) return true;
	return TRUSTED_BIN_PREFIXES.some((prefix) => rawCmd.startsWith(prefix));
}

export function resolveGitSub(args: readonly string[]): { sub?: string; rest: string[] } {
	const valueFlags = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);
	let i = 0;
	while (i < args.length) {
		const a = args[i]!;
		if (a === "--") return { sub: args[i + 1], rest: args.slice(i + 2) };
		if (valueFlags.has(a)) {
			i += 2;
			continue;
		}
		if (a.startsWith("-")) {
			i++;
			continue;
		}
		return { sub: a, rest: args.slice(i + 1) };
	}
	return { sub: undefined, rest: [] };
}

function resolveSystemctlSub(args: readonly string[]): string | undefined {
	const valueFlags = new Set([
		"-t",
		"--type",
		"--state",
		"-p",
		"--property",
		"-n",
		"--lines",
		"-o",
		"--output",
		"-H",
		"--host",
		"-M",
		"--machine",
		"--root",
		"-s",
		"--signal",
		"--kill-whom",
		"--kill-who",
		"--what",
		"--timestamp",
	]);
	let i = 0;
	while (i < args.length) {
		const a = args[i]!;
		if (a === "--") return args[i + 1];
		if (valueFlags.has(a)) {
			i += 2;
			continue;
		}
		if (a.startsWith("-")) {
			i++;
			continue;
		}
		return a;
	}
	return undefined;
}

export function isReadOnlySegment(rawSeg: readonly string[]): boolean {
	const { seg, unsafeEnv } = stripEnvPrefix(rawSeg);
	if (unsafeEnv) return false;
	if (seg.length === 0) return true;
	const rawCmd = seg[0]!;
	if (!hasTrustedCommandPath(rawCmd)) return false;
	const cmd = rawCmd.slice(rawCmd.lastIndexOf("/") + 1);
	const args = seg.slice(1);

	if (cmd === "pi-rs") {
		const sub = args[0];
		if (!sub) return false;
		if (["read", "ls", "grep", "find", "json", "summary", "ast-grep"].includes(sub)) return true;
		if (sub === "git" || sub === "nix") return isReadOnlySegment(args);
		return false;
	}

	if (SAFE_SHELL_COMMANDS.has(cmd)) return true;

	if (cmd === "env") return args.length === 0;

	if (cmd === "rg") {
		return !args.some((a) => a === "--pre" || a.startsWith("--pre=") || a === "--pre-glob" || a.startsWith("--pre-glob="));
	}
	if (cmd === "find") {
		return !args.some((a) =>
			["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(a),
		);
	}
	if (cmd === "sort") {
		return !args.some((a) => a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output="));
	}
	if (cmd === "git") {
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
		if (GIT_READ_ONLY_SUBCOMMANDS.has(sub)) return true;
		if (sub === "worktree") return rest[0] === "list";
		if (sub === "remote") return rest.length === 0 || rest[0] === "-v" || rest[0] === "--verbose";
		if (sub === "branch") {
			const mut = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy", "--force", "-u", "--set-upstream-to", "--unset-upstream"]);
			if (rest.some((a) => mut.has(a) || a.startsWith("--set-upstream-to="))) return false;
			const pos = rest.filter((a) => !a.startsWith("-"));
			return pos.length === 0 || rest.includes("--list") || rest.includes("-l");
		}
		return false;
	}
	if (cmd === "gh") {
		if (args[0] === "auth" && args[1] === "status" && !args.includes("-t") && !args.includes("--show-token")) {
			return true;
		}
		if (
			(args[0] === "pr" || args[0] === "issue" || args[0] === "run" || args[0] === "release") &&
			(args[1] === "view" || args[1] === "list" || args[1] === "status" || args[1] === "checks" || args[1] === "diff")
		) {
			return true;
		}
		return false;
	}
	if (cmd === "nix") {
		if (
			args.some(
				(a) =>
					a === "--write-to" ||
					a.startsWith("--write-to=") ||
					a === "-o" ||
					a === "--out-link" ||
					a.startsWith("--out-link=") ||
					a === "--update-input" ||
					a === "--recreate-lock-file" ||
					a === "--commit-lock-file",
			)
		) {
			return false;
		}
		const pos: string[] = [];
		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (a === "--option") {
				i += 2;
				continue;
			}
			if (a === "--builders" || a === "--extra-experimental-features" || a === "--store") {
				i += 1;
				continue;
			}
			if (!a.startsWith("-")) pos.push(a);
		}
		if (pos[0] === "eval" || pos[0] === "path-info" || pos[0] === "search" || pos[0] === "hash") return true;
		if (pos[0] === "flake") return pos[1] === "show" || pos[1] === "metadata" || pos[1] === "info";
		if (pos[0] === "build") return args.includes("--no-link") || args.includes("--dry-run");
		return false;
	}
	if (cmd === "systemctl") {
		const sub = resolveSystemctlSub(args);
		return sub !== undefined && SYSTEMCTL_READ_ONLY_SUBCOMMANDS.has(sub);
	}
	if (cmd === "journalctl") {
		return !args.some((a) => JOURNALCTL_MUTATING_FLAGS.some((f) => a === f || a.startsWith(`${f}=`)));
	}
	if (cmd === "ss") {
		return !args.some((a) => a === "-K" || a === "--kill");
	}
	if (cmd === "curl") {
		let urls = 0;
		for (let i = 0; i < args.length; i++) {
			const a = args[i]!;
			if (
				a === "-o" ||
				a.startsWith("-o") && a.length > 2 && !a.startsWith("--") ||
				a === "--output" ||
				a.startsWith("--output=") ||
				a === "-O" ||
				a === "--remote-name" ||
				a === "--remote-name-all" ||
				a === "-D" ||
				a === "--dump-header" ||
				a.startsWith("--dump-header=") ||
				a === "-c" ||
				a === "--cookie-jar" ||
				a.startsWith("--cookie-jar=") ||
				a === "-d" ||
				a.startsWith("--data") ||
				a === "-F" ||
				a === "--form" ||
				a.startsWith("--form=") ||
				a === "--form-string" ||
				a.startsWith("--form-string=") ||
				a === "-T" ||
				a === "--upload-file" ||
				a.startsWith("--upload-file=") ||
				a === "-K" ||
				a === "--config" ||
				a.startsWith("--config=")
			) {
				return false;
			}
			if (a === "-X" || a === "--request") {
				const method = (args[++i] ?? "").toUpperCase();
				if (method !== "GET" && method !== "HEAD") return false;
				continue;
			}
			if (a.startsWith("--request=")) {
				const method = a.slice("--request=".length).toUpperCase();
				if (method !== "GET" && method !== "HEAD") return false;
				continue;
			}
			if (a === "-H" || a === "--header" || a === "--connect-timeout" || a === "-m" || a === "--max-time") {
				i += 1;
				continue;
			}
			if (/^https?:\/\//i.test(a)) {
				if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(a)) return false;
				urls++;
				continue;
			}
			if (!a.startsWith("-")) return false;
		}
		return urls > 0;
	}
	if (cmd === "pi") {
		if (args.length === 1 && (args[0] === "list" || args[0] === "--version" || args[0] === "-v")) return true;
		if (args.length === 2 && args[0] === "mcp" && args[1] === "list") return true;
		return false;
	}
	return false;
}

export function isReadOnlyBash(command: string): boolean {
	const segments = parseReadOnlyShell(command);
	return segments !== undefined && segments.every(isReadOnlySegment);
}

function isReadOnlySubagent(args: Record<string, unknown>): boolean {
	if (
		typeof args.action === "string" &&
		["status", "wait", "cancel"].includes(args.action) &&
		args.task === undefined &&
		args.tasks === undefined &&
		args.chain === undefined
	) {
		return true;
	}
	if (args.mcp === true || args.agentScope === "project" || args.worktree === true || args.confirmProjectAgents === false) return false;
	const checkToolsList = (tools: unknown) =>
		tools === undefined ||
		(Array.isArray(tools) &&
			tools.every((t) => typeof t === "string" && (DIRECT_READ_ONLY_TOOLS.has(t) || t === "lsp" || t === "bash")));
	if (!checkToolsList(args.tools)) return false;

	const items = Array.isArray(args.tasks) ? args.tasks : Array.isArray(args.chain) ? args.chain : [args];
	if (items.length === 0) return false;
	for (const raw of items) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
		const item = raw as Record<string, unknown>;
		if (item.mcp === true || item.worktree === true) return false;
		const agent = typeof item.agent === "string" ? item.agent : typeof args.agent === "string" ? args.agent : "";
		if (!READ_ONLY_SUBAGENT_PROFILES.has(agent.trim())) return false;
		if (!checkToolsList(item.tools)) return false;
	}
	return true;
}

export function readOnly(name: string, args: Record<string, unknown>, annotations?: ToolAnnotations): boolean {
	if (DIRECT_READ_ONLY_TOOLS.has(name)) return true;
	if (name === "ast_edit") return args.apply !== true;
	if (name === "lsp") {
		if (args.action === "rename" || args.action === "rename_file") return args.apply === false;
		if (args.action === "code_actions") return args.apply !== true;
		return typeof args.action === "string" && LSP_READ_ONLY_ACTIONS.has(args.action);
	}
	if (name === "subagent") return isReadOnlySubagent(args);
	if (name === "bash") return typeof args.command === "string" && isReadOnlyBash(args.command);
	return annotations?.readOnlyHint === true && annotations?.destructiveHint !== true;
}

function isDiagnosticSegment(rawSeg: readonly string[]): boolean {
	const { seg, unsafeEnv } = stripEnvPrefix(rawSeg);
	if (unsafeEnv || seg.length === 0) return false;
	const cmd = seg[0]!.slice(seg[0]!.lastIndexOf("/") + 1);
	if (cmd === "pi-rs") {
		const sub = seg[1];
		if (sub === "grep") return true;
		if (sub === "git") return isDiagnosticSegment(seg.slice(1));
		return false;
	}
	if (DIAGNOSTIC_EXIT1_CMDS.has(cmd)) return true;
	if (cmd === "git") {
		const { sub } = resolveGitSub(seg.slice(1));
		return sub === "diff" || sub === "grep" || sub === "check-ignore";
	}
	if (cmd === "systemctl") {
		const sub = resolveSystemctlSub(seg.slice(1));
		return sub === "is-active" || sub === "is-enabled" || sub === "is-failed";
	}
	return false;
}

export function classifyFailure(
	name: string,
	args: Record<string, unknown>,
	isError: boolean,
	structuredContent: unknown,
	content: readonly unknown[],
): "none" | "benign" | "real" {
	const sc =
		structuredContent && typeof structuredContent === "object"
			? (structuredContent as Record<string, unknown>)
			: undefined;
	const exitCode = typeof sc?.exit_code === "number" ? sc.exit_code : undefined;
	const failed = isError || (name === "bash" && exitCode !== undefined && exitCode !== 0);
	if (!failed) return "none";

	if (name === "edit") {
		const msg = content
			.filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"))
			.map((b) => b.text)
			.join(" ");
		if (/Could not find|Found \d+ occurrences|overlap|No changes made/i.test(msg)) {
			return "benign";
		}
	}

	if (name === "bash" && typeof args.command === "string") {
		const segments = parseReadOnlyShell(args.command);
		if (segments && segments.length > 0 && segments.every(isReadOnlySegment)) {
			const isExitOne =
				exitCode === 1 ||
				(exitCode === undefined &&
					content.some(
						(b) =>
							b &&
							typeof b === "object" &&
							(b as { type?: string }).type === "text" &&
							/Command exited with code 1\s*$/.test(String((b as { text?: unknown }).text ?? "")),
					));
			if (isExitOne && isDiagnosticSegment(segments[segments.length - 1]!)) {
				return "benign";
			}
		}
	}
	return "real";
}
