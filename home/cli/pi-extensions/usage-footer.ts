import type { Usage } from "@earendil-works/pi-ai";
import type { ContextUsage, ExtensionAPI, ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	allocateImageId, colorToRgb, getCapabilities, getCellDimensions, mixColors, renderImage, rgbColor,
	stripTerminalSequences, truncateToWidth, visibleWidth,
	type Color,
} from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { sep } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const number = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const count = (value: number) => number.format(value);
const percent = (value: number) => `${value.toFixed(1)}%`;
const MAX_SAMPLES = 18;
type Mode = "auto" | "text" | "native";
type Metrics = ReturnType<typeof measure>;

function measure(session: ExtensionContext["sessionManager"]) {
	const totals = { input: 0, output: 0, read: 0, write: 0, cost: 0 };
	let hit: number | undefined;
	const recentHits: number[] = [];
	for (const entry of session.getEntries()) {
		let usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "cost"> | undefined;
		if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") usage = entry.usage;
		if (entry.type === "message") {
			const { message } = entry;
			if (message.role === "assistant") {
				usage = message.usage;
				const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
				hit = prompt > 0 ? 100 * usage.cacheRead / prompt : undefined;
				if (hit !== undefined) {
					recentHits.push(hit);
					if (recentHits.length > MAX_SAMPLES) recentHits.shift();
				}
			} else if (message.role === "toolResult") usage = message.usage;
		}
		if (!usage) continue;
		totals.input += usage.input;
		totals.output += usage.output;
		totals.read += usage.cacheRead;
		totals.write += usage.cacheWrite;
		totals.cost += usage.cost.total;
	}
	return { ...totals, hit, recentHits };
}

function sanitize(value: string): string {
	return stripTerminalSequences(value).replace(/\p{Cc}/gu, " ");
}

function pngChunk(type: string, data: Buffer): Buffer {
	const chunk = Buffer.alloc(12 + data.length);
	chunk.writeUInt32BE(data.length, 0);
	chunk.write(type, 4, "ascii");
	data.copy(chunk, 8);
	chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
	return chunk;
}

/** Render one theme-colored gauge without spawning subprocesses or rasterizing text. */
function usageGraphic(width: number, height: number, theme: Theme, context: number | null, hits: number[], kind: "context" | "cache"): string {
	const pixels = Buffer.alloc((width * 4 + 1) * height);
	const paint = (left: number, top: number, right: number, bottom: number, color: Color, radius: number) => {
		if (right <= left || bottom <= top) return;
		const rgb = colorToRgb(color);
		radius = Math.min(radius, (right - left) / 2, (bottom - top) / 2);
		for (let y = top; y < bottom; y++) {
			const dy = Math.max(0, Math.abs(y + 0.5 - (top + bottom) / 2) - (bottom - top) / 2 + radius);
			for (let x = left; x < right; x++) {
				const dx = Math.max(0, Math.abs(x + 0.5 - (left + right) / 2) - (right - left) / 2 + radius);
				if (dx * dx + dy * dy > radius * radius) continue;
				const i = y * (width * 4 + 1) + x * 4 + 1;
				pixels[i] = rgb.r;
				pixels[i + 1] = rgb.g;
				pixels[i + 2] = rgb.b;
				pixels[i + 3] = 255;
			}
		}
	};
	const colors = theme.colors;
	const tone = colors[contextTone(context)];
	const track = mixColors(colors.toolSuccessBg, colors.muted, 0.25);
	const top = Math.floor(height * 0.24);
	const bottom = Math.ceil(height * 0.76);
	if (kind === "context") paint(0, top, width, bottom, track, height / 3);
	const filled = kind === "context" ? Math.round(width * Math.min(100, Math.max(0, context ?? 0)) / 100) : 0;
	const gradient = Array.from({ length: 24 }, (_, i) => mixColors(tone, colors.text, 0.32 * i / 23));
	for (let x = 0; x < filled; x++) {
		const edge = Math.min(x + 0.5, filled - x - 0.5);
		const radius = Math.min((bottom - top) / 2, filled / 2);
		const trim = Math.floor(radius - Math.sqrt(Math.max(0, radius ** 2 - Math.max(0, radius - edge) ** 2)));
		paint(x, top + trim, x + 1, bottom - trim, gradient[Math.floor(24 * x / filled)]!, 0);
	}
	if (kind === "cache" && hits.length) {
		const stride = width / MAX_SAMPLES;
		const historical = mixColors(track, colors.success, 0.72);
		const base = height - 2;
		paint(0, 1, width, height - 1, track, height / 4);
		for (const [i, hit] of hits.entries()) {
			const x = Math.floor((i + MAX_SAMPLES - hits.length) * stride) + 1;
			const right = Math.min(width - 1, x + Math.max(1, Math.floor(stride) - 2));
			const tall = Math.max(1, Math.round((height - 5) * Math.min(100, Math.max(0, hit)) / 100));
			paint(x, base - tall, right, base, i === hits.length - 1 ? colors.success : historical, 2);
		}
	}
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 6; // RGBA
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"), pngChunk("IHDR", header),
		pngChunk("IDAT", deflateSync(pixels)), pngChunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}

function contextTone(value: number | null): ThemeColor {
	return (value ?? 0) >= 90 ? "error" : (value ?? 0) >= 70 ? "warning" : "accent";
}

function sparkline(hits: number[], width: number, theme: Theme): string {
	const glyphs = "▁▂▃▄▅▆▇█";
	return theme.fg("success", hits.slice(-width).map((hit) => glyphs[Math.min(7, Math.max(0, Math.round(hit * 7 / 100)))]).join(""));
}

function styledLine(theme: Theme, label: string, value: string, tone: ThemeColor = "text"): string {
	return theme.fg("muted", label) + " " + theme.style(value, { fg: tone, bold: true });
}

function fit(text: string, width: number): string {
	return truncateToWidth(text, Math.max(0, width), "…");
}

function textMeter(value: number | null, width: number, theme: Theme, tone: ThemeColor): string {
	const fill = Math.round(width * Math.min(100, Math.max(0, value ?? 0)) / 100);
	return theme.fg(tone, "━".repeat(fill)) + theme.fg("borderMuted", "─".repeat(width - fill));
}

/** Keep the number selectable and accessible: it is terminal text on a colored bar. */
function cacheMeter(value: number, width: number, theme: Theme): string {
	const label = percent(value);
	const left = Math.floor((width - label.length) / 2);
	const content = " ".repeat(left) + label + " ".repeat(width - left - label.length);
	const fill = Math.round(width * Math.min(100, Math.max(0, value)) / 100);
	const filled = theme.colors.success;
	const track = mixColors(theme.colors.toolSuccessBg, theme.colors.muted, 0.25);
	const textColor = (background: Color) => {
		const { r, g, b } = colorToRgb(background);
		const linear = (v: number) => v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4;
		return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b) > 0.179 ? rgbColor(0, 0, 0) : rgbColor(255, 255, 255);
	};
	const foreground = [textColor(track), textColor(filled)];
	return [...content].map((character, i) => {
		const isFilled = i < fill;
		return theme.style(character, { fg: foreground[Number(isFilled)], bg: isFilled ? filled : track, bold: true });
	}).join("");
}

export default function (pi: ExtensionAPI) {
	let latest: ExtensionContext;
	let mode: Mode = "auto";
	const install = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		latest = ctx;
		if (mode === "native") return ctx.ui.setFooter(undefined);
		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsub = footerData.onBranchChange(() => tui.requestRender());
			const imageIds = { context: allocateImageId(), cache: allocateImageId() };
			let metricsCache: { sessionId: string; leaf: string | null; metrics: Metrics; context?: ContextUsage; model: ExtensionContext["model"] } | undefined;
			const imageCache: Partial<Record<"context" | "cache", { key: string; colors: Theme["colors"]; sequence: string | undefined }>> = {};
			return {
				dispose: unsub,
				invalidate() { delete imageCache.context; delete imageCache.cache; },
				render(width: number): string[] {
					if (width < 1) return [];
					const { sessionManager: session, model } = latest;
					const leaf = session.getLeafId();
					const sessionId = session.getSessionId();
					if (!metricsCache || metricsCache.leaf !== leaf || metricsCache.sessionId !== sessionId || metricsCache.model !== model) {
						metricsCache = { leaf, sessionId, model, metrics: measure(session), context: latest.getContextUsage() };
					}
					const { metrics, context } = metricsCache;
					const settings = pi.getSettings();
					const used = context?.percent ?? null;
					const tone = contextTone(used);
					const cap = context?.contextWindow ?? model?.contextWindow;
					const contextValue = cap ? (width >= 76 && context?.tokens != null
						? `${count(context.tokens)} / ${count(cap)} (${percent(used ?? 0)})`
						: `${used === null ? "?" : percent(used)} of ${count(cap)}`) : "—";
					const auto = settings.compaction?.enabled === false ? "manual" : "auto compact";
					const hit = metrics.hit === undefined || metrics.read + metrics.write === 0 ? "—" : percent(metrics.hit);
					const hits = hit === "—" ? [] : metrics.recentHits;
					const contextLabel = styledLine(theme, "Context", contextValue, tone);
					const separator = theme.fg("borderMuted", "  ·  ");
					const cwd = session.getCwd();
					const home = homedir();
					const branch = footerData.getGitBranch();
					const name = session.getSessionName();
					const location = sanitize((cwd === home || cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd) +
						(branch ? ` · ${branch}` : "") + (name ? ` · ${name}` : ""));
					const modelText = sanitize((model?.id ?? "No model") + (model?.reasoning ? ` · thinking ${pi.getThinkingLevel()}` : ""));
					const right = fit(theme.fg("muted", modelText), Math.floor(width * 0.57));
					const left = fit(theme.fg("muted", location), Math.max(0, width - visibleWidth(right) - 2));
					const lines = [left + " ".repeat(Math.max(0, width - visibleWidth(left) - visibleWidth(right))) + right];
					const statuses = [...footerData.getExtensionStatuses()].sort(([a], [b]) => a.localeCompare(b))
						.map(([, text]) => text.replace(/[\r\n\t]/g, " "));
					const graphic = (kind: "context" | "cache", cells: number): string | undefined => {
						if (mode !== "auto" || settings.terminal?.showImages === false || settings.images?.blockImages ||
							getCapabilities().images !== "kitty") return;
						const { widthPx, heightPx } = getCellDimensions();
						const cell = Math.max(1, Math.min(4, 720 / (cells * widthPx), 96 / heightPx));
						const w = Math.max(32, Math.round(cells * widthPx * cell));
						const h = Math.max(8, Math.round(heightPx * cell));
						const value = used === null ? null : Math.min(100, Math.max(0, Math.round(used * 2) / 2));
						const key = `${w}x${h}:${cells}:${widthPx}:${heightPx}:${kind === "context" ? value : hits.map(Math.round).join(",")}`;
						const colors = theme.colors;
						let cached = imageCache[kind];
						if (!cached || cached.key !== key || cached.colors !== colors) {
							const image = renderImage(usageGraphic(w, h, theme, value, hits, kind), { widthPx: w, heightPx: h },
								{ maxWidthCells: cells, maxHeightCells: 1, imageId: imageIds[kind], moveCursor: false });
							cached = imageCache[kind] = { key, colors, sequence: image?.sequence };
						}
						return cached.sequence;
					};
					const contextFull = contextLabel + separator + theme.fg("muted", auto);
					const contextText = visibleWidth(contextFull) + 16 <= width ? contextFull : contextLabel;
					lines.push(used !== null && cap && visibleWidth(contextText) + 16 <= width
						? contextText + "  " + (graphic("context", 14) ?? textMeter(used, 14, theme, tone)) : fit(contextText, width));
					const read = styledLine(theme, "Read", count(metrics.read));
					const write = styledLine(theme, "Write", count(metrics.write));
					const cacheTotals = theme.fg("muted", "Cache") + separator + read + separator + write;
					const shortTotals = theme.fg("muted", `Cache  R${count(metrics.read)}  W${count(metrics.write)}`);
					const barWidth = 12;
					const hitLabel = theme.fg("muted", "Hit ");
					const value = metrics.hit;
					const bar = value !== undefined && hit !== "—" ? cacheMeter(value, barWidth, theme) : theme.fg("muted", hit);
					const minimum = hitLabel + bar;
					const full = cacheTotals + separator + minimum;
					const compact = shortTotals + "  " + minimum;
					const prefix = visibleWidth(full) <= width ? full : visibleWidth(compact) <= width ? compact : theme.fg("muted", "Cache ") + minimum;
					const chartWidth = 10;
					const showHistory = hits.length > 0 && visibleWidth(prefix) + chartWidth + 2 <= width;
					lines.push(showHistory ? prefix + "  " + (graphic("cache", chartWidth) ??
						" ".repeat(Math.max(0, chartWidth - hits.length)) + sparkline(hits, chartWidth, theme)) : fit(prefix, width));
					const input = styledLine(theme, width >= 62 ? "Uncached in" : "In", count(metrics.input));
					const output = styledLine(theme, width >= 62 ? "Generated" : "Out", count(metrics.output));
					const sessionText = theme.fg("muted", "Session  ") + input + separator + output;
					const cost = metrics.cost ? separator + styledLine(theme, "Cost", `$${metrics.cost.toFixed(3)}`) : "";
					lines.push(fit(sessionText + (visibleWidth(sessionText + cost) <= width ? cost : ""), width));
					if (statuses.length) lines.push(fit(statuses.join(separator), width));
					return lines;
				},
			};
		});
	};
	pi.on("session_start", (_, ctx) => install(ctx));
	pi.on("model_select", (_, ctx) => { latest = ctx; });
	pi.on("thinking_level_select", (_, ctx) => { latest = ctx; });
	pi.on("message_end", (_, ctx) => { latest = ctx; });
	pi.registerCommand("usage-footer", {
		description: "Usage footer mode: auto (Kitty graphics), text, or native",
		handler: async (args, ctx) => {
			const next = args.trim();
			if (next !== "auto" && next !== "text" && next !== "native") {
				ctx.ui.notify(`Usage footer: ${mode}. Use /usage-footer auto, text, or native.`, "info");
				return;
			}
			mode = next;
			install(ctx);
		},
	});
}
