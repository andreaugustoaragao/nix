import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ProviderLimiter, SearchCache, SingleflightGroup, computeSearchCacheKey } from "./web-search/cache.ts";

const modules = process.env.PI_EXTENSION_NODE_MODULES;
const managed = process.env.PI_MANAGED_EXTENSIONS;
if (!modules) throw new Error("PI_EXTENSION_NODE_MODULES must point to the pinned Pi node_modules");
if (!managed) throw new Error("PI_MANAGED_EXTENSIONS must point to pi-managed-extensions");

const here = dirname(fileURLToPath(import.meta.url));
const loaderUrl = pathToFileURL(
	join(modules, "@earendil-works/pi-coding-agent/dist/core/extensions/loader.js"),
).href;
const { loadExtensions } = await import(loaderUrl);

const SEARCH_ENV_KEYS = [
	"ANTHROPIC_API_KEY",
	"TAVILY_API_KEY",
	"PERPLEXITY_API_KEY",
	"PERPLEXITY_COOKIES",
	"BRAVE_API_KEY",
	"JINA_API_KEY",
	"KIMI_API_KEY",
	"MOONSHOT_API_KEY",
	"ZAI_API_KEY",
	"GLM_API_KEY",
	"KAGI_API_KEY",
	"SYNTHETIC_API_KEY",
	"SYNTHETIC_KEY",
	"SEARXNG_ENDPOINT",
	"EXA_API_KEY",
	"EXA_MCP_ENDPOINT",
	"PI_WEB_SEARCH_PROVIDER",
	"PI_WEB_SEARCH_CACHE",
	"PI_WEB_SEARCH_CACHE_DIR",
	"PI_WEB_SEARCH_DDG_MIN_SPACING_MS",
] as const;

function withCleanSearchEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
	const saved = new Map<string, string | undefined>();
	for (const k of SEARCH_ENV_KEYS) {
		saved.set(k, process.env[k]);
		delete process.env[k];
	}
	for (const [k, v] of Object.entries(overrides)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	return fn().finally(() => {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

test("web_search registers with keyless DuckDuckGo fallback, deduplicates concurrent provider loads, and enforces isError", async () => {
	const wsPath = join(here, "web-search/index.ts");

	// 1. Even with no provider env vars, web_search registers (keyless DuckDuckGo fallback)
	// with Pi 1.10 metadata and enforces isError: true on invalid pinned providers.
	await withCleanSearchEnv({}, async () => {
		const loaded = await loadExtensions([wsPath], process.cwd());
		assert.deepEqual(loaded.errors, []);
		assert.equal(loaded.extensions.length, 1);
		const entry = loaded.extensions[0]!.tools.get("web_search");
		assert.ok(entry, "web_search should register with keyless DuckDuckGo fallback");
		assert.ok(entry.definition.promptSnippet, "web_search missing promptSnippet");
		assert.equal(entry.definition.annotations?.readOnlyHint, true);
		assert.equal(entry.definition.annotations?.openWorldHint, true);

		const badProv = await entry.definition.execute(
			"ws-bad",
			{ query: "test", provider: "nonexistent-provider" },
			undefined,
			undefined,
			{} as any,
		);
		assert.equal((badProv as any).isError, true);
	});

	// 2. Concurrent web_search calls through jiti must not race on provider loading,
	// must follow structured-first order (Exa -> DuckDuckGo -> Anthropic),
	// fall back from failing Exa MCP (429) to DDG HTML -> Lite, and trip 429 circuit breaker.
	const sampleDdgHtml = `
		<div class="result results_links">
			<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fpi.dev%2Fpackages&amp;rut=abc">Pi <b>Packages</b></a>
			<a class="result__snippet">Browse community extensions &amp; themes.</a>
			<div class="result__extras__url"><span>2026-11-15T12:00:00</span></div>
		</div>
		<div class="result result--ad">
			<a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Sponsored</a>
		</div>
	`;
	const sampleDdgLite = `
		<table>
			<tr><td>1. <a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fpi.dev%2Flite" class='result-link'>Pi Lite Result</a></td></tr>
			<tr><td class='result-snippet'>Lite fallback snippet.</td></tr>
		</table>
	`;
	const origFetch = globalThis.fetch;
	let exaAttempts = 0;
	let ddgHtmlAttempts = 0;
	let ddgLiteAttempts = 0;
	let ddgActive = 0;
	let ddgMaxConcurrent = 0;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.includes("mcp.exa.ai")) {
			exaAttempts++;
			return new Response("rate limit exceeded", { status: 429, headers: { "retry-after": "180" } });
		}
		if (url.includes("html.duckduckgo.com")) {
			ddgActive++;
			ddgMaxConcurrent = Math.max(ddgMaxConcurrent, ddgActive);
			try {
				ddgHtmlAttempts++;
				if (ddgHtmlAttempts === 2) {
					// Simulate HTTP 202 bot challenge triggering Lite fallback
					return new Response("anomaly-modal", { status: 202, headers: { "Content-Type": "text/html" } });
				}
				return new Response(sampleDdgHtml, { status: 200, headers: { "Content-Type": "text/html" } });
			} finally {
				ddgActive--;
			}
		}
		if (url.includes("lite.duckduckgo.com")) {
			ddgLiteAttempts++;
			return new Response(sampleDdgLite, { status: 200, headers: { "Content-Type": "text/html" } });
		}
		throw new Error(`Unexpected fetch URL in test: ${url}`);
	}) as typeof fetch;

	try {
		await withCleanSearchEnv(
			{
				ANTHROPIC_API_KEY: "sk-test-fixture",
				PI_WEB_SEARCH_CACHE: "0",
				PI_WEB_SEARCH_DDG_MIN_SPACING_MS: "0",
			},
			async () => {
				const loaded = await loadExtensions([wsPath], process.cwd());
				assert.deepEqual(loaded.errors, []);
				const entry = loaded.extensions[0]!.tools.get("web_search")!;
				const results = await Promise.all([
					entry.definition.execute("ws-c1", { query: "pi packages" }, undefined, undefined, {} as any),
					entry.definition.execute("ws-c2", { query: "pi themes" }, undefined, undefined, {} as any),
					entry.definition.execute("ws-c3", { query: "pi extensions" }, undefined, undefined, {} as any),
				]);
				for (const res of results) {
					assert.notEqual((res as any).isError, true, `Expected fallback success, got: ${JSON.stringify(res)}`);
					assert.equal((res.details as any)?.provider, "duckduckgo");
					const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
					assert.ok(text.includes("Pi Packages") || text.includes("Pi Lite Result"));
					assert.ok(!text.includes("Sponsored"));
				}
				// DDG concurrency is capped at 1, so sequential calls trip Exa on the first call and skip it thereafter.
				assert.ok(exaAttempts >= 1 && exaAttempts <= 3);
				assert.equal(ddgHtmlAttempts, 3);
				assert.equal(ddgLiteAttempts, 1);
				assert.equal(ddgMaxConcurrent, 1);

				// Subsequent call after Exa tripped on 429 skips Exa immediately.
				const exaBefore = exaAttempts;
				const afterTrip = await entry.definition.execute(
					"ws-c4",
					{ query: "pi circuit breaker" },
					undefined,
					undefined,
					{} as any,
				);
				assert.notEqual((afterTrip as any).isError, true);
				assert.deepEqual((afterTrip.details as any)?.tried, ["DuckDuckGo"]);
				assert.equal(exaAttempts, exaBefore);
				assert.equal(ddgHtmlAttempts, 4);
			},
		);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("web_search supports Exa MCP SSE/JSON, empty-result failover, disk TTL cache, and singleflight dedupe", async () => {
	const wsPath = join(here, "web-search/index.ts");
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const cacheDir = await mkdtemp(join(tmpdir(), "pi-ws-cache-"));

	const ssePayload = [
		"event: message",
		`data: ${JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			result: {
				content: [
					{
						type: "text",
						text: [
							"Title: SearXNG Search API",
							"URL: https://docs.searxng.org/dev/search_api",
							"Published: 2026-11-01T00:00:00.000Z",
							"Author: N/A",
							"Highlights:",
							"SearXNG supports JSON format via format=json.",
						].join("\n"),
					},
				],
			},
		})}`,
	].join("\n");

	const origFetch = globalThis.fetch;
	let searxCalls = 0;
	let exaCalls = 0;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.startsWith("http://127.0.0.1:18888")) {
			searxCalls++;
			// Return empty results so chain fails over to Exa MCP
			return new Response(JSON.stringify({ results: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		if (url.includes("mcp.exa.ai")) {
			exaCalls++;
			await new Promise((r) => setTimeout(r, 25));
			return new Response(ssePayload, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});
		}
		throw new Error(`Unexpected fetch URL in cache/dedupe test: ${url}`);
	}) as typeof fetch;

	try {
		await withCleanSearchEnv(
			{
				SEARXNG_ENDPOINT: "http://127.0.0.1:18888",
				PI_WEB_SEARCH_CACHE: "1",
				PI_WEB_SEARCH_CACHE_DIR: cacheDir,
			},
			async () => {
				const loaded = await loadExtensions([wsPath], process.cwd());
				assert.deepEqual(loaded.errors, []);
				const entry = loaded.extensions[0]!.tools.get("web_search")!;

				// Concurrent identical queries share one singleflight execution and populate disk cache.
				const [r1, r2] = await Promise.all([
					entry.definition.execute("ws-sf1", { query: "  SearXNG JSON   API " }, undefined, undefined, {} as any),
					entry.definition.execute("ws-sf2", { query: "searxng json api" }, undefined, undefined, {} as any),
				]);
				assert.notEqual((r1 as any).isError, true);
				assert.notEqual((r2 as any).isError, true);
				assert.equal(searxCalls, 1, "SearXNG empty-result failover should run once via singleflight");
				assert.equal(exaCalls, 1, "Exa MCP should run once via singleflight");
				assert.equal((r1.details as any)?.provider, "exa");
				assert.deepEqual((r1.details as any)?.tried, ["SearXNG", "Exa"]);
				assert.ok(((r1.content as Array<{ text?: string }>)[0]?.text ?? "").includes("https://docs.searxng.org/dev/search_api"));

				// Second invocation (and fresh extension reload) hits disk TTL cache with zero network calls.
				const r3 = await entry.definition.execute("ws-c-hit", { query: "searxng json api" }, undefined, undefined, {} as any);
				assert.equal((r3.details as any)?.cached, true);
				assert.equal(searxCalls, 1);
				assert.equal(exaCalls, 1);

				const reloaded = await loadExtensions([wsPath], process.cwd());
				const entry2 = reloaded.extensions[0]!.tools.get("web_search")!;
				const r4 = await entry2.definition.execute("ws-disk-hit", { query: "SEARXNG JSON API" }, undefined, undefined, {} as any);
				assert.equal((r4.details as any)?.cached, true);
				assert.equal((r4.details as any)?.provider, "exa");
				assert.equal(searxCalls, 1);
				assert.equal(exaCalls, 1);
			},
		);

		// SearXNG filters malformed hostless URLs (e.g. http:///go/v1/...) while keeping valid HTTP(S) URLs.
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.startsWith("http://127.0.0.1:18888")) {
				return new Response(
					JSON.stringify({
						results: [
							{ title: "Bad Redirect", url: "http:///go/v1/broken", content: "bad" },
							{ title: "Valid Page", url: "https://wiki.nixos.org/wiki/SearXNG", content: "good" },
						],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`Unexpected fetch URL in SearXNG URL filter test: ${url}`);
		}) as typeof fetch;

		await withCleanSearchEnv(
			{
				SEARXNG_ENDPOINT: "http://127.0.0.1:18888",
				PI_WEB_SEARCH_CACHE: "0",
			},
			async () => {
				const loaded = await loadExtensions([wsPath], process.cwd());
				const entry = loaded.extensions[0]!.tools.get("web_search")!;
				const res = await entry.definition.execute(
					"ws-searx-url-filter",
					{ query: "nixos searxng", provider: "searxng" },
					undefined,
					undefined,
					{} as any,
				);
				assert.notEqual((res as any).isError, true);
				assert.equal((res.details as any)?.sources, 1);
				const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
				assert.ok(text.includes("https://wiki.nixos.org/wiki/SearXNG"));
				assert.ok(!text.includes("http:///go/v1/broken"));
			},
		);
	} finally {
		globalThis.fetch = origFetch;
		await rm(cacheDir, { recursive: true, force: true });
	}
});

test("context7 registers deferred with Pi 1.10 metadata and returns isError: true on validation errors", async () => {
	const c7Path = join(managed, "context7.ts");
	const loaded = await loadExtensions([c7Path], process.cwd());
	assert.deepEqual(loaded.errors, []);
	const entry = loaded.extensions[0]!.tools.get("context7");
	assert.ok(entry, "context7 should be registered");
	assert.equal(entry.definition.exposure, "deferred");
	assert.ok(entry.definition.promptSnippet);
	assert.equal(entry.definition.annotations?.readOnlyHint, true);
	assert.equal(entry.definition.annotations?.openWorldHint, true);

	const missingLibId = await entry.definition.execute(
		"c7-1",
		{ tool: "query-docs", query: "hooks" },
		undefined,
		undefined,
		{} as any,
	);
	assert.equal((missingLibId as any).isError, true);
	assert.equal((missingLibId.details as any)?.error, "missing_library_id");

	const missingName = await entry.definition.execute(
		"c7-2",
		{ tool: "resolve-library-id", query: "" },
		undefined,
		undefined,
		{} as any,
	);
	assert.equal((missingName as any).isError, true);
	assert.equal((missingName.details as any)?.error, "missing_library_name");

	const unknownTool = await entry.definition.execute(
		"c7-3",
		{ tool: "bogus" as any, query: "x" },
		undefined,
		undefined,
		{} as any,
	);
	assert.equal((unknownTool as any).isError, true);
	assert.equal((unknownTool.details as any)?.error, "unknown_tool");
});

test("web_fetch declares Pi 1.10 metadata and returns isError: true on invalid URLs/protocols", async () => {
	const wfPath = join(process.env.PI_WEB_FETCH_EXTENSION ?? join(here, "web-fetch"), "index.ts");
	const loaded = await loadExtensions([wfPath], process.cwd());
	assert.deepEqual(loaded.errors, []);
	const entry = loaded.extensions[0]!.tools.get("web_fetch");
	assert.ok(entry, "web_fetch should be registered");
	assert.ok(entry.definition.promptSnippet);
	assert.equal(entry.definition.annotations?.readOnlyHint, true);
	assert.equal(entry.definition.annotations?.openWorldHint, true);

	const badUrl = await entry.definition.execute(
		"wf-1",
		{ url: "http://[invalid" },
		undefined,
		undefined,
		{} as any,
	);
	assert.equal((badUrl as any).isError, true);
	assert.equal((badUrl.details as any)?.error, "invalid_url");

	const badProto = await entry.definition.execute(
		"wf-2",
		{ url: "ftp://example.com/file" },
		undefined,
		undefined,
		{} as any,
	);
	assert.equal((badProto as any).isError, true);
	assert.equal((badProto.details as any)?.error, "bad_protocol");
});

test("every provider in PROVIDER_META instantiates cleanly without constructor errors", async () => {
	const { createRequire } = await import("node:module");
	const req = createRequire(join(modules, "@earendil-works/pi-coding-agent/package.json"));
	const { createJiti } = req("jiti") as { createJiti: (url: string) => { import: (path: string) => Promise<any> } };
	const jiti = createJiti(import.meta.url);
	const { PROVIDER_META, getSearchProvider } = await jiti.import(join(here, "web-search/provider.ts"));

	const ids = Object.keys(PROVIDER_META);
	assert.ok(ids.length > 0, "PROVIDER_META should not be empty");
	for (const id of ids) {
		const provider = await getSearchProvider(id);
		assert.equal(provider.id, id);
		assert.equal(typeof provider.label, "string");
		assert.equal(typeof provider.isAvailable, "function");
		assert.equal(typeof provider.search, "function");
	}
});

test("Exa 429 without retry-after trips circuit breaker, falls back to DuckDuckGo, and skips Exa on subsequent queries", async () => {
	const wsPath = join(here, "web-search/index.ts");
	const sampleDdgHtml = `
		<div class="result results_links">
			<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fpi.dev%2Ffallback&amp;rut=xyz">Pi Fallback</a>
			<a class="result__snippet">DuckDuckGo fallback result.</a>
		</div>
	`;

	const origFetch = globalThis.fetch;
	let exaAttempts = 0;
	let ddgAttempts = 0;
	globalThis.fetch = (async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.includes("mcp.exa.ai")) {
			exaAttempts++;
			return new Response("Too Many Requests", { status: 429 });
		}
		if (url.includes("html.duckduckgo.com")) {
			ddgAttempts++;
			return new Response(sampleDdgHtml, { status: 200, headers: { "Content-Type": "text/html" } });
		}
		throw new Error(`Unexpected fetch URL in Exa 429 test: ${url}`);
	}) as typeof fetch;

	try {
		await withCleanSearchEnv(
			{
				PI_WEB_SEARCH_CACHE: "0",
				PI_WEB_SEARCH_DDG_MIN_SPACING_MS: "0",
			},
			async () => {
				const loaded = await loadExtensions([wsPath], process.cwd());
				assert.deepEqual(loaded.errors, []);
				const entry = loaded.extensions[0]!.tools.get("web_search")!;

				// First query: Exa returns 429 without retry-after, trips circuit breaker, falls back to DuckDuckGo.
				const first = await entry.definition.execute(
					"ws-exa-429-1",
					{ query: "exa rate limit fallback" },
					undefined,
					undefined,
					{} as any,
				);
				assert.notEqual((first as any).isError, true);
				assert.equal((first.details as any)?.provider, "duckduckgo");
				assert.deepEqual((first.details as any)?.tried, ["Exa", "DuckDuckGo"]);
				assert.equal(exaAttempts, 1);
				assert.equal(ddgAttempts, 1);

				// Second query: Exa is tripped, so it is skipped immediately.
				const second = await entry.definition.execute(
					"ws-exa-429-2",
					{ query: "exa circuit breaker skip" },
					undefined,
					undefined,
					{} as any,
				);
				assert.notEqual((second as any).isError, true);
				assert.equal((second.details as any)?.provider, "duckduckgo");
				assert.deepEqual((second.details as any)?.tried, ["DuckDuckGo"]);
				assert.equal(exaAttempts, 1);
				assert.equal(ddgAttempts, 2);
			},
		);
	} finally {
		globalThis.fetch = origFetch;
	}
});

test("SingleflightGroup propagates abort only when all waiters abort", async () => {
	const sf = new SingleflightGroup<string>();
	let observedSignal: AbortSignal | undefined;
	let releaseFlight!: () => void;
	const gate = new Promise<void>((r) => {
		releaseFlight = r;
	});

	// Sole caller aborts -> flightSignal must abort.
	const ac1 = new AbortController();
	const p1 = sf.run("k1", ac1.signal, async (flightSignal) => {
		observedSignal = flightSignal;
		await gate;
		return "ok";
	});
	ac1.abort(new Error("caller1 aborted"));
	await assert.rejects(p1, /caller1 aborted/);
	assert.equal(observedSignal?.aborted, true, "sole caller abort must cancel flightSignal");
	releaseFlight();

	// Two callers: first aborts, second stays -> flightSignal must NOT abort until second also aborts.
	let observedSignal2: AbortSignal | undefined;
	let releaseFlight2!: () => void;
	const gate2 = new Promise<void>((r) => {
		releaseFlight2 = r;
	});
	const acA = new AbortController();
	const acB = new AbortController();
	const pA = sf.run("k2", acA.signal, async (flightSignal) => {
		observedSignal2 = flightSignal;
		await gate2;
		return "ok2";
	});
	const pB = sf.run("k2", acB.signal, async () => "unreachable");
	acA.abort(new Error("A aborted"));
	await assert.rejects(pA, /A aborted/);
	assert.equal(observedSignal2?.aborted, false, "remaining waiter must keep flightSignal alive");
	releaseFlight2();
	assert.equal(await pB, "ok2");
});

test("ProviderLimiter clear() cancels pending timers and SearchCache survives corrupt disk JSON", async () => {
	const limiter = new ProviderLimiter();
	await limiter.run("duckduckgo", undefined, async () => "first");
	const ac = new AbortController();
	const queued = limiter.run("duckduckgo", ac.signal, async () => "second");
	ac.abort(new Error("cancelled"));
	await assert.rejects(queued, /cancelled/);
	limiter.clear();

	const dir = await mkdtemp(join(tmpdir(), "ws-cache-corrupt-"));
	try {
		await withCleanSearchEnv({ PI_WEB_SEARCH_CACHE_DIR: dir }, async () => {
			const cache = new SearchCache();
			const key = computeSearchCacheKey({ query: "corrupt" });
			await writeFile(join(dir, `${key}.json`), "{not valid json", "utf8");
			const hit = await cache.get(key, 60_000);
			assert.equal(hit, null);
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("web_search works against a real local HTTP SearXNG server without fetch monkey-patching", async () => {
	const wsPath = join(here, "web-search/index.ts");
	const server = http.createServer((_req, res) => {
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				results: [
					{
						title: "Local SearXNG Result",
						url: "https://example.org/local",
						content: "Served over real loopback HTTP.",
					},
				],
			}),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address() as { port: number };
	try {
		await withCleanSearchEnv(
			{
				SEARXNG_ENDPOINT: `http://127.0.0.1:${addr.port}`,
				PI_WEB_SEARCH_CACHE: "off",
			},
			async () => {
				const loaded = await loadExtensions([wsPath], process.cwd());
				assert.deepEqual(loaded.errors, []);
				const entry = loaded.extensions[0]!.tools.get("web_search")!;
				const res = await entry.definition.execute(
					"ws-real-http",
					{ query: "local searxng", provider: "searxng" },
					undefined,
					undefined,
					{} as any,
				);
				assert.notEqual((res as any).isError, true);
				assert.equal((res.details as any)?.provider, "searxng");
				assert.equal((res.details as any)?.sources, 1);
			},
		);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
