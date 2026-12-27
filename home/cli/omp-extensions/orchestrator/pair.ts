import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export type Role = "planner" | "executor";
export type Overrides = Partial<Record<Role, string>>;
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const PAIR_ENTRY = "orchestrator.pair.v1";
export const ENABLED_ENTRY = "orchestrator.enabled.v1";
export const DEFAULT_PLANNER = "@plan";
export const DEFAULT_EXECUTOR = "@smol";

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingLevel[];

const EXECUTOR_LEVEL: Record<ThinkingLevel, ThinkingLevel> = {
	off: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "high",
	max: "high",
};

interface ResolvedModelLike {
	provider: string;
	id: string;
	api?: string;
}

export interface TargetResolution {
	model: ResolvedModelLike;
	thinkingLevel?: ThinkingLevel;
}

export function branchData(ctx: ExtensionContext, customType: string): Record<string, unknown> {
	const branch = ctx.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry && entry.type === "custom" && entry.customType === customType) {
			const data = entry.data;
			return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
		}
	}
	return {};
}

export function isOrchestratorEnabled(
	ctx: ExtensionContext,
	env: Record<string, string | undefined> = process.env,
): boolean {
	const saved = branchData(ctx, ENABLED_ENTRY);
	if (typeof saved.enabled === "boolean") return saved.enabled;
	const raw = (env.OMP_ORCHESTRATOR_ENABLED ?? "").trim().toLowerCase();
	return raw === "1" || raw === "true" || raw === "on";
}

export function overrides(ctx: ExtensionContext): Overrides {
	const { planner, executor } = branchData(ctx, PAIR_ENTRY);
	return {
		...(typeof planner === "string" && planner.trim() ? { planner: planner.trim() } : {}),
		...(typeof executor === "string" && executor.trim() ? { executor: executor.trim() } : {}),
	};
}

export function defaults(env: Record<string, string | undefined>) {
	return {
		planner: env.OMP_ORCHESTRATOR_PLANNER?.trim() || env.PI_ORCHESTRATOR_PLANNER?.trim() || DEFAULT_PLANNER,
		executor: env.OMP_ORCHESTRATOR_EXECUTOR?.trim() || env.PI_ORCHESTRATOR_EXECUTOR?.trim() || DEFAULT_EXECUTOR,
	};
}

export function shortModelLabel(spec: string): string {
	const trimmed = spec.trim();
	if (trimmed.startsWith("@")) return trimmed;
	const slash = trimmed.indexOf("/");
	const rest = slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
	const colon = rest.lastIndexOf(":");
	const suffix = colon > 0 ? rest.slice(colon + 1) : "";
	const id = colon > 0 && (LEVELS as readonly string[]).includes(suffix) ? rest.slice(0, colon) : rest;
	const compact = id.replace(/^gemini-(?:\d+(?:\.\d+)?-)?/i, "").replace(/^webai-/i, "");
	return compact || id;
}

function splitThinkingSuffix(spec: string): { base: string; explicitLevel?: ThinkingLevel; badSuffix?: string } {
	const trimmed = spec.trim();
	const colon = trimmed.lastIndexOf(":");
	if (colon <= 0 || colon >= trimmed.length - 1) return { base: trimmed };
	const candidate = trimmed.slice(colon + 1);
	const matched = LEVELS.find((l) => l === candidate);
	if (matched) return { base: trimmed.slice(0, colon), explicitLevel: matched };
	if (candidate === "auto") return { base: trimmed.slice(0, colon) };
	return { base: trimmed, badSuffix: candidate };
}

function resolveModelCandidate(ctx: ExtensionContext, candidate: string): ResolvedModelLike | undefined {
	const modelsFacade = (ctx as unknown as { models?: { resolve?: (s: string) => ResolvedModelLike | undefined } }).models;
	if (typeof modelsFacade?.resolve === "function") {
		const resolved = modelsFacade.resolve(candidate);
		if (resolved) return resolved;
	}
	const slash = candidate.indexOf("/");
	if (slash > 0 && slash < candidate.length - 1) {
		const provider = candidate.slice(0, slash);
		const id = candidate.slice(slash + 1);
		const found = ctx.modelRegistry?.find?.(provider, id) as ResolvedModelLike | undefined;
		if (found) return found;
	}
	return undefined;
}

export function target(
	ctx: ExtensionContext,
	role: Role,
	spec: string,
	currentLevel?: ThinkingLevel,
): TargetResolution {
	const trimmed = spec.trim();
	if (!trimmed || /\s/.test(trimmed)) {
		throw new Error(`Invalid ${role} spec "${spec}". Use provider/id[:thinking] or @role[:thinking].`);
	}

	const { base, explicitLevel, badSuffix } = splitThinkingSuffix(trimmed);

	// Try exact spec first (in case a model ID legitimately contains a colon) when no valid suffix matched.
	let model = resolveModelCandidate(ctx, explicitLevel ? base : trimmed);
	if (!model && explicitLevel) {
		model = resolveModelCandidate(ctx, trimmed);
	}
	if (!model && badSuffix) {
		throw new Error(`Invalid thinking suffix "${badSuffix}" in ${spec}. Valid: ${LEVELS.join(", ")}.`);
	}

	// Graceful fallback chain for built-in role defaults (@plan -> @default -> current; @smol -> @task -> current).
	if (!model && trimmed === DEFAULT_PLANNER) {
		model =
			resolveModelCandidate(ctx, "@default") ??
			resolveModelCandidate(ctx, "litellm/gemini-4-neon") ??
			(ctx.model as ResolvedModelLike | undefined);
	} else if (!model && trimmed === DEFAULT_EXECUTOR) {
		model =
			resolveModelCandidate(ctx, "@task") ??
			resolveModelCandidate(ctx, "litellm/gemini-helium") ??
			(ctx.model as ResolvedModelLike | undefined);
	}

	if (!model) {
		throw new Error(`No ${role} model resolved for "${spec}".`);
	}

	const thinkingLevel =
		explicitLevel ?? (currentLevel ? (role === "planner" ? currentLevel : EXECUTOR_LEVEL[currentLevel]) : undefined);
	return { model, thinkingLevel };
}
