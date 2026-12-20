// Lazy registry of web search providers.
//
// Each provider is loaded on first use; importing this module loads zero
// provider implementations. Provider modules are heavy (each pulls in
// fetch/parse/format helpers) and only one — at most — is needed per session,
// so eager construction was wasted work at startup.
//
// The `label`/`id` metadata is kept inline so callers needing a display name
// (error formatting, UI listings) do not force a load.

import type { SearchProvider } from "./providers/base";
import type { SearchProviderId } from "./types";

export type { SearchParams } from "./providers/base";
export { SearchProvider } from "./providers/base";

interface ProviderMeta {
	id: SearchProviderId;
	label: string;
	load: () => Promise<SearchProvider>;
}

type ProviderCtor = new () => SearchProvider;

function instantiateProvider(mod: unknown, exportName: string): SearchProvider {
	const rec = mod as Record<string, unknown> | undefined;
	const def = rec?.default as Record<string, unknown> | undefined;
	const Ctor = (rec?.[exportName] ?? def?.[exportName]) as ProviderCtor | undefined;
	if (typeof Ctor !== "function") {
		throw new Error(`Search provider export ${exportName} is not a constructor`);
	}
	return new Ctor();
}

const PROVIDER_ENV_VARS = [
	"SEARXNG_ENDPOINT",
	"BRAVE_API_KEY",
	"TAVILY_API_KEY",
	"KAGI_API_KEY",
	"EXA_API_KEY",
	"JINA_API_KEY",
	"SYNTHETIC_API_KEY",
	"SYNTHETIC_KEY",
	"PERPLEXITY_API_KEY",
	"PERPLEXITY_COOKIES",
	"ANTHROPIC_API_KEY",
	"KIMI_API_KEY",
	"MOONSHOT_API_KEY",
	"ZAI_API_KEY",
	"GLM_API_KEY",
] as const;

/** Cheap startup check: true iff at least one search provider env var is set. */
export function hasConfiguredSearchProvider(env: NodeJS.ProcessEnv = process.env): boolean {
	return PROVIDER_ENV_VARS.some((key) => {
		const value = env[key];
		return typeof value === "string" && value.trim().length > 0;
	});
}

/** Lazy factories. Each `load()` dynamic-imports its provider module on first call.
 *
 * Subset shipped in this fork: Anthropic (api-key auth, restored locally,
 * does NOT need pi-ai OAuth) plus the env-key providers. Gemini, Codex,
 * Exa-MCP, and Parallel were dropped because they pull in too much
 * pi-ai OAuth machinery to vendor cleanly. Restore those once the
 * pi-ai surface is vendored.
 */
export const PROVIDER_META: Partial<Record<SearchProviderId, ProviderMeta>> = {
	anthropic: {
		id: "anthropic",
		label: "Anthropic",
		load: async () => instantiateProvider(await import("./providers/anthropic"), "AnthropicProvider"),
	},
	brave: {
		id: "brave",
		label: "Brave",
		load: async () => instantiateProvider(await import("./providers/brave"), "BraveProvider"),
	},
	jina: {
		id: "jina",
		label: "Jina",
		load: async () => instantiateProvider(await import("./providers/jina"), "JinaProvider"),
	},
	perplexity: {
		id: "perplexity",
		label: "Perplexity",
		load: async () => instantiateProvider(await import("./providers/perplexity"), "PerplexityProvider"),
	},
	kimi: {
		id: "kimi",
		label: "Kimi",
		load: async () => instantiateProvider(await import("./providers/kimi"), "KimiProvider"),
	},
	zai: {
		id: "zai",
		label: "Z.AI",
		load: async () => instantiateProvider(await import("./providers/zai"), "ZaiProvider"),
	},
	tavily: {
		id: "tavily",
		label: "Tavily",
		load: async () => instantiateProvider(await import("./providers/tavily"), "TavilyProvider"),
	},
	kagi: {
		id: "kagi",
		label: "Kagi",
		load: async () => instantiateProvider(await import("./providers/kagi"), "KagiProvider"),
	},
	synthetic: {
		id: "synthetic",
		label: "Synthetic",
		load: async () => instantiateProvider(await import("./providers/synthetic"), "SyntheticProvider"),
	},
	searxng: {
		id: "searxng",
		label: "SearXNG",
		load: async () => instantiateProvider(await import("./providers/searxng"), "SearXNGProvider"),
	},
	exa: {
		id: "exa",
		label: "Exa",
		load: async () => instantiateProvider(await import("./providers/exa"), "ExaProvider"),
	},
	duckduckgo: {
		id: "duckduckgo",
		label: "DuckDuckGo",
		load: async () => instantiateProvider(await import("./providers/duckduckgo"), "DuckDuckGoProvider"),
	},
};

const instanceCache = new Map<SearchProviderId, SearchProvider>();
// Singleflight map so concurrent tool calls never race jiti's dynamic import()
// and observe a partially initialized module exports object.
const pendingLoads = new Map<SearchProviderId, Promise<SearchProvider>>();

/** Cheap, sync metadata accessor — never triggers a provider load. */
export function getSearchProviderLabel(id: SearchProviderId): string {
	return PROVIDER_META[id]?.label ?? id;
}

/**
 * Resolve and cache a provider instance. First call for a given id loads the
 * underlying module; subsequent or concurrent calls share the same promise/singleton.
 */
export async function getSearchProvider(id: SearchProviderId): Promise<SearchProvider> {
	const cached = instanceCache.get(id);
	if (cached) return cached;
	const pending = pendingLoads.get(id);
	if (pending) return pending;
	const meta = PROVIDER_META[id];
	if (!meta) {
		throw new Error(`Unknown search provider: ${id}`);
	}
	const loadPromise = meta
		.load()
		.then((provider) => {
			instanceCache.set(id, provider);
			return provider;
		})
		.finally(() => {
			pendingLoads.delete(id);
		});
	pendingLoads.set(id, loadPromise);
	return loadPromise;
}

export const SEARCH_PROVIDER_ORDER: SearchProviderId[] = [
	"searxng",
	"brave",
	"tavily",
	"kagi",
	"exa",
	"jina",
	"synthetic",
	"duckduckgo",
	"perplexity",
	"anthropic",
	"kimi",
	"zai",
];

/** Preferred provider set via settings (default: auto) */
let preferredProvId: SearchProviderId | "auto" = "auto";

/** Set the preferred web search provider from settings */
export function setPreferredSearchProvider(provider: SearchProviderId | "auto"): void {
	preferredProvId = provider;
}

/**
 * Determine which providers are configured and currently available.
 * Honors `PI_WEB_SEARCH_PROVIDER` when `preferredProvider` is `"auto"`.
 */
export async function resolveProviderChain(
	preferredProvider: SearchProviderId | "auto" = preferredProvId,
): Promise<SearchProvider[]> {
	const providers: SearchProvider[] = [];
	const envPreferred = (process.env.PI_WEB_SEARCH_PROVIDER ?? "").trim().toLowerCase();
	const effectivePreferred: SearchProviderId | "auto" =
		preferredProvider !== "auto"
			? preferredProvider
			: envPreferred && envPreferred in PROVIDER_META
				? (envPreferred as SearchProviderId)
				: "auto";

	if (effectivePreferred !== "auto") {
		const provider = await getSearchProvider(effectivePreferred);
		if (await provider.isAvailable()) {
			providers.push(provider);
		}
	}

	for (const id of SEARCH_PROVIDER_ORDER) {
		if (id === effectivePreferred) continue;
		const provider = await getSearchProvider(id);
		if (await provider.isAvailable()) {
			providers.push(provider);
		}
	}

	return providers;
}
