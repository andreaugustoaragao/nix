/**
 * Pi extension: read-only `/plan` mode.
 *
 * Toggleable via `/plan`, `/plan on`, `/plan off`, or `Ctrl+Alt+P`.
 * While active:
 * - Blocks file writes (`edit`, `write`, `ast_edit`), `elevate`, `codemode`,
 *   mutating `lsp` actions, and non-read-only `bash` commands at `tool_call`.
 * - Injects a Plan Mode system prompt guideline so the model focuses on
 *   exploration, architecture, and presenting an actionable plan.
 * - Persists state on the session branch and shows a status badge.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const ENTRY_TYPE = "plan-mode:v1";
const STATUS_KEY = "plan-mode";

const ALWAYS_BLOCKED_TOOLS = new Set(["edit", "write", "ast_edit", "elevate", "codemode"]);

/** Shell redirections or mutating operators (excluding safe fd duplications like `2>&1` or `/dev/null`). */
const WRITE_REDIRECT_RE = /(?:^|[^0-9&])(?:>>?|<>)\s*(?!\/dev\/null\b|&\d)/;

/** First-token mutating commands that must never run in read-only Plan Mode. */
const MUTATING_COMMANDS = new Set([
	"rm",
	"rmdir",
	"mv",
	"cp",
	"mkdir",
	"touch",
	"chmod",
	"chown",
	"chgrp",
	"ln",
	"install",
	"dd",
	"truncate",
	"tee",
	"patch",
	"sudo",
	"doas",
	"pkexec",
	"systemctl",
	"nixos-rebuild",
	"darwin-rebuild",
	"home-manager",
	"kill",
	"pkill",
	"killall",
]);

/** Git subcommands that mutate the working tree, index, refs, or remotes. */
const MUTATING_GIT_SUBCOMMANDS = new Set([
	"add",
	"am",
	"apply",
	"checkout",
	"cherry-pick",
	"clean",
	"clone",
	"commit",
	"init",
	"merge",
	"mv",
	"pull",
	"push",
	"rebase",
	"reset",
	"restore",
	"revert",
	"rm",
	"stash",
	"switch",
	"tag",
	"worktree",
]);

/** In-place file mutation flags for otherwise read-capable commands. */
const IN_PLACE_MUTATION_RE =
	/\b(?:sed\s+[^|;&\n]*-(?:[a-zA-Z]*i|--in-place)|perl\s+[^|;&\n]*-[a-zA-Z]*i|git\s+(?:config|branch\s+-[dDmM]|remote\s+(?:add|remove|set-url))|npm\s+(?:install|i|ci|uninstall|publish|update|run\s+build)|pnpm\s+(?:add|install|remove|publish)|cargo\s+(?:add|remove|install|publish)|go\s+(?:install|mod\s+tidy))\b/;

/**
 * Conservatively determine whether a shell command is read-only.
 * Splits on shell control operators (`&&`, `||`, `;`, `|`, newlines) and
 * rejects redirections, known mutators, mutating git subcommands, and in-place flags.
 */
export function isReadOnlyBashCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return true;
	if (WRITE_REDIRECT_RE.test(trimmed)) return false;
	if (IN_PLACE_MUTATION_RE.test(trimmed)) return false;

	const segments = trimmed.split(/(?:&&|\|\||[;|\n])+/).map((s) => s.trim()).filter(Boolean);
	for (const segment of segments) {
		// Strip leading env assignments (`FOO=bar cmd ...`)
		const tokens = segment.split(/\s+/);
		let idx = 0;
		while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
		if (tokens[idx] === "env") {
			idx++;
			while (idx < tokens.length && (/^-/.test(tokens[idx]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!))) idx++;
		}
		let cmd = (tokens[idx] ?? "").replace(/^.*\//, "");
		if (!cmd) continue;
		if (cmd === "pi-rs") {
			const sub = tokens[idx + 1] ?? "";
			if (["read", "ls", "grep", "find", "json", "summary", "ast-grep"].includes(sub)) continue;
			if (sub === "git") {
				idx++;
				cmd = "git";
			} else {
				return false;
			}
		}
		if (MUTATING_COMMANDS.has(cmd)) return false;
		if (cmd === "git") {
			let gIdx = idx + 1;
			while (gIdx < tokens.length && tokens[gIdx]!.startsWith("-")) {
				// Skip option values like `-C <dir>` or `-c key=val`
				if (tokens[gIdx] === "-C" || tokens[gIdx] === "-c" || tokens[gIdx] === "--git-dir" || tokens[gIdx] === "--work-tree") {
					gIdx += 2;
				} else {
					gIdx += 1;
				}
			}
			const sub = tokens[gIdx] ?? "";
			if (MUTATING_GIT_SUBCOMMANDS.has(sub)) return false;
		}
	}
	return true;
}

export function checkPlanModeBlock(
	toolName: string,
	input: Record<string, unknown>,
): { blocked: boolean; reason?: string } {
	if (ALWAYS_BLOCKED_TOOLS.has(toolName)) {
		return {
			blocked: true,
			reason: `Plan Mode is active (read-only): \`${toolName}\` is disabled until the user exits Plan Mode (\`/plan off\`).`,
		};
	}

	if (toolName === "lsp") {
		const action = typeof input.action === "string" ? input.action : "";
		if (action === "rename_file" || input.apply === true) {
			return {
				blocked: true,
				reason: `Plan Mode is active (read-only): mutating \`lsp\` action (\`${action}\`) is disabled until \`/plan off\`.`,
			};
		}
	}

	if (toolName === "bash") {
		const command = typeof input.command === "string" ? input.command : "";
		if (!isReadOnlyBashCommand(command)) {
			return {
				blocked: true,
				reason:
					"Plan Mode is active (read-only): mutating bash command blocked. " +
					"Use read-only inspection commands or present your plan and wait for `/plan off`.",
			};
		}
	}

	return { blocked: false };
}

function readPlanStateFromBranch(ctx: ExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { type?: string; customType?: string; data?: { enabled?: unknown } };
		if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
			return entry.data?.enabled === true;
		}
	}
	return false;
}

export default function (pi: ExtensionAPI) {
	let planMode = false;

	const syncStatus = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(STATUS_KEY, planMode ? ctx.ui.theme.fg("warning", "PLAN (read-only)") : undefined);
	};

	const setPlanMode = (next: boolean, ctx: ExtensionContext, notify = true) => {
		planMode = next;
		pi.appendEntry(ENTRY_TYPE, { enabled: planMode });
		syncStatus(ctx);
		if (notify) {
			ctx.ui.notify(
				planMode
					? "Plan Mode ON (read-only) — file edits and mutating commands are blocked."
					: "Plan Mode OFF — full write/execute access restored.",
				"info",
			);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		planMode = readPlanStateFromBranch(ctx);
		syncStatus(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		planMode = readPlanStateFromBranch(ctx);
		syncStatus(ctx);
	});

	pi.on("before_agent_start", (event) => {
		if (!planMode) return;
		event.systemPromptOptions.promptGuidelines.push(
			"PLAN MODE IS ACTIVE (read-only): do not attempt to edit/write files or run mutating commands. " +
				"Explore the codebase thoroughly, surface trade-offs/unknowns, and present a clear, step-by-step plan for user approval.",
		);
	});

	pi.on("tool_call", (event) => {
		if (!planMode) return;
		const decision = checkPlanModeBlock(event.toolName, (event.input ?? {}) as Record<string, unknown>);
		if (decision.blocked) {
			return { block: true, reason: decision.reason! };
		}
	});

	pi.registerCommand("plan", {
		description: "Toggle read-only Plan Mode (/plan [on|off|status])",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "status") {
				ctx.ui.notify(`Plan Mode is ${planMode ? "ON (read-only)" : "OFF"}.`, "info");
				return;
			}
			if (arg === "on") {
				setPlanMode(true, ctx);
				return;
			}
			if (arg === "off") {
				setPlanMode(false, ctx);
				return;
			}
			setPlanMode(!planMode, ctx);
		},
	});

	pi.registerShortcut("ctrl+alt+p", {
		description: "Toggle read-only Plan Mode",
		handler: (ctx) => {
			setPlanMode(!planMode, ctx);
		},
	});
}
