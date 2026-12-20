/**
 * Pi extension: inline & multi-skill invocation anywhere in the prompt.
 *
 * Solves two limits of Pi's built-in `/skill:<name>` expansion (which only
 * triggers for a single skill at column 0):
 * 1. Autocomplete skills anywhere in the prompt via `$name` or mid-line `/skill:name`
 *    (stacked onto Pi's built-in autocomplete via `ctx.ui.addAutocompleteProvider`).
 * 2. Expand multiple skills in one prompt (start, mid-sentence, or multi-line)
 *    while skipping code fences/inline code and ignoring unknown `$VAR` shell vars.
 * 3. `/skills` interactive multi-select fuzzy picker that inserts selected `$skill`
 *    tokens into the editor buffer.
 */

import type { ExtensionAPI, ExtensionContext, SlashCommandInfo, Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	decodePrintableKey,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	type AutocompleteItem,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface SkillEntry {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
}

const SKILL_PREFIX = "skill:";

export function extractSkillEntries(commands: readonly SlashCommandInfo[]): SkillEntry[] {
	const out: SkillEntry[] = [];
	for (const cmd of commands) {
		if (cmd.source !== "skill" || !cmd.name.startsWith(SKILL_PREFIX)) continue;
		const name = cmd.name.slice(SKILL_PREFIX.length);
		const filePath = cmd.sourceInfo?.path;
		if (!name || !filePath) continue;
		out.push({
			name,
			description: cmd.description ?? "",
			filePath,
			baseDir: cmd.sourceInfo.baseDir ?? dirname(filePath),
		});
	}
	return out;
}

export function stripFrontmatter(content: string): string {
	const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content);
	return match ? content.slice(match[0].length) : content;
}

export function formatSkillBlock(skill: SkillEntry, rawContent: string): string {
	const body = stripFrontmatter(rawContent).trim();
	return `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
}

interface MaskedSpan {
	start: number;
	end: number;
}

function findCodeSpans(text: string): MaskedSpan[] {
	const spans: MaskedSpan[] = [];
	// Fenced code blocks first, then inline backtick spans.
	const re = /```[\s\S]*?```|`[^`\n]+`/g;
	for (const m of text.matchAll(re)) {
		spans.push({ start: m.index!, end: m.index! + m[0].length });
	}
	return spans;
}

function insideSpans(pos: number, spans: readonly MaskedSpan[]): boolean {
	for (const s of spans) {
		if (pos >= s.start && pos < s.end) return true;
	}
	return false;
}

export interface ParsedSkillMentions {
	/** Distinct matched skills in order of first appearance. */
	skills: SkillEntry[];
	/** Prompt text with leading standalone skill tokens removed and inline mentions humanized. */
	cleanedPrompt: string;
	/** True when this is just a single `/skill:name` at column 0 (let Pi expand natively). */
	isSingleLeadingNative: boolean;
}

/**
 * Scan a user prompt for all `/skill:<name>` and `$<name>` mentions that match
 * known skills, ignoring fenced/inline code spans and unknown `$VAR` tokens.
 */
export function parseSkillMentions(
	text: string,
	skills: readonly SkillEntry[],
): ParsedSkillMentions {
	const byName = new Map<string, SkillEntry>();
	for (const s of skills) byName.set(s.name, s);

	const codeSpans = findCodeSpans(text);
	const tokenRe =
		/(^|[\s([{"'.,;:])(\/skill:([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*)|\$([a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*))(?=$|[\s)\]}"'.,;:!?])/g;

	const hits: Array<{ start: number; end: number; skill: SkillEntry; isNativeSlash: boolean }> = [];
	for (const m of text.matchAll(tokenRe)) {
		const prefixLen = m[1]!.length;
		const start = m.index! + prefixLen;
		const fullToken = m[2]!;
		const end = start + fullToken.length;
		if (insideSpans(start, codeSpans)) continue;
		const skillName = m[3] ?? m[4]!;
		const skill = byName.get(skillName);
		if (!skill) continue;
		hits.push({ start, end, skill, isNativeSlash: Boolean(m[3]) });
	}

	if (hits.length === 0) {
		return { skills: [], cleanedPrompt: text, isSingleLeadingNative: false };
	}

	// Single `/skill:name` at column 0: defer to Pi's native expander so behavior is identical.
	if (hits.length === 1 && hits[0]!.isNativeSlash && hits[0]!.start === 0) {
		return { skills: [hits[0]!.skill], cleanedPrompt: text, isSingleLeadingNative: true };
	}

	const unique: SkillEntry[] = [];
	const seen = new Set<string>();
	for (const h of hits) {
		if (!seen.has(h.skill.name)) {
			seen.add(h.skill.name);
			unique.push(h.skill);
		}
	}

	// Strip leading chain of standalone skill tokens (e.g. `/skill:a $b do X` -> `do X`),
	// and replace mid-sentence tokens with their bare skill name so prose stays grammatical.
	let leadingEnd = 0;
	let cursor = 0;
	const leadingHitIndices = new Set<number>();
	for (let i = 0; i < hits.length; i++) {
		const h = hits[i]!;
		if (text.slice(cursor, h.start).trim().length === 0) {
			leadingHitIndices.add(i);
			cursor = h.end;
			leadingEnd = h.end;
		} else {
			break;
		}
	}

	let rebuilt = "";
	let pos = leadingEnd;
	for (let i = 0; i < hits.length; i++) {
		if (leadingHitIndices.has(i)) continue;
		const h = hits[i]!;
		rebuilt += text.slice(pos, h.start) + h.skill.name;
		pos = h.end;
	}
	rebuilt += text.slice(pos);

	return {
		skills: unique,
		cleanedPrompt: rebuilt.trim(),
		isSingleLeadingNative: false,
	};
}

/**
 * Match a partial skill autocomplete trigger before the cursor:
 * - `$prefix` anywhere (start of line or after whitespace)
 * - `/skill:prefix` mid-line (after whitespace; column 0 stays on Pi's built-in menu)
 */
export function matchSkillTrigger(beforeCursor: string): { prefix: string; query: string; trigger: "$" | "/skill:" } | undefined {
	const dollar = /(?:^|[\s([{"'])\$([a-zA-Z0-9._-]*)$/.exec(beforeCursor);
	if (dollar) {
		const query = dollar[1] ?? "";
		return { prefix: `$${query}`, query, trigger: "$" };
	}
	const midSlash = /[\s([{"']\/skill:([a-zA-Z0-9._-]*)$/.exec(beforeCursor);
	if (midSlash) {
		const query = midSlash[1] ?? "";
		return { prefix: `/skill:${query}`, query, trigger: "/skill:" };
	}
	return undefined;
}

export function filterSkillItems(
	skills: readonly SkillEntry[],
	query: string,
	trigger: "$" | "/skill:",
): AutocompleteItem[] {
	const q = query.trim().toLowerCase();
	const ranked = skills
		.map((s) => {
			const nameLower = s.name.toLowerCase();
			const descLower = s.description.toLowerCase();
			let rank = 99;
			if (!q) rank = 1;
			else if (nameLower.startsWith(q)) rank = 0;
			else if (nameLower.includes(q)) rank = 1;
			else if (descLower.includes(q)) rank = 2;
			else return null;
			return { skill: s, rank };
		})
		.filter((x): x is { skill: SkillEntry; rank: number } => x !== null)
		.sort((a, b) => a.rank - b.rank || a.skill.name.localeCompare(b.skill.name));

	return ranked.map(({ skill }) => ({
		value: `${trigger}${skill.name} `,
		label: `${trigger}${skill.name}`,
		description: skill.description.replace(/\s+/g, " ").trim().slice(0, 80),
	}));
}

export class SkillPickerOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly allSkills: readonly SkillEntry[];
	private readonly done: (selected: string[] | null) => void;
	private filter = "";
	private cursor = 0;
	private readonly picked = new Set<string>();
	private settled = false;

	constructor(
		tui: TUI,
		theme: Theme,
		skills: readonly SkillEntry[],
		done: (selected: string[] | null) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.allSkills = [...skills].sort((a, b) => a.name.localeCompare(b.name));
		this.done = done;
	}

	private filtered(): SkillEntry[] {
		const q = this.filter.trim().toLowerCase();
		if (!q) return [...this.allSkills];
		return this.allSkills.filter(
			(s) => s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q),
		);
	}

	private finish(selected: string[] | null): void {
		if (this.settled) return;
		this.settled = true;
		this.done(selected);
	}

	handleInput(data: string): void {
		if (this.settled || isKeyRelease(data)) return;

		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.finish(null);
			return;
		}
		const items = this.filtered();
		if (matchesKey(data, "down")) {
			if (items.length > 0) this.cursor = (this.cursor + 1) % items.length;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "up")) {
			if (items.length > 0) this.cursor = (this.cursor - 1 + items.length) % items.length;
			this.tui.requestRender();
			return;
		}
		if (data === " " || matchesKey(data, "tab")) {
			const current = items[this.cursor];
			if (current) {
				if (this.picked.has(current.name)) this.picked.delete(current.name);
				else this.picked.add(current.name);
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			if (this.picked.size === 0 && items[this.cursor]) {
				this.picked.add(items[this.cursor]!.name);
			}
			this.finish([...this.picked]);
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\b") {
			if (this.filter.length > 0) {
				this.filter = this.filter.slice(0, -1);
				this.cursor = 0;
				this.tui.requestRender();
			}
			return;
		}
		const printable = decodePrintableKey(data);
		if (printable && this.filter.length < 64) {
			this.filter += printable;
			this.cursor = 0;
			this.tui.requestRender();
		}
	}

	invalidate(): void {}

	render(width: number): string[] {
		const theme = this.theme;
		const panelW = Math.max(48, width);
		const innerW = panelW - 4;
		const items = this.filtered();
		if (this.cursor >= items.length) this.cursor = Math.max(0, items.length - 1);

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
		const title = `${theme.bold(theme.fg("toolTitle", "Select Skills"))} ${theme.fg("muted", `· ${this.picked.size} selected`)}`;
		const lines = [
			rule("╭", "╮", title),
			padRow(`${theme.fg("accent", "Filter:")} ${this.filter}${cursorMark}\x1b[7m \x1b[0m`),
			padRow(theme.fg("borderMuted", "─".repeat(innerW))),
		];

		if (items.length === 0) {
			lines.push(padRow(theme.fg("muted", "No matching skills.")));
		} else {
			const maxRows = 12;
			const start = Math.max(0, Math.min(this.cursor - Math.floor(maxRows / 2), items.length - maxRows));
			const windowItems = items.slice(start, start + maxRows);
			windowItems.forEach((skill, offset) => {
				const idx = start + offset;
				const focused = idx === this.cursor;
				const selected = this.picked.has(skill.name);
				const pointer = focused ? theme.fg("accent", "❯") : " ";
				const box = selected ? theme.fg("accent", "[x]") : theme.fg("muted", "[ ]");
				const name = focused ? theme.bold(`$${skill.name}`) : `$${skill.name}`;
				const desc = skill.description ? theme.fg("muted", ` — ${skill.description.replace(/\s+/g, " ").trim()}`) : "";
				lines.push(padRow(`${pointer} ${box} ${name}${desc}`));
			});
		}

		lines.push(rule("╰", "╯", theme.fg("muted", "Type to filter · Space/Tab toggle · Enter insert · Esc cancel")));
		return lines;
	}
}

export default function (pi: ExtensionAPI) {
	const getSkills = () => extractSkillEntries(pi.getCommands());

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: ["$", "/"],
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const line = lines[cursorLine] ?? "";
				const beforeCursor = line.slice(0, cursorCol);
				const trigger = matchSkillTrigger(beforeCursor);
				if (!trigger) {
					return current.getSuggestions(lines, cursorLine, cursorCol, options);
				}
				const items = filterSkillItems(getSkills(), trigger.query, trigger.trigger);
				if (items.length === 0) {
					return current.getSuggestions(lines, cursorLine, cursorCol, options);
				}
				return { prefix: trigger.prefix, items };
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				if (prefix.startsWith("$") || prefix.startsWith("/skill:")) {
					const currentLine = lines[cursorLine] ?? "";
					const beforePrefix = currentLine.slice(0, Math.max(0, cursorCol - prefix.length));
					const afterCursor = currentLine.slice(cursorCol);
					const inserted = afterCursor.startsWith(" ") ? item.value.trimEnd() : item.value;
					const nextLines = lines.slice();
					nextLines[cursorLine] = `${beforePrefix}${inserted}${afterCursor}`;
					return {
						lines: nextLines,
						cursorLine,
						cursorCol: beforePrefix.length + inserted.length,
					};
				}
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
			shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
				return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
			},
		}));
	});

	pi.on("input", async (event) => {
		const parsed = parseSkillMentions(event.text, getSkills());
		if (parsed.skills.length === 0 || parsed.isSingleLeadingNative) {
			return { action: "continue" as const };
		}

		const blocks: string[] = [];
		for (const skill of parsed.skills) {
			try {
				const raw = await readFile(skill.filePath, "utf8");
				blocks.push(formatSkillBlock(skill, raw));
			} catch {
				// Skip unreadable skill files gracefully rather than failing submission.
			}
		}
		if (blocks.length === 0) return { action: "continue" as const };

		const transformed = parsed.cleanedPrompt
			? `${blocks.join("\n\n")}\n\n${parsed.cleanedPrompt}`
			: blocks.join("\n\n");
		return { action: "transform" as const, text: transformed };
	});

	pi.registerCommand("skills", {
		description: "Multi-select skills to insert anywhere into the prompt ($skill-name)",
		handler: async (_args: string, ctx: ExtensionContext) => {
			const skills = getSkills();
			if (skills.length === 0) {
				ctx.ui.notify("No skills discovered in this session.", "info");
				return;
			}
			if (!ctx.hasUI || ctx.mode !== "tui") {
				ctx.ui.notify(skills.map((s) => `$${s.name}`).join(" "), "info");
				return;
			}

			const selected = await ctx.ui.custom<string[] | null>(
				(tui, theme, _kb, done) => new SkillPickerOverlay(tui, theme, skills, done),
				{
					overlay: true,
					overlayOptions: {
						width: "80%",
						maxHeight: "80%",
						anchor: "center",
					},
				},
			);
			if (!selected || selected.length === 0) return;

			const tokens = selected.map((name) => `$${name}`).join(" ");
			const existing = ctx.ui.getEditorText();
			const sep = existing && !/\s$/.test(existing) ? " " : "";
			ctx.ui.setEditorText(`${existing}${sep}${tokens} `);
		},
	});
}
