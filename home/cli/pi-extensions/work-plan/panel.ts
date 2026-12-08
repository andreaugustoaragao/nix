import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { allocateImageId, colorToRgb, getCapabilities, getCellDimensions, renderImage, stripTerminalSequences, truncateToWidth, type Component, type RgbColor, type TUI } from "@earendil-works/pi-tui";
import { crc32, deflateSync } from "node:zlib";

export type Status = "pending" | "active" | "done" | "blocked";
export interface Plan { title: string; groups: { name: string; steps: { text: string; status: Status }[] }[] }
export const clean = (s: string) => stripTerminalSequences(s).replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ").replace(/\s+/gu, " ").trim();
export const stepsOf = (plan: Plan) => plan.groups.flatMap((g) => g.steps);
export const progress = (steps: { status: Status }[]) => `${steps.filter((s) => s.status === "done").length}/${steps.length}`;
export const isComplete = (plan: Plan) => stepsOf(plan).every((step) => step.status === "done");
export interface View { plan?: Plan; demo: boolean; folded: boolean; offset?: number; running: boolean; elapsed: number; calls: number; phase: string }
export type Action = "toggle" | "clear" | "next" | "exit";
const statusIcon = { pending: "○", active: "◉", done: "✓", blocked: "!" };
const statusColor: Record<Status, ThemeColor> = { pending: "muted", active: "accent", done: "success", blocked: "warning" };

/** Tiny static LED sprites, cached per frame. Pi owns their placement and terminal cleanup. */
function ledPng(phase: number, { r, g, b }: RgbColor) {
	const w = 108, h = 20, stride = w * 4 + 1, pixels = Buffer.alloc(stride * h);
	for (let y = 2; y < h - 2; y++) for (let x = 1; x < w - 1; x++) {
		const pos = (x - 1) % 12;
		if (pos > 8 || ((y === 2 || y === h - 3) && (pos === 0 || pos === 8))) continue;
		const distance = Math.abs(Math.floor((x - 1) / 12) - phase);
		const a = [255, 200, 134, 68][distance] ?? 40;
		const i = y * stride + 1 + x * 4;
		pixels.set([r, g, b, a], i);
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
	const sprites = new Map<number, { id: number; key: string; seq?: string }>();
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
				const phase = v.demo ? 3 : Math.abs(8 - (Math.floor(v.elapsed / 160) % 16));
				const label = v.demo ? "Preview · no task running" : `${v.phase} · ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} · ${v.calls} tool ${v.calls === 1 ? "call" : "calls"}`;
				let led = paint(Array.from({ length: 9 }, (_, i) => Math.abs(i - phase) < 2 ? "▰" : "▱").join(""), "accent");
				if (width >= 36 && images() && getCapabilities().images === "kitty") {
					const cell = getCellDimensions(), accent = colorToRgb(theme.colors.accent);
					const key = `${cell.widthPx}/${cell.heightPx}/${accent.r},${accent.g},${accent.b}`;
					let sprite = sprites.get(phase);
					if (!sprite) { sprite = { id: allocateImageId(), key: "" }; sprites.set(phase, sprite); }
					if (sprite.key !== key) {
						sprite.seq = renderImage(ledPng(phase, accent), { widthPx: 108, heightPx: 20 }, { imageId: sprite.id, maxWidthCells: 10, maxHeightCells: 1, moveCursor: false })?.sequence;
						sprite.key = key;
					}
					led = sprite.seq ?? led;
				}
				// Anchor the Kitty image after the text: later cell writes must not erase it.
				out.push(truncateToWidth(paint(label, "muted"), width - 12, "…") + "  " + led);
			}
			if (!plan) { start = max = 0; bounds(0, 0); return out; }
			const all = stepsOf(plan);
			const inner = width - 4;
			const edge = (s: string) => theme.fg("borderMuted", s);
			const row = (s: string, active = false) => edge("│") + theme.bg(active ? "selectedBg" : "toolPendingBg", " " + truncateToWidth(s, inner, "…", true) + " ") + edge("│");
			out.push(edge("╭" + "─".repeat(width - 2) + "╮"));
			const button = (text: string, a: Action) => ({ text, action: a });
			const actions = [button(v.folded ? "Show" : "Hide", "toggle"), ...(v.demo ? [button("Next", "next"), button("Exit", "exit")] : [button("Clear", "clear")])];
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
				const body: string[] = []; let firstActive = -1;
				for (const group of plan.groups) {
					const count = progress(group.steps);
					const groupName = truncateToWidth(group.name.toUpperCase(), Math.max(1, inner - count.length - 2), "…", true);
					body.push(row(paint(groupName + "  " + count, "muted", true)));
					for (const step of group.steps) {
						const active = step.status === "active";
						if (active && firstActive === -1) firstActive = body.length;
						const color = statusColor[step.status];
						body.push(row(paint(` ${statusIcon[step.status]}  `, color, active) + paint(step.text, step.status === "done" ? "muted" : color, active), active));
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
