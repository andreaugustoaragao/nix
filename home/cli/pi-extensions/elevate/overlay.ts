/**
 * Theme-native floating Pi TUI modal for approving Linux privilege elevation
 * and collecting a masked PAM password directly inside Pi.
 *
 * Security invariants:
 * - Never renders plaintext password characters (masked `•` only).
 * - Maintains no undo stack or kill ring.
 * - Overwrites and clears internal password storage on submit, cancel, or dispose.
 * - Displays the entire POSIX-quoted command wrapped without truncation.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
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
import { formatShellArgv } from "./runner.ts";

export interface ElevatePromptSpec {
	argv: readonly string[];
	cwd: string;
	reason: string;
	attempt: number;
	maxAttempts: number;
	errorMessage?: string;
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export class ElevateOverlay implements Component, Focusable {
	focused = false;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly spec: ElevatePromptSpec;
	private readonly done: (password: Buffer | null) => void;
	private readonly chars: string[] = [];
	private localError: string | undefined;
	private inPaste = false;
	private pasteBuf = "";
	private settled = false;

	constructor(
		tui: TUI,
		theme: Theme,
		spec: ElevatePromptSpec,
		done: (password: Buffer | null) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.spec = spec;
		this.done = done;
		this.localError = spec.errorMessage;
	}

	private clearSecret(): void {
		this.chars.fill("");
		this.chars.length = 0;
		this.pasteBuf = "";
	}

	private finish(password: Buffer | null): void {
		if (this.settled) return;
		this.settled = true;
		this.clearSecret();
		this.done(password);
	}

	private appendText(text: string): void {
		const cleaned = text.replace(/[\r\n\x00]/g, "");
		if (!cleaned) return;
		for (const ch of cleaned) {
			const cp = ch.codePointAt(0) ?? 0;
			if (cp < 0x20 || cp === 0x7f) continue;
			if (this.chars.length < 4096) this.chars.push(ch);
		}
		this.localError = undefined;
	}

	handleInput(data: string): void {
		if (this.settled) return;

		// Bracketed paste (password managers / clipboard)
		if (data.includes(PASTE_START)) {
			this.inPaste = true;
			this.pasteBuf = "";
			data = data.replace(PASTE_START, "");
		}
		if (this.inPaste) {
			this.pasteBuf += data;
			const endIdx = this.pasteBuf.indexOf(PASTE_END);
			if (endIdx !== -1) {
				const pasted = this.pasteBuf.slice(0, endIdx);
				const rest = this.pasteBuf.slice(endIdx + PASTE_END.length);
				this.inPaste = false;
				this.pasteBuf = "";
				this.appendText(pasted);
				this.tui.requestRender();
				if (rest) this.handleInput(rest);
			}
			return;
		}

		if (isKeyRelease(data)) return;

		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			this.finish(null);
			return;
		}

		if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			if (this.chars.length === 0) {
				this.localError = "Enter your password to approve, or press Esc to deny.";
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
			if (this.chars.length > 0) {
				this.clearSecret();
				this.localError = undefined;
				this.tui.requestRender();
			}
			return;
		}

		// Kitty keyboard protocol printable key or plain UTF-8 printable input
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

	invalidate(): void {
		// Stateless per-frame render directly against active `theme`.
	}

	dispose(): void {
		this.clearSecret();
	}

	render(width: number): string[] {
		const t = this.theme;
		const outerW = Math.max(24, width);
		const innerW = Math.max(18, outerW - 4);
		const border = (s: string) => t.fg("warning", s);
		const bgLine = (content: string) => {
			const clipped = truncateToWidth(content, innerW, "…");
			const pad = Math.max(0, innerW - visibleWidth(clipped));
			const body = " " + clipped + " ".repeat(pad) + " ";
			return border("│") + t.bg("toolPendingBg", body) + border("│");
		};

		const titleLeft = t.style(" PRIVILEGE ELEVATION ", { fg: "warning", bold: true });
		const titleRight = t.fg("dim", ` root · attempt ${this.spec.attempt}/${this.spec.maxAttempts} `);
		const topFill = Math.max(0, outerW - 2 - visibleWidth(titleLeft) - visibleWidth(titleRight));
		const topBorder = border("╭") + titleLeft + border("─".repeat(topFill)) + titleRight + border("╮");
		const bottomBorder = border("╰" + "─".repeat(outerW - 2) + "╯");
		const divider = border("├" + "─".repeat(outerW - 2) + "┤");

		const lines: string[] = [topBorder, bgLine("")];

		const pushField = (label: string, value: string, valueColor: "text" | "muted" | "accent") => {
			const prefix = t.fg("muted", `${label.padEnd(9)} `);
			const prefixW = visibleWidth(prefix);
			const contentW = Math.max(10, innerW - prefixW);
			const wrapped = wrapTextWithAnsi(t.fg(valueColor, value), contentW);
			for (let i = 0; i < wrapped.length; i++) {
				const lead = i === 0 ? prefix : " ".repeat(prefixW);
				lines.push(bgLine(lead + wrapped[i]!));
			}
		};

		pushField("Reason", this.spec.reason, "text");
		pushField("Directory", this.spec.cwd, "muted");
		pushField("Command", formatShellArgv(this.spec.argv), "accent");

		lines.push(bgLine(""));
		lines.push(divider);
		lines.push(bgLine(""));

		const promptLabel = t.fg("muted", "Password  ");
		const maxDots = Math.max(8, innerW - visibleWidth(promptLabel) - 4);
		const shownDots =
			this.chars.length <= maxDots
				? "•".repeat(this.chars.length)
				: "…" + "•".repeat(Math.max(1, maxDots - 1));
		const cursor = this.focused ? CURSOR_MARKER + t.fg("accent", "▌") : "";
		const maskedField =
			this.chars.length > 0
				? t.fg("text", shownDots) + cursor
				: cursor + t.fg("dim", "type password to approve");
		lines.push(bgLine(promptLabel + maskedField));

		if (this.localError) {
			lines.push(bgLine(""));
			for (const errLine of wrapTextWithAnsi(t.fg("error", this.localError), innerW)) {
				lines.push(bgLine(errLine));
			}
		}

		lines.push(bgLine(""));
		lines.push(bgLine(t.fg("dim", "Enter approve & run · Ctrl+U clear · Esc deny")));
		lines.push(bottomBorder);
		return lines;
	}
}
