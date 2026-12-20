import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { allocateImageId, colorToRgb, getCapabilities, getCellDimensions, renderImage, stripTerminalSequences, truncateToWidth, type Component, type RgbColor, type TUI } from "@earendil-works/pi-tui";
import { crc32, deflateSync } from "node:zlib";

export type Status = "pending" | "active" | "done" | "blocked";
export interface Plan { title: string; groups: { name: string; steps: { text: string; status: Status }[] }[] }
export interface ActiveToolInfo { name: string; summary: string; startedAt: number }
export const clean = (s: string) => stripTerminalSequences(s).replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").replace(/\s+/gu, " ").trim();
export const stepsOf = (plan: Plan) => plan.groups.flatMap((g) => g.steps);
export const progress = (steps: { status: Status }[]) => `${steps.filter((s) => s.status === "done").length}/${steps.length}`;
export const isComplete = (plan: Plan) => stepsOf(plan).every((step) => step.status === "done");
export const hasProgress = (plan: Plan) => stepsOf(plan).some((step) => step.status === "done");
export const isGroupComplete = (group: Plan["groups"][number]) => group.steps.every((step) => step.status === "done");
export const isGroupActive = (group: Plan["groups"][number]) => group.steps.some((step) => step.status === "active" || step.status === "blocked");
export interface View {
	plan?: Plan;
	demo: boolean;
	folded: boolean;
	expandAll?: boolean;
	offset?: number;
	running: boolean;
	elapsed: number;
	calls: number;
	phase: string;
	activeTools?: readonly ActiveToolInfo[];
	nowMs?: number;
}
export type Action = "toggle" | "expand" | "clear" | "next" | "exit";
const statusIcon = { pending: "○", active: "◉", done: "✓", blocked: "!" };
const statusColor: Record<Status, ThemeColor> = { pending: "muted", active: "accent", done: "success", blocked: "warning" };

function formatShortElapsed(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const rem = s % 60;
	if (m < 60) return `${m}m${String(rem).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

/** Decide which group indices should render expanded (progressive disclosure once progress begins). */
export function selectExpandedGroups(plan: Plan, expandAll: boolean, maxExpandedLines = 10): Set<number> {
	const expanded = new Set<number>();
	if (expandAll || !hasProgress(plan)) {
		for (let i = 0; i < plan.groups.length; i++) expanded.add(i);
		return expanded;
	}
	let focusIdx = plan.groups.findIndex((g) => isGroupActive(g));
	if (focusIdx === -1) focusIdx = plan.groups.findIndex((g) => !isGroupComplete(g));
	for (let i = 0; i < plan.groups.length; i++) {
		const g = plan.groups[i]!;
		if (isGroupActive(g) || i === focusIdx) expanded.add(i);
	}
	// If upcoming (all-pending) groups also fit within the comfortable height budget, expand them too.
	let usedLines = 0;
	for (let i = 0; i < plan.groups.length; i++) {
		usedLines += expanded.has(i) ? 1 + plan.groups[i]!.steps.length : 1;
	}
	for (let i = 0; i < plan.groups.length; i++) {
		if (expanded.has(i) || isGroupComplete(plan.groups[i]!)) continue;
		const extra = plan.groups[i]!.steps.length;
		if (usedLines + extra <= maxExpandedLines) {
			expanded.add(i);
			usedLines += extra;
		}
	}
	return expanded;
}

const SPINNER_FRAMES = 16;
const SPINNER_COLS = 2;
const BRAILLE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const TWO_PI = Math.PI * 2;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Crisp HiDPI anti-aliased orbital ring spinner sprite, cached per frame. Pi owns placement and cleanup. */
function spinnerPng(frame: number, w: number, h: number, accent: RgbColor, highlight: RgbColor) {
	const stride = w * 4 + 1;
	const pixels = Buffer.alloc(stride * h);
	const cx = (w - 1) / 2;
	const cy = (h - 1) / 2;
	const minDim = Math.min(w, h);
	const radius = minDim * 0.285;
	const halfStroke = Math.max(1.4, minDim * 0.056);
	const feather = 1.1;
	const headAngle = (frame / SPINNER_FRAMES) * TWO_PI - Math.PI / 2;
	const sweep = Math.PI * 1.35;
	const hx = cx + Math.cos(headAngle) * radius;
	const hy = cy + Math.sin(headAngle) * radius;
	const glowSigma2 = 2 * (halfStroke * 2.2) ** 2;

	for (let y = 0; y < h; y++) {
		const rowOffset = y * stride + 1;
		const dy = y - cy;
		for (let x = 0; x < w; x++) {
			const dx = x - cx;
			const dist = Math.hypot(dx, dy);
			const ringDist = Math.abs(dist - radius) - halfStroke;
			const ringCov = clamp(0.5 - ringDist / feather, 0, 1);
			const trackA = ringCov * 0.16;

			let arcA = 0;
			let tipMix = 0;
			if (ringCov > 0 && dist > 0.001) {
				const theta = Math.atan2(dy, dx);
				const behind = ((headAngle - theta) % TWO_PI + TWO_PI) % TWO_PI;
				if (behind <= sweep) {
					const t = 1 - behind / sweep;
					arcA = ringCov * (0.06 + 0.94 * t ** 1.5);
					tipMix = Math.max(0, (t - 0.65) / 0.35) ** 1.6 * 0.38;
				}
			}

			const hdx = x - hx;
			const hdy = y - hy;
			const capDist = Math.hypot(hdx, hdy) - halfStroke;
			const capCov = clamp(0.5 - capDist / feather, 0, 1);
			const glowA = Math.exp(-(hdx * hdx + hdy * hdy) / glowSigma2) * 0.22;

			const coreA = Math.max(trackA, arcA, capCov);
			const alpha = clamp(coreA + glowA * (1 - coreA), 0, 1);
			if (alpha <= 0.003) continue;

			const mix = Math.max(tipMix, capCov * 0.38);
			const r = Math.round(accent.r + (highlight.r - accent.r) * mix);
			const g = Math.round(accent.g + (highlight.g - accent.g) * mix);
			const b = Math.round(accent.b + (highlight.b - accent.b) * mix);
			const i = rowOffset + x * 4;
			pixels[i] = r;
			pixels[i + 1] = g;
			pixels[i + 2] = b;
			pixels[i + 3] = Math.round(alpha * 255);
		}
	}

	const chunk = (name: string, data: Buffer) => {
		const b = Buffer.alloc(data.length + 12);
		b.writeUInt32BE(data.length, 0); b.write(name, 4, "ascii"); data.copy(b, 8);
		b.writeUInt32BE(crc32(b.subarray(4, b.length - 4)), b.length - 4);
		return b;
	};
	const hdr = Buffer.alloc(13); hdr.writeUInt32BE(w, 0); hdr.writeUInt32BE(h, 4); hdr[8] = 8; hdr[9] = 6;
	return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", hdr), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

export function panel(tui: TUI, theme: Theme, view: () => View, action: (a: Action) => void, scroll: (offset: number) => void, images: () => boolean, bounds: (start: number, max: number) => void): Component {
	let buttons: { y: number; x: number; end: number; action: Action }[] = [];
	let start = 0, max = 0;
	const sprites = new Map<number, { id: number; key: string; seq?: string; cols: number }>();
	return {
		invalidate() {},
		render(width) {
			buttons = [];
			const v = view();
			const paint = (s: string, color: ThemeColor, bold = false) => theme.style(s, { fg: color, bold });
			const { plan } = v;
			const out: string[] = [];
			if (width < 18) {
				start = max = 0; bounds(0, 0);
				const short = v.running ? v.phase : plan ? `Plan ${progress(stepsOf(plan))}` : "";
				return short ? [truncateToWidth(short, width, "…")] : [];
			}
			if (v.running || v.demo) {
				const s = Math.floor(v.elapsed / 1000);
				const frame = v.demo ? 4 : Math.floor(v.elapsed / 80) % SPINNER_FRAMES;
				const sep = paint(" · ", "dim");
				const timer = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
				const activeTools = v.activeTools ?? [];
				const primaryTool = activeTools[0];
				const extraTools = Math.max(0, activeTools.length - 1);
				const statusParts = v.demo
					? [paint("Preview", "text"), paint("no task running", "muted")]
					: primaryTool
						? [
							paint(`Waiting for ${primaryTool.name}${extraTools > 0 ? ` (+${extraTools})` : ""}`, "text"),
							paint(timer, "muted"),
							...(v.calls > 0 ? [paint(`${v.calls} ${v.calls === 1 ? "call" : "calls"}`, "muted")] : []),
						]
						: [
							paint(v.phase, "text"),
							paint(timer, "muted"),
							...(v.calls > 0 ? [paint(`${v.calls} tool ${v.calls === 1 ? "call" : "calls"}`, "muted")] : []),
						];
				const status = statusParts.join(sep);
				const escHint = !v.demo && width >= 44 ? paint("ESC", "dim", true) + paint(" stop", "dim") : "";
				const escW = escHint ? 8 : 0;

				let kittySeq: string | undefined;
				let kittyCols = SPINNER_COLS;
				if (width >= 24 && images() && getCapabilities().images === "kitty") {
					const cell = getCellDimensions();
					const accent = colorToRgb(theme.colors.accent);
					const highlight = colorToRgb(theme.colors.text);
					const w = clamp(Math.round(SPINNER_COLS * cell.widthPx * 3), 48, 128);
					const h = clamp(Math.round(cell.heightPx * 3), 48, 128);
					const key = `${w}x${h}/${accent.r},${accent.g},${accent.b}/${highlight.r},${highlight.g},${highlight.b}`;
					let sprite = sprites.get(frame);
					if (!sprite) { sprite = { id: allocateImageId(), key: "", cols: SPINNER_COLS }; sprites.set(frame, sprite); }
					if (sprite.key !== key) {
						const rendered = renderImage(
							spinnerPng(frame, w, h, accent, highlight),
							{ widthPx: w, heightPx: h },
							{ imageId: sprite.id, maxWidthCells: SPINNER_COLS, maxHeightCells: 1, moveCursor: false },
						);
						sprite.seq = rendered?.sequence;
						sprite.cols = rendered?.columns ?? SPINNER_COLS;
						sprite.key = key;
					}
					kittySeq = sprite.seq;
					kittyCols = sprite.cols;
				}
				if (kittySeq) {
					// Place the Kitty spinner at column 0 (`C=1`), then advance cursor past its cells
					// with CSI CUF so later text never writes over the image cells.
					const gap = 1;
					const avail = Math.max(1, width - kittyCols - gap);
					const leftBudget = escW ? Math.max(1, avail - escW - 2) : avail;
					const text = truncateToWidth(status, leftBudget, "…");
					const pad = escW ? Math.max(1, avail - stripTerminalSequences(text).length - escW) : 0;
					out.push(`${kittySeq}\x1b[${kittyCols + gap}C${text}${escHint ? " ".repeat(pad) + escHint : ""}\x1b[0m`);
				} else {
					const glyph = BRAILLE_FRAMES[v.demo ? 0 : Math.floor(v.elapsed / 80) % BRAILLE_FRAMES.length]!;
					const avail = Math.max(1, width - 2);
					const leftBudget = escW ? Math.max(1, avail - escW - 2) : avail;
					const text = truncateToWidth(status, leftBudget, "…");
					const pad = escW ? Math.max(1, avail - stripTerminalSequences(text).length - escW) : 0;
					out.push(`${paint(glyph, "accent")} ${text}${escHint ? " ".repeat(pad) + escHint : ""}`);
				}
				if (primaryTool && primaryTool.summary && width >= 28) {
					const now = v.nowMs ?? Date.now();
					const toolTimer = formatShortElapsed(now - primaryTool.startedAt);
					const timerW = toolTimer.length;
					const prefixText = paint(" └─ ", "borderMuted") + paint("▸ ", "accent");
					const summaryBudget = Math.max(4, width - 6 - timerW - 2);
					const summaryText = truncateToWidth(paint(primaryTool.summary, "muted"), summaryBudget, "…");
					const pad = Math.max(1, width - 6 - stripTerminalSequences(summaryText).length - timerW);
					out.push(`${prefixText}${summaryText}${" ".repeat(pad)}${paint(toolTimer, "dim")}`);
				}
			}
			if (!plan) { start = max = 0; bounds(0, 0); return out; }
			const all = stepsOf(plan);
			const inner = width - 4;
			const edge = (s: string) => theme.fg("borderMuted", s);
			const row = (s: string, active = false) => edge("│") + theme.bg(active ? "selectedBg" : "toolPendingBg", " " + truncateToWidth(s, inner, "…", true) + " ") + edge("│");
			out.push(edge("╭" + "─".repeat(width - 2) + "╮"));
			const button = (text: string, a: Action) => ({ text, action: a });
			const progressed = hasProgress(plan);
			const actions = [
				button(v.folded ? "Show" : "Hide", "toggle"),
				...(!v.folded && progressed ? [button(v.expandAll ? "Auto" : "All", "expand")] : []),
				...(v.demo ? [button("Next", "next"), button("Exit", "exit")] : [button("Clear", "clear")]),
			];
			const controls = width >= 42 ? actions.map((a) => a.text).join("  ") : "";
			const prefix = paint(v.folded ? "▸ " : "▾ ", "muted") + paint("Work Plan ", "toolTitle", true) + paint(progress(all), "muted");
			const labelWidth = inner - (controls ? controls.length + 2 : 0);
			const heading = truncateToWidth(prefix + paint(`  ·  ${plan.title}`, "muted"), labelWidth, "…", true);
			let x = 2 + labelWidth + 2;
			if (controls) for (const a of actions) { buttons.push({ y: out.length, x, end: x + a.text.length, action: a.action }); x += a.text.length + 2; }
			buttons.push({ y: out.length, x: 1, end: 2 + labelWidth, action: "toggle" });
			out.push(row(heading + (controls ? "  " + paint(controls, "muted") : "")));
			if (!v.folded) {
				out.push(edge("├" + "─".repeat(width - 2) + "┤"));
				const expandedGroups = selectExpandedGroups(plan, !!v.expandAll);
				const body: string[] = []; let firstActive = -1;
				for (let gi = 0; gi < plan.groups.length; gi++) {
					const group = plan.groups[gi]!;
					const isLastGroup = gi === plan.groups.length - 1;
					const branch = isLastGroup ? "└─ " : "├─ ";
					const childIndent = isLastGroup ? "   " : "│  ";
					const count = progress(group.steps);
					const doneGroup = isGroupComplete(group);
					const isExpanded = expandedGroups.has(gi);
					if (!isExpanded) {
						const icon = doneGroup ? paint("✓ ", "success") : paint("○ ", "muted");
						const label = truncateToWidth(group.name, Math.max(1, inner - count.length - 8), "…", true);
						body.push(row(edge(branch) + icon + paint(label, "muted") + paint(` · ${count}`, "dim")));
						continue;
					}
					const groupColor: ThemeColor = isGroupActive(group) ? "text" : "muted";
					const groupName = truncateToWidth(group.name, Math.max(1, inner - count.length - 6), "…", true);
					body.push(row(edge(branch) + paint(groupName, groupColor, true) + paint(` · ${count}`, "muted")));
					for (let si = 0; si < group.steps.length; si++) {
						const step = group.steps[si]!;
						const isLastStep = si === group.steps.length - 1;
						const stepBranch = isLastStep ? "└─ " : "├─ ";
						const active = step.status === "active";
						if (active && firstActive === -1) firstActive = body.length;
						const color = statusColor[step.status];
						body.push(row(
							edge(childIndent + stepBranch) +
							paint(`${statusIcon[step.status]} `, color, active) +
							paint(step.text, step.status === "done" ? "muted" : color, active),
							active,
						));
					}
				}
				const capacity = Math.max(1, Math.min(10, Math.floor(tui.terminal.rows / 3) - 2));
				max = Math.max(0, body.length - capacity);
				start = Math.max(0, Math.min(max, v.offset ?? Math.max(0, firstActive - 1)));
				out.push(...body.slice(start, start + capacity));
				if (max > 0) out.push(row(paint(`${start + 1}–${start + capacity}/${body.length}  ·  scroll or /work-plan up|down`, "muted")));
			} else { start = max = 0; }
			bounds(start, max);
			out.push(edge("╰" + "─".repeat(width - 2) + "╯"));
			return out;
		},
		handleMouse(event) {
			if (event.type === "wheel" && max > 0) {
				const next = Math.max(0, Math.min(max, start + (event.wheelDelta ?? 0)));
				if (next !== start) { scroll(next); return { handled: true }; }
			}
			if (event.type === "click" && event.button === "left") {
				const hit = buttons.find((b) => b.y === event.y && event.x >= b.x && event.x < b.end);
				if (hit) { action(hit.action); return { handled: true }; }
			}
		},
	};
}
