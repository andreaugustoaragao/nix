/**
 * Pi extension: `session_search` tool & `/history` interactive overlay.
 *
 * Searches past Pi session transcripts (`~/.pi/agent/sessions/**\/*.jsonl`)
 * using a fast zero-dependency raw-text prefilter + JSONL message extractor,
 * ranked by token coverage and recency.
 */

import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	decodePrintableKey,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { detectWorktreeTopologySync, isPathWithin, resolveRealishPath } from "./lib/worktree.ts";

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;
const MAX_SESSIONS_SCANNED = 160;
const MAX_FILE_BYTES = 12 * 1024 * 1024;
const SNIPPET_RADIUS = 110;

export interface SessionMatch {
	sessionId: string;
	sessionName?: string;
	cwd: string;
	timestamp: string;
	mtimeMs: number;
	role: "user" | "assistant";
	snippet: string;
	score: number;
	filePath: string;
}

export interface SearchSessionsOptions {
	sessionsDir: string;
	query: string;
	limit?: number;
	cwdFilter?: string;
	/** Filter to the same git repository (main checkout + live/deleted linked worktrees). */
	repoFilter?: string;
	excludeSessionId?: string;
}

function getDefaultSessionsDir(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "sessions");
}

export function tokenizeQuery(query: string): string[] {
	const tokens: string[] = [];
	const re = /"([^"]+)"|(\S+)/g;
	for (const match of query.matchAll(re)) {
		const raw = (match[1] ?? match[2] ?? "").trim().toLowerCase();
		if (raw.length >= 2) tokens.push(raw);
	}
	return [...new Set(tokens)];
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(b): b is { type: string; text?: string } =>
				Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"),
		)
		.map((b) => b.text ?? "")
		.join("\n");
}

function buildSnippet(text: string, tokens: readonly string[]): string {
	const flat = text.replace(/\s+/g, " ").trim();
	const lower = flat.toLowerCase();
	let hitIdx = -1;
	for (const tok of tokens) {
		const idx = lower.indexOf(tok);
		if (idx >= 0 && (hitIdx < 0 || idx < hitIdx)) hitIdx = idx;
	}
	if (hitIdx < 0) return flat.slice(0, SNIPPET_RADIUS * 2);
	const start = Math.max(0, hitIdx - SNIPPET_RADIUS);
	const end = Math.min(flat.length, hitIdx + SNIPPET_RADIUS + 40);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < flat.length ? "…" : "";
	return `${prefix}${flat.slice(start, end).trim()}${suffix}`;
}

async function collectSessionFiles(dir: string, out: Array<{ path: string; mtimeMs: number; size: number }>): Promise<void> {
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			await collectSessionFiles(full, out);
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			try {
				const st = await stat(full);
				if (st.size > 0 && st.size <= MAX_FILE_BYTES) {
					out.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
				}
			} catch {
				// Skip unreadable files.
			}
		}
	}
}

export async function searchSessions(options: SearchSessionsOptions): Promise<SessionMatch[]> {
	const tokens = tokenizeQuery(options.query);
	if (tokens.length === 0) return [];
	const limit = Math.max(1, Math.min(MAX_LIMIT, options.limit ?? DEFAULT_LIMIT));
	const phrase = options.query.trim().toLowerCase();

	const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
	await collectSessionFiles(options.sessionsDir, files);
	files.sort((a, b) => b.mtimeMs - a.mtimeMs);

	const targetRepoTopo = options.repoFilter ? detectWorktreeTopologySync(options.repoFilter) : null;
	const repoMatchCache = new Map<string, boolean>();
	const matchesRepoFilter = (sessionCwd: string): boolean => {
		if (!options.repoFilter) return true;
		if (!sessionCwd) return false;
		const cached = repoMatchCache.get(sessionCwd);
		if (cached !== undefined) return cached;

		let ok = false;
		if (targetRepoTopo) {
			const sessionTopo = detectWorktreeTopologySync(sessionCwd);
			if (sessionTopo && sessionTopo.gitCommonDir === targetRepoTopo.gitCommonDir) {
				ok = true;
			} else if (targetRepoTopo.mainRepoRoot) {
				// Keep deleted worktrees under `<mainRepoRoot>/.worktrees/*` searchable.
				const normalized = resolveRealishPath(sessionCwd, "/");
				ok = isPathWithin(normalized, targetRepoTopo.mainRepoRoot);
			}
		} else {
			ok = isPathWithin(resolveRealishPath(sessionCwd, "/"), resolveRealishPath(options.repoFilter, "/"));
		}
		repoMatchCache.set(sessionCwd, ok);
		return ok;
	};

	const matches: SessionMatch[] = [];
	const toScan = files.slice(0, MAX_SESSIONS_SCANNED);

	for (const file of toScan) {
		let raw: string;
		try {
			raw = await readFile(file.path, "utf8");
		} catch {
			continue;
		}

		// Fast raw prefilter: every token must appear somewhere in the session file.
		const rawLower = raw.toLowerCase();
		if (!tokens.every((t) => rawLower.includes(t))) continue;

		const lines = raw.split("\n");
		let sessionId = basename(file.path, ".jsonl");
		let sessionName: string | undefined;
		let cwd = "";
		let sessionTimestamp = new Date(file.mtimeMs).toISOString();

		let bestForSession: SessionMatch | undefined;

		for (const line of lines) {
			if (!line.trim()) continue;
			let entry: Record<string, unknown>;
			try {
				entry = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (entry.type === "session") {
				if (typeof entry.id === "string") sessionId = entry.id;
				if (typeof entry.cwd === "string") cwd = entry.cwd;
				if (typeof entry.timestamp === "string") sessionTimestamp = entry.timestamp;
				if (options.excludeSessionId && sessionId === options.excludeSessionId) {
					bestForSession = undefined;
					break;
				}
				if (options.cwdFilter && (!cwd || !isPathWithin(resolveRealishPath(cwd, "/"), resolveRealishPath(options.cwdFilter, "/")))) {
					bestForSession = undefined;
					break;
				}
				if (options.repoFilter && !matchesRepoFilter(cwd)) {
					bestForSession = undefined;
					break;
				}
				continue;
			}
			if (entry.type === "session_info" && typeof entry.name === "string" && entry.name.trim()) {
				sessionName = entry.name.trim();
				continue;
			}
			if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
			const msg = entry.message as { role?: unknown; content?: unknown };
			if (msg.role !== "user" && msg.role !== "assistant") continue;

			const text = extractMessageText(msg.content);
			if (!text) continue;
			const lower = text.toLowerCase();

			let hits = 0;
			for (const tok of tokens) {
				if (lower.includes(tok)) hits++;
			}
			if (hits === 0) continue;

			let score = hits * 10;
			if (hits === tokens.length) score += 20;
			if (phrase.length >= 4 && lower.includes(phrase)) score += 15;
			if (msg.role === "user") score += 4;

			const ts = typeof entry.timestamp === "string" ? entry.timestamp : sessionTimestamp;
			if (!bestForSession || score > bestForSession.score) {
				bestForSession = {
					sessionId,
					sessionName,
					cwd,
					timestamp: ts,
					mtimeMs: file.mtimeMs,
					role: msg.role,
					snippet: buildSnippet(text, tokens),
					score,
					filePath: file.path,
				};
			}
		}

		if (bestForSession) {
			if (sessionName) bestForSession.sessionName = sessionName;
			matches.push(bestForSession);
		}
	}

	matches.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
	return matches.slice(0, limit);
}

export function formatSessionMatches(matches: readonly SessionMatch[], query: string): string {
	if (matches.length === 0) return `No past sessions matched "${query}".`;
	return matches
		.map((m, i) => {
			const date = m.timestamp.slice(0, 16).replace("T", " ");
			const dir = m.cwd ? basename(m.cwd) : "unknown";
			const name = m.sessionName ? ` "${m.sessionName}"` : "";
			return `[${i + 1}] ${date} · ${dir}${name} (${m.role}, id:${m.sessionId.slice(0, 8)})\n    ${m.snippet}`;
		})
		.join("\n\n");
}

class HistoryOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly sessionsDir: string;
	private readonly excludeSessionId?: string;
	private readonly done: (selected: SessionMatch | null) => void;
	private query: string;
	private results: SessionMatch[] = [];
	private cursor = 0;
	private searching = false;
	private searchGen = 0;
	private debounceTimer: ReturnType<typeof setTimeout> | undefined;
	private settled = false;

	constructor(
		tui: TUI,
		theme: Theme,
		sessionsDir: string,
		initialQuery: string,
		excludeSessionId: string | undefined,
		done: (selected: SessionMatch | null) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.sessionsDir = sessionsDir;
		this.query = initialQuery;
		this.excludeSessionId = excludeSessionId;
		this.done = done;
		if (initialQuery.trim()) this.triggerSearch();
	}

	private close(selected: SessionMatch | null): void {
		if (this.settled) return;
		this.settled = true;
		if (this.debounceTimer) clearTimeout(this.debounceTimer);
		this.done(selected);
	}

	private triggerSearch(): void {
		if (this.debounceTimer) clearTimeout(this.debounceTimer);
		const q = this.query.trim();
		if (q.length < 2) {
			this.results = [];
			this.cursor = 0;
			this.searching = false;
			this.tui.requestRender();
			return;
		}
		this.searching = true;
		this.tui.requestRender();
		const gen = ++this.searchGen;
		this.debounceTimer = setTimeout(() => {
			void searchSessions({
				sessionsDir: this.sessionsDir,
				query: q,
				limit: 12,
				excludeSessionId: this.excludeSessionId,
			})
				.then((found) => {
					if (this.settled || gen !== this.searchGen) return;
					this.results = found;
					this.cursor = Math.min(this.cursor, Math.max(0, found.length - 1));
					this.searching = false;
					this.tui.requestRender();
				})
				.catch(() => {
					if (this.settled || gen !== this.searchGen) return;
					this.searching = false;
					this.tui.requestRender();
				});
		}, 120);
	}

	handleInput(data: string): void {
		if (this.settled || isKeyRelease(data)) return;

		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.close(null);
			return;
		}
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			this.close(this.results[this.cursor] ?? null);
			return;
		}
		if (matchesKey(data, "down")) {
			if (this.results.length > 0) {
				this.cursor = (this.cursor + 1) % this.results.length;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "up")) {
			if (this.results.length > 0) {
				this.cursor = (this.cursor - 1 + this.results.length) % this.results.length;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
			if (this.query.length > 0) {
				this.query = this.query.slice(0, -1);
				this.triggerSearch();
			}
			return;
		}
		const printable = decodePrintableKey(data);
		if (printable && this.query.length < 120) {
			this.query += printable;
			this.triggerSearch();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.theme;
		const panelW = Math.max(48, width);
		const innerW = panelW - 4;

		const border = (s: string) => theme.fg("accent", s);
		const padRow = (content: string) => {
			const trimmed = truncateToWidth(content, innerW, "…");
			const pad = Math.max(0, innerW - visibleWidth(trimmed));
			return `${border("│")} ${trimmed}${" ".repeat(pad)} ${border("│")}`;
		};
		const rule = (left: string, right: string, title?: string) => {
			const span = innerW + 2;
			if (!title) return border(`${left}${"─".repeat(span)}${right}`);
			const clean = truncateToWidth(title, Math.max(1, span - 4), "…");
			const tail = Math.max(0, span - visibleWidth(clean) - 3);
			return `${border(`${left}─ `)}${clean}${border(` ${"─".repeat(tail)}${right}`)}`;
		};

		const cursorMark = this.focused ? CURSOR_MARKER : "";
		const status = this.searching
			? theme.fg("warning", "searching…")
			: theme.fg("muted", `${this.results.length} matches`);
		const lines = [
			rule("╭", "╮", `${theme.bold(theme.fg("toolTitle", "Session History"))} ${theme.fg("muted", "· ")}${status}`),
			padRow(`${theme.fg("accent", "Search:")} ${this.query}${cursorMark}\x1b[7m \x1b[0m`),
			padRow(theme.fg("borderMuted", "─".repeat(innerW))),
		];

		if (this.query.trim().length < 2) {
			lines.push(padRow(theme.fg("muted", "Type at least 2 characters to search past Pi sessions…")));
		} else if (!this.searching && this.results.length === 0) {
			lines.push(padRow(theme.fg("muted", `No past sessions matched "${this.query.trim()}".`)));
		} else {
			const visible = this.results.slice(0, 8);
			visible.forEach((m, idx) => {
				const selected = idx === this.cursor;
				const pointer = selected ? theme.fg("accent", "❯") : " ";
				const date = m.timestamp.slice(0, 16).replace("T", " ");
				const dir = m.cwd ? basename(m.cwd) : "?";
				const title = `${date} · ${dir}${m.sessionName ? ` · ${m.sessionName}` : ""} (${m.role})`;
				lines.push(padRow(`${pointer} ${selected ? theme.bold(title) : theme.fg("toolOutput", title)}`));
				for (const snipLine of wrapTextWithAnsi(theme.fg("muted", `  ${m.snippet}`), innerW).slice(0, 2)) {
					lines.push(padRow(snipLine));
				}
			});
		}

		lines.push(rule("╰", "╯", theme.fg("muted", "Type to search · ↑↓ select · Enter insert reference · Esc close")));
		return lines;
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "session_search",
		label: "Session Search",
		exposure: "deferred",
		promptSnippet: "Search past Pi session transcripts for prior fixes, decisions, or commands",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		description:
			"Search past Pi session JSONL transcripts under ~/.pi/agent/sessions for prior decisions, bug fixes, or commands.",
		parameters: Type.Object({
			query: Type.String({ minLength: 2, description: "Search keywords or quoted phrase." }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, description: "Max sessions to return (default 10)." })),
			cwdOnly: Type.Optional(Type.Boolean({ description: "Restrict results to the current working directory (default false)." })),
			repoOnly: Type.Optional(
				Type.Boolean({
					description: "Restrict results to the current git repository, including main checkout and all linked worktrees (default false).",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const matches = await searchSessions({
				sessionsDir: getDefaultSessionsDir(),
				query: params.query,
				limit: params.limit,
				cwdFilter: params.cwdOnly ? ctx.cwd : undefined,
				repoFilter: params.repoOnly ? ctx.cwd : undefined,
				excludeSessionId: ctx.sessionManager.getSessionId(),
			});
			return {
				content: [{ type: "text", text: formatSessionMatches(matches, params.query) }],
				details: { count: matches.length, sessions: matches.map((m) => m.sessionId) },
			};
		},
	});

	pi.registerCommand("history", {
		description: "Search past Pi sessions interactively (/history [query])",
		handler: async (args: string, ctx: ExtensionContext) => {
			const sessionsDir = getDefaultSessionsDir();
			if (!ctx.hasUI || ctx.mode !== "tui") {
				const matches = await searchSessions({
					sessionsDir,
					query: args.trim(),
					excludeSessionId: ctx.sessionManager.getSessionId(),
				});
				ctx.ui.notify(formatSessionMatches(matches, args.trim()), "info");
				return;
			}

			const selected = await ctx.ui.custom<SessionMatch | null>(
				(tui, theme, _kb, done) =>
					new HistoryOverlay(
						tui,
						theme,
						sessionsDir,
						args.trim(),
						ctx.sessionManager.getSessionId(),
						done,
					),
				{
					overlay: true,
					overlayOptions: {
						width: "84%",
						maxHeight: "86%",
						anchor: "center",
					},
				},
			);

			if (selected) {
				const ref = `Referencing past session ${selected.sessionId.slice(0, 8)} (${selected.timestamp.slice(0, 10)}, ${basename(selected.cwd || ".")}): "${selected.snippet}"\n`;
				const existing = ctx.ui.getEditorText();
				ctx.ui.setEditorText(existing ? `${existing}\n${ref}` : ref);
			}
		},
	});
}
