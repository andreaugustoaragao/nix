/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Theme-native floating OMP TUI modal and tool renderers for GPG key unlock.
 *
 * Security invariants:
 * - Never renders plaintext passphrase characters (masked `•` only).
 * - Maintains no undo stack or kill ring.
 * - Overwrites and clears internal passphrase storage on submit, cancel, or cleanup.
 */

import type { AgentToolResult, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { onCleanup, signal, type KeyEvent, type PasteEvent } from "@oh-my-pi/pi-tui";
import type { SigningKeyInfo } from "./runner.ts";

export interface GpgUnlockPromptSpec {
	key: SigningKeyInfo;
	reason: string;
	attempt: number;
	maxAttempts: number;
	errorMessage?: string;
}

export interface GpgUnlockDetails {
	status: "unlocked" | "already_unlocked" | "cancelled" | "bad_passphrase" | "failed" | "unavailable";
	keyId?: string;
	fingerprint?: string;
}

export interface PassphraseInputState {
	readonly chars: string[];
	charCount: () => number;
	errorMsg: () => string | undefined;
	handleKey: (key: KeyEvent) => boolean;
	handlePaste: (paste: PasteEvent) => boolean;
	clearSecret: () => void;
}

export function createPassphraseInputController(
	initialError: string | undefined,
	done: (password: Buffer | null) => void,
): PassphraseInputState {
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
				errorMsg.set("Enter your GPG passphrase to unlock, or press Esc to cancel.");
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

export function createGpgUnlockOverlayView(
	ui: ExtensionUiHost,
	spec: GpgUnlockPromptSpec,
	done: (password: Buffer | null) => void,
) {
	const ctrl = createPassphraseInputController(spec.errorMessage, done);
	onCleanup(() => ctrl.clearSecret());

	const keyDisplay = spec.key.uid ? `${spec.key.keyId} (${spec.key.uid})` : spec.key.keyId;

	return (
		<col onKey={ctrl.handleKey} onPaste={ctrl.handlePaste}>
			<card
				tone="accent"
				head={[
					{ t: "GPG KEY UNLOCK", s: "accent strong" },
					{ t: ` · attempt ${spec.attempt}/${spec.maxAttempts}`, s: "dim" },
				]}
			>
				<col>
					<text spans={[{ t: "Reason    ", s: "muted" }, { t: spec.reason, s: "text" }]} />
					<text spans={[{ t: "Key       ", s: "muted" }, { t: keyDisplay, s: "accent" }]} />
					<text spans={[{ t: "Keygrip   ", s: "muted" }, { t: spec.key.signingGrip, s: "dim" }]} />
					<spacer size="xs" />
					<rule />
					<spacer size="xs" />
					<text
						spans={() => {
							const count = ctrl.charCount();
							const maxDots = Math.max(8, Math.min(48, ui.size().columns - 20));
							const shownDots =
								count <= maxDots ? "•".repeat(count) : `…${"•".repeat(Math.max(1, maxDots - 1))}`;
							const spans: Array<{ t: string; s?: string }> = [{ t: "Passphrase ", s: "muted" }];
							if (count > 0) {
								spans.push({ t: shownDots, s: "text" });
								spans.push({ t: "▌", s: "accent" });
							} else {
								spans.push({ t: "▌", s: "accent" });
								spans.push({ t: "type passphrase to unlock", s: "dim" });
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
					<text spans={[{ t: "Enter unlock & cache · Ctrl+U clear · Esc cancel", s: "dim" }]} />
				</col>
			</card>
		</col>
	);
}

export function renderGpgUnlockCall(args: Record<string, unknown>) {
	const keyId = typeof args.keyId === "string" && args.keyId ? args.keyId : "git signing key";
	const reason = typeof args.reason === "string" ? args.reason : "";
	return (
		<col>
			<text spans={[{ t: "gpg_unlock ", s: "accent strong" }, { t: keyId, s: "text" }]} />
			{reason ? <text spans={[{ t: `  ${reason}`, s: "dim" }]} /> : null}
		</col>
	);
}

export function renderGpgUnlockResult(result: AgentToolResult<GpgUnlockDetails>) {
	const first = result.content[0];
	const body = first && first.type === "text" ? first.text : "";
	const status = result.details?.status;
	if (status === "unlocked" || status === "already_unlocked") {
		return <text spans={[{ t: `✓ ${body}`, s: "success" }]} />;
	}
	if (status === "cancelled") {
		return <text spans={[{ t: `✗ ${body}`, s: "warning" }]} />;
	}
	return <text spans={[{ t: `✗ ${body}`, s: "error" }]} />;
}
