import type { Api, Context, Message, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { basename, relative, resolve } from "node:path";

export const SESSION_BRIEF_ENTRY_KEY = "session-brief:v1";
export const BRIEF_MAX_TOKENS = 1024;
export const MAX_COMPLETED_MILESTONES = 8;
export const MAX_TOUCHED_FILES = 12;

export type AttentionKind =
	| "working"
	| "waiting_user"
	| "awaiting_review"
	| "error"
	| "done"
	| "idle";

export type DecisionAttentionKind = "waiting_user" | "done" | "error" | "awaiting_review";

export const BRIEF_DECISION_CONFIDENCE = 0.8;

export interface SkipBriefInput {
	prevAttention: AttentionKind;
	deterministicAttention: AttentionKind;
	nextAttention: AttentionKind;
	hasPriorLlmBrief: boolean;
	hasPriorWaitingOn: boolean;
	changeChoice: { choice: string; probability: number } | null;
}

export function shouldSkipBriefRefresh(input: SkipBriefInput): boolean {
	if (!input.hasPriorLlmBrief) return false;
	if (
		!input.changeChoice ||
		input.changeChoice.choice !== "same_topic_no_milestone" ||
		input.changeChoice.probability < BRIEF_DECISION_CONFIDENCE
	) {
		return false;
	}
	if (input.nextAttention !== input.prevAttention) return false;
	if (input.nextAttention !== input.deterministicAttention) return false;
	if (input.nextAttention === "waiting_user" && !input.hasPriorWaitingOn) return false;
	return true;
}

export function prepareKeptBrief(
	brief: PersistedBrief,
	attention: AttentionKind,
	turnCount: number,
	nowMs = Date.now(),
): PersistedBrief {
	return {
		...brief,
		waitingOn: attention === "done" || attention === "awaiting_review" ? undefined : brief.waitingOn,
		updatedAt: nowMs,
		turnCountAtUpdate: turnCount,
	};
}

export const BRIEF_DECISION_QUESTIONS = {
	attention: {
		type: "choice" as const,
		instructions: "What attention state best matches the session right now?",
		criteria: {
			waiting_user: "The assistant asked a question, needs approval, or is blocked waiting for user input.",
			done: "The user's request is answered or completed cleanly with no file edits needing review.",
			error: "The latest turn failed, errored, or hit an unresolved failure.",
			awaiting_review: "Edits or commits were made and work is complete pending user review.",
		},
	},
	change: {
		type: "choice" as const,
		instructions: "Compared to the previous brief, did this turn add a new milestone or shift topics?",
		criteria: {
			same_topic_no_milestone: "Minor follow-up, status check, or continuation on the same topic without a new major milestone.",
			new_milestone_or_drift: "No prior brief exists, a meaningful new milestone finished, the goal/topic shifted, or a new blocker/error arose.",
		},
	},
};

export interface PersistedBrief {
	topic: string;
	goal: string;
	completed: string[];
	now: string;
	waitingOn?: string;
	updatedAt: number;
	turnCountAtUpdate: number;
	source: "llm" | "manual" | "deterministic";
	modelLabel?: string;
}

export interface WorkPlanSummary {
	title: string;
	done: number;
	active: number;
	blocked: number;
	total: number;
	activeStep?: string;
	doneSteps: string[];
}

export interface SessionFacts {
	turnCount: number;
	userTurns: number;
	assistantTurns: number;
	firstUserPrompt?: string;
	lastUserPrompt?: string;
	lastAssistantText?: string;
	lastAssistantStopReason?: string;
	lastAssistantError?: string;
	lastAssistantEndedWithQuestion: boolean;
	lastToolName?: string;
	lastActivityAt?: number;
	touchedFiles: string[];
	commits: string[];
	workPlan?: WorkPlanSummary;
}

export interface BriefRuntimeState {
	running: boolean;
	phase?: string;
	activeTool?: string;
	activeToolSummary?: string;
	refreshing?: boolean;
	hidden?: boolean;
	decisionAttention?: DecisionAttentionKind;
}

export interface AttentionCue {
	kind: AttentionKind;
	label: string;
	detail?: string;
	ageText?: string;
	icon: string;
}

export interface HerdrBriefPayload {
	v: 1;
	topic: string;
	goal: string;
	completed: string[];
	now: string;
	waitingOn?: string;
	state: AttentionKind;
	doneCount: number;
	workPlan?: {
		title: string;
		done: number;
		total: number;
		activeStep?: string;
	};
	updatedAt: number;
}

const FAST_MODEL_PATTERNS = [
	"flash-lite",
	"haiku",
	"flash",
	"helium",
	"gemma",
	"mini",
	"nano",
	"small",
];

const FILE_MUTATING_TOOLS = new Set(["edit", "write", "ast_edit"]);

export function cleanText(text: string): string {
	return stripTerminalSequences(text)
		.replace(/[\r\n\t\p{Cc}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

export function truncateText(text: string, maxLen: number): string {
	const cleaned = cleanText(text);
	if (cleaned.length <= maxLen) return cleaned;
	if (maxLen <= 1) return cleaned.slice(0, maxLen);
	return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const p = part as { type?: unknown; text?: unknown };
		if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
			parts.push(p.text);
		}
	}
	return parts.join("\n");
}

function normalizeRepoPath(rawPath: string, cwd: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return "";
	if (!cwd) return trimmed;
	try {
		const abs = resolve(cwd, trimmed);
		const rel = relative(cwd, abs);
		if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
			return rel;
		}
	} catch {
		// Fall back to raw path on invalid path inputs.
	}
	return trimmed;
}

function parseGitCommitSubject(command: string): string | undefined {
	if (!/\bgit\b/.test(command) || !/\bcommit\b/.test(command)) return undefined;
	const match = /(?:^|\s)(?:-m|--message)(?:=|\s+)(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;|&]+))/.exec(command);
	const subject = match?.[1] ?? match?.[2] ?? match?.[3];
	return subject ? truncateText(subject, 80) : undefined;
}

function parseWorkPlanSummary(data: unknown): WorkPlanSummary | undefined {
	if (!data || typeof data !== "object") return undefined;
	const raw = data as { title?: unknown; groups?: unknown };
	if (typeof raw.title !== "string" || !Array.isArray(raw.groups)) return undefined;
	let done = 0;
	let active = 0;
	let blocked = 0;
	let total = 0;
	let activeStep: string | undefined;
	const doneSteps: string[] = [];
	for (const group of raw.groups) {
		if (!group || typeof group !== "object") continue;
		const steps = (group as { steps?: unknown }).steps;
		if (!Array.isArray(steps)) continue;
		for (const step of steps) {
			if (!step || typeof step !== "object") continue;
			const s = step as { text?: unknown; status?: unknown };
			if (typeof s.text !== "string") continue;
			total++;
			const label = cleanText(s.text);
			if (s.status === "done") {
				done++;
				if (label) doneSteps.push(label);
			} else if (s.status === "active") {
				active++;
				if (!activeStep && label) activeStep = label;
			} else if (s.status === "blocked") {
				blocked++;
			}
		}
	}
	if (total === 0) return undefined;
	return {
		title: cleanText(raw.title),
		done,
		active,
		blocked,
		total,
		activeStep,
		doneSteps,
	};
}

function endsWithQuestion(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return false;
	const tail = trimmed.slice(-260);
	const lines = tail
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0 && !l.startsWith("```"));
	const lastLine = lines[lines.length - 1] ?? "";
	if (!lastLine) return false;
	if (/\?\s*(?:\)|"|\*|`|_)?$/.test(lastLine)) return true;
	return /\b(?:which option|would you like|do you want|should i|can you confirm|please confirm|let me know)\b/i.test(
		lastLine,
	);
}

export function extractSessionFacts(entries: readonly unknown[], cwd = ""): SessionFacts {
	let userTurns = 0;
	let assistantTurns = 0;
	let firstUserPrompt: string | undefined;
	let lastUserPrompt: string | undefined;
	let lastAssistantText: string | undefined;
	let lastAssistantStopReason: string | undefined;
	let lastAssistantError: string | undefined;
	let lastToolName: string | undefined;
	let lastActivityAt: number | undefined;
	let workPlan: WorkPlanSummary | undefined;

	const touchedSet = new Set<string>();
	const touchedFiles: string[] = [];
	const pendingFileMutations = new Map<string, string>();
	const commitSet = new Set<string>();
	const commits: string[] = [];
	const pendingBashCommits = new Map<string, string>();

	for (const rawEntry of entries) {
		if (!rawEntry || typeof rawEntry !== "object") continue;
		const entry = rawEntry as {
			type?: unknown;
			customType?: unknown;
			data?: unknown;
			timestamp?: unknown;
			message?: {
				role?: unknown;
				content?: unknown;
				stopReason?: unknown;
				errorMessage?: unknown;
				timestamp?: unknown;
				toolCallId?: unknown;
				toolName?: unknown;
				isError?: unknown;
			};
		};

		if (entry.type === "custom" && entry.customType === "work-plan:v1") {
			workPlan = entry.data ? parseWorkPlanSummary(entry.data) : undefined;
			continue;
		}

		if (entry.type !== "message" || !entry.message) continue;
		const msg = entry.message;

		const ts =
			typeof msg.timestamp === "number"
				? msg.timestamp
				: typeof entry.timestamp === "number"
					? entry.timestamp
					: undefined;
		if (ts !== undefined && Number.isFinite(ts)) {
			lastActivityAt = ts;
		}

		if (msg.role === "user") {
			const text = cleanText(extractMessageText(msg.content));
			if (text) {
				userTurns++;
				if (!firstUserPrompt) firstUserPrompt = text;
				lastUserPrompt = text;
			}
			continue;
		}

		if (msg.role === "assistant") {
			assistantTurns++;
			const text = extractMessageText(msg.content);
			if (text.trim()) {
				lastAssistantText = text.trim();
			}
			if (typeof msg.stopReason === "string") {
				lastAssistantStopReason = msg.stopReason;
			}
			if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
				lastAssistantError = cleanText(msg.errorMessage);
			} else if (msg.stopReason !== "error") {
				lastAssistantError = undefined;
			}

			if (Array.isArray(msg.content)) {
				for (const part of msg.content) {
					if (!part || typeof part !== "object") continue;
					const tc = part as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
					if (tc.type !== "toolCall" || typeof tc.name !== "string") continue;
					lastToolName = tc.name;
					const args = (tc.arguments && typeof tc.arguments === "object" ? tc.arguments : {}) as Record<
						string,
						unknown
					>;

					if (FILE_MUTATING_TOOLS.has(tc.name) && typeof args.path === "string") {
						const norm = normalizeRepoPath(args.path, cwd);
						if (norm) {
							if (typeof tc.id === "string" && tc.id) {
								pendingFileMutations.set(tc.id, norm);
							} else if (!touchedSet.has(norm)) {
								touchedSet.add(norm);
								touchedFiles.push(norm);
							}
						}
					} else if (tc.name === "bash" && typeof args.command === "string") {
						const subject = parseGitCommitSubject(args.command);
						if (subject) {
							if (typeof tc.id === "string" && tc.id) {
								pendingBashCommits.set(tc.id, subject);
							} else if (!commitSet.has(subject)) {
								commitSet.add(subject);
								commits.push(subject);
							}
						}
					}
				}
			}
			continue;
		}

		if (msg.role === "toolResult") {
			if (typeof msg.toolCallId === "string" && pendingFileMutations.has(msg.toolCallId)) {
				const norm = pendingFileMutations.get(msg.toolCallId)!;
				pendingFileMutations.delete(msg.toolCallId);
				if (!msg.isError && !touchedSet.has(norm)) {
					touchedSet.add(norm);
					touchedFiles.push(norm);
				}
			}
			if (typeof msg.toolCallId === "string" && pendingBashCommits.has(msg.toolCallId)) {
				const subject = pendingBashCommits.get(msg.toolCallId)!;
				pendingBashCommits.delete(msg.toolCallId);
				if (!msg.isError && !commitSet.has(subject)) {
					commitSet.add(subject);
					commits.push(subject);
				}
			}
			if (msg.toolName === "ask_user") {
				lastToolName = "ask_user";
			}
		}
	}

	return {
		turnCount: userTurns + assistantTurns,
		userTurns,
		assistantTurns,
		firstUserPrompt,
		lastUserPrompt,
		lastAssistantText,
		lastAssistantStopReason,
		lastAssistantError,
		lastAssistantEndedWithQuestion:
			Boolean(lastAssistantText) && endsWithQuestion(lastAssistantText ?? ""),
		lastToolName,
		lastActivityAt,
		touchedFiles: touchedFiles.slice(-MAX_TOUCHED_FILES),
		commits: commits.slice(-MAX_COMPLETED_MILESTONES),
		workPlan,
	};
}

export function formatAge(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "now";
	const sec = Math.floor(ms / 1000);
	if (sec < 45) return "just now";
	const min = Math.floor(sec / 60);
	if (min < 60) return `${min}m ago`;
	const hr = Math.floor(min / 60);
	if (hr < 24) return `${hr}h ago`;
	const day = Math.floor(hr / 24);
	return `${day}d ago`;
}

export function inferAttention(
	facts: SessionFacts,
	brief: PersistedBrief | undefined,
	runtime: BriefRuntimeState,
	nowMs = Date.now(),
): AttentionCue {
	if (runtime.running) {
		const toolDetail = runtime.activeTool
			? runtime.activeToolSummary
				? `${runtime.activeTool} ${truncateText(runtime.activeToolSummary, 32)}`
				: runtime.activeTool
			: runtime.phase ?? "Working";
		return {
			kind: "working",
			label: "Running",
			detail: toolDetail,
			icon: "●",
		};
	}

	const ageMs = facts.lastActivityAt !== undefined ? Math.max(0, nowMs - facts.lastActivityAt) : undefined;
	const ageText = ageMs !== undefined ? formatAge(ageMs) : undefined;

	if (runtime.decisionAttention) {
		switch (runtime.decisionAttention) {
			case "error":
				return {
					kind: "error",
					label: ageText ? `Error ${ageText}` : "Error",
					detail: facts.lastAssistantError ? truncateText(facts.lastAssistantError, 48) : undefined,
					ageText,
					icon: "✖",
				};
			case "waiting_user": {
				const waitingText = brief?.waitingOn ? cleanText(brief.waitingOn) : "";
				return {
					kind: "waiting_user",
					label: ageText ? `Waiting ${ageText}` : "Waiting",
					detail: waitingText || "needs your reply",
					ageText,
					icon: "◐",
				};
			}
			case "awaiting_review":
				return {
					kind: "awaiting_review",
					label: ageText ? `Done ${ageText}` : "Done",
					ageText,
					icon: "✓",
				};
			case "done":
				return {
					kind: "done",
					label: ageText ? `Idle ${ageText}` : "Idle",
					ageText,
					icon: "✓",
				};
		}
	}

	if (facts.lastAssistantStopReason === "error") {
		return {
			kind: "error",
			label: ageText ? `Error ${ageText}` : "Error",
			detail: facts.lastAssistantError ? truncateText(facts.lastAssistantError, 48) : undefined,
			ageText,
			icon: "✖",
		};
	}

	const waitingText = brief?.waitingOn ? cleanText(brief.waitingOn) : "";
	if (waitingText || facts.lastAssistantEndedWithQuestion || facts.workPlan?.blocked) {
		const isQuestion = Boolean(waitingText || facts.lastAssistantEndedWithQuestion);
		return {
			kind: "waiting_user",
			label: ageText ? `Waiting ${ageText}` : "Waiting",
			detail: waitingText || (facts.workPlan?.blocked ? "blocked step" : isQuestion ? "needs your reply" : undefined),
			ageText,
			icon: "◐",
		};
	}

	if (facts.assistantTurns > 0) {
		const hasEdits = facts.touchedFiles.length > 0 || facts.commits.length > 0;
		const verb = hasEdits ? "Done" : "Idle";
		return {
			kind: hasEdits ? "awaiting_review" : "done",
			label: ageText ? `${verb} ${ageText}` : verb,
			ageText,
			icon: "✓",
		};
	}

	return {
		kind: "idle",
		label: ageText ? `Idle ${ageText}` : "Ready",
		icon: "○",
	};
}

export function selectBriefModel(
	available: readonly Model<Api>[],
	activeModel: Model<Api> | undefined,
	override?: string,
): Model<Api> | undefined {
	const spec = (override ?? "").trim();
	const lower = spec.toLowerCase();
	if (lower === "off" || lower === "none") return undefined;

	const physicalAvailable = available.filter((m) => m.api !== "pi-virtual");
	const physicalActive = activeModel?.api === "pi-virtual" ? undefined : activeModel;

	if (lower === "session") {
		return physicalActive ?? physicalAvailable[0];
	}

	if (!spec || lower === "auto" || lower === "fast") {
		const sameProvider = physicalActive
			? physicalAvailable.filter((m) => m.provider === physicalActive.provider)
			: [];
		const pools = sameProvider.length > 0 ? [sameProvider, physicalAvailable] : [physicalAvailable];
		for (const pool of pools) {
			for (const pattern of FAST_MODEL_PATTERNS) {
				const match = pool.find((m) => m.id.toLowerCase().includes(pattern));
				if (match) return match;
			}
		}
		return physicalActive ?? physicalAvailable[0];
	}

	const slash = spec.indexOf("/");
	if (slash > 0) {
		const provider = spec.slice(0, slash);
		const id = spec.slice(slash + 1);
		const exact = physicalAvailable.find((m) => m.provider === provider && m.id === id);
		if (exact) return exact;
	}
	const fuzzy = physicalAvailable.find(
		(m) => m.id.toLowerCase() === lower || `${m.provider}/${m.id}`.toLowerCase() === lower,
	);
	return fuzzy ?? physicalActive ?? physicalAvailable[0];
}

export function resolveBriefReasoning(
	model: Model<Api>,
	sessionThinkingLevel: string | undefined,
): ThinkingLevel | undefined {
	if (!model.reasoning || sessionThinkingLevel === "off") return undefined;
	return "minimal";
}

export function buildBriefDecisionState(
	facts: SessionFacts,
	brief: PersistedBrief | undefined,
): Record<string, unknown> {
	return {
		turnCount: facts.turnCount,
		userTurns: facts.userTurns,
		assistantTurns: facts.assistantTurns,
		lastUserPrompt: facts.lastUserPrompt ? truncateText(facts.lastUserPrompt, 400) : undefined,
		lastAssistantText: facts.lastAssistantText ? truncateText(facts.lastAssistantText, 900) : undefined,
		lastAssistantStopReason: facts.lastAssistantStopReason,
		lastAssistantError: facts.lastAssistantError ? truncateText(facts.lastAssistantError, 300) : undefined,
		lastAssistantEndedWithQuestion: facts.lastAssistantEndedWithQuestion,
		touchedFiles: facts.touchedFiles,
		commits: facts.commits,
		workPlan: facts.workPlan
			? {
					title: facts.workPlan.title,
					done: facts.workPlan.done,
					total: facts.workPlan.total,
					blocked: facts.workPlan.blocked,
					activeStep: facts.workPlan.activeStep,
				}
			: undefined,
		previousBrief: brief
			? {
					topic: brief.topic,
					goal: brief.goal,
					completed: brief.completed,
					now: brief.now,
					waitingOn: brief.waitingOn,
					turnCountAtUpdate: brief.turnCountAtUpdate,
					source: brief.source,
				}
			: undefined,
	};
}

export function buildBriefContext(
	facts: SessionFacts,
	prevBrief: PersistedBrief | undefined,
	recentMessages: readonly Message[],
): Context {
	const lines: string[] = [
		"Summarize this coding agent session for a developer returning after working on other agents.",
		"Return STRICT JSON only (no markdown fences, no commentary) with this schema:",
		'{"topic":"<3-6 word short title>","goal":"<1 concise sentence of overall objective>","completed":["<big milestone 1>", "..."],"now":"<1 concise sentence of current state or last result>","waitingOn":"<empty string unless waiting on user decision/approval/input>"}',
		"Rules:",
		"- `topic` must be scannable in a tab/titlebar (max 48 chars).",
		"- `completed` should list only major completed deliverables/milestones (max 6 items, <= 90 chars each). Preserve valid previously completed milestones unless superseded, and merge new ones.",
		"- `waitingOn` must be \"\" unless the assistant asked a question, hit a blocker, or needs an explicit user decision.",
		"",
		"Deterministic session facts:",
		`- Turns: ${facts.userTurns} user / ${facts.assistantTurns} assistant`,
	];

	if (facts.firstUserPrompt) {
		lines.push(`- Initial request: ${truncateText(facts.firstUserPrompt, 240)}`);
	}
	if (facts.lastUserPrompt && facts.lastUserPrompt !== facts.firstUserPrompt) {
		lines.push(`- Latest user message: ${truncateText(facts.lastUserPrompt, 240)}`);
	}
	if (facts.workPlan) {
		lines.push(
			`- Work plan: "${facts.workPlan.title}" (${facts.workPlan.done}/${facts.workPlan.total} done${facts.workPlan.activeStep ? `, active: ${facts.workPlan.activeStep}` : ""})`,
		);
		if (facts.workPlan.doneSteps.length > 0) {
			lines.push(`- Work plan done steps: ${facts.workPlan.doneSteps.slice(-6).join(" | ")}`);
		}
	}
	if (facts.commits.length > 0) {
		lines.push(`- Git commits made: ${facts.commits.join(" | ")}`);
	}
	if (facts.touchedFiles.length > 0) {
		lines.push(`- Files modified: ${facts.touchedFiles.join(", ")}`);
	}
	if (facts.lastAssistantStopReason === "error" && facts.lastAssistantError) {
		lines.push(`- Last assistant error: ${facts.lastAssistantError}`);
	}
	if (prevBrief) {
		lines.push(`- Previous brief topic: ${prevBrief.topic}`);
		lines.push(`- Previous brief goal: ${prevBrief.goal}`);
		if (prevBrief.completed.length > 0) {
			lines.push(`- Previously completed milestones: ${prevBrief.completed.join(" | ")}`);
		}
	}

	const recentSnippets: string[] = [];
	for (const msg of recentMessages.slice(-6)) {
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		const text = truncateText(extractMessageText(msg.content), 360);
		if (!text) continue;
		recentSnippets.push(`${msg.role.toUpperCase()}: ${text}`);
	}
	if (recentSnippets.length > 0) {
		lines.push("", "Recent conversation excerpts:", ...recentSnippets);
	}

	return {
		systemPrompt: "You produce terse, accurate JSON session briefs for developers juggling multiple concurrent coding agents.",
		messages: [
			{
				role: "user",
				content: lines.join("\n"),
				timestamp: Date.now(),
			},
		],
	};
}

export interface ParsedBriefFields {
	topic: string;
	goal: string;
	completed: string[];
	now: string;
	waitingOn?: string;
}

export function parseBriefResponse(raw: string): ParsedBriefFields | undefined {
	const cleaned = stripTerminalSequences(raw).trim();
	if (!cleaned) return undefined;

	const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
	let candidate = (fenceMatch?.[1] ?? cleaned).trim();
	const firstBrace = candidate.indexOf("{");
	const lastBrace = candidate.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		candidate = candidate.slice(firstBrace, lastBrace + 1);
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const obj = parsed as Record<string, unknown>;

	const topic = typeof obj.topic === "string" ? truncateText(obj.topic, 48) : "";
	if (!topic) return undefined;

	const goal = typeof obj.goal === "string" ? truncateText(obj.goal, 220) : "";
	const now = typeof obj.now === "string" ? truncateText(obj.now, 220) : "";
	const waitingRaw = typeof obj.waitingOn === "string" ? truncateText(obj.waitingOn, 140) : "";
	const waitingOn = waitingRaw && waitingRaw.toLowerCase() !== "none" ? waitingRaw : undefined;

	const completed: string[] = [];
	const seen = new Set<string>();
	if (Array.isArray(obj.completed)) {
		for (const item of obj.completed) {
			if (typeof item !== "string") continue;
			const norm = truncateText(item, 100);
			if (!norm) continue;
			const key = norm.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			completed.push(norm);
			if (completed.length >= MAX_COMPLETED_MILESTONES) break;
		}
	}

	return {
		topic,
		goal: goal || topic,
		completed,
		now: now || (waitingOn ? `Waiting: ${waitingOn}` : "Ready for next instruction."),
		waitingOn,
	};
}

export function fallbackTopic(facts: SessionFacts, cwd: string): string {
	if (facts.workPlan?.title) return truncateText(facts.workPlan.title, 44);
	if (facts.firstUserPrompt) return truncateText(facts.firstUserPrompt, 44);
	const dirName = cwd ? basename(cwd) : "";
	return dirName ? `Session (${dirName})` : "New session";
}

export function mergeCompletedMilestones(
	brief: PersistedBrief | undefined,
	facts: SessionFacts,
): string[] {
	const merged: string[] = [];
	const seen = new Set<string>();
	const push = (item: string) => {
		const norm = truncateText(item, 100);
		if (!norm) return;
		const key = norm.toLowerCase();
		if (seen.has(key)) return;
		seen.add(key);
		merged.push(norm);
	};

	for (const item of brief?.completed ?? []) push(item);
	for (const step of facts.workPlan?.doneSteps ?? []) push(step);
	for (const subject of facts.commits) push(`commit: ${subject}`);

	return merged.slice(0, MAX_COMPLETED_MILESTONES);
}

export function formatTerminalTitle(
	topic: string,
	attention: AttentionCue,
	cwd: string,
): string {
	const project = cwd ? basename(cwd) : "";
	const shortTopic = truncateText(topic || project || "pi", 36);
	const stateTag =
		attention.kind === "working"
			? "running"
			: attention.kind === "waiting_user"
				? "waiting"
				: attention.kind === "error"
					? "error"
					: "done";
	return project && shortTopic.toLowerCase() !== project.toLowerCase()
		? `pi · ${shortTopic} [${stateTag}] (${project})`
		: `pi · ${shortTopic} [${stateTag}]`;
}

export function buildHerdrBriefPayload(input: {
	cwd: string;
	facts: SessionFacts;
	brief?: PersistedBrief;
	attention: AttentionCue;
}): HerdrBriefPayload {
	const topic = truncateText(input.brief?.topic || fallbackTopic(input.facts, input.cwd), 48);
	const goal = truncateText(input.brief?.goal || input.facts.firstUserPrompt || topic, 160);
	const merged = mergeCompletedMilestones(input.brief, input.facts);
	const completed = merged.slice(0, 5).map((item) => truncateText(item, 80));
	const waitingOn = input.brief?.waitingOn ? truncateText(input.brief.waitingOn, 100) : undefined;
	const now = truncateText(
		input.brief?.now ||
			(input.attention.kind === "working"
				? input.attention.detail || "Working"
				: input.facts.lastAssistantStopReason === "error"
					? input.facts.lastAssistantError || "Last turn failed"
					: "Ready"),
		160,
	);
	return {
		v: 1,
		topic,
		goal,
		completed,
		now,
		...(waitingOn ? { waitingOn } : {}),
		state: input.attention.kind,
		doneCount: merged.length,
		...(input.facts.workPlan
			? {
					workPlan: {
						title: truncateText(input.facts.workPlan.title, 64),
						done: input.facts.workPlan.done,
						total: input.facts.workPlan.total,
						...(input.facts.workPlan.activeStep
							? { activeStep: truncateText(input.facts.workPlan.activeStep, 64) }
							: {}),
					},
				}
			: {}),
		updatedAt: input.brief?.updatedAt ?? input.facts.lastActivityAt ?? Date.now(),
	};
}
