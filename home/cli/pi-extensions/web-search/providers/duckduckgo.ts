/**
 * DuckDuckGo HTML Search Provider (keyless fallback)
 *
 * Ported from oh-my-pi's `duckduckgo.ts`: POSTs to DuckDuckGo's no-JS HTML
 * frontend (`https://html.duckduckgo.com/html/`) and parses static result
 * blocks without needing an API key or browser.
 */

import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../types";
import { dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";

const DUCKDUCKGO_HTML_URL = "https://html.duckduckgo.com/html/";
const DUCKDUCKGO_LITE_URL = "https://lite.duckduckgo.com/lite/";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
const REQUEST_TIMEOUT_MS = 15_000;

const RECENCY_TO_DDG_DF: Record<NonNullable<SearchParams["recency"]>, string> = {
	day: "d",
	week: "w",
	month: "m",
	year: "y",
};

const BROWSER_HEADERS = {
	"Content-Type": "application/x-www-form-urlencoded",
	"User-Agent": "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0",
	Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
	"Accept-Language": "en-US,en;q=0.9",
	Referer: "https://html.duckduckgo.com/",
} as const;

export interface ParsedDdgResult {
	title: string;
	url: string;
	snippet?: string;
	publishedDate?: string;
}

function decodeHtmlText(value: string): string {
	return value
		.replace(/<[^>]*>/g, " ")
		.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/\s+/g, " ")
		.trim();
}

export function unwrapResultUrl(href: string): string | undefined {
	if (!href) return undefined;
	const decoded = href.replace(/&amp;/gi, "&");
	if (/^(?:https?:)?\/\/(?:www\.)?duckduckgo\.com\/y\.js(?:[?#]|$)/i.test(decoded)) return undefined;
	const wrapMatch = decoded.match(/[?&]uddg=([^&]+)/);
	if (wrapMatch) {
		try {
			return decodeURIComponent(wrapMatch[1]!);
		} catch {
			return undefined;
		}
	}
	if (decoded.startsWith("//")) return `https:${decoded}`;
	if (decoded.startsWith("http://") || decoded.startsWith("https://")) return decoded;
	return undefined;
}

function extractPublishedDate(block: string): string | undefined {
	const extrasUrl = /<div\b[^>]*\bclass="[^"]*\bresult__extras__url\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block)?.[1];
	if (!extrasUrl) return undefined;
	for (const match of extrasUrl.matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)) {
		const text = decodeHtmlText(match[1]!);
		if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}|$)/.test(text)) return text;
	}
	return undefined;
}

export function parseHtmlResults(html: string): ParsedDdgResult[] {
	const results: ParsedDdgResult[] = [];
	const blockRe =
		/<div\b[^>]*\bclass="[^"]*\bresult\b[^"]*"[^>]*>([\s\S]*?)(?=<div\b[^>]*\bclass="[^"]*\bresult\b|<div\b[^>]*\bclass="[^"]*\bnav-link\b|$)/g;
	const titleRe = /<a\b[^>]*\bclass="[^"]*\bresult__a\b[^"]*"[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/;
	const snippetRe = /<(?:a|div|span)\b[^>]*\bclass="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|span)>/;
	for (const match of html.matchAll(blockRe)) {
		const block = match[1]!;
		const title = titleRe.exec(block);
		if (!title) continue;
		const url = unwrapResultUrl(title[1]!);
		if (!url) continue;
		const titleText = decodeHtmlText(title[2]!);
		if (!titleText) continue;
		const snippet = snippetRe.exec(block);
		const snippetText = snippet ? decodeHtmlText(snippet[1]!) : undefined;
		results.push({
			title: titleText,
			url,
			snippet: snippetText || undefined,
			publishedDate: extractPublishedDate(block),
		});
	}
	return results;
}

export function parseLiteResults(html: string): ParsedDdgResult[] {
	const results: ParsedDdgResult[] = [];
	const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
	const linkMatches: Array<{ href: string; titleHtml: string; endIdx: number; startIdx: number }> = [];

	for (const m of html.matchAll(anchorRe)) {
		const attrs = m[1] ?? "";
		if (!/\bclass\s*=\s*["'][^"']*\bresult-link\b[^"']*["']/i.test(attrs)) continue;
		const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
		if (!hrefMatch) continue;
		const idx = m.index ?? 0;
		linkMatches.push({
			href: hrefMatch[1]!,
			titleHtml: m[2] ?? "",
			startIdx: idx,
			endIdx: idx + m[0].length,
		});
	}

	for (let i = 0; i < linkMatches.length; i++) {
		const item = linkMatches[i]!;
		const url = unwrapResultUrl(item.href);
		if (!url) continue;
		const titleText = decodeHtmlText(item.titleHtml);
		if (!titleText) continue;
		const end = i + 1 < linkMatches.length ? linkMatches[i + 1]!.startIdx : html.length;
		const slice = html.slice(item.endIdx, end);
		const snippetMatch = /<td\b[^>]*\bclass\s*=\s*["'][^"']*\bresult-snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(slice);
		const snippetText = snippetMatch ? decodeHtmlText(snippetMatch[1]!) : undefined;
		results.push({
			title: titleText,
			url,
			snippet: snippetText || undefined,
		});
	}
	return results;
}

function parseContinuationForm(html: string): URLSearchParams | undefined {
	for (const formMatch of html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/gi)) {
		const form = new URLSearchParams();
		for (const inputMatch of formMatch[1]!.matchAll(/<input\b[^>]*>/gi)) {
			const input = inputMatch[0]!;
			const name = /\bname\s*=\s*(["'])(.*?)\1/i.exec(input)?.[2];
			const value = /\bvalue\s*=\s*(["'])(.*?)\1/i.exec(input)?.[2];
			if (name && value !== undefined) form.append(decodeHtmlText(name), decodeHtmlText(value));
		}
		if (form.has("s") && form.has("vqd")) return form;
	}
	return undefined;
}

export function isAnomalyResponse(html: string): boolean {
	return (
		html.includes("anomaly-modal") ||
		html.includes("anomaly.js") ||
		html.includes("challenge-form") ||
		/bots use duckduckgo|please complete the following challenge/i.test(html)
	);
}

function createDuckDuckGoForm(params: SearchParams): URLSearchParams {
	const form = new URLSearchParams({
		q: params.query,
		kl: "us-en",
		b: "",
	});
	const df = params.recency ? RECENCY_TO_DDG_DF[params.recency] : undefined;
	if (df) form.set("df", df);
	return form;
}

function clampLimit(raw: number | undefined): number {
	if (!raw || !Number.isFinite(raw)) return DEFAULT_NUM_RESULTS;
	return Math.max(1, Math.min(MAX_NUM_RESULTS, Math.trunc(raw)));
}

async function callDuckDuckGoEndpoint(
	endpoint: string,
	referer: string,
	form: URLSearchParams,
	signal: AbortSignal,
): Promise<string> {
	const response = await fetch(endpoint, {
		method: "POST",
		headers: {
			...BROWSER_HEADERS,
			Referer: referer,
		},
		body: form.toString(),
		signal,
	});
	const body = await response.text();
	if (response.status === 202 || isAnomalyResponse(body)) {
		throw new SearchProviderError(
			"duckduckgo",
			"DuckDuckGo blocked the request with a bot-detection challenge.",
			429,
		);
	}
	if (!response.ok) {
		throw new SearchProviderError("duckduckgo", `DuckDuckGo error (${response.status})`, response.status);
	}
	return body;
}

async function searchDuckDuckGoHtml(
	params: SearchParams,
	numResults: number,
	signal: AbortSignal,
): Promise<SearchSource[]> {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	let form: URLSearchParams | undefined = createDuckDuckGoForm(params);

	while (form && sources.length < numResults) {
		const html = await callDuckDuckGoEndpoint(
			DUCKDUCKGO_HTML_URL,
			"https://html.duckduckgo.com/",
			form,
			signal,
		);
		const before = sources.length;
		for (const result of parseHtmlResults(html)) {
			if (seen.has(result.url)) continue;
			seen.add(result.url);
			sources.push({
				title: result.title,
				url: result.url,
				snippet: result.snippet,
				publishedDate: result.publishedDate,
				ageSeconds: dateToAgeSeconds(result.publishedDate),
			});
			if (sources.length >= numResults) break;
		}
		if (sources.length === before) break;
		form = parseContinuationForm(html);
	}

	return sources;
}

async function searchDuckDuckGoLite(
	params: SearchParams,
	numResults: number,
	signal: AbortSignal,
): Promise<SearchSource[]> {
	const form = new URLSearchParams({ q: params.query, kl: "us-en" });
	const df = params.recency ? RECENCY_TO_DDG_DF[params.recency] : undefined;
	if (df) form.set("df", df);

	const html = await callDuckDuckGoEndpoint(
		DUCKDUCKGO_LITE_URL,
		"https://lite.duckduckgo.com/",
		form,
		signal,
	);
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const result of parseLiteResults(html)) {
		if (seen.has(result.url)) continue;
		seen.add(result.url);
		sources.push({
			title: result.title,
			url: result.url,
			snippet: result.snippet,
			publishedDate: result.publishedDate,
			ageSeconds: dateToAgeSeconds(result.publishedDate),
		});
		if (sources.length >= numResults) break;
	}
	return sources;
}

export async function searchDuckDuckGo(params: SearchParams): Promise<SearchResponse> {
	const numResults = clampLimit(params.limit ?? params.numSearchResults);
	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;

	try {
		const htmlSources = await searchDuckDuckGoHtml(params, numResults, signal);
		if (htmlSources.length > 0) {
			return { provider: "duckduckgo", sources: htmlSources };
		}
	} catch (err) {
		if (params.signal?.aborted) throw err;
		// Fall through to DuckDuckGo Lite on challenge/HTTP/parse failure.
	}

	const liteSources = await searchDuckDuckGoLite(params, numResults, signal);
	return { provider: "duckduckgo", sources: liteSources };
}

/** Keyless fallback provider using DuckDuckGo's static HTML frontend. */
export class DuckDuckGoProvider extends SearchProvider {
	readonly id = "duckduckgo";
	readonly label = "DuckDuckGo";

	isAvailable(): boolean {
		return true;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchDuckDuckGo(params);
	}
}
