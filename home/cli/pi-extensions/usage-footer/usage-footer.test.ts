import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { HudSnapshot } from "./hud.ts";
import {
	buildPiTernHudSnapshot,
	removePiTernHudSnapshotIfOwned,
	resolveTernHudPath,
	writePiTernHudSnapshotAtomic,
} from "./tern-hud.ts";
import "../lib/test-setup.ts";

const {
	getCapabilities,
	getPngDimensions,
	parseColor,
	renderImage,
	setCapabilities,
	setCapabilityOverrides,
	setCellDimensions,
	visibleWidth,
} = await import("@earendil-works/pi-tui");
const { Canvas, hasGlyph } = await import("./canvas.ts");
const { loadDefaultFontFamily, resetFontFamilyCache } = await import("./ttf.ts");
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
const { buildPalette, computeHudTypography, formatHudSessionRight, renderHudCanvas, renderTextTelemetry, TERMINAL_CAP_RATIO } = await import("./hud.ts");
const extensionMod = await import("./index.ts");

const HERE = dirname(fileURLToPath(import.meta.url));
type ThemeKind = "gruvbox-dark" | "gruvbox-light" | "system-dark" | "system-light";

const THEME_BG: Record<ThemeKind, string> = {
	"gruvbox-dark": "#282828",
	"gruvbox-light": "#fbf1c7",
	"system-dark": "#181b20",
	"system-light": "#eff1f5",
};

function makeTheme(kind: ThemeKind): Theme {
	const appearance = kind.endsWith("light") ? "light" : "dark";
	const palettes: Record<ThemeKind, Record<string, string>> = {
		"gruvbox-dark": {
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
			customMessageLabel: "#d3869b",
			mdLink: "#83a598",
			mdLinkUrl: "#8ec07c",
			syntaxNumber: "#d3869b",
			thinkingOff: "#665c54",
			thinkingMinimal: "#928374",
			thinkingLow: "#83a598",
			thinkingMedium: "#8ec07c",
			thinkingHigh: "#fabd2f",
			thinkingXhigh: "#fe8019",
			thinkingMax: "#fb4934",
		},
		"gruvbox-light": {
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
			customMessageLabel: "#8f3f71",
			mdLink: "#076678",
			mdLinkUrl: "#427b58",
			syntaxNumber: "#8f3f71",
			thinkingOff: "#bdae93",
			thinkingMinimal: "#7c6f64",
			thinkingLow: "#076678",
			thinkingMedium: "#427b58",
			thinkingHigh: "#b57614",
			thinkingXhigh: "#af3a03",
			thinkingMax: "#9d0006",
		},
		"system-dark": {
			accent: "#c678dd",
			border: "#61afef",
			borderAccent: "#c678dd",
			borderMuted: "#5c6370",
			success: "#98c379",
			error: "#e06c75",
			warning: "#e5c07b",
			muted: "#abb2bf",
			dim: "#7f848e",
			text: "#e6edf3",
			selectedBg: "#2c313c",
			toolPendingBg: "#21252b",
			toolSuccessBg: "#21252b",
			customMessageLabel: "#c678dd",
			mdLink: "#61afef",
			mdLinkUrl: "#abb2bf",
			syntaxNumber: "#98c379",
			thinkingOff: "#5c6370",
			thinkingMinimal: "#7f848e",
			thinkingLow: "#61afef",
			thinkingMedium: "#56b6c2",
			thinkingHigh: "#c678dd",
			thinkingXhigh: "#e06c75",
			thinkingMax: "#e06c75",
		},
		"system-light": {
			accent: "#8839ef",
			border: "#1e66f5",
			borderAccent: "#8839ef",
			borderMuted: "#9ca0b0",
			success: "#40a02b",
			error: "#d20f39",
			warning: "#df8e1d",
			muted: "#6c6f85",
			dim: "#8c8fa1",
			text: "#4c4f69",
			selectedBg: "#dce0e8",
			toolPendingBg: "#e6e9ef",
			toolSuccessBg: "#e6e9ef",
			customMessageLabel: "#8839ef",
			mdLink: "#1e66f5",
			mdLinkUrl: "#6c6f85",
			syntaxNumber: "#40a02b",
			thinkingOff: "#9ca0b0",
			thinkingMinimal: "#8c8fa1",
			thinkingLow: "#1e66f5",
			thinkingMedium: "#179299",
			thinkingHigh: "#8839ef",
			thinkingXhigh: "#d20f39",
			thinkingMax: "#d20f39",
		},
	};
	const palette = palettes[kind];
	const colors = new Proxy(
		Object.fromEntries(Object.entries(palette).map(([k, v]) => [k, parseColor(v)])),
		{
			get(target, prop: string) {
				return target[prop] ?? parseColor(palette.text!);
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

function makeSampleSnapshot(now = 1_760_000_000_000): HudSnapshot {
	return {
		workspace: {
			folder: "nix",
			branch: "main",
			git: { staged: 16, modified: 40, untracked: 0, ahead: 0, behind: 2, clean: false },
			modelLabel: "litellm/gemini-4-neon",
			thinkingLevel: "high",
			thinkingTone: "thinkingHigh" as const,
		},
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
			cacheMisses: 0,
			cacheMissTokens: 0,
			turns: 14,
			compactions: 0,
			toolCalls: 18,
			toolErrors: 1,
			recentTools: [
				{ id: "1", name: "read", status: "ok" as const },
				{ id: "2", name: "code_search", status: "ok" as const },
				{ id: "3", name: "bash", status: "error" as const },
				{ id: "4", name: "edit", status: "ok" as const },
			],
			startedAtMs: now - 14 * 60_000,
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
		pendingCostUsd: 0,
		nowMs: now,
	};
}

function decodePngPixels(pngBase64: string): Buffer {
	const png = Buffer.from(pngBase64, "base64");
	return inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
}

function hexToRgb(hex: string) {
	return {
		r: Number.parseInt(hex.slice(1, 3), 16),
		g: Number.parseInt(hex.slice(3, 5), 16),
		b: Number.parseInt(hex.slice(5, 7), 16),
	};
}

test("Canvas encodes valid RGBA PNG, covers identifier glyphs, and truncates strictly within maxPx", () => {
	const canvas = new Canvas(160, 48);
	canvas.fillRoundedRect(4, 4, 152, 40, 8, { r: 40, g: 40, b: 40 }, 0.65);
	canvas.drawArc(24, 24, 12, 3, 0.75 * Math.PI, 1.2 * Math.PI, () => ({ r: 250, g: 189, b: 47 }));
	canvas.drawText("94.2%", 48, 12, 18, 2.2, { r: 235, g: 219, b: 178 }, 1);
	const png = canvas.toPngBuffer();
	assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
	const dims = getPngDimensions(png.toString("base64"));
	assert.deepEqual(dims, { widthPx: 160, heightPx: 48 });

	// Every identifier character used by repo names, git branches, models, and telemetry has an explicit glyph
	const requiredChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_/.:,+%$~·!?()[]@#*…↑↓—× ";
	for (const ch of requiredChars) {
		assert.equal(hasGlyph(ch), true, `Missing vector glyph for ${JSON.stringify(ch)}`);
	}

	const longLabel = "litellm/anthropic-claude-opus-4-7-very-long-branch-name-feature_123";
	for (const maxPx of [0, 8, 24, 60, 120, 240, 600]) {
		const fitted = Canvas.truncateText(longLabel, maxPx, 14, 0.13);
		assert.ok(Canvas.measureText(fitted, 14, 0.13) <= maxPx + 1e-6, `Truncated text overflowed ${maxPx}px: ${fitted}`);
	}
});

test("TrueType font rasterizer renders smooth analytic anti-aliased glyphs and falls back cleanly", () => {
	const family = loadDefaultFontFamily();
	assert.ok(family, "expected bundled or PI_HUD_FONT_DIR TrueType font family");

	// Verify smooth anti-aliased coverage (both partial edge alpha and solid interior alpha)
	// on curved glyphs and compound/Unicode telemetry symbols.
	for (const ch of ["0", "8", "9", "e", "o", "s", "$", "%", "↑", "↓", "…", "—"]) {
		const cp = ch.codePointAt(0)!;
		assert.ok(family.semibold.hasCodePoint(cp), `missing glyph for ${ch}`);
		const raster = family.semibold.rasterizeGlyph(cp, 24);
		assert.ok(raster && raster.width > 0 && raster.height > 0 && raster.advancePx > 0);
		let solid = 0;
		let antiAliased = 0;
		for (let i = 0; i < raster.alpha.length; i++) {
			const a = raster.alpha[i]!;
			if (a >= 240) solid++;
			else if (a > 10 && a < 240) antiAliased++;
		}
		assert.ok(solid > 0, `glyph "${ch}" should have solid interior coverage`);
		if ("089eos$%".includes(ch)) {
			assert.ok(antiAliased > 0, `curved glyph "${ch}" should have smooth anti-aliased edges`);
		}
	}

	// Deterministic cache hit returns identical raster object.
	const first = family.medium.rasterizeGlyph("9".codePointAt(0)!, 20);
	const second = family.medium.rasterizeGlyph("9".codePointAt(0)!, 20);
	assert.strictEqual(first, second);

	// OpenType GSUB `tnum` (tabular numerals): every digit 0-9 shares an identical advance width
	// so fast-changing live metrics (tok/s, cost, timers) never jitter horizontally.
	for (const face of [family.regular, family.medium, family.semibold]) {
		const zeroAdv = face.getAdvancePx("0".codePointAt(0)!, 24);
		for (const d of "123456789") {
			const adv = face.getAdvancePx(d.codePointAt(0)!, 24);
			assert.ok(
				Math.abs(adv - zeroAdv) < 1e-6,
				`${face.id}: digit "${d}" advance (${adv}) differs from "0" (${zeroAdv})`,
			);
		}
		assert.ok(
			Math.abs(face.measureText("11.1", 24) - face.measureText("88.8", 24)) < 1e-6,
			`${face.id}: tabular figures should produce identical widths for "11.1" vs "88.8"`,
		);
		assert.ok(
			Math.abs(face.measureText("$0.111", 24) - face.measureText("$9.888", 24)) < 1e-6,
			`${face.id}: tabular figures should produce identical widths for "$0.111" vs "$9.888"`,
		);
	}

	// OpenType GPOS PairPos kerning tightens classic diagonal/overhang pairs on proportional fonts,
	// while monospace fonts keep uniform glyph advances.
	const isMonospace =
		Math.abs(family.semibold.getAdvancePx("i".codePointAt(0)!, 24) - family.semibold.getAdvancePx("W".codePointAt(0)!, 24)) < 1e-6;
	for (const [left, right] of [
		["V", "A"],
		["T", "o"],
		["A", "v"],
	] as const) {
		const lGid = family.semibold.getGlyphId(left.codePointAt(0)!);
		const rGid = family.semibold.getGlyphId(right.codePointAt(0)!);
		const kUnits = family.semibold.getKerningUnits(lGid, rGid);
		const pairW: number = family.semibold.measureText(left + right, 24);
		const sumW: number = family.semibold.measureText(left, 24) + family.semibold.measureText(right, 24);
		if (isMonospace) {
			assert.ok(Math.abs(pairW - sumW) < 1e-6, `expected monospace "${left}${right}" (${pairW}) == "${left}"+"${right}" (${sumW})`);
		} else {
			assert.ok(kUnits < 0, `expected negative GPOS kerning for "${left}${right}", got ${kUnits}`);
			assert.ok(pairW < sumW, `expected "${left}${right}" (${pairW}) < "${left}"+"${right}" (${sumW})`);
		}
	}

	// Graceful fallback to vector stroke renderer when no font directory exists.
	const prevDir = process.env.PI_HUD_FONT_DIR;
	try {
		process.env.PI_HUD_FONT_DIR = "/nonexistent-hud-font-dir";
		resetFontFamilyCache();
		const fallbackCanvas = new Canvas(160, 40);
		const w = fallbackCanvas.drawText("94.2%", 4, 8, 18, 2.2, { r: 235, g: 219, b: 178 }, 1, 0.11);
		assert.ok(w > 0);
	} finally {
		if (prevDir === undefined) delete process.env.PI_HUD_FONT_DIR;
		else process.env.PI_HUD_FONT_DIR = prevDir;
		resetFontFamilyCache();
	}
});

test("guardrail: hud.ts and index.ts contain zero hardcoded RGB or CSS color literals", () => {
	const literalPatterns = [
		/\{\s*r\s*:/,
		/["']#[\da-fA-F]{3,8}["']/,
		/\b(?:rgb|rgba|oklch|okhsl)\s*\(/i,
	];
	for (const file of ["hud.ts", "index.ts"]) {
		const source = readFileSync(join(HERE, file), "utf8");
		for (const pat of literalPatterns) {
			assert.doesNotMatch(source, pat, `${file} must derive all colors from Theme tokens (matched ${pat})`);
		}
	}
});

test("guardrail: every consumer of usage-footer:cost:v1 accounts for replacedCost", () => {
	const repoRoot = resolve(HERE, "../../../..");
	const consumers: string[] = [];
	const scanDir = (dir: string) => {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".worktrees") continue;
				scanDir(full);
				continue;
			}
			if (!/\.(?:ts|js|go|py)$/.test(entry.name)) continue;
			if (/(?:\.test\.|_test\.)/.test(entry.name)) continue;
			const src = readFileSync(full, "utf8");
			const readsCostEntry =
				/\bcustomType\s*===?\s*(?:COST_ENTRY_TYPE|["']usage-footer:cost:v1["'])/.test(src) ||
				/\bCustomType\s*==\s*["']usage-footer:cost:v1["']/.test(src) ||
				/["']customType["']\]?\s*==\s*["']usage-footer:cost:v1["']/.test(src);
			if (!readsCostEntry) continue;
			const rel = relative(repoRoot, full);
			consumers.push(rel);
			assert.match(
				src,
				/\breplacedCost\b/,
				`${rel} reads usage-footer:cost:v1 without accounting for replacedCost (would double-count LiteLLM overrides)`,
			);
		}
	};
	scanDir(join(repoRoot, "home"));
	scanDir(join(repoRoot, "pkgs"));
	assert.ok(
		consumers.length >= 3,
		`expected at least 3 usage-footer:cost:v1 consumers (telemetry.ts, subagent/runner.ts, pi-usage-audit/main.go), found: ${consumers.join(", ")}`,
	);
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

test("HUD typography scales proportionally with terminal cell height across font sizes and DPI", () => {
	const sizes = [
		{ cellH: 16, ss: 2 },
		{ cellH: 20, ss: 2 },
		{ cellH: 24, ss: 2 },
		{ cellH: 36, ss: 2 },
		{ cellH: 48, ss: 1 },
	];
	for (const { cellH, ss } of sizes) {
		const t = computeHudTypography(cellH, ss);
		assert.equal(t.cellH, cellH * ss);
		assert.ok(Math.abs(t.em / t.cellH - TERMINAL_CAP_RATIO) < 1e-6);
		// Primary HUD text matches terminal cap height; secondary & caption tiers stay strictly ordered and readable
		assert.ok(t.heroH >= t.em * 0.9 && t.heroH <= t.em * 1.05);
		assert.ok(t.bodyH >= t.em * 0.8 && t.bodyH < t.heroH);
		assert.ok(t.metaH >= t.em * 0.7 && t.metaH < t.bodyH);
		assert.ok(t.heroStroke >= t.bodyStroke && t.metaStroke >= 0.85 * ss);
	}
	// On-screen height (canvas height / ss) scales linearly 1:1 with terminal cell height
	const small = computeHudTypography(16, 2);
	const large = computeHudTypography(32, 2);
	assert.ok(Math.abs(large.heroH / small.heroH - 2) < 1e-6);
	assert.ok(Math.abs(large.bodyH / small.bodyH - 2) < 1e-6);
	assert.ok(Math.abs(large.metaH / small.metaH - 2) < 1e-6);
});

test("Open Ribbon HUD renders deterministically across cell sizes, responsive breakpoints, ultrawides, and themes", () => {
	const snap = makeSampleSnapshot();
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });

	// Ultrawide 2x HiDPI sharpness guardrail (180 cols * 10px * 2 = 3600px)
	const ultra = renderHudCanvas(180, { widthPx: 10, heightPx: 20 }, makeTheme("gruvbox-dark"), snap)!;
	assert.equal(ultra.widthPx, 3600);
	assert.equal(ultra.heightPx, 80);
	assert.equal(ultra.rows, 2);
	assert.equal(ultra.columns, 180);

	// Byte-identical determinism
	const ultraRepeat = renderHudCanvas(180, { widthPx: 10, heightPx: 20 }, makeTheme("gruvbox-dark"), snap)!;
	assert.equal(ultra.pngBase64, ultraRepeat.pngBase64);

	// Breakpoint coverage: 5 / 4 / 3 / 2 / 1 zones with non-overlapping monotonic hit ranges
	const expectedZones: [number, string[]][] = [
		[130, ["workspace", "context", "cache", "throughput", "session"]],
		[90, ["workspace", "context", "cache", "session"]],
		[60, ["workspace", "context", "cache"]],
		[40, ["workspace", "context"]],
		[24, ["workspace"]],
	];

	for (const cell of [
		{ widthPx: 10, heightPx: 20 },
		{ widthPx: 18, heightPx: 36 },
		{ widthPx: 8, heightPx: 18 },
	]) {
		setCellDimensions(cell);
		for (const kind of ["gruvbox-dark", "gruvbox-light", "system-dark", "system-light"] as const) {
			const theme = makeTheme(kind);
			for (const [cols, ids] of expectedZones) {
				const rendered = renderHudCanvas(cols, cell, theme, snap)!;
				assert.equal(rendered.rows, 2);
				assert.equal(rendered.columns, cols);
				assert.deepEqual(rendered.hits.map(({ id }) => id), ids);
				for (let i = 0; i < rendered.hits.length; i++) {
					const hit = rendered.hits[i]!;
					assert.ok(hit.startCol < hit.endCol);
					if (i > 0) assert.ok(hit.startCol >= rendered.hits[i - 1]!.endCol);
				}
				const dims = getPngDimensions(rendered.pngBase64);
				assert.deepEqual(dims, { widthPx: rendered.widthPx, heightPx: rendered.heightPx });
				const placed = renderImage(rendered.pngBase64, dims!, {
					maxWidthCells: rendered.columns,
					maxHeightCells: rendered.rows,
					moveCursor: false,
				});
				assert.equal(placed?.columns, rendered.columns);
				assert.equal(placed?.rows, rendered.rows);
			}
		}
	}
});

test("palette and rendered pixels track Pi theme and terminal appearance, keeping background transparent", () => {
	const cell = { widthPx: 10, heightPx: 20 };
	const snap = makeSampleSnapshot();
	const gruvDark = makeTheme("gruvbox-dark");
	const sysDark = makeTheme("system-dark");
	const sysLight = makeTheme("system-light");

	assert.notDeepEqual(buildPalette(gruvDark).accent, buildPalette(sysDark).accent);
	assert.notDeepEqual(buildPalette(sysDark).text, buildPalette(sysLight).text);

	const a = renderHudCanvas(120, cell, gruvDark, snap)!;
	const b = renderHudCanvas(120, cell, sysDark, snap)!;
	const c = renderHudCanvas(120, cell, sysLight, snap)!;
	assert.notEqual(a.pngBase64, b.pngBase64);
	assert.notEqual(b.pngBase64, c.pngBase64);

	// Background remains predominantly transparent so terminal wallpaper/theme shows through
	const pixels = decodePngPixels(b.pngBase64);
	const stride = b.widthPx * 4 + 1;
	let painted = 0;
	for (let y = 0; y < b.heightPx; y++) {
		for (let x = 0; x < b.widthPx; x++) {
			if (pixels[y * stride + x * 4 + 4]! > 10) painted++;
		}
	}
	const total = b.widthPx * b.heightPx;
	assert.ok(painted > 0 && painted < total * 0.35, `HUD should stay predominantly transparent (${painted}/${total})`);

	// Very long folder/branch/model names must truncate cleanly without bleeding past Zone 1 divider
	const crowded = {
		...snap,
		workspace: {
			...snap.workspace,
			folder: "super-long-repository-directory-name-exceeding-zone",
			branch: "feat/very-long-git-branch-name-with-many-segments",
			modelLabel: "litellm/extremely-long-provider-and-model-identifier-v99",
		},
	};
	const crowdedRendered = renderHudCanvas(110, cell, sysDark, crowded)!;
	assert.equal(crowdedRendered.rows, 2);
	assert.equal(crowdedRendered.columns, 110);
});

test("text fallback shows headline metrics, omits empty stats, and fits narrow widths", () => {
	const theme = makeTheme("gruvbox-dark");
	const snap = makeSampleSnapshot();
	const wide = renderTextTelemetry(140, theme, snap);
	assert.match(wide, /ctx .*47%\/200k/);
	assert.match(wide, /cache 94% .*-?\$6\.39/);
	assert.match(wide, /68\.4 tok\/s/);
	assert.match(wide, /\$0\.428/);
	for (let width = 1; width <= 140; width++) {
		assert.ok(visibleWidth(renderTextTelemetry(width, theme, snap)) <= width);
	}

	const idle = {
		...snap,
		contextPercent: null,
		metrics: { ...snap.metrics, cost: 0, totalTokens: 0, input: 0, output: 0, latestCacheHit: undefined, recentCacheHits: [], toolErrors: 0 },
		live: { ...snap.live, lastTokPerSec: undefined, recentRates: [] },
	};
	assert.match(renderTextTelemetry(80, theme, idle), /ctx .*—/);
	assert.doesNotMatch(renderTextTelemetry(80, theme, idle), /cache/);
});

test("extension renders unified 2-row HUD, tracks live theme switches, handles clicks, and respects image settings", async () => {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	let installedFactory:
		| ((tui: unknown, theme: Theme, data: unknown) => {
				render(w: number): string[];
				invalidate?(): void;
				handleMouse?(ev: unknown): { handled?: boolean } | undefined;
				dispose?(): void;
		  })
		| undefined;
	const notices: string[] = [];
	const settings = { compaction: { enabled: true }, terminal: { showImages: true }, images: { blockImages: false } };

	const appended: { type: string; data: unknown }[] = [];
	const pi = {
		on: (event: string, fn: (...args: unknown[]) => unknown) => handlers.set(event, fn),
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, def),
		appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		getSettings: () => settings,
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
					timestamp: new Date(Date.now() - 5 * 60_000).toISOString(),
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

	let activeTheme = makeTheme("gruvbox-dark");
	const themeProxy = new Proxy({} as Theme, {
		get(_t, prop) {
			return (activeTheme as unknown as Record<PropertyKey, unknown>)[prop];
		},
	});

	handlers.get("session_start")?.({}, ctx);
	assert.ok(installedFactory);
	const writes: string[] = [];
	const mockTerminal = { rows: 40, write: (s: string) => writes.push(s) };
	const hud = installedFactory!({ requestRender() {}, terminal: mockTerminal }, themeProxy, footerData);

	const darkLines = hud.render(140);
	assert.equal(darkLines.length, 2);
	assert.match(darkLines[0]!, /\x1b_G/);
	assert.equal(darkLines[1], "");
	assert.deepEqual(hud.render(140), darkLines); // deterministic cache hit
	assert.equal(writes.length, 0); // initial/steady renders do not duplicate TUI startup CSI 16 t

	// Viewport resize (e.g. live font-size zoom) re-queries terminal cell pixel dimensions
	hud.render(110);
	assert.deepEqual(writes, ["\x1b[16t"]);
	setCellDimensions({ widthPx: 14, heightPx: 28 });
	const zoomedLines = hud.render(110);
	assert.match(zoomedLines[0]!, /\x1b_G/);
	setCellDimensions({ widthPx: 10, heightPx: 20 });

	// Switching Pi/terminal theme immediately re-renders with new theme colors
	activeTheme = makeTheme("system-light");
	const lightLines = hud.render(140);
	assert.notEqual(lightLines[0], darkLines[0]);

	// Clicking workspace zone opens full details; clicking context zone opens focused context details
	assert.equal(hud.handleMouse?.({ type: "click", button: "left", x: 2, y: 0 })?.handled, true);
	assert.match(notices.at(-1)!, /main[\s\S]*Context:[\s\S]*Session:/);
	assert.equal(hud.handleMouse?.({ type: "click", button: "left", x: 40, y: 1 })?.handled, true);
	assert.match(notices.at(-1)!, /^Context:/);

	// Respects image blocking settings, narrow widths, and non-Kitty terminals
	settings.terminal.showImages = false;
	assert.doesNotMatch(hud.render(120)[1]!, /\x1b_G/);
	settings.terminal.showImages = true;
	settings.images.blockImages = true;
	assert.doesNotMatch(hud.render(120)[1]!, /\x1b_G/);
	settings.images.blockImages = false;
	assert.doesNotMatch(hud.render(19)[1]!, /\x1b_G/);
	setCapabilities({ images: null, trueColor: true, hyperlinks: false });
	for (let width = 1; width <= 120; width++) {
		const lines = hud.render(width);
		assert.equal(lines.length, 2);
		assert.ok(lines.every((line) => !line.includes("\x1b_G") && visibleWidth(line) <= width));
	}
	assert.equal(hud.handleMouse?.({ type: "click", button: "left", x: 2, y: 0 }), undefined);
	hud.dispose?.();

	// Command mode switching (including legacy aliases)
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	await commands.get("status-bar")!.handler("text", ctx);
	const txt = installedFactory!({ requestRender() {} }, themeProxy, footerData);
	assert.doesNotMatch(txt.render(120)[1]!, /\x1b_G/);
	txt.dispose?.();

	await commands.get("status-bar")!.handler("v2", ctx);
	const back = installedFactory!({ requestRender() {} }, themeProxy, footerData);
	assert.match(back.render(120)[0]!, /\x1b_G/);
	back.dispose?.();

	await commands.get("status-bar")!.handler("native", ctx);
	assert.equal(installedFactory, undefined);

	// Captures LiteLLM SSE usage.cost without double-counting billed providers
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

	handlers.get("after_provider_response")?.({ status: 200, headers: { "x-litellm-response-cost": "0.015" } }, ctx);
	handlers.get("message_start")?.({ message: { role: "assistant" } }, ctx);
	handlers.get("message_end")?.(
		{
			message: {
				role: "assistant",
				provider: "litellm",
				model: "gemini-helium",
				usage: { output: 100, cost: { total: 0.02, totalFromProvider: false } },
			},
		},
		ctx,
	);
	assert.equal(appended.length, 2);
	assert.equal((appended[1]!.data as { cost: number }).cost, 0.015);
	assert.equal((appended[1]!.data as { replacedCost?: number }).replacedCost, 0.02);
	assert.equal((appended[1]!.data as { model?: string }).model, "gemini-helium");

	handlers.get("after_provider_response")?.({ status: 200, headers: { "x-litellm-response-cost": "0.02" } }, ctx);
	handlers.get("message_start")?.({ message: { role: "assistant" } }, ctx);
	handlers.get("message_end")?.(
		{ message: { role: "assistant", usage: { output: 100, cost: { total: 0.02, totalFromProvider: true } } } },
		ctx,
	);
	assert.equal(appended.length, 2);

	handlers.get("session_shutdown")?.({}, ctx);
});

test("safeHudColumns reserves integer CSI 16 t quantization margin and CSI 14 t refines exact sub-pixel cell size", () => {
	assert.deepEqual(extensionMod.parseWindowPixelSizeReport("\x1b[4;1155;2005t"), {
		widthPx: 2005,
		heightPx: 1155,
	});
	assert.equal(extensionMod.parseWindowPixelSizeReport("hello"), undefined);
	assert.equal(extensionMod.parseWindowPixelSizeReport("\x1b[4;0;2005t"), undefined);

	// Without CSI 14 t, reserve quantization margin so integer CSI 16 t cannot crop the right edge.
	const safe150 = extensionMod.safeHudColumns(150, { widthPx: 14, heightPx: 33 }, false);
	assert.ok(safe150 >= 140 && safe150 <= 144, `expected safe150 in [140, 144], got ${safe150}`);
	// Smaller logical cells (e.g. 9x18) need a deeper quantization margin (~92%).
	const safeLogical = extensionMod.safeHudColumns(150, { widthPx: 9, heightPx: 18 }, false);
	assert.ok(safeLogical >= 135 && safeLogical <= 139, `expected safeLogical in [135, 139], got ${safeLogical}`);
	// With CSI 14 t exact fractional cell dimensions, still reserve ~2% right margin against pane padding/zoom.
	assert.equal(extensionMod.safeHudColumns(150, { widthPx: 13.367, heightPx: 33 }, true), 147);
	assert.equal(extensionMod.safeHudColumns(138, { widthPx: 14.84, heightPx: 33.71 }, true), 135);

	// Live extension CSI 14 t flow: consumes report, updates cell dimensions, and emits full c=150,r=2.
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	let inputListener: ((data: string) => { consume?: boolean } | undefined) | undefined;
	let installedFactory:
		| ((tui: unknown, theme: Theme, data: unknown) => {
				render(w: number): string[];
				dispose?(): void;
		  })
		| undefined;
	const pi = {
		on: (event: string, fn: (...args: unknown[]) => unknown) => handlers.set(event, fn),
		registerCommand: () => {},
		appendEntry: () => {},
		getSettings: () => ({ compaction: { enabled: true }, terminal: { showImages: true }, images: { blockImages: false } }),
		getThinkingLevel: () => "high",
	};
	extensionMod.default(pi as never);

	const ctx = {
		mode: "tui",
		model: sampleModel,
		getContextUsage: () => ({ tokens: 93_600, contextWindow: 200_000, percent: 46.8 }),
		sessionManager: {
			getCwd: () => process.cwd(),
			getSessionId: () => "s-csi14",
			getLeafId: () => "l-csi14",
			getSessionName: () => undefined,
			getEntries: () => [],
		},
		ui: {
			setFooter: (factory: typeof installedFactory) => {
				installedFactory = factory;
			},
			notify: () => {},
			onTerminalInput: (fn: typeof inputListener) => {
				inputListener = fn;
				return () => {
					inputListener = undefined;
				};
			},
		},
	};
	const footerData = {
		getGitBranch: () => "main",
		onBranchChange: () => () => {},
		getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1,
	};

	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	setCellDimensions({ widthPx: 14, heightPx: 33 });
	handlers.get("session_start")?.({}, ctx);
	const writes: string[] = [];
	let renders = 0;
	const hud = installedFactory!(
		{ requestRender: () => renders++, terminal: { columns: 150, rows: 35, write: (s: string) => writes.push(s) } },
		makeTheme("gruvbox-dark"),
		footerData,
	);
	assert.deepEqual(writes, ["\x1b[14t"]);

	// Before CSI 14 t reply, HUD uses conservative column count (< 150) to prevent right-edge cropping.
	const beforeSeq = hud.render(150)[0]!;
	const beforeCols = Number.parseInt(/,c=(\d+),/.exec(beforeSeq)?.[1] ?? "0", 10);
	assert.ok(beforeCols >= 140 && beforeCols <= 144, `expected conservative c in [140, 144], got ${beforeCols}`);

	// Once CSI 14 t replies with exact pixel area (2005x1155 -> 13.367x33), HUD widens while keeping right margin.
	assert.deepEqual(inputListener?.("\x1b[4;1155;2005t"), { consume: true });
	assert.equal(renders, 1);
	const afterSeq = hud.render(150)[0]!;
	assert.match(afterSeq, /,c=147,r=2,/);
	// Coalesced CSI 16 t + CSI 14 t chunks strip only CSI 14 t so CSI 16 t still reaches pi-tui.
	assert.deepEqual(inputListener?.("\x1b[6;33;14t\x1b[4;1155;2005t"), { data: "\x1b[6;33;14t" });
	assert.equal(inputListener?.("normal-key"), undefined);

	hud.dispose?.();
	assert.equal(inputListener, undefined);
	setCellDimensions({ widthPx: 10, heightPx: 20 });
});

test("HUD avoids Kitty flicker by keeping tool and session status stable across sub-minute spinner ticks", () => {
	const base = makeSampleSnapshot();
	const start = base.nowMs;

	// Active tool < 60s stays stable (no 100ms / 1s PNG churn during spinner ticks).
	const at200ms = formatHudSessionRight({
		...base,
		nowMs: start + 200,
		live: { ...base.live, activeTools: [{ id: "t1", name: "bash", startedAt: start }] },
	});
	const at3200ms = formatHudSessionRight({
		...base,
		nowMs: start + 3200,
		live: { ...base.live, activeTools: [{ id: "t1", name: "bash", startedAt: start }] },
	});
	const at45s = formatHudSessionRight({
		...base,
		nowMs: start + 45_000,
		live: { ...base.live, activeTools: [{ id: "t1", name: "bash", startedAt: start }] },
	});
	assert.deepEqual(at200ms, { text: "bash", active: true });
	assert.deepEqual(at3200ms, at200ms);
	assert.deepEqual(at45s, at200ms);

	// Long-running tools >= 60s switch to minute granularity; concurrent tools show count.
	assert.deepEqual(
		formatHudSessionRight({
			...base,
			nowMs: start + 125_000,
			live: {
				...base.live,
				activeTools: [
					{ id: "t1", name: "bash", startedAt: start },
					{ id: "t2", name: "read", startedAt: start + 1000 },
				],
			},
		}),
		{ text: "bash +1 2m", active: true },
	);

	// Idle session elapsed uses minute granularity (<1m, 14m, 1h22m) so idle frames never flicker.
	assert.deepEqual(
		formatHudSessionRight({ ...base, nowMs: start + 15_000, metrics: { ...base.metrics, startedAtMs: start } }),
		{ text: "<1m", active: false },
	);
	assert.deepEqual(
		formatHudSessionRight({ ...base, nowMs: start + 14 * 60_000 + 37_000, metrics: { ...base.metrics, startedAtMs: start } }),
		{ text: "14m", active: false },
	);
	assert.deepEqual(
		formatHudSessionRight({ ...base, nowMs: start + 82 * 60_000 + 19_000, metrics: { ...base.metrics, startedAtMs: start } }),
		{ text: "1h22m", active: false },
	);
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
				{
					type: "message",
					timestamp: "2026-12-08T05:01:00.000Z",
					message: {
						role: "assistant",
						usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } },
					},
				},
				{ type: "custom", customType: COST_ENTRY_TYPE, data: { cost: 0.0315, replacedCost: 0.05 } },
			],
		} as never,
		sampleModel,
	);
	assert.equal(metrics.totalTokens, 10_800);
	assert.ok(Math.abs(metrics.cost - 0.05) < 1e-9);

	// Virtual model (`cost` all zeros) computes per-turn cache savings from dispatched physical models
	const virtualModel = { ...sampleModel, id: "orchestrator", cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	const catalogCosts: Record<string, typeof sampleModel.cost> = {
		"litellm/gemini-4-neon": { input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 0 },
		"litellm/gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	};
	const virtualMetrics = measureSession(
		{
			getEntries: () => [
				{
					type: "message",
					message: {
						role: "assistant",
						provider: "litellm",
						model: "gemini-4-neon",
						usage: { input: 1000, output: 100, cacheRead: 1_000_000, cacheWrite: 0, cost: { total: 0 } },
					},
				},
				{
					type: "message",
					message: {
						role: "assistant",
						provider: "litellm",
						model: "gemini-helium",
						usage: { input: 1000, output: 100, cacheRead: 1_000_000, cacheWrite: 0, cost: { total: 0 } },
					},
				},
			],
		} as never,
		virtualModel,
		(p, id) => catalogCosts[`${p}/${id}`],
	);
	// (3.0 - 0.15) + (1.5 - 0.075) = 2.85 + 1.425 = 4.275 USD saved
	assert.ok(Math.abs(virtualMetrics.cacheSavingsUsd - 4.275) < 1e-9);
});

test("optional DUMP_FOOTER_PREVIEWS renders composite PNG inspection sheets", () => {
	const outDir = process.env.DUMP_FOOTER_PREVIEWS;
	if (!outDir) return;
	mkdirSync(outDir, { recursive: true });
	const cell = { widthPx: 10, heightPx: 20 };
	const base = makeSampleSnapshot();

	for (const kind of ["gruvbox-dark", "gruvbox-light", "system-dark", "system-light"] as const) {
		const theme = makeTheme(kind);
		const bg = hexToRgb(THEME_BG[kind]);
		const labelRgb = hexToRgb(theme.appearance === "dark" ? "#aaaaaa" : "#555555");
		const cases = [
			{ label: `${kind} · 180 cols (idle)`, cols: 180, snap: base },
			{
				label: `${kind} · 140 cols (active tool)`,
				cols: 140,
				snap: {
					...base,
					workspace: { ...base.workspace, status: { text: "bash", active: true } },
					live: { ...base.live, activeTools: [{ id: "1", name: "bash", startedAt: base.nowMs - 3200 }] },
				},
			},
			{ label: `${kind} · 110 cols (compact 5-zone)`, cols: 110, snap: base },
			{
				label: `${kind} · 90 cols (4-zone)`,
				cols: 90,
				snap: { ...base, workspace: { ...base.workspace, modelLabel: "gemini-4-neon" } },
			},
		];
		const rendered = cases.map((c) => ({ ...c, r: renderHudCanvas(c.cols, cell, theme, c.snap)! }));
		const sheetW = Math.max(...rendered.map((x) => x.r.widthPx)) + 40;
		const labelH = 34;
		const sheetH = rendered.reduce((acc, x) => acc + x.r.heightPx + labelH + 24, 24);
		const sheet = new Canvas(sheetW, sheetH);
		sheet.fillRoundedRect(0, 0, sheetW, sheetH, 0, bg, 1);

		let yOff = 20;
		for (const { label, r } of rendered) {
			sheet.drawText(label, 20, yOff, 16, 2, labelRgb, 0.9, 0.14);
			yOff += labelH;
			const src = decodePngPixels(r.pngBase64);
			const stride = r.widthPx * 4 + 1;
			for (let y = 0; y < r.heightPx; y++) {
				for (let x = 0; x < r.widthPx; x++) {
					const i = y * stride + 1 + x * 4;
					const a = src[i + 3]! / 255;
					if (a > 0) sheet.blend(20 + x, yOff + y, src[i]!, src[i + 1]!, src[i + 2]!, a);
				}
			}
			yOff += r.heightPx + 24;
		}
		writeFileSync(join(outDir, `${kind}.png`), sheet.toPngBuffer());
	}
});

test("HUD renders linked worktree badge distinctly when worktreeSlug is set", () => {
	const base = makeSampleSnapshot();
	const theme = makeTheme("gruvbox-dark");
	const normal = renderHudCanvas(120, { widthPx: 10, heightPx: 20 }, theme, base)!;
	const linked = renderHudCanvas(120, { widthPx: 10, heightPx: 20 }, theme, {
		...base,
		workspace: { ...base.workspace, worktreeSlug: "feat-wt" },
	})!;
	assert.ok(linked.pngBase64.length > 100);
	assert.notEqual(linked.pngBase64, normal.pngBase64);
});

test("measureSession counts >=20k cache misses (ignoring cold turn 1) and renders N miss indicator", () => {
	const entries = [
		// Turn 1: cold start (50k input, 0 cacheRead) -> not counted as a miss
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 50_000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
			},
		},
		// Turn 2: warm hit (1k input, 50k cacheRead) -> not a miss
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 1_000, output: 100, cacheRead: 50_000, cacheWrite: 0, cost: { total: 0.01 } },
			},
		},
		// Turn 3: 45k cache miss (prevPrompt=51k, cacheRead=6k -> missed=45k >= 20k)
		{
			type: "message",
			message: {
				role: "assistant",
				usage: { input: 46_000, output: 100, cacheRead: 6_000, cacheWrite: 0, cost: { total: 0.1 } },
			},
		},
	];
	const metrics = measureSession({ getEntries: () => entries } as never, undefined);
	assert.equal(metrics.cacheMisses, 1);
	assert.equal(metrics.cacheMissTokens, 45_000);

	const snap = makeSampleSnapshot();
	snap.metrics = metrics;
	const theme = makeTheme("gruvbox-dark");
	const fallback = renderTextTelemetry(120, theme, snap);
	assert.ok(fallback.includes("1 miss"), `expected '1 miss' in text fallback: ${fallback}`);

	const withMiss = renderHudCanvas(120, { widthPx: 10, heightPx: 20 }, theme, snap)!;
	const withoutMiss = renderHudCanvas(120, { widthPx: 10, heightPx: 20 }, theme, {
		...snap,
		metrics: { ...metrics, cacheMisses: 0, cacheMissTokens: 0 },
	})!;
	assert.notEqual(withMiss.pngBase64, withoutMiss.pngBase64);
});

test("/status-bar hud forces Kitty HUD in non-Kitty sessions (e.g. herdr-mobile) and /status-bar auto|text clears override", async () => {
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	let installedFactory: ((tui: unknown, theme: Theme, data: unknown) => { render(w: number): string[]; dispose?(): void }) | undefined;
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: unknown) => void) => handlers.set(event, fn),
		registerCommand: (name: string, cmd: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, cmd),
		getThinkingLevel: () => "medium",
		getSettings: () => ({ compaction: { enabled: true }, terminal: { showImages: true }, images: { blockImages: false } }),
		appendEntry: () => {},
	};
	extensionMod.default(pi as never);

	const ctx = {
		mode: "tui",
		model: sampleModel,
		getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
		sessionManager: {
			getCwd: () => process.cwd(),
			getSessionId: () => "s-herdr-mobile",
			getLeafId: () => "l-herdr-mobile",
			getSessionName: () => undefined,
			getEntries: () => [],
		},
		ui: {
			setFooter: (factory: typeof installedFactory) => {
				installedFactory = factory;
			},
			notify: () => {},
			onTerminalInput: () => () => {},
		},
	};
	const footerData = {
		getGitBranch: () => "main",
		onBranchChange: () => () => {},
		getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1,
	};

	const savedEnv: Record<string, string | undefined> = {
		TERM_PROGRAM: process.env.TERM_PROGRAM,
		TERM: process.env.TERM,
		PI_IMAGE_PROTOCOL: process.env.PI_IMAGE_PROTOCOL,
		KITTY_WINDOW_ID: process.env.KITTY_WINDOW_ID,
		GHOSTTY_RESOURCES_DIR: process.env.GHOSTTY_RESOURCES_DIR,
		WEZTERM_PANE: process.env.WEZTERM_PANE,
		ITERM_SESSION_ID: process.env.ITERM_SESSION_ID,
	};
	try {
		process.env.TERM_PROGRAM = "herdr-mobile";
		process.env.TERM = "xterm-256color";
		delete process.env.PI_IMAGE_PROTOCOL;
		delete process.env.KITTY_WINDOW_ID;
		delete process.env.GHOSTTY_RESOURCES_DIR;
		delete process.env.WEZTERM_PANE;
		delete process.env.ITERM_SESSION_ID;
		setCapabilityOverrides({});
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });

		handlers.get("session_start")?.({}, ctx);
		const writes: string[] = [];
		const mockTui = {
			imageProtocol: null as string | null,
			requestRender() {},
			terminal: { columns: 140, rows: 40, write: (s: string) => writes.push(s) },
		};
		const initial = installedFactory!(mockTui, makeTheme("gruvbox-dark"), footerData);
		assert.doesNotMatch(initial.render(140)[0]!, /\x1b_G/);
		assert.equal(writes.length, 0);
		initial.dispose?.();

		// Explicit /status-bar hud overrides images -> kitty, syncs TuiAltScreen.imageProtocol, and queries cell size.
		await commands.get("status-bar")!.handler("hud", ctx);
		assert.equal(getCapabilities().images, "kitty");
		const forced = installedFactory!(mockTui, makeTheme("gruvbox-dark"), footerData);
		assert.equal(mockTui.imageProtocol, "kitty");
		assert.deepEqual(writes, ["\x1b[16t\x1b[14t"]);
		const hudLines = forced.render(140);
		assert.equal(hudLines.length, 2);
		assert.match(hudLines[0]!, /\x1b_G/);

		// /status-bar text deletes the forced Kitty placement, restores tui.imageProtocol, and clears the override.
		writes.length = 0;
		await commands.get("status-bar")!.handler("text", ctx);
		assert.equal(mockTui.imageProtocol, null);
		assert.ok(writes.some((w) => w.includes("\x1b_Ga=d")), `expected Kitty image deletion on exit: ${JSON.stringify(writes)}`);
		assert.equal(getCapabilities().images, null);
		forced.dispose?.();

		// Re-forcing then switching back to /status-bar auto also restores auto-detected capabilities.
		await commands.get("status-bar")!.handler("hud", ctx);
		const forcedAgain = installedFactory!(mockTui, makeTheme("gruvbox-dark"), footerData);
		assert.match(forcedAgain.render(140)[0]!, /\x1b_G/);
		await commands.get("status-bar")!.handler("auto", ctx);
		assert.equal(getCapabilities().images, null);
		assert.equal(mockTui.imageProtocol, null);
		forcedAgain.dispose?.();
		const autoFooter = installedFactory!(mockTui, makeTheme("gruvbox-dark"), footerData);
		assert.doesNotMatch(autoFooter.render(140)[0]!, /\x1b_G/);
		autoFooter.dispose?.();
	} finally {
		for (const [key, val] of Object.entries(savedEnv)) {
			if (val === undefined) delete process.env[key];
			else process.env[key] = val;
		}
		setCapabilityOverrides({});
	}
});

test("session_shutdown and dispose delete the rendered Kitty HUD image", () => {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	let installedFactory: ((tui: unknown, theme: Theme, data: unknown) => { render(w: number): string[]; dispose?(): void }) | undefined;
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: unknown) => void) => handlers.set(event, fn),
		registerCommand: () => {},
		getThinkingLevel: () => "medium",
		getSettings: () => ({ compaction: { enabled: true }, terminal: { showImages: true }, images: { blockImages: false } }),
		appendEntry: () => {},
	};
	extensionMod.default(pi as never);

	const ctx = {
		mode: "tui",
		model: sampleModel,
		getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
		sessionManager: {
			getCwd: () => process.cwd(),
			getSessionId: () => "s-kitty-cleanup",
			getLeafId: () => "l-kitty-cleanup",
			getSessionName: () => undefined,
			getEntries: () => [],
		},
		ui: {
			setFooter: (factory: typeof installedFactory) => {
				installedFactory = factory;
			},
			notify: () => {},
			onTerminalInput: () => () => {},
		},
	};
	const footerData = {
		getGitBranch: () => "main",
		onBranchChange: () => () => {},
		getExtensionStatuses: () => new Map(),
		getAvailableProviderCount: () => 1,
	};

	try {
		setCapabilityOverrides({});
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });

		handlers.get("session_start")?.({}, ctx);
		const writes: string[] = [];
		const mockTui = {
			requestRender() {},
			terminal: { columns: 140, rows: 40, write: (s: string) => writes.push(s) },
		};

		// 1. session_shutdown deletes the rendered Kitty HUD image even if dispose() wasn't called.
		const footer1 = installedFactory!(mockTui, makeTheme("gruvbox-dark"), footerData);
		const line1 = footer1.render(140)[0]!;
		const id1 = /i=(\d+)/.exec(line1)?.[1];
		assert.ok(id1, `expected Kitty image id in ${line1}`);
		writes.length = 0;
		handlers.get("session_shutdown")?.({}, ctx);
		assert.deepEqual(writes, [`\x1b_Ga=d,d=I,i=${id1},q=2\x1b\\`]);
		// Subsequent dispose() does not double-delete.
		writes.length = 0;
		footer1.dispose?.();
		assert.deepEqual(writes, []);

		// 2. dispose() deletes the rendered Kitty HUD image on footer replacement.
		handlers.get("session_start")?.({}, ctx);
		const footer2 = installedFactory!(mockTui, makeTheme("gruvbox-dark"), footerData);
		const line2 = footer2.render(140)[0]!;
		const id2 = /i=(\d+)/.exec(line2)?.[1];
		assert.ok(id2, `expected Kitty image id in ${line2}`);
		writes.length = 0;
		footer2.dispose?.();
		assert.deepEqual(writes, [`\x1b_Ga=d,d=I,i=${id2},q=2\x1b\\`]);
	} finally {
		setCapabilityOverrides({});
	}
});

test("usage-footer publishes v1 Tern HUD snapshot when TERN_PANE is set and cleans up on shutdown", () => {
	const stateDir = mkdtempSync(join(tmpdir(), "pi-tern-hud-test-"));
	try {
		const path = resolveTernHudPath("64424509450", { XDG_STATE_HOME: stateDir });
		const snap = buildPiTernHudSnapshot({
			pid: 7777,
			paneId: "64424509450",
			nowMs: 1_700_000_000_000,
			cwd: "/home/aragao/projects/personal/nix",
			model: "gemini-4-neon",
			provider: "litellm",
			thinkingLevel: "high",
			sessionName: "pi-session",
			contextPercent: 41.26,
			contextTokens: 420_000,
			contextWindow: 1_048_576,
			metrics: {
				input: 120_000,
				output: 18_000,
				cacheRead: 1_800_000,
				cacheWrite: 10_000,
				cacheMisses: 0,
				cacheMissTokens: 0,
				totalTokens: 1_948_000,
				cost: 1.25,
				cacheSavingsUsd: 2.4,
				latestCacheHit: 95.4,
				overallCacheHit: 93.3,
				recentCacheHits: [91.2, 95.4],
				latestPrompt: { cacheRead: 95_000, input: 4_000, cacheWrite: 1_000, output: 1_200 },
				turns: 6,
				compactions: 1,
				toolCalls: 14,
				toolErrors: 0,
				recentTools: [],
				startedAtMs: 1_699_999_000_000,
			},
			pendingCostUsd: 0.15,
			live: {
				streaming: false,
				phase: "idle",
				liveTokPerSec: undefined,
				lastTokPerSec: 72.34,
				lastOutputTokens: 1_200,
				lastTtftMs: 1_850,
				recentRates: [60.2, 72.34],
				activeTools: [],
			},
			activeMs: 95_000,
			activeSinceMs: null,
		});

		assert.equal(snap.v, 1);
		assert.equal(snap.context.percent, 41.3);
		assert.equal(snap.session.costUsd, 1.4);
		assert.equal(snap.session.activeMs, 95_000);
		assert.equal(snap.throughput.avgTokPerSec, 66.3);
		assert.equal(snap.throughput.peakTokPerSec, 72.3);

		writePiTernHudSnapshotAtomic(path, snap);
		assert.equal(existsSync(path), true);
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(parsed.pid, 7777);
		assert.equal(parsed.session.costUsd, 1.4);

		assert.equal(removePiTernHudSnapshotIfOwned(path, 8888), false);
		assert.equal(existsSync(path), true);
		assert.equal(removePiTernHudSnapshotIfOwned(path, 7777), true);
		assert.equal(existsSync(path), false);
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});
