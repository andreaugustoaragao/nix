/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Theme-native floating OMP TUI modal and tool renderers for Linux privilege elevation.
 *
 * Security invariants:
 * - Never renders plaintext password characters (masked `•` only).
 * - Maintains no undo stack or kill ring.
 * - Overwrites and clears internal password storage on submit, cancel, or cleanup.
 * - Displays the entire POSIX-quoted command wrapped without truncation.
 */

import type { AgentToolResult, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { onCleanup, signal, type KeyEvent, type PasteEvent } from "@oh-my-pi/pi-tui";
import { formatShellArgv } from "./runner.ts";

export interface ElevatePromptSpec {
	argv: readonly string[];
	cwd: string;
	reason: string;
	attempt: number;
	maxAttempts: number;
	errorMessage?: string;
}

export interface ElevationDetails {
	status: "ok" | "failed" | "denied" | "auth_failed" | "unavailable";
	argv: string[];
	cwd: string;
	exitCode?: number | null;
	wallTimeSec?: number;
	truncated?: boolean;
	fullOutputPath?: string;
}

export interface ElevateInputState {
	readonly chars: string[];
	charCount: () => number;
	errorMsg: () => string | undefined;
	handleKey: (key: KeyEvent) => boolean;
	handlePaste: (paste: PasteEvent) => boolean;
	clearSecret: () => void;
}

/**
 * Pure key/paste controller for the password prompt, keeping plaintext characters
 * strictly inside `chars` (zeroed on submit, cancel, or cleanup) and exposing
 * only masked count + error state via reactive signals.
 */
export function createElevateInputController(
	initialError: string | undefined,
	done: (password: Buffer | null) => void,
): ElevateInputState {
	const chars: string[] = [];
	const charCount = signal(0);
	const errorMsg = signal<string | undefined>(initialError);
	let settled = false;

	const clearSecret = () => {
		chars.fill("");
		chars.length = 0;
		charCount.set(0);
	};

	const finish = (password: Buffer | null) => {
		if (settled) return;
		settled = true;
		clearSecret();
		done(password);
	};

	const appendText = (text: string) => {
		const cleaned = text.replace(/[\r\n\x00]/g, "");
		if (!cleaned) return;
		for (const ch of cleaned) {
			const cp = ch.codePointAt(0) ?? 0;
			if (cp < 0x20 || cp === 0x7f) continue;
			if (chars.length < 4096) chars.push(ch);
		}
		charCount.set(chars.length);
		errorMsg.set(undefined);
	};

	const handleKey = (key: KeyEvent): boolean => {
		if (settled) return true;
		if (key.kind === "release") return true;

		if (key.id === "escape" || key.id === "ctrl+c") {
			finish(null);
			return true;
		}

		if (key.id === "enter" || key.id === "return") {
			if (chars.length === 0) {
				errorMsg.set("Enter your password to approve, or press Esc to deny.");
				return true;
			}
			const buf = Buffer.from(chars.join(""), "utf8");
			finish(buf);
			return true;
		}

		if (key.id === "backspace") {
			if (chars.length > 0) {
				chars[chars.length - 1] = "";
				chars.pop();
				charCount.set(chars.length);
				errorMsg.set(undefined);
			}
			return true;
		}

		if (key.id === "ctrl+u" || key.id === "ctrl+w") {
			if (chars.length > 0) {
				clearSecret();
				errorMsg.set(undefined);
			}
			return true;
		}

		if (key.text && key.text.length > 0) {
			appendText(key.text);
			return true;
		}

		return true;
	};

	const handlePaste = (paste: PasteEvent): boolean => {
		if (settled) return true;
		appendText(paste.text);
		return true;
	};

	return {
		chars,
		charCount,
		errorMsg,
		handleKey,
		handlePaste,
		clearSecret,
	};
}

/** Build the `@oh-my-pi/pi-tui` overlay node tree for `ctx.ui.custom(..., { overlay: true })`. */
export function createElevateOverlayView(
	ui: ExtensionUiHost,
	spec: ElevatePromptSpec,
	done: (password: Buffer | null) => void,
) {
	const ctrl = createElevateInputController(spec.errorMessage, done);
	onCleanup(() => ctrl.clearSecret());

	return (
		<col onKey={ctrl.handleKey} onPaste={ctrl.handlePaste}>
			<card
				tone="warning"
				head={[
					{ t: "PRIVILEGE ELEVATION", s: "warning strong" },
					{ t: ` · root · attempt ${spec.attempt}/${spec.maxAttempts}`, s: "dim" },
				]}
			>
				<col>
					<text spans={[{ t: "Reason    ", s: "muted" }, { t: spec.reason, s: "text" }]} />
					<text spans={[{ t: "Directory ", s: "muted" }, { t: spec.cwd, s: "muted" }]} />
					<text spans={[{ t: "Command   ", s: "muted" }, { t: formatShellArgv(spec.argv), s: "accent" }]} />
					<spacer size="xs" />
					<rule />
					<spacer size="xs" />
					<text
						spans={() => {
							const count = ctrl.charCount();
							const maxDots = Math.max(8, Math.min(48, ui.size().columns - 20));
							const shownDots =
								count <= maxDots ? "•".repeat(count) : `…${"•".repeat(Math.max(1, maxDots - 1))}`;
							const spans: Array<{ t: string; s?: string }> = [{ t: "Password  ", s: "muted" }];
							if (count > 0) {
								spans.push({ t: shownDots, s: "text" });
								spans.push({ t: "▌", s: "accent" });
							} else {
								spans.push({ t: "▌", s: "accent" });
								spans.push({ t: "type password to approve", s: "dim" });
							}
							return spans;
						}}
					/>
					{() => {
						const msg = ctrl.errorMsg();
						return msg ? (
							<col>
								<spacer size="xs" />
								<text spans={[{ t: msg, s: "error" }]} />
							</col>
						) : null;
					}}
					<spacer size="xs" />
					<text spans={[{ t: "Enter approve & run · Ctrl+U clear · Esc deny", s: "dim" }]} />
				</col>
			</card>
		</col>
	);
}

export function renderElevateCall(args: Record<string, unknown>) {
	const cmd = Array.isArray(args.argv) ? formatShellArgv(args.argv.map(String)) : "";
	const reason = typeof args.reason === "string" ? args.reason : "";
	return (
		<col>
			<text spans={[{ t: "elevate ", s: "warning strong" }, { t: cmd, s: "text" }]} />
			{reason ? <text spans={[{ t: `  ${reason}`, s: "dim" }]} /> : null}
		</col>
	);
}

export function renderElevateResult(
	result: AgentToolResult<ElevationDetails>,
	options: { expanded: boolean; isPartial: boolean },
) {
	const first = result.content[0];
	const body = first && first.type === "text" ? first.text : "";

	if (options.isPartial) {
		const preview = body ? body.split("\n").slice(-6).join("\n") : "Running…";
		return (
			<col>
				<text spans={[{ t: "Running as root…", s: "warning" }]} />
				{preview ? <text spans={[{ t: preview, s: "dim" }]} /> : null}
			</col>
		);
	}

	const details = result.details;
	if (details?.status === "denied") {
		return <text spans={[{ t: "✗ Elevation denied by user", s: "warning" }]} />;
	}
	if (details?.status === "auth_failed") {
		return <text spans={[{ t: "✗ Authentication failed", s: "error" }]} />;
	}
	if (details?.status === "unavailable") {
		return <text spans={[{ t: `✗ ${body}`, s: "error" }]} />;
	}

	const ok = details?.status === "ok";
	const badge = ok
		? { t: `✓ root exit 0 (${(details?.wallTimeSec ?? 0).toFixed(2)}s)`, s: "success" }
		: { t: `✗ root exit ${details?.exitCode ?? "?"} (${(details?.wallTimeSec ?? 0).toFixed(2)}s)`, s: "error" };

	if (!options.expanded) {
		const lines = body.split("\n").filter(Boolean);
		const summary = lines.length > 1 ? lines.slice(1, 5).join("\n") : "";
		return (
			<col>
				<text spans={[badge]} />
				{summary ? <text spans={[{ t: summary, s: "dim" }]} /> : null}
			</col>
		);
	}

	return (
		<col>
			<text spans={[badge]} />
			{body ? <text spans={[{ t: body, s: "toolOutput" }]} /> : null}
		</col>
	);
}
