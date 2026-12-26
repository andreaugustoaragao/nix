import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Role = "planner" | "executor";
export type Overrides = Partial<Record<Role, string>>;

export const PAIR_ENTRY = "orchestrator.pair.v1";
export const DEFAULT_PLANNER = "litellm/gemini-4-neon";
export const DEFAULT_EXECUTOR = "litellm/gemini-helium";

const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const satisfies readonly ModelThinkingLevel[];

const EXECUTOR_LEVEL: Record<ModelThinkingLevel, ModelThinkingLevel> = {
	off: "off",
	minimal: "minimal",
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "high",
	max: "high",
};

export function branchData(ctx: ExtensionContext, customType: string): Record<string, unknown> {
	const entry = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === customType);
	const data = entry?.type === "custom" ? entry.data : undefined;
	return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
}

export function overrides(ctx: ExtensionContext): Overrides {
	const { planner, executor } = branchData(ctx, PAIR_ENTRY);
	return {
		...(typeof planner === "string" && planner.trim() && { planner: planner.trim() }),
		...(typeof executor === "string" && executor.trim() && { executor: executor.trim() }),
	};
}

export function defaults(env: Record<string, string | undefined>) {
	return {
		planner: env.PI_ORCHESTRATOR_PLANNER?.trim() || DEFAULT_PLANNER,
		executor: env.PI_ORCHESTRATOR_EXECUTOR?.trim() || DEFAULT_EXECUTOR,
	};
}

export function shortModelLabel(spec: string): string {
	const slash = spec.indexOf("/");
	const rest = slash >= 0 ? spec.slice(slash + 1) : spec;
	const colon = rest.lastIndexOf(":");
	const suffix = colon > 0 ? rest.slice(colon + 1) : "";
	const id = colon > 0 && (LEVELS as readonly string[]).includes(suffix) ? rest.slice(0, colon) : rest;
	const compact = id.replace(/^gemini-(?:\d+(?:\.\d+)?-)?/i, "").replace(/^webai-/i, "");
	return compact || id;
}

export function target(ctx: ExtensionContext, role: Role, spec: string, level: ModelThinkingLevel) {
	const trimmed = spec.trim();
	const slash = trimmed.indexOf("/");
	if (!trimmed || /\s/.test(trimmed) || slash <= 0 || slash >= trimmed.length - 1) {
		throw new Error(`Invalid ${role} spec "${spec}". Use provider/id[:thinking].`);
	}
	const provider = trimmed.slice(0, slash);
	const rest = trimmed.slice(slash + 1);
	const colon = rest.lastIndexOf(":");

	let modelId = rest;
	let explicitLevel: ModelThinkingLevel | undefined;
	if (colon > 0 && colon < rest.length - 1) {
		const candidateSuffix = rest.slice(colon + 1);
		const matchedLevel = LEVELS.find((l) => l === candidateSuffix);
		if (matchedLevel) {
			modelId = rest.slice(0, colon);
			explicitLevel = matchedLevel;
		} else if (!ctx.modelRegistry.find(provider, rest)) {
			throw new Error(`Invalid thinking suffix "${candidateSuffix}" in ${spec}. Valid: ${LEVELS.join(", ")}.`);
		}
	}

	const model = ctx.modelRegistry.find(provider, modelId);
	if (!model || model.api === "pi-virtual") {
		throw new Error(`No physical ${role} model named "${provider}/${modelId}".`);
	}

	const thinkingLevel = explicitLevel ?? (role === "planner" ? level : EXECUTOR_LEVEL[level]);
	return { model, thinkingLevel };
}
