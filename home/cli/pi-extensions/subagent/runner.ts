/**
 * Subprocess execution engine and strict-LF JSONL event reducer for Subagent Runs.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	COST_ENTRY_TYPE,
	DEFAULT_TIMEOUT_SEC,
	DEPTH_ENV_VAR,
	EXCLUDED_CHILD_TOOLS,
	KILL_ESCALATION_MS,
	WORKTREE_TIMEOUT_SEC,
	MAX_PREVIEW_CHARS,
	MAX_STDERR_BYTES,
	MAX_TIMELINE_ITEMS,
	PER_TASK_OUTPUT_CAP,
	PROFILE_ENV_VAR,
	SLOW_REASONING_TIMEOUT_SEC,
	cleanSingleLine,
	formatToolSummary,
	getCurrentDepth,
	isValidThinkingLevel,
	truncateUtf8Bytes,
	type LiveSubagentRun,
	type ToolTrace,
} from "./types.ts";

export interface ResolvedRunSpec {
	task: string;
	agent: string;
	label?: string;
	cwd: string;
	model?: string;
	thinking?: ThinkingLevel;
	tools?: string[];
	mcp: boolean;
	systemPrompt?: string;
	timeoutSec: number;
	untrustedCwd: boolean;
}

export interface PiInvocation {
	command: string;
	args: string[];
}

export interface RunProcessOptions {
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
	onEvent?: () => void;
	/** Optional override for tests to invoke a mock pi runner. */
	invocationOverride?: (piArgs: string[]) => PiInvocation;
	killEscalationMs?: number;
}

/**
 * Strict LF-only JSONL stream parser.
 * Splits strictly on `\n` and strips an optional preceding `\r`, never splitting
 * on Unicode U+2028/U+2029 (which are legal inside JSON strings).
 */
export function createLfLineParser(onLine: (line: string) => void): {
	push(chunk: Buffer | string): void;
	flush(): void;
} {
	const decoder = new StringDecoder("utf8");
	let buffer = "";

	const drain = () => {
		let idx = buffer.indexOf("\n");
		while (idx !== -1) {
			let line = buffer.slice(0, idx);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			buffer = buffer.slice(idx + 1);
			onLine(line);
			idx = buffer.indexOf("\n");
		}
	};

	return {
		push(chunk: Buffer | string) {
			buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
			drain();
		},
		flush() {
			buffer += decoder.end();
			drain();
			if (buffer.length > 0) {
				const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
				buffer = "";
				onLine(line);
			}
		},
	};
}

/** Safe `{previous}` substitution that avoids JS `replace()` `$&`/`$$` interpretation. */
export function substitutePrevious(template: string, previousOutput: string): string {
	return template.replaceAll("{previous}", () => previousOutput);
}

/** Resolve whether `model` already carries a `:<thinking>` suffix (e.g. `litellm/foo:low`). */
export function hasExplicitThinkingSuffix(model: string | undefined): boolean {
	if (!model) return false;
	const colonIdx = model.lastIndexOf(":");
	if (colonIdx <= 0) return false;
	const suffix = model.slice(colonIdx + 1).trim().toLowerCase();
	return isValidThinkingLevel(suffix);
}

/**
 * Unwrap virtual parent models (e.g. `pi/orchestrator`) to the latest
 * non-errored physical assistant response on the branch so children inherit a
 * concrete physical pair instead of starting nested virtual routing.
 */
export function resolveParentModelAndThinking(
	model: { api?: string; provider: string; id: string } | undefined,
	branch: readonly SessionEntry[] | undefined,
	thinkingLevel: ThinkingLevel | undefined,
): { parentModel?: string; parentThinking?: ThinkingLevel } {
	if (!model) return { parentModel: undefined, parentThinking: thinkingLevel };
	if (model.api !== "pi-virtual" && `${model.provider}/${model.id}` !== "pi/orchestrator") {
		return { parentModel: `${model.provider}/${model.id}`, parentThinking: thinkingLevel };
	}
	if (branch) {
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			if (entry?.type !== "message") continue;
			const msg = entry.message;
			if (
				msg.role === "assistant" &&
				msg.api !== "pi-virtual" &&
				msg.stopReason !== "error" &&
				msg.stopReason !== "aborted"
			) {
				const routedThinking =
					"thinkingLevel" in msg && typeof msg.thinkingLevel === "string" && isValidThinkingLevel(msg.thinkingLevel)
						? (msg.thinkingLevel as ThinkingLevel)
						: undefined;
				return {
					parentModel: `${msg.provider}/${msg.model}`,
					parentThinking: routedThinking,
				};
			}
		}
	}
	return { parentModel: undefined, parentThinking: undefined };
}

/** Resolve effective model & thinking level honoring inheritance rules. */
export function resolveModelAndThinking(opts: {
	callModel?: string;
	profileModel?: string;
	parentModel?: string;
	callThinking?: ThinkingLevel;
	profileThinking?: ThinkingLevel;
	parentThinking?: ThinkingLevel;
}): { model?: string; thinking?: ThinkingLevel } {
	const overriddenModel = opts.callModel?.trim() || opts.profileModel?.trim();
	const model = overriddenModel || opts.parentModel?.trim() || undefined;

	const explicitThinking = opts.callThinking ?? opts.profileThinking;
	if (explicitThinking) {
		return { model, thinking: hasExplicitThinkingSuffix(model) ? undefined : explicitThinking };
	}

	// Only inherit parent thinking when the model was NOT overridden and has no inline `:thinking`.
	if (!overriddenModel && opts.parentThinking && !hasExplicitThinkingSuffix(model)) {
		return { model, thinking: opts.parentThinking };
	}

	return { model, thinking: undefined };
}

export function isSlowReasoningModel(model: string | undefined): boolean {
	if (!model) return false;
	let id = model.trim().toLowerCase();
	if (!id) return false;
	const slash = id.indexOf("/");
	if (slash >= 0) id = id.slice(slash + 1);
	const colon = id.lastIndexOf(":");
	if (colon > 0 && isValidThinkingLevel(id.slice(colon + 1))) {
		id = id.slice(0, colon);
	}
	return (
		id === "gemini-4-carbon" ||
		id.startsWith("gemini-4-carbon-") ||
		/^o[13]($|-)/.test(id) ||
		id === "gpt-5-pro" ||
		id.startsWith("gpt-5-pro-")
	);
}

/** Resolve effective timeout in seconds: call override > profile > slow reasoning model (1800s) > worker/worktree (1200s) > 600s. */
export function resolveDefaultTimeoutSec(
	model?: string,
	profileTimeoutSec?: number,
	callTimeoutSec?: number,
	opts?: { worktree?: boolean; profileName?: string },
): number {
	if (callTimeoutSec !== undefined) return callTimeoutSec;
	if (profileTimeoutSec !== undefined) return profileTimeoutSec;
	if (isSlowReasoningModel(model)) return SLOW_REASONING_TIMEOUT_SEC;
	if (opts?.worktree || opts?.profileName === "worker") return WORKTREE_TIMEOUT_SEC;
	return DEFAULT_TIMEOUT_SEC;
}

/** Build the child's appended system prompt including a concise soft time-budget directive. */
export function buildEffectiveSystemPrompt(
	spec: Pick<ResolvedRunSpec, "systemPrompt" | "timeoutSec">,
): string {
	const budgetDirective = `[Time budget: ${spec.timeoutSec}s — wrap up early and emit your structured findings before the hard timeout if running long.]`;
	const base = spec.systemPrompt?.trim();
	return base ? `${base}\n\n${budgetDirective}` : budgetDirective;
}

/** Build the exact CLI argument list for a child `pi --mode json` subprocess. */
export function buildChildArgs(spec: ResolvedRunSpec, promptFilePath?: string): string[] {
	const args: string[] = ["--mode", "json", "--print", "--no-session"];

	if (spec.untrustedCwd) {
		args.push("--no-approve");
	}
	if (spec.model) {
		args.push("--model", spec.model);
	}
	if (spec.thinking && !hasExplicitThinkingSuffix(spec.model)) {
		args.push("--thinking", spec.thinking);
	}

	const excluded = new Set<string>(EXCLUDED_CHILD_TOOLS);
	if (spec.tools && spec.tools.length > 0) {
		const allowlist = new Set<string>();
		for (const tool of spec.tools) {
			const trimmed = tool.trim();
			if (trimmed && !excluded.has(trimmed)) allowlist.add(trimmed);
		}
		// Pi only exposes MCP tools when `codemode`/`tool_search` or `mcp__*` is allowed.
		if (spec.mcp) {
			const hasMcpPattern = Array.from(allowlist).some((t) => t.startsWith("mcp__"));
			if (!hasMcpPattern) {
				allowlist.add("codemode");
				allowlist.add("tool_search");
			}
		}
		if (allowlist.size > 0) {
			args.push("--tools", Array.from(allowlist).join(","));
		}
	}

	args.push("--exclude-tools", EXCLUDED_CHILD_TOOLS.join(","));

	if (!spec.mcp) {
		args.push("--no-mcp");
	}

	if (promptFilePath) {
		args.push("--append-system-prompt", promptFilePath);
	}

	// Always end flags with `--` and prefix with `Task: ` so prompts starting with
	// `-` or `@` are never misparsed by Pi's CLI option/file-attachment parser.
	args.push("--", `Task: ${spec.task}`);
	return args;
}

export function resolvePiInvocation(piArgs: string[]): PiInvocation {
	const currentScript = process.argv[1];
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		const base = path.basename(currentScript).toLowerCase();
		// Only reuse argv[1] when running inside Pi's actual CLI entry point (not node --test).
		if (!base.endsWith(".test.ts") && !base.endsWith(".test.js")) {
			return { command: process.execPath, args: [currentScript, ...piArgs] };
		}
	}

	const execName = path.basename(process.execPath).toLowerCase();
	const isGenericRuntime = /^(node|bun)(\.exe)?$/.test(execName);
	if (!isGenericRuntime) {
		return { command: process.execPath, args: piArgs };
	}

	return { command: "pi", args: piArgs };
}

function appendBounded(current: string, delta: string, maxChars: number): string {
	if (!delta) return current;
	const combined = current + delta;
	if (combined.length <= maxChars) return combined;
	return combined.slice(combined.length - maxChars);
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
			const text = (block as { text?: unknown }).text;
			if (typeof text === "string" && text) parts.push(text);
		}
	}
	return parts.join("\n");
}

function currentActiveToolSummary(run: LiveSubagentRun): string | undefined {
	const active = Array.from(run.activeTools.values());
	if (active.length === 0) return undefined;
	const latest = active[active.length - 1]!;
	return active.length === 1 ? latest.summary : `${latest.summary} (+${active.length - 1})`;
}

/**
 * Pure reducer that applies one JSONL event from `pi --mode json` onto a `LiveSubagentRun`.
 * Returns `true` when visible run state changed.
 */
export function applyJsonEvent(run: LiveSubagentRun, rawEvent: unknown, now = Date.now()): boolean {
	if (!rawEvent || typeof rawEvent !== "object") return false;
	const event = rawEvent as JsonAgentSessionEvent | { type: string; [key: string]: unknown };

	switch (event.type) {
		case "session":
			return false;

		case "agent_start":
		case "turn_start":
			if (run.phase === "queued" || run.phase === "starting") {
				run.phase = "thinking";
				run.currentAction = "Thinking…";
				return true;
			}
			return false;

		case "message_update": {
			const sub = (event as { assistantMessageEvent?: Record<string, unknown> }).assistantMessageEvent;
			if (!sub || typeof sub !== "object") return false;
			switch (sub.type) {
				case "thinking_start":
					run.phase = "thinking";
					run.currentAction = "Thinking…";
					return true;
				case "thinking_delta":
					run.phase = "thinking";
					if (typeof sub.delta === "string") {
						run.liveThinking = appendBounded(run.liveThinking, sub.delta, MAX_PREVIEW_CHARS);
					}
					if (!run.activeTools.size) run.currentAction = "Thinking…";
					return true;
				case "text_start":
					run.phase = "writing";
					if (!run.activeTools.size) run.currentAction = "Writing…";
					return true;
				case "text_delta":
					run.phase = "writing";
					if (typeof sub.delta === "string") {
						run.liveText = appendBounded(run.liveText, sub.delta, MAX_PREVIEW_CHARS);
						const preview = cleanSingleLine(run.liveText.slice(-120));
						if (!run.activeTools.size) {
							run.currentAction = preview ? `Writing: ${preview.slice(0, 48)}` : "Writing…";
						}
					}
					return true;
				case "text_end":
					if (typeof sub.content === "string" && sub.content.length > 0) {
						run.liveText = sub.content.slice(-MAX_PREVIEW_CHARS);
					}
					return true;
				case "toolcall_start": {
					const toolName = typeof sub.toolName === "string" ? sub.toolName : "tool";
					if (!run.activeTools.size) {
						run.phase = "tool";
						run.currentAction = `Preparing ${toolName}…`;
					}
					return true;
				}
				default:
					return false;
			}
		}

		case "tool_execution_start": {
			const rec = event as { toolCallId?: string; toolName?: string; args?: Record<string, unknown> };
			const id = rec.toolCallId ?? `tool-${run.toolCount + 1}`;
			const name = rec.toolName ?? "tool";
			const summary = formatToolSummary(name, rec.args);
			const trace: ToolTrace = {
				id,
				name,
				summary,
				status: "running",
				startedAt: now,
			};
			run.toolCount++;
			run.activeTools.set(id, trace);
			run.timeline.push(trace);
			if (run.timeline.length > MAX_TIMELINE_ITEMS) {
				run.timeline.shift();
			}
			run.phase = "tool";
			run.currentAction = summary;
			return true;
		}

		case "tool_execution_update": {
			const rec = event as { toolCallId?: string; partialResult?: { content?: unknown } };
			if (!rec.toolCallId) return false;
			const trace = run.activeTools.get(rec.toolCallId);
			if (!trace) return false;
			const text = extractTextFromContent(rec.partialResult?.content);
			if (text) trace.outputPreview = text.slice(-400);
			return true;
		}

		case "tool_execution_end": {
			const rec = event as {
				toolCallId?: string;
				toolName?: string;
				result?: { content?: unknown };
				isError?: boolean;
				durationMs?: number;
			};
			const id = rec.toolCallId;
			const trace = id ? run.activeTools.get(id) : undefined;
			if (id) run.activeTools.delete(id);
			if (trace) {
				trace.status = rec.isError ? "error" : "done";
				trace.endedAt = now;
				trace.durationMs = typeof rec.durationMs === "number" ? rec.durationMs : Math.max(0, now - trace.startedAt);
				const outText = extractTextFromContent(rec.result?.content);
				if (outText) trace.outputPreview = outText.slice(0, 400);
			}
			const nextActive = currentActiveToolSummary(run);
			if (nextActive) {
				run.phase = "tool";
				run.currentAction = nextActive;
			} else {
				run.phase = "thinking";
				run.currentAction = "Thinking…";
			}
			return true;
		}

		case "message_end": {
			const msg = (event as { message?: AssistantMessage | { role?: string } }).message;
			if (!msg || msg.role !== "assistant") return false;
			const assistant = msg as AssistantMessage;
			run.usage.turns++;
			const usage = assistant.usage;
			if (usage) {
				run.usage.input += usage.input ?? 0;
				run.usage.output += usage.output ?? 0;
				run.usage.cacheRead += usage.cacheRead ?? 0;
				run.usage.cacheWrite += usage.cacheWrite ?? 0;
				run.usage.cost += usage.cost?.total ?? 0;
				const totalTokens =
					usage.totalTokens ??
					(usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
				if (totalTokens > 0) {
					run.usage.contextTokens = totalTokens;
				}
			}
			if (assistant.model) {
				run.model = assistant.provider ? `${assistant.provider}/${assistant.model}` : assistant.model;
			}
			if (assistant.stopReason) run.stopReason = assistant.stopReason;
			if (assistant.errorMessage) run.errorMessage = assistant.errorMessage;

			const text = extractTextFromContent(assistant.content);
			if (text.trim()) {
				run.finalText = text;
				run.liveText = text.slice(-MAX_PREVIEW_CHARS);
			}
			return true;
		}

		case "entry_appended": {
			const entry = (event as { entry?: { type?: string; customType?: string; data?: Record<string, unknown> } }).entry;
			if (entry?.type === "custom" && entry.customType === COST_ENTRY_TYPE && entry.data) {
				const cost = entry.data.cost;
				if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) {
					const replaced = entry.data.replacedCost;
					const replacedCost = typeof replaced === "number" && Number.isFinite(replaced) && replaced > 0 ? replaced : 0;
					run.usage.cost = Math.max(0, run.usage.cost + cost - replacedCost);
					return true;
				}
			}
			return false;
		}

		case "auto_retry_start": {
			const rec = event as { attempt?: number; maxAttempts?: number; errorMessage?: string };
			run.phase = "retrying";
			run.retryNote = `Retrying (${rec.attempt ?? 1}/${rec.maxAttempts ?? "?"})`;
			run.currentAction = run.retryNote;
			return true;
		}

		case "auto_retry_end": {
			run.retryNote = undefined;
			const rec = event as { success?: boolean; finalError?: string };
			if (rec.success === false && rec.finalError) {
				run.errorMessage = rec.finalError;
			}
			return true;
		}

		default:
			return false;
	}
}

async function writeTempPromptFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_") || "agent";
	const filePath = path.join(dir, `prompt-${safeName}.md`);
	await fs.promises.writeFile(filePath, prompt, { encoding: "utf8", mode: 0o600 });
	return { dir, filePath };
}

function killProcessTree(pid: number | undefined, sig: NodeJS.Signals, proc: ReturnType<typeof spawn>): void {
	if (pid && process.platform !== "win32") {
		try {
			process.kill(-pid, sig);
			return;
		} catch {
			// Fall back to killing direct child if process group no longer exists.
		}
	}
	try {
		proc.kill(sig);
	} catch {
		// Process already exited.
	}
}

/**
 * Execute one Subagent Run in an isolated `pi --mode json --print --no-session` subprocess.
 */
export async function runSubagentProcess(
	run: LiveSubagentRun,
	spec: ResolvedRunSpec,
	options: RunProcessOptions = {},
): Promise<LiveSubagentRun> {
	const perRunAbort = new AbortController();
	let cancelReason: "aborted" | "timeout" | null = null;

	const triggerCancel = (reason: "aborted" | "timeout") => {
		if (!cancelReason) cancelReason = reason;
		if (!perRunAbort.signal.aborted) perRunAbort.abort();
	};

	run.cancel = () => triggerCancel("aborted");

	const onParentAbort = () => triggerCancel("aborted");
	if (options.signal) {
		if (options.signal.aborted) {
			run.status = "aborted";
			run.phase = "aborted";
			run.endedAt = Date.now();
			run.errorMessage = "Subagent aborted before starting";
			run.currentAction = "Aborted";
			run.cancel = undefined;
			options.onEvent?.();
			return run;
		}
		options.signal.addEventListener("abort", onParentAbort, { once: true });
	}

	let tmpDir: string | null = null;
	let promptFilePath: string | undefined;

	try {
		run.status = "running";
		run.phase = "starting";
		run.startedAt = Date.now();
		run.currentAction = "Starting pi…";
		options.onEvent?.();

		const effectivePrompt = buildEffectiveSystemPrompt(spec);
		const tmp = await writeTempPromptFile(spec.agent, effectivePrompt);
		tmpDir = tmp.dir;
		promptFilePath = tmp.filePath;

		if (perRunAbort.signal.aborted) {
			run.status = "aborted";
			run.phase = "aborted";
			run.endedAt = Date.now();
			run.errorMessage = "Subagent aborted";
			run.currentAction = "Aborted";
			options.onEvent?.();
			return run;
		}

		const piArgs = buildChildArgs(spec, promptFilePath);
		const invocation = options.invocationOverride ? options.invocationOverride(piArgs) : resolvePiInvocation(piArgs);

		const childEnv: NodeJS.ProcessEnv = {
			...(options.env ?? process.env),
			[DEPTH_ENV_VAR]: String(getCurrentDepth(options.env ?? process.env) + 1),
			[PROFILE_ENV_VAR]: spec.agent ?? "",
		};

		const outcome = await new Promise<{
			code: number | null;
			signal: NodeJS.Signals | null;
			spawnError?: Error;
		}>((resolve) => {
			let settled = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

			const proc = spawn(invocation.command, invocation.args, {
				cwd: spec.cwd,
				env: childEnv,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});

			const parser = createLfLineParser((line) => {
				if (!line.trim()) return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(line);
				} catch {
					return;
				}
				if (applyJsonEvent(run, parsed)) {
					options.onEvent?.();
				}
			});

			const terminate = () => {
				killProcessTree(proc.pid, "SIGTERM", proc);
				if (!killTimer) {
					killTimer = setTimeout(() => {
						killProcessTree(proc.pid, "SIGKILL", proc);
					}, options.killEscalationMs ?? KILL_ESCALATION_MS);
					killTimer.unref();
				}
			};

			const onAbort = () => terminate();
			perRunAbort.signal.addEventListener("abort", onAbort, { once: true });

			timeoutTimer = setTimeout(() => {
				triggerCancel("timeout");
			}, spec.timeoutSec * 1000);
			timeoutTimer.unref();

			proc.stdout?.on("data", (chunk: Buffer) => {
				parser.push(chunk);
			});

			proc.stderr?.on("data", (chunk: Buffer) => {
				const text = chunk.toString("utf8");
				if (Buffer.byteLength(run.stderr, "utf8") < MAX_STDERR_BYTES) {
					const next = run.stderr + text;
					run.stderr = truncateUtf8Bytes(next, MAX_STDERR_BYTES, "\n[... stderr truncated ...]").text;
					options.onEvent?.();
				}
			});

			const finish = (res: { code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }) => {
				if (settled) return;
				settled = true;
				if (killTimer) clearTimeout(killTimer);
				if (timeoutTimer) clearTimeout(timeoutTimer);
				perRunAbort.signal.removeEventListener("abort", onAbort);
				parser.flush();
				resolve(res);
			};

			proc.on("error", (err) => finish({ code: null, signal: null, spawnError: err }));
			proc.on("close", (code, signal) => finish({ code, signal }));
		});

		run.exitCode = outcome.code;
		run.endedAt = Date.now();
		// Mark any still-running tool traces as ended.
		for (const trace of run.activeTools.values()) {
			trace.status = cancelReason ? "error" : "done";
			trace.endedAt = run.endedAt;
			trace.durationMs = Math.max(0, run.endedAt - trace.startedAt);
		}
		run.activeTools.clear();

		if (cancelReason === "timeout") {
			run.status = "timeout";
			run.phase = "timeout";
			run.errorMessage = `Subagent timed out after ${spec.timeoutSec}s`;
			run.currentAction = `Timed out (${spec.timeoutSec}s)`;
		} else if (cancelReason === "aborted") {
			run.status = "aborted";
			run.phase = "aborted";
			run.errorMessage = run.errorMessage || "Subagent cancelled";
			run.currentAction = "Cancelled";
		} else if (outcome.spawnError) {
			run.status = "failed";
			run.phase = "failed";
			run.errorMessage = `Failed to spawn pi: ${outcome.spawnError.message}`;
			run.currentAction = "Spawn failed";
		} else if (run.stopReason === "error" || run.stopReason === "aborted") {
			run.status = run.stopReason === "aborted" ? "aborted" : "failed";
			run.phase = run.status;
			run.errorMessage = run.errorMessage || `Subagent stopped with reason: ${run.stopReason}`;
			run.currentAction = cleanSingleLine(run.errorMessage).slice(0, 56);
		} else if (outcome.code !== 0) {
			run.status = "failed";
			run.phase = "failed";
			const stderrLine = cleanSingleLine(run.stderr.split("\n").find((l) => l.trim()) ?? "");
			run.errorMessage =
				run.errorMessage ||
				(stderrLine
					? `Exited with code ${outcome.code ?? outcome.signal}: ${stderrLine}`
					: `Exited with ${outcome.signal ? `signal ${outcome.signal}` : `code ${outcome.code}`}`);
			run.currentAction = cleanSingleLine(run.errorMessage).slice(0, 56);
		} else {
			run.status = "done";
			run.phase = "done";
			run.currentAction = "Completed";
		}

		// Preserve partial streamed text if child exited before a final `message_end`
		// (or timed out mid-stream after an earlier turn's `message_end`).
		if (
			(!run.finalText.trim() && run.liveText.trim()) ||
			(cancelReason === "timeout" && run.liveText.trim().length > run.finalText.trim().length)
		) {
			run.finalText = run.liveText;
		}
		const capped = truncateUtf8Bytes(run.finalText, PER_TASK_OUTPUT_CAP);
		if (capped.truncated) {
			run.finalText = capped.text;
			run.truncated = true;
		}

		options.onEvent?.();
		return run;
	} finally {
		run.cancel = undefined;
		options.signal?.removeEventListener("abort", onParentAbort);
		if (tmpDir) {
			try {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup.
			}
		}
	}
}

export async function mapWithConcurrency<TIn, TOut>(
	items: readonly TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results = new Array<TOut>(items.length);
	let nextIndex = 0;

	const workers = Array.from({ length: limit }, async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current]!, current);
		}
	});

	await Promise.all(workers);
	return results;
}
