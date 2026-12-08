import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

const modules = process.env.PI_EXTENSION_NODE_MODULES;
if (!modules) {
	throw new Error("PI_EXTENSION_NODE_MODULES must point to the pinned Pi node_modules");
}

registerHooks({
	resolve(specifier, context, next) {
		try {
			return next(specifier, context);
		} catch (error) {
			if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":")) {
				throw error;
			}
			if (specifier.includes("/dist/")) {
				return next(pathToFileURL(join(modules, specifier)).href, context);
			}
			return next(specifier, {
				...context,
				parentURL: pathToFileURL(join(modules, "..", "package.json")).href,
			});
		}
	},
});

const {
	getPngDimensions,
	parseColor,
	renderImage,
	setCapabilities,
	setCellDimensions,
	visibleWidth,
} = await import("@earendil-works/pi-tui");
const { Canvas } = await import("./canvas.ts");
const {
	COST_ENTRY_TYPE,
	extractHeaderCost,
	extractStreamCost,
	formatCost,
	formatDuration,
	formatTokens,
	measureSession,
	parseGitPorcelain,
} = await import("./telemetry.ts");
const { renderHudCanvas, renderTextTelemetry } = await import("./hud.ts");
const extensionMod = await import("./index.ts");

function makeTheme(appearance: "dark" | "light"): Theme {
	const palette =
		appearance === "dark"
			? {
					accent: "#fabd2f",
					border: "#928374",
					borderAccent: "#fabd2f",
					borderMuted: "#665c54",
					success: "#b8bb26",
					error: "#fb4934",
					warning: "#fe8019",
					muted: "#bdae93",
					dim: "#928374",
					text: "#ebdbb2",
					selectedBg: "#504945",
					toolPendingBg: "#1d2021",
					toolSuccessBg: "#1d2021",
					mdLink: "#83a598",
					mdLinkUrl: "#8ec07c",
					syntaxNumber: "#d3869b",
					thinkingOff: "#665c54",
					thinkingMinimal: "#928374",
					thinkingLow: "#83a598",
					thinkingMedium: "#8ec07c",
					thinkingHigh: "#fabd2f",
					thinkingXhigh: "#fe8019",
				}
			: {
					accent: "#b57614",
					border: "#928374",
					borderAccent: "#b57614",
					borderMuted: "#bdae93",
					success: "#79740e",
					error: "#9d0006",
					warning: "#af3a03",
					muted: "#665c54",
					dim: "#7c6f64",
					text: "#3c3836",
					selectedBg: "#d5c4a1",
					toolPendingBg: "#f2e5bc",
					toolSuccessBg: "#f2e5bc",
					mdLink: "#076678",
					mdLinkUrl: "#427b58",
					syntaxNumber: "#8f3f71",
					thinkingOff: "#bdae93",
					thinkingMinimal: "#7c6f64",
					thinkingLow: "#076678",
					thinkingMedium: "#427b58",
					thinkingHigh: "#b57614",
					thinkingXhigh: "#af3a03",
				};

	const colors = new Proxy(
		Object.fromEntries(Object.entries(palette).map(([k, v]) => [k, parseColor(v)])),
		{
			get(target, prop: string) {
				return target[prop] ?? parseColor(palette.text);
			},
		},
	);

	return {
		appearance,
		colors,
		fg: (_color: ThemeColor, text: string) => text,
		bg: (_color: string, text: string) => text,
		style: (text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
}

const sampleModel = {
	id: "gpt-6.2-sol",
	provider: "litellm",
	contextWindow: 200_000,
	reasoning: true,
	cost: { input: 5, output: 15, cacheRead: 0.5, cacheWrite: 6.25 },
} as unknown as Model<Api>;

function makeSampleSnapshot() {
	return {
		contextPercent: 46.8,
		contextTokens: 93_600,
		contextWindow: 200_000,
		manualCompact: false,
		metrics: {
			input: 24_800,
			output: 18_400,
			cacheRead: 1_420_000,
			cacheWrite: 82_000,
			totalTokens: 1_545_200,
			cost: 0.428,
			cacheSavingsUsd: 6.39,
			latestCacheHit: 94.2,
			overallCacheHit: 93.0,
			recentCacheHits: [42, 68, 79, 86, 91, 93, 95, 88, 92, 96, 94, 91, 95, 94.2],
			latestPrompt: { cacheRead: 68_000, input: 16_000, cacheWrite: 2_400, output: 7_200 },
			turns: 14,
			compactions: 0,
			toolCalls: 18,
			toolErrors: 1,
			recentTools: [
				{ id: "1", name: "read", status: "ok" as const },
				{ id: "2", name: "code_search", status: "ok" as const },
				{ id: "3", name: "bash", status: "error" as const },
				{ id: "4", name: "edit", status: "ok" as const },
				{ id: "5", name: "bash", status: "ok" as const },
				{ id: "6", name: "read", status: "ok" as const },
			],
			startedAtMs: Date.now() - 14 * 60_000,
		},
		live: {
			streaming: false,
			phase: "idle" as const,
			liveTokPerSec: undefined,
			lastTokPerSec: 68.4,
			lastOutputTokens: 420,
			lastTtftMs: 920,
			recentRates: [44, 52, 61, 58, 72, 66, 79, 64, 71, 68.4],
			activeTools: [],
		},
		gitStatus: { staged: 2, modified: 3, untracked: 1, ahead: 1, behind: 0, clean: false },
		usingSubscription: false,
		raceActive: true,
		nowMs: Date.now(),
	};
}

test("Canvas encodes valid RGBA PNG with exact dimensions", () => {
	const canvas = new Canvas(160, 48);
	canvas.fillRoundedRect(4, 4, 152, 40, 8, { r: 40, g: 40, b: 40 }, 1);
	canvas.drawText("94.2%", 16, 12, 18, 2.2, { r: 250, g: 189, b: 47 }, 1);
	const png = canvas.toPngBuffer();
	assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
	const dims = getPngDimensions(png.toString("base64"));
	assert.deepEqual(dims, { widthPx: 160, heightPx: 48 });
});

test("parseGitPorcelain counts staged, modified, untracked, ahead, and behind", () => {
	const parsed = parseGitPorcelain(
		[
			"## main...origin/main [ahead 2, behind 1]",
			"M  staged-only.ts",
			" M modified-only.ts",
			"MM both.ts",
			"A  added.ts",
			"?? untracked.txt",
		].join("\n"),
	);
	assert.deepEqual(parsed, {
		staged: 3,
		modified: 2,
		untracked: 1,
		ahead: 2,
		behind: 1,
		clean: false,
	});
	assert.equal(parseGitPorcelain("## main...origin/main\n").clean, true);
});

test("measureSession aggregates tokens, cache savings, and tool outcomes", () => {
	const entries = [
		{
			type: "message",
			timestamp: "2026-12-08T05:00:00.000Z",
			message: {
				role: "assistant",
				usage: { input: 2_000, output: 500, cacheRead: 18_000, cacheWrite: 0, cost: { total: 0.025 } },
			},
		},
		{
			type: "message",
			timestamp: "2026-12-08T05:01:00.000Z",
			message: { role: "toolResult", toolCallId: "t1", toolName: "bash", isError: false },
		},
		{
			type: "message",
			timestamp: "2026-12-08T05:02:00.000Z",
			message: { role: "toolResult", toolCallId: "t2", toolName: "edit", isError: true },
		},
		{
			type: "compaction",
			timestamp: "2026-12-08T05:03:00.000Z",
			usage: { input: 500, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } },
		},
	];
	const metrics = measureSession({ getEntries: () => entries } as never, sampleModel);
	assert.equal(metrics.turns, 1);
	assert.equal(metrics.compactions, 1);
	assert.equal(metrics.toolCalls, 2);
	assert.equal(metrics.toolErrors, 1);
	assert.equal(metrics.latestCacheHit, 90);
	assert.ok(Math.abs(metrics.cacheSavingsUsd - (18_000 * 4.5) / 1_000_000) < 1e-6);
	assert.ok(Math.abs(metrics.cost - 0.03) < 1e-9);
	assert.equal(formatTokens(1_420_000), "1.42M");
	assert.equal(formatCost(0.428), "$0.428");
	assert.equal(formatDuration(920), "920ms");
	assert.equal(formatDuration(1400), "1.4s");
});

test("renderHudCanvas preserves exact Kitty cell geometry across widths, modes, and themes", () => {
	const cell = { widthPx: 10, heightPx: 20 };
	const snap = makeSampleSnapshot();
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	setCellDimensions(cell);
	for (const appearance of ["dark", "light"] as const) {
		const theme = makeTheme(appearance);
		for (const rows of [2, 3] as const) {
			for (const [cols, expectedCards] of [
				[140, 4],
				[90, 3],
				[60, 2],
				[40, 1],
			] as const) {
				const rendered = renderHudCanvas(cols, rows, cell, theme, snap);
				assert.equal(rendered.hits.length, expectedCards);
				const dims = getPngDimensions(rendered.pngBase64);
				assert.deepEqual(dims, { widthPx: rendered.widthPx, heightPx: rendered.heightPx });
				const placed = renderImage(rendered.pngBase64, dims!, { maxWidthCells: cols, maxHeightCells: rows, moveCursor: false });
				assert.ok(placed);
				assert.equal(placed.columns, cols);
				assert.equal(placed.rows, rows);
			}
		}
	}
});

test("renderTextTelemetry fits within narrow and wide terminal widths", () => {
	const theme = makeTheme("dark");
	const snap = makeSampleSnapshot();
	for (const width of [24, 50, 80, 140]) {
		const line = renderTextTelemetry(width, theme, snap);
		assert.ok(visibleWidth(line) <= width, `width ${width} exceeded: ${visibleWidth(line)}`);
	}
});

test("extension mounts Kitty HUD with reserved rows, falls back cleanly, and handles clicks", async () => {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	let installedFactory: ((tui: unknown, theme: Theme, data: unknown) => {
		render(w: number): string[];
		handleMouse?(ev: unknown): { handled?: boolean } | undefined;
		dispose?(): void;
	}) | undefined;
	const notices: string[] = [];

	const appended: { type: string; data: unknown }[] = [];
	const pi = {
		on: (event: string, fn: (...args: unknown[]) => unknown) => handlers.set(event, fn),
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, def),
		appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		getSettings: () => ({ compaction: { enabled: true }, terminal: { showImages: true }, images: {} }),
		getThinkingLevel: () => "high",
	};

	extensionMod.default(pi as never);
	assert.ok(commands.has("status-bar"));
	assert.ok(commands.has("usage-footer"));

	const ctx = {
		mode: "tui",
		model: sampleModel,
		getContextUsage: () => ({ tokens: 93_600, contextWindow: 200_000, percent: 46.8 }),
		sessionManager: {
			getCwd: () => process.cwd(),
			getSessionId: () => "s1",
			getLeafId: () => "leaf1",
						getSessionName: () => "revamp",
			getEntries: () => [
				{
					type: "message",
					timestamp: new Date().toISOString(),
					message: {
						role: "assistant",
						usage: { input: 2_000, output: 500, cacheRead: 18_000, cacheWrite: 0, cost: { total: 0.025 } },
					},
				},
			],
		},
		ui: {
			setFooter: (factory: typeof installedFactory) => {
				installedFactory = factory;
			},
			notify: (msg: string) => notices.push(msg),
		},
	};

	const footerData = {
		getGitBranch: () => "main",
		onBranchChange: () => () => {},
		getExtensionStatuses: () => new Map([["throughput", "50 tok/s"], ["race", "RACE: 4 masked"]]),
		getAvailableProviderCount: () => 2,
	};

	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	setCellDimensions({ widthPx: 10, heightPx: 20 });

	handlers.get("session_start")?.({}, ctx);
	assert.ok(installedFactory);
	const component = installedFactory!({ requestRender() {} }, makeTheme("dark"), footerData);

	const kittyLines = component.render(140);
	assert.equal(kittyLines.length, 4); // 1 header + 1 image anchor + 2 empty reserved rows
	assert.equal(kittyLines[0]!.includes("\x1b_G"), false);
	assert.equal(kittyLines[1]!.includes("\x1b_G"), true);
	assert.equal(kittyLines[2], "");
	assert.equal(kittyLines[3], "");

	// Click card 0 (Context) on row 2
	const clickResult = component.handleMouse?.({ type: "click", button: "left", x: 10, y: 2 });
	assert.equal(clickResult?.handled, true);
	assert.equal(notices.length, 1);
	assert.match(notices[0]!, /^Context:/);

	// Fallback when Kitty graphics are unavailable
	setCapabilities({ images: null, trueColor: true, hyperlinks: false });
	const fallbackLines = component.render(120);
	assert.equal(fallbackLines.length, 2);
	assert.equal(fallbackLines[1]!.includes("\x1b_G"), false);
	assert.ok(visibleWidth(fallbackLines[0]!) <= 120);
	assert.ok(visibleWidth(fallbackLines[1]!) <= 120);

	// Captures LiteLLM SSE usage.cost when message.usage.cost.total is 0, without double-counting billed providers
	handlers.get("after_provider_response")?.({ status: 200, headers: { "x-litellm-response-cost": "0.0" } }, ctx);
	handlers.get("message_start")?.({ message: { role: "assistant" } }, ctx);
	handlers.get("provider_stream_event")?.(
		{ data: { type: "response.completed", response: { usage: { cost: 0.0123 } } } },
		ctx,
	);
	handlers.get("message_end")?.({ message: { role: "assistant", usage: { output: 100, cost: { total: 0 } } } }, ctx);
	assert.equal(appended.length, 1);
	assert.equal(appended[0]!.type, COST_ENTRY_TYPE);
	assert.equal((appended[0]!.data as { cost: number }).cost, 0.0123);

	// Does not double-count when message.usage.cost.total is already > 0
	handlers.get("after_provider_response")?.({ status: 200, headers: { "x-litellm-response-cost": "0.02" } }, ctx);
	handlers.get("message_start")?.({ message: { role: "assistant" } }, ctx);
	handlers.get("message_end")?.({ message: { role: "assistant", usage: { output: 100, cost: { total: 0.02 } } } }, ctx);
	assert.equal(appended.length, 1);

	component.dispose?.();
	handlers.get("session_shutdown")?.({}, ctx);
});

test("extractStreamCost, extractHeaderCost, and persisted cost entries", () => {
	assert.equal(extractStreamCost({ usage: { cost: 0.0042 } }), 0.0042);
	assert.equal(extractStreamCost({ response: { usage: { cost: 0.000066 } } }), 0.000066);
	assert.equal(extractStreamCost({ usage: { cost: 0 } }), undefined);
	assert.equal(extractHeaderCost({ "X-LiteLLM-Response-Cost": "0.015" }), 0.015);
	assert.equal(extractHeaderCost({ "x-litellm-response-cost": "0.0" }), undefined);

	const metrics = measureSession(
		{
			getEntries: () => [
				{
					type: "message",
					timestamp: "2026-12-08T05:00:00.000Z",
					message: {
						role: "assistant",
						usage: { input: 1000, output: 200, cacheRead: 9000, cacheWrite: 0, cost: { total: 0 } },
					},
				},
				{ type: "custom", customType: COST_ENTRY_TYPE, data: { cost: 0.0185 } },
			],
		} as never,
		sampleModel,
	);
	assert.equal(metrics.totalTokens, 10_200);
	assert.ok(Math.abs(metrics.cost - 0.0185) < 1e-9);
});
