/**
 * pi extension: `web_search` tool — multi-provider web search with
 * structured-first fallback chain, disk TTL cache, singleflight
 * deduplication, per-provider pacing, and circuit breaking.
 *
 * Active providers (structured/fast first, keyless fallbacks next,
 * LLM-backed search last):
 *
 *   SearXNG      SEARXNG_ENDPOINT (+ optional SEARXNG_TOKEN / basic auth)
 *   Brave        BRAVE_API_KEY
 *   Tavily       TAVILY_API_KEY
 *   Kagi         KAGI_API_KEY
 *   Exa          keyless Exa MCP (optional EXA_API_KEY)
 *   Jina         JINA_API_KEY
 *   Synthetic    SYNTHETIC_API_KEY
 *   DuckDuckGo   keyless HTML + Lite fallback
 *   Perplexity   PERPLEXITY_API_KEY (or PERPLEXITY_COOKIES)
 *   Anthropic    ANTHROPIC_API_KEY (web_search_20250305 server tool)
 *   Kimi         KIMI_API_KEY
 *   Z.AI / GLM   ZAI_API_KEY
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  computeSearchCacheKey,
  getCacheTtlMs,
  ProviderLimiter,
  SearchCache,
  SingleflightGroup,
} from "./cache";
import {
  getSearchProvider,
  getSearchProviderLabel,
  resolveProviderChain,
  type SearchParams,
  type SearchProvider,
} from "./provider";
import {
  isSearchProviderId,
  SearchProviderError,
  type SearchProviderId,
  type SearchResponse,
} from "./types";

const SYSTEM_PROMPT =
  "You are a web search engine. Return concise, factual answers grounded in " +
  "the cited sources. Include direct quotes when they sharpen the response.";

interface SearchExecutionOutcome {
  response: SearchResponse;
  providerLabel: string;
  tried: string[];
  cached: boolean;
}

function formatResponse(response: SearchResponse): string {
  const parts: string[] = [];

  if (response.answer) {
    parts.push(response.answer);
  }

  if (response.sources.length > 0) {
    parts.push("");
    parts.push("## Sources");
    response.sources.forEach((src, i) => {
      const title = src.title || src.url;
      let line = `[${i + 1}] ${title}`;
      if (src.publishedDate) line += ` (${src.publishedDate})`;
      parts.push(line);
      parts.push(`    ${src.url}`);
      if (src.snippet) {
        const snippet =
          src.snippet.length > 200
            ? src.snippet.slice(0, 200) + "..."
            : src.snippet;
        parts.push(`    ${snippet.replace(/\n/g, " ")}`);
      }
    });
  }

  if (response.citations && response.citations.length > 0) {
    parts.push("");
    parts.push("## Citations");
    response.citations.forEach((c, i) => {
      const title = c.title || c.url;
      parts.push(`[${i + 1}] ${title}— ${c.url}`);
      if (c.citedText) parts.push(`    “${c.citedText.slice(0, 200)}”`);
    });
  }

  if (response.relatedQuestions && response.relatedQuestions.length > 0) {
    parts.push("");
    parts.push("## Related");
    for (const r of response.relatedQuestions) parts.push(`- ${r}`);
  }

  return parts.join("\n").trim() || "No search results found.";
}

async function pickProviders(
  pinned: string | undefined,
): Promise<SearchProvider[]> {
  if (pinned && pinned !== "auto") {
    if (!isSearchProviderId(pinned)) {
      throw new Error(`Unknown provider: ${pinned}`);
    }
    const provider = await getSearchProvider(pinned);
    if (await provider.isAvailable()) return [provider];
    // Pinned provider not available — fall back to auto chain.
    return resolveProviderChain();
  }
  return resolveProviderChain();
}

const AUTH_TRIP_TTL_MS = 10 * 60_000;
const MIN_RATE_LIMIT_TRIP_TTL_MS = 60_000;
const RATE_LIMIT_TRIP_TTL_MS = 15 * 60_000;
const NETWORK_TRIP_TTL_MS = 5 * 60_000;
const MAX_TRIP_TTL_MS = 15 * 60_000;

const NETWORK_TRIP_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function parseRetryAfterMs(message: string): number | null {
  const m = /retry-after:\s*(\d+)/i.exec(message);
  if (!m) return null;
  const secs = Number(m[1]);
  if (!Number.isFinite(secs) || secs <= 0) return null;
  return Math.max(MIN_RATE_LIMIT_TRIP_TTL_MS, Math.min(MAX_TRIP_TTL_MS, secs * 1000));
}

function isRateLimitErrorMessage(message: string): boolean {
  return /\b429\b|rate\s*limit|too many requests|quota/i.test(message);
}

function getCircuitBreakerCooldownMs(err: unknown): number | null {
  if (err instanceof SearchProviderError) {
    if (err.status === 401 || err.status === 403) return AUTH_TRIP_TTL_MS;
    if (err.status === 429 || (err.status === undefined && isRateLimitErrorMessage(err.message))) {
      return parseRetryAfterMs(err.message) ?? RATE_LIMIT_TRIP_TTL_MS;
    }
    if (err.status !== undefined && err.status >= 500) return NETWORK_TRIP_TTL_MS;
  }
  if (err instanceof Error) {
    if (err.name === "TimeoutError") return NETWORK_TRIP_TTL_MS;
    if (isRateLimitErrorMessage(err.message)) {
      return parseRetryAfterMs(err.message) ?? RATE_LIMIT_TRIP_TTL_MS;
    }
    const cause = err.cause as { code?: unknown } | undefined;
    if (typeof cause?.code === "string" && NETWORK_TRIP_CODES.has(cause.code)) {
      return NETWORK_TRIP_TTL_MS;
    }
    if (/ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|TLS|certificate/i.test(err.message)) {
      return NETWORK_TRIP_TTL_MS;
    }
  }
  return null;
}

function hasUsableResults(response: SearchResponse): boolean {
  return response.sources.length > 0 || Boolean(response.answer?.trim());
}

export default function (pi: ExtensionAPI) {
  const trippedUntil = new Map<SearchProviderId, number>();
  const cache = new SearchCache();
  const singleflight = new SingleflightGroup<SearchExecutionOutcome>();
  const limiter = new ProviderLimiter();

  pi.on("session_start", () => {
    trippedUntil.clear();
    cache.clearMemory();
  });

  pi.on("session_shutdown", () => {
    limiter.clear();
  });

  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    promptSnippet:
      "Search the web via structured providers (SearXNG, Exa MCP, DuckDuckGo, configured APIs)",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    description:
      "Search the web via a structured-first multi-provider fallback chain " +
      "(SearXNG, Brave, Tavily, Kagi, Exa MCP, Jina, Synthetic, DuckDuckGo " +
      "HTML+Lite, Perplexity, Anthropic, Kimi, Z.AI). Includes disk TTL caching, " +
      "concurrent query deduplication, and per-provider pacing.",
    parameters: Type.Object({
      query: Type.String({ description: "Search query." }),
      provider: Type.Optional(
        Type.String({
          description:
            "Pin a specific provider (searxng, brave, tavily, kagi, exa, jina, " +
            "synthetic, duckduckgo, perplexity, anthropic, kimi, zai). Falls back " +
            "to the auto chain when the pinned provider is not configured. " +
            "Omit or pass 'auto' to use the full chain.",
        }),
      ),
      recency: Type.Optional(
        Type.Union(
          ["day", "week", "month", "year"].map((s) => Type.Literal(s)),
          {
            description: "Temporal filter applied by providers that support it.",
          },
        ),
      ),
      limit: Type.Optional(
        Type.Integer({
          description: "Max sources to return.",
          minimum: 1,
          maximum: 50,
        }),
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
      let providers: SearchProvider[];
      try {
        providers = await pickProviders(params.provider);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `web_search: ${msg}` }],
          details: { error: msg },
          isError: true,
        };
      }

      if (providers.length === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                "web_search: no providers configured. Set one of " +
                "SEARXNG_ENDPOINT / BRAVE_API_KEY / TAVILY_API_KEY / " +
                "KAGI_API_KEY / EXA_API_KEY / JINA_API_KEY / " +
                "PERPLEXITY_API_KEY / ANTHROPIC_API_KEY / KIMI_API_KEY / " +
                "ZAI_API_KEY / SYNTHETIC_API_KEY.",
            },
          ],
          details: { error: "no_providers" },
          isError: true,
        };
      }

      const isPinned = Boolean(params.provider && params.provider !== "auto");
      const cacheKey = computeSearchCacheKey({
        query: params.query,
        recency: params.recency,
        limit: params.limit,
        provider: isPinned ? params.provider : "auto",
      });
      const ttlMs = getCacheTtlMs(params.recency);

      const cached = await cache.get(cacheKey, ttlMs);
      if (cached) {
        return {
          content: [{ type: "text", text: formatResponse(cached) }],
          details: {
            provider: cached.provider,
            providerLabel:
              cached.provider === "none"
                ? "Cache"
                : getSearchProviderLabel(cached.provider),
            sources: cached.sources.length,
            tried: [],
            cached: true,
          },
        };
      }

      try {
        const outcome = await singleflight.run(cacheKey, signal, async (flightSignal) => {
          // Re-check cache inside singleflight in case an earlier flight just populated it.
          const hot = await cache.get(cacheKey, ttlMs);
          if (hot) {
            return {
              response: hot,
              providerLabel:
                hot.provider === "none"
                  ? "Cache"
                  : getSearchProviderLabel(hot.provider),
              tried: [],
              cached: true,
            };
          }

          const searchParams: SearchParams = {
            query: params.query,
            limit: params.limit,
            recency: params.recency,
            systemPrompt: SYSTEM_PROMPT,
          };

          const now = Date.now();
          const activeProviders = isPinned
            ? providers
            : providers.filter((p) => (trippedUntil.get(p.id) ?? 0) <= now);
          // If every provider tripped, re-probe the full chain rather than returning empty.
          const candidates = activeProviders.length > 0 ? activeProviders : providers;

          const failures: Array<{ provider: SearchProvider; reason: string }> = [];
          const tried: string[] = [];

          for (let i = 0; i < candidates.length; i++) {
            const provider = candidates[i]!;
            const hasMore = i < candidates.length - 1;
            tried.push(provider.label);
            try {
              const response = await limiter.run(provider.id, flightSignal, () =>
                provider.search({ ...searchParams, signal: flightSignal }),
              );
              trippedUntil.delete(provider.id);

              if (!hasUsableResults(response) && hasMore) {
                failures.push({ provider, reason: "returned 0 results" });
                continue;
              }

              if (hasUsableResults(response)) {
                await cache.set(cacheKey, response);
              }
              return {
                response,
                providerLabel: provider.label,
                tried,
                cached: false,
              };
            } catch (err) {
              const reason = formatProviderError(err, provider);
              failures.push({ provider, reason });
              if (!isPinned && candidates.length > 1) {
                const cooldownMs = getCircuitBreakerCooldownMs(err);
                if (cooldownMs !== null) {
                  trippedUntil.set(provider.id, Date.now() + cooldownMs);
                }
              }
            }
          }

          const last = failures[failures.length - 1];
          const err = new AllProvidersFailedError(
            failures.map((f) => `${f.provider.label}: ${f.reason}`),
            last?.provider ?? candidates[0]!,
            tried,
          );
          throw err;
        });

        return {
          content: [{ type: "text", text: formatResponse(outcome.response) }],
          details: {
            provider: outcome.response.provider,
            providerLabel: outcome.providerLabel,
            sources: outcome.response.sources.length,
            tried: outcome.tried,
            ...(outcome.cached ? { cached: true } : {}),
          },
        };
      } catch (err) {
        if (err instanceof AllProvidersFailedError) {
          const summary =
            err.summaries.length > 1
              ? `All providers failed (${err.summaries.join("; ")})`
              : err.summaries[0] ?? `Unknown error from ${err.lastProvider.label}`;
          return {
            content: [{ type: "text", text: summary }],
            details: {
              provider: err.lastProvider.id,
              providerLabel: err.lastProvider.label,
              tried: err.tried,
              error: summary,
            },
            isError: true,
          };
        }

        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: "text", text: `web_search: ${msg}` }],
          details: { error: msg },
          isError: true,
        };
      }
    },
  });
}

class AllProvidersFailedError extends Error {
  constructor(
    readonly summaries: string[],
    readonly lastProvider: SearchProvider,
    readonly tried: string[],
  ) {
    super(summaries.join("; "));
    this.name = "AllProvidersFailedError";
  }
}

function formatProviderError(err: unknown, provider: SearchProvider): string {
  if (err instanceof SearchProviderError) {
    if (err.status === 401 || err.status === 403) {
      return `${getSearchProviderLabel(err.provider)} authorization failed (${err.status}). Check API key.`;
    }
    return err.message;
  }
  if (err instanceof Error) {
    const cause = err.cause as { code?: unknown; message?: unknown } | undefined;
    const detail =
      typeof cause?.code === "string"
        ? cause.code
        : typeof cause?.message === "string"
          ? cause.message
          : "";
    return detail ? `${err.message} (${detail})` : err.message;
  }
  return `Unknown error from ${provider.label}`;
}
