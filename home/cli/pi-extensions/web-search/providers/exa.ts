/**
 * Exa MCP Web Search Provider (keyless with optional EXA_API_KEY)
 *
 * Calls Exa's Streamable HTTP MCP endpoint (`https://mcp.exa.ai/mcp`) using
 * the `web_search_exa` tool. Works without an API key (rate-limited free tier)
 * and accepts an optional `EXA_API_KEY` header when configured.
 */

import { getEnvApiKey } from "../compat";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";

const DEFAULT_EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
const REQUEST_TIMEOUT_MS = 12_000;

interface JsonRpcError {
	code?: number;
	message?: string;
}

interface McpContentBlock {
	type?: string;
	text?: string;
}

interface McpToolResult {
	isError?: boolean;
	content?: McpContentBlock[];
}

interface JsonRpcResponse {
	result?: McpToolResult;
	error?: JsonRpcError;
}

/** Parse Exa MCP plain-text `Title: ... / URL: ... / Highlights:` output into SearchSource[]. */
export function parseExaMcpText(text: string): SearchSource[] {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	const chunks = text.split(/\n{2,}---\n{2,}|(?=^Title:\s)/m);

	for (const rawChunk of chunks) {
		const chunk = rawChunk.trim();
		if (!chunk) continue;

		const lines = chunk.split(/\r?\n/);
		let title: string | undefined;
		let url: string | undefined;
		let publishedDate: string | undefined;
		let author: string | undefined;
		const snippetLines: string[] = [];
		let inBody = false;

		for (const line of lines) {
			if (!inBody) {
				if (line.startsWith("Title:")) {
					title = line.slice(6).trim() || undefined;
					continue;
				}
				if (line.startsWith("URL:")) {
					url = line.slice(4).trim() || undefined;
					continue;
				}
				if (line.startsWith("Published:")) {
					const val = line.slice(10).trim();
					if (val && val !== "N/A") publishedDate = val;
					continue;
				}
				if (line.startsWith("Author:")) {
					const val = line.slice(7).trim();
					if (val && val !== "N/A") author = val;
					continue;
				}
				if (/^(Highlights|Text|Summary):/i.test(line)) {
					inBody = true;
					const rest = line.replace(/^(Highlights|Text|Summary):\s*/i, "").trim();
					if (rest) snippetLines.push(rest);
					continue;
				}
			} else {
				snippetLines.push(line);
			}
		}

		if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
		seen.add(url);

		const rawSnippet = snippetLines.join(" ").replace(/\s+/g, " ").trim();
		const snippet = rawSnippet
			? rawSnippet.length > 400
				? `${rawSnippet.slice(0, 397)}...`
				: rawSnippet
			: undefined;

		sources.push({
			title: title || url,
			url,
			snippet,
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
			author,
		});
	}

	return sources;
}

/** Extract JSON-RPC payload from either application/json or text/event-stream response body. */
export function parseExaMcpPayload(rawBody: string, contentType: string | null): JsonRpcResponse {
	const trimmed = rawBody.trim();
	if (!trimmed) {
		throw new SearchProviderError("exa", "Exa MCP returned an empty response");
	}

	const looksLikeSse =
		(contentType && contentType.toLowerCase().includes("text/event-stream")) ||
		trimmed.startsWith("event:") ||
		trimmed.startsWith("data:");

	if (!looksLikeSse) {
		return JSON.parse(trimmed) as JsonRpcResponse;
	}

	let lastData: string | undefined;
	for (const line of trimmed.split(/\r?\n/)) {
		if (line.startsWith("data:")) {
			const payload = line.slice(5).trim();
			if (payload && payload !== "[DONE]") {
				lastData = payload;
			}
		}
	}

	if (!lastData) {
		throw new SearchProviderError("exa", "Exa MCP SSE response contained no data payload");
	}
	return JSON.parse(lastData) as JsonRpcResponse;
}

function isRateLimitMessage(msg: string): boolean {
	return /rate\s*limit|too many requests|quota|429/i.test(msg);
}

export async function searchExaMcp(params: SearchParams): Promise<SearchResponse> {
	const numResults = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const endpoint = (process.env.EXA_MCP_ENDPOINT ?? DEFAULT_EXA_MCP_URL).trim() || DEFAULT_EXA_MCP_URL;
	const apiKey = getEnvApiKey("exa");

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	if (apiKey) {
		headers["x-api-key"] = apiKey;
	}

	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;

	const response = await fetch(endpoint, {
		method: "POST",
		headers,
		signal,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "web_search_exa",
				arguments: {
					query: params.query,
					numResults,
				},
			},
		}),
	});

	const rawBody = await response.text();
	if (!response.ok) {
		const retryAfter = response.headers.get("retry-after");
		const suffix = retryAfter ? ` (retry-after: ${retryAfter})` : "";
		throw new SearchProviderError(
			"exa",
			`Exa MCP error (${response.status})${suffix}: ${rawBody.slice(0, 300)}`,
			response.status,
		);
	}

	let rpc: JsonRpcResponse;
	try {
		rpc = parseExaMcpPayload(rawBody, response.headers.get("content-type"));
	} catch (err) {
		if (err instanceof SearchProviderError) throw err;
		throw new SearchProviderError(
			"exa",
			`Exa MCP invalid response: ${err instanceof Error ? err.message : String(err)}`,
		);
	}

	if (rpc.error) {
		const msg = rpc.error.message || `JSON-RPC error ${rpc.error.code ?? "unknown"}`;
		const status = isRateLimitMessage(msg) ? 429 : undefined;
		throw new SearchProviderError("exa", `Exa MCP error: ${msg}`, status);
	}

	const textParts = (rpc.result?.content ?? [])
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text as string);
	const combinedText = textParts.join("\n\n").trim();

	if (rpc.result?.isError) {
		const status = isRateLimitMessage(combinedText) ? 429 : undefined;
		throw new SearchProviderError("exa", `Exa MCP tool error: ${combinedText.slice(0, 300)}`, status);
	}

	const sources = parseExaMcpText(combinedText).slice(0, numResults);
	return {
		provider: "exa",
		sources,
		authMode: apiKey ? "api-key" : "none",
	};
}

/** Keyless Exa MCP search provider (optional EXA_API_KEY for higher quota). */
export class ExaProvider extends SearchProvider {
	readonly id = "exa";
	readonly label = "Exa";

	isAvailable(): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchExaMcp(params);
	}
}
