/**
 * Theme-native floating Pi TUI modals for Tyler Agent Vault management.
 *
 * Security invariants:
 * - Secret fields render masked `•` bullets only (never plaintext).
 * - No undo stack or kill ring on secret buffers.
 * - Secret character arrays are overwritten and cleared on submit, cancel, or dispose.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { appendVaultText } from "../../tyler-vault-ext/vault-core.ts";
import {
	CURSOR_MARKER,
	decodePrintableKey,
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
	type Component,
	type Focusable,
	type TUI,
} from "@earendil-works/pi-tui";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

// Terminal reads can split the closing delimiter. Consume the whole paste
// before validating it; never interpret pasted tabs or Enter as form actions.
class VaultPaste {
	private pending: string | undefined;
	private overflow = false;

	clear(): void {
		this.pending = undefined;
		this.overflow = false;
	}

	consume(data: string, append: (text: string | null) => void): boolean {
		if (this.pending === undefined) {
			if (!data.startsWith(PASTE_START)) return false;
			this.pending = "";
			data = data.slice(PASTE_START.length);
		}
		this.pending += data;
		const end = this.pending.indexOf(PASTE_END);
		if (end < 0) {
			if (this.pending.length > 8192 + PASTE_END.length) {
				this.overflow = true;
				this.pending = this.pending.slice(1 - PASTE_END.length);
			}
			return true;
		}
		const text = this.overflow ? null : this.pending.slice(0, end);
		this.clear();
		append(text);
		return true;
	}
}

function renderBoxFrame(
	t: Theme,
	width: number,
	titleLeft: string,
	titleRight: string,
	bodyFn: (innerW: number, bgLine: (content: string) => string) => void,
	footer: string,
): string[] {
	const outerW = Math.max(28, width);
	const innerW = Math.max(22, outerW - 4);
	const border = (s: string) => t.fg("accent", s);
	const bgLine = (content: string) => {
		const clipped = truncateToWidth(content, innerW, "…");
		const pad = Math.max(0, innerW - visibleWidth(clipped));
		return border("│") + t.bg("toolPendingBg", " " + clipped + " ".repeat(pad) + " ") + border("│");
	};
	const topFill = Math.max(0, outerW - 2 - visibleWidth(titleLeft) - visibleWidth(titleRight));
	const top = border("╭") + titleLeft + border("─".repeat(topFill)) + titleRight + border("╮");
	const bottom = border("╰" + "─".repeat(outerW - 2) + "╯");
	const lines: string[] = [top, bgLine("")];
	bodyFn(innerW, (content: string) => {
		lines.push(bgLine(content));
		return "";
	});
	lines.push(bgLine(""));
	lines.push(border("├" + "─".repeat(outerW - 2) + "┤"));
	lines.push(bgLine(t.fg("dim", footer)));
	lines.push(bottom);
	return lines;
}

export interface VaultMaskedSpec {
	title: string;
	profile: string;
	label: string;
	reason: string;
	errorMessage?: string;
	signal?: AbortSignal;
}

export class VaultMaskedOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly spec: VaultMaskedSpec;
	private readonly done: (secret: Buffer | null) => void;
	private readonly chars: string[] = [];
	private invalidInput = false;
	private localError: string | undefined;
	private readonly paste = new VaultPaste();
	private settled = false;
	private readonly onAbort = () => this.finish(null);

	constructor(tui: TUI, theme: Theme, spec: VaultMaskedSpec, done: (secret: Buffer | null) => void) {
		this.tui = tui;
		this.theme = theme;
		this.spec = spec;
		this.done = done;
		this.localError = spec.errorMessage;
		spec.signal?.addEventListener("abort", this.onAbort, { once: true });
		if (spec.signal?.aborted) queueMicrotask(this.onAbort);
	}

	private clearSecret(): void {
		this.chars.fill("");
		this.chars.length = 0;
		this.paste.clear();
	}

	private finish(secret: Buffer | null): void {
		if (this.settled) return;
		this.settled = true;
		this.spec.signal?.removeEventListener("abort", this.onAbort);
		this.clearSecret();
		this.done(secret);
	}

	private appendText(text: string | null): void {
		if (!this.invalidInput) {
			this.localError = appendVaultText(this.chars, text);
			this.invalidInput = Boolean(this.localError);
		}
	}

	handleInput(data: string): void {
		if (this.settled) return;
		if (this.paste.consume(data, (text) => {
			this.appendText(text);
			this.tui.requestRender();
		})) return;
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.finish(null);
			return;
		}
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			if (this.invalidInput) return;
			if (this.chars.length === 0) {
				this.localError = `Enter ${this.spec.label.toLowerCase()}, or press Esc to cancel.`;
				this.tui.requestRender();
				return;
			}
			const buf = Buffer.from(this.chars.join(""), "utf8");
			this.finish(buf);
			return;
		}
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\x08") {
			if (this.chars.length > 0) {
				this.chars[this.chars.length - 1] = "";
				this.chars.pop();
				this.localError = undefined;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "ctrl+u") || matchesKey(data, "ctrl+w")) {
			if (this.chars.length > 0 || this.invalidInput) {
				this.invalidInput = false;
				this.clearSecret();
				this.localError = undefined;
				this.tui.requestRender();
			}
			return;
		}
		const decoded = decodePrintableKey(data);
		if (decoded !== undefined) {
			this.appendText(decoded);
			this.tui.requestRender();
			return;
		}
		if (!data.startsWith("\x1b")) {
			this.appendText(data);
			this.tui.requestRender();
		}
	}

	invalidate(): void {}
	dispose(): void {
		this.spec.signal?.removeEventListener("abort", this.onAbort);
		this.clearSecret();
	}

	render(width: number): string[] {
		const t = this.theme;
		const titleLeft = t.style(` ${this.spec.title.toUpperCase()} `, { fg: "accent", bold: true });
		const titleRight = t.fg("dim", ` ${this.spec.profile} `);
		return renderBoxFrame(
			t,
			width,
			titleLeft,
			titleRight,
			(innerW, add) => {
				for (const line of wrapTextWithAnsi(t.fg("text", this.spec.reason), innerW)) {
					add(line);
				}
				add("");
				const maxDots = Math.max(8, Math.min(44, innerW - this.spec.label.length - 6));
				const dots =
					this.chars.length <= maxDots
						? "•".repeat(this.chars.length)
						: `…${"•".repeat(Math.max(1, maxDots - 1))}`;
				const value =
					this.chars.length > 0
						? t.fg("text", dots) + (this.focused ? CURSOR_MARKER : "") + t.fg("accent", "▌")
						: (this.focused ? CURSOR_MARKER : "") + t.fg("accent", "▌") + t.fg("dim", `type ${this.spec.label.toLowerCase()}`);
				add(t.fg("muted", `${this.spec.label}: `) + value);
				if (this.localError) {
					add("");
					add(t.fg("error", this.localError));
				}
			},
			"Enter submit · Ctrl+U clear · Esc cancel",
		);
	}
}

export interface VaultConfirmSpec {
	title: string;
	profile: string;
	message: string;
	confirmLabel?: string;
}

export class VaultConfirmOverlay implements Component, Focusable {
	focused = false;
	private readonly theme: Theme;
	private readonly spec: VaultConfirmSpec;
	private readonly done: (confirmed: boolean) => void;
	private settled = false;

	constructor(_tui: TUI, theme: Theme, spec: VaultConfirmSpec, done: (confirmed: boolean) => void) {
		this.theme = theme;
		this.spec = spec;
		this.done = done;
	}

	private finish(confirmed: boolean): void {
		if (this.settled) return;
		this.settled = true;
		this.done(confirmed);
	}

	handleInput(data: string): void {
		if (this.settled || isKeyRelease(data)) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "n" || data === "N") {
			this.finish(false);
			return;
		}
		if (matchesKey(data, "enter") || data === "\r" || data === "\n" || data === "y" || data === "Y") {
			this.finish(true);
		}
	}

	invalidate(): void {}
	dispose(): void {}

	render(width: number): string[] {
		const t = this.theme;
		const titleLeft = t.style(` ${this.spec.title.toUpperCase()} `, { fg: "warning", bold: true });
		const titleRight = t.fg("dim", ` ${this.spec.profile} `);
		return renderBoxFrame(
			t,
			width,
			titleLeft,
			titleRight,
			(innerW, add) => {
				for (const line of wrapTextWithAnsi(t.fg("text", this.spec.message), innerW)) {
					add(line);
				}
			},
			`Enter/y ${this.spec.confirmLabel ?? "confirm"} · Esc/n cancel`,
		);
	}
}

export interface VaultSelectOption {
	value: string;
	label: string;
	detail?: string;
}

export interface VaultSelectSpec {
	ready?: AbortSignal;
	signal?: AbortSignal;
	title: string;
	profile: string;
	prompt?: string;
	options: VaultSelectOption[];
}

export class VaultSelectOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly spec: VaultSelectSpec;
	private readonly done: (value: string | null) => void;
	private idx = 0;
	private settled = false;

	private readonly onReady = () => this.finish("check");
	private readonly onAbort = () => this.finish(null);

	constructor(tui: TUI, theme: Theme, spec: VaultSelectSpec, done: (value: string | null) => void) {
		this.tui = tui;
		this.theme = theme;
		this.spec = spec;
		this.done = done;
		spec.ready?.addEventListener("abort", this.onReady, { once: true });
		spec.signal?.addEventListener("abort", this.onAbort, { once: true });
		if (spec.signal?.aborted) queueMicrotask(this.onAbort);
		else if (spec.ready?.aborted) queueMicrotask(this.onReady);
	}

	private finish(value: string | null): void {
		if (this.settled) return;
		this.dispose();
		this.done(value);
	}

	handleInput(data: string): void {
		if (this.settled || isKeyRelease(data)) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.finish(null);
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			if (this.spec.options.length > 0) {
				this.idx = (this.idx - 1 + this.spec.options.length) % this.spec.options.length;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			if (this.spec.options.length > 0) {
				this.idx = (this.idx + 1) % this.spec.options.length;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			const opt = this.spec.options[this.idx];
			this.finish(opt ? opt.value : null);
		}
	}

	invalidate(): void {}
	dispose(): void {
		this.settled = true;
		this.spec.ready?.removeEventListener("abort", this.onReady);
		this.spec.signal?.removeEventListener("abort", this.onAbort);
	}

	render(width: number): string[] {
		const t = this.theme;
		const titleLeft = t.style(` ${this.spec.title.toUpperCase()} `, { fg: "accent", bold: true });
		const titleRight = t.fg("dim", ` ${this.spec.profile} `);
		return renderBoxFrame(
			t,
			width,
			titleLeft,
			titleRight,
			(innerW, add) => {
				if (this.spec.prompt) {
					for (const line of wrapTextWithAnsi(t.fg("muted", this.spec.prompt), innerW)) {
						add(line);
					}
					add("");
				}
				const maxRows = 12;
				const start = Math.max(0, Math.min(this.idx - Math.floor(maxRows / 2), this.spec.options.length - maxRows));
				const visible = this.spec.options.slice(start, start + maxRows);
				for (let i = 0; i < visible.length; i++) {
					const opt = visible[i]!;
					const active = start + i === this.idx;
					const prefix = active ? t.fg("accent", "▸ ") : "  ";
					const label = active ? t.style(opt.label, { fg: "accent", bold: true }) : t.fg("text", opt.label);
					const detail = opt.detail ? t.fg("dim", ` — ${opt.detail}`) : "";
					add(prefix + label + detail);
				}
			},
			"↑/↓ or j/k move · Enter select · Esc cancel",
		);
	}
}

export interface VaultFormField {
	name: string;
	label: string;
	secret?: boolean;
	required?: boolean;
	defaultValue?: string;
}

export interface VaultFormSpec {
	title: string;
	profile: string;
	description?: string;
	fields: VaultFormField[];
}

export class VaultFormOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly spec: VaultFormSpec;
	private readonly done: (values: Record<string, string> | null) => void;
	private readonly buffers: string[][];
	private fieldIdx = 0;
	private readonly paste = new VaultPaste();
	private readonly invalid = new Map<number, string>();
	private localError: string | undefined;
	private settled = false;

	constructor(
		tui: TUI,
		theme: Theme,
		spec: VaultFormSpec,
		done: (values: Record<string, string> | null) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.spec = spec;
		this.done = done;
		this.buffers = spec.fields.map((f) => (f.defaultValue ? [...f.defaultValue] : []));
	}

	private clearAll(): void {
		this.paste.clear();
		this.invalid.clear();
		for (const buf of this.buffers) {
			buf.fill("");
			buf.length = 0;
		}
	}

	private finish(values: Record<string, string> | null): void {
		if (this.settled) return;
		this.settled = true;
		this.clearAll();
		this.done(values);
	}

	private append(text: string | null): void {
		const buf = this.buffers[this.fieldIdx];
		if (!buf) return;
		this.localError = this.invalid.get(this.fieldIdx) ?? appendVaultText(buf, text);
		if (this.localError) this.invalid.set(this.fieldIdx, this.localError);
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (this.settled) return;
		if (this.paste.consume(data, (text) => this.append(text))) return;
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.finish(null);
			return;
		}
		if (matchesKey(data, "tab") || matchesKey(data, "down")) {
			this.fieldIdx = (this.fieldIdx + 1) % Math.max(1, this.spec.fields.length);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "shift+tab") || matchesKey(data, "up")) {
			this.fieldIdx = (this.fieldIdx - 1 + this.spec.fields.length) % Math.max(1, this.spec.fields.length);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			for (let i = 0; i < this.spec.fields.length; i++) {
				const f = this.spec.fields[i]!;
				if (this.invalid.has(i) || (f.required && this.buffers[i]!.length === 0)) {
					this.fieldIdx = i;
					this.localError = this.invalid.get(i) ?? `${f.label} is required.`;
					this.tui.requestRender();
					return;
				}
			}
			const result: Record<string, string> = {};
			for (let i = 0; i < this.spec.fields.length; i++) {
				result[this.spec.fields[i]!.name] = this.buffers[i]!.join("");
			}
			const confirm = this.spec.fields.findIndex((f) => f.name === "confirm_password");
			if (confirm >= 0 && result.password !== result.confirm_password) {
				this.fieldIdx = confirm;
				this.buffers[confirm]!.fill("");
				this.buffers[confirm]!.length = 0;
				this.localError = "Passwords differ. Confirm again or Shift+Tab to edit.";
				this.tui.requestRender();
				return;
			}
			this.finish(result);
			return;
		}
		const buf = this.buffers[this.fieldIdx];
		if (!buf) return;
		if (matchesKey(data, "backspace") || data === "\x7f" || data === "\x08") {
			if (buf.length > 0) {
				buf[buf.length - 1] = "";
				buf.pop();
				this.localError = undefined;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesKey(data, "ctrl+u")) {
			this.invalid.delete(this.fieldIdx);
			buf.fill("");
			buf.length = 0;
			this.localError = undefined;
			this.tui.requestRender();
			return;
		}
		const decoded = decodePrintableKey(data) ?? (!data.startsWith("\x1b") ? data : undefined);
		if (decoded) this.append(decoded);
	}

	invalidate(): void {}
	dispose(): void {
		this.clearAll();
	}

	render(width: number): string[] {
		const t = this.theme;
		const titleLeft = t.style(` ${this.spec.title.toUpperCase()} `, { fg: "accent", bold: true });
		const titleRight = t.fg("dim", ` ${this.spec.profile} `);
		return renderBoxFrame(
			t,
			width,
			titleLeft,
			titleRight,
			(innerW, add) => {
				if (this.spec.description) {
					for (const line of wrapTextWithAnsi(t.fg("muted", this.spec.description), innerW)) {
						add(line);
					}
					add("");
				}
				for (let i = 0; i < this.spec.fields.length; i++) {
					const f = this.spec.fields[i]!;
					const buf = this.buffers[i]!;
					const active = i === this.fieldIdx;
					const shown = f.secret ? `${buf.length ? `(${buf.length}) ` : ""}${"•".repeat(Math.min(buf.length, 24))}` : buf.join("");
					const label = (active ? t.fg("accent", "▸ ") : "  ") + t.fg("muted", `${f.label}: `);
					const val = t.fg("text", shown) + (active ? t.fg("accent", "▌") : "");
					add(label + val);
				}
				if (this.localError) {
					add("");
					add(t.fg("error", this.localError));
				}
			},
			"Tab next field · Enter submit · Ctrl+U clear · Esc cancel",
		);
	}
}
