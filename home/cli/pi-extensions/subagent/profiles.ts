/**
 * Agent Profile discovery and YAML frontmatter parsing.
 *
 * Profiles live in `~/.pi/agent/agents/*.md` (user/Nix-managed) and optionally
 * in `<project>/.pi/agents/*.md` (project-local overrides).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	MAX_TIMEOUT_SEC,
	MIN_TIMEOUT_SEC,
	type AgentProfile,
	type AgentScope,
	isValidThinkingLevel,
} from "./types.ts";

export interface ProfileDiscoveryResult {
	profiles: AgentProfile[];
	userDir: string;
	projectDir: string | null;
}

function unquote(raw: string): string {
	const trimmed = raw.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function parseListValue(raw: string): string[] {
	const trimmed = raw.trim();
	const inner = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
	return inner
		.split(",")
		.map((part) => unquote(part).trim())
		.filter((part) => part.length > 0);
}

/**
 * Parse a markdown Agent Profile with simple YAML frontmatter.
 * Supports string scalars, booleans, inline comma/bracket lists, and YAML `- item` lists.
 */
export function parseAgentProfile(
	content: string,
	filePath: string,
	source: "user" | "project",
): AgentProfile | null {
	const normalized = content.replace(/\r\n/g, "\n");
	const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
	if (!match) return null;

	const frontmatterBlock = match[1]!;
	const body = match[2]!.trim();

	const scalars: Record<string, string> = {};
	const lists: Record<string, string[]> = {};
	let activeListKey: string | null = null;

	for (const rawLine of frontmatterBlock.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;

		if (activeListKey && /^\s*-\s+/.test(rawLine)) {
			const item = unquote(rawLine.replace(/^\s*-\s+/, ""));
			if (item) lists[activeListKey]!.push(item);
			continue;
		}
		activeListKey = null;

		const sepIdx = rawLine.indexOf(":");
		if (sepIdx <= 0) continue;
		const key = rawLine.slice(0, sepIdx).trim().toLowerCase();
		const rest = rawLine.slice(sepIdx + 1).trim();
		if (rest === "") {
			lists[key] = [];
			activeListKey = key;
		} else {
			scalars[key] = unquote(rest);
		}
	}

	const name = scalars.name?.trim();
	const description = scalars.description?.trim();
	if (!name || !description) return null;

	let tools: string[] | undefined;
	if (lists.tools && lists.tools.length > 0) {
		tools = lists.tools;
	} else if (scalars.tools !== undefined) {
		const parsed = parseListValue(scalars.tools);
		if (parsed.length > 0) tools = parsed;
	}

	let thinking: ThinkingLevel | undefined;
	if (scalars.thinking) {
		const candidate = scalars.thinking.trim().toLowerCase();
		if (isValidThinkingLevel(candidate)) {
			thinking = candidate;
		}
	}

	let mcp: boolean | undefined;
	if (scalars.mcp !== undefined) {
		const lower = scalars.mcp.trim().toLowerCase();
		if (lower === "true" || lower === "yes") mcp = true;
		else if (lower === "false" || lower === "no") mcp = false;
	}

	let timeoutSec: number | undefined;
	if (scalars.timeoutsec !== undefined) {
		const raw = scalars.timeoutsec.trim();
		if (/^\d+$/.test(raw)) {
			const parsed = Number.parseInt(raw, 10);
			if (Number.isInteger(parsed) && parsed >= MIN_TIMEOUT_SEC && parsed <= MAX_TIMEOUT_SEC) {
				timeoutSec = parsed;
			}
		}
	}

	const model = scalars.model?.trim() || undefined;

	return {
		name,
		description,
		tools,
		model,
		thinking,
		mcp,
		timeoutSec,
		systemPrompt: body,
		source,
		filePath,
	};
}

function isDirectory(dirPath: string): boolean {
	try {
		return fs.statSync(dirPath).isDirectory();
	} catch {
		return false;
	}
}

function loadProfilesFromDir(dir: string, source: "user" | "project"): AgentProfile[] {
	if (!isDirectory(dir)) return [];

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const profiles: AgentProfile[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const fullPath = path.join(dir, entry.name);
		let raw: string;
		try {
			raw = fs.readFileSync(fullPath, "utf8");
		} catch {
			continue;
		}
		const profile = parseAgentProfile(raw, fullPath, source);
		if (profile) profiles.push(profile);
	}
	profiles.sort((a, b) => a.name.localeCompare(b.name));
	return profiles;
}

export function findNearestProjectAgentsDir(cwd: string): string | null {
	let current = path.resolve(cwd);
	while (true) {
		const candidate = path.join(current, ".pi", "agents");
		if (isDirectory(candidate)) return candidate;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function discoverAgentProfiles(
	cwd: string,
	scope: AgentScope = "both",
	userAgentsDirOverride?: string,
): ProfileDiscoveryResult {
	const userDir = userAgentsDirOverride ?? path.join(getAgentDir(), "agents");
	const projectDir = scope === "user" ? null : findNearestProjectAgentsDir(cwd);

	const userProfiles = scope === "project" ? [] : loadProfilesFromDir(userDir, "user");
	const projectProfiles = scope === "user" || !projectDir ? [] : loadProfilesFromDir(projectDir, "project");

	const byName = new Map<string, AgentProfile>();
	for (const p of userProfiles) {
		byName.set(p.name, p);
	}
	for (const p of projectProfiles) {
		const shadowsUser = byName.has(p.name);
		byName.set(p.name, shadowsUser ? { ...p, shadowsUser: true } : p);
	}

	const profiles = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
	return { profiles, userDir, projectDir };
}

function safeRealpath(target: string): string {
	const resolved = path.resolve(target);
	try {
		return fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}

export function isPathInside(targetPath: string, rootDir: string): boolean {
	const target = safeRealpath(targetPath);
	const root = safeRealpath(rootDir);
	const rel = path.relative(root, target);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function formatProfileList(profiles: readonly AgentProfile[]): string {
	if (profiles.length === 0) return "No Agent Profiles found.";
	return profiles
		.map((p) => {
			const meta: string[] = [p.source];
			if (p.shadowsUser) meta.push("overrides user");
			if (p.model) meta.push(`model=${p.model}`);
			if (p.thinking) meta.push(`thinking=${p.thinking}`);
			if (p.mcp) meta.push("mcp");
			if (p.timeoutSec) meta.push(`timeout=${p.timeoutSec}s`);
			if (p.tools?.length) meta.push(`tools=${p.tools.join(",")}`);
			return `- ${p.name} (${meta.join(", ")}): ${p.description}`;
		})
		.join("\n");
}
