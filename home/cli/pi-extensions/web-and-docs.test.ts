import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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

test("web_search skips registration without provider env vars and enforces isError + jiti interop when configured", async () => {
	const wsPath = join(here, "web-search/index.ts");

	// 1. No provider keys -> zero tools registered.
	await withCleanSearchEnv({}, async () => {
		const loaded = await loadExtensions([wsPath], process.cwd());
		assert.deepEqual(loaded.errors, []);
		assert.equal(loaded.extensions.length, 1);
		assert.equal(loaded.extensions[0]!.tools.size, 0);
	});

	// 2. Provider key set -> registers with Pi 1.10 metadata, instantiates provider
	// cleanly under jiti, and sets isError: true on error paths.
	await withCleanSearchEnv({ ANTHROPIC_API_KEY: "sk-test-fixture" }, async () => {
		const loaded = await loadExtensions([wsPath], process.cwd());
		assert.deepEqual(loaded.errors, []);
		const entry = loaded.extensions[0]!.tools.get("web_search");
		assert.ok(entry, "web_search should register when a provider key is set");
		assert.ok(entry.definition.promptSnippet, "web_search missing promptSnippet");
		assert.equal(entry.definition.annotations?.readOnlyHint, true);
		assert.equal(entry.definition.annotations?.openWorldHint, true);

		// Invalid pinned provider must return isError: true.
		const badProv = await entry.definition.execute(
			"ws-bad",
			{ query: "test", provider: "nonexistent-provider" },
			undefined,
			undefined,
			{} as any,
		);
		assert.equal((badProv as any).isError, true);

		// Clear env before execute so resolveProviderChain() dynamically imports
		// every provider (exercising instantiateProvider CJS/ESM interop) and
		// returns no_providers with isError: true without touching the network.
		delete process.env.ANTHROPIC_API_KEY;
		const noProv = await entry.definition.execute(
			"ws-none",
			{ query: "test" },
			undefined,
			undefined,
			{} as any,
		);
		assert.equal((noProv as any).isError, true);
		assert.equal((noProv.details as any)?.error, "no_providers");
	});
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
