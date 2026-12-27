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

export interface InputEditEvent {
	from: number;
	to: number;
	text: string;
	len?: number;
}

export interface PassphraseInputState {
	readonly chars: string[];
	charCount: () => number;
	errorMsg: () => string | undefined;
	handleKey: (key: KeyEvent) => boolean;
	handlePaste: (paste: PasteEvent) => boolean;
	handleEdit: (ev: InputEditEvent) => void;
	submit: () => boolean;
	cancel: () => void;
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

	const handleEdit = (ev: InputEditEvent): void => {
		if (settled) return;
		const count = chars.length;
		if (ev.text === "" && ev.from === ev.to) return;
		if (ev.from === 0 && ev.to >= count && ev.text === "") {
			clearSecret();
			errorMsg.set(undefined);
			return;
		}
		if (ev.from < ev.to && ev.text === "") {
			const delCount = ev.to - ev.from;
			if (ev.from >= 0 && ev.to <= count) {
				for (let i = ev.from; i < ev.to; i++) chars[i] = "";
				chars.splice(ev.from, delCount);
			} else {
				const start = Math.max(0, count - delCount);
				for (let i = start; i < count; i++) chars[i] = "";
				chars.splice(start, count - start);
			}
			charCount.set(chars.length);
			errorMsg.set(undefined);
			return;
		}
		if (ev.text.length > 0) {
			const cleaned = ev.text.replace(/[\r\n\x00]/g, "");
			if (!cleaned) return;
			const filtered: string[] = [];
			for (const ch of cleaned) {
				const cp = ch.codePointAt(0) ?? 0;
				if (cp < 0x20 || cp === 0x7f) continue;
				filtered.push(ch);
			}
			if (ev.from < ev.to && ev.from >= 0 && ev.to <= count) {
				for (let i = ev.from; i < ev.to; i++) chars[i] = "";
				chars.splice(ev.from, ev.to - ev.from, ...filtered.slice(0, Math.max(0, 4096 - (count - (ev.to - ev.from)))));
			} else {
				for (const ch of filtered) {
					if (chars.length < 4096) chars.push(ch);
				}
			}
			charCount.set(chars.length);
			errorMsg.set(undefined);
		}
	};

	const submit = (): boolean => {
		if (settled) return true;
		if (chars.length === 0) {
			errorMsg.set("Enter your GPG passphrase to unlock, or press Esc to cancel.");
			return false;
		}
		const buf = Buffer.from(chars.join(""), "utf8");
		finish(buf);
		return true;
	};

	const cancel = (): void => {
		finish(null);
	};

	return {
		chars,
		charCount,
		errorMsg,
		handleKey,
		handlePaste,
		handleEdit,
		submit,
		cancel,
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
					<kv
						items={[
							{ k: "Reason", v: spec.reason },
							{ k: "Key", v: keyDisplay },
							{ k: "Keygrip", v: spec.key.signingGrip },
						]}
					/>
					<spacer size="xs" />
					<rule />
					<spacer size="xs" />
					<input
						key="passphrase"
						variant="field"
						icon="key"
						clear={true}
						placeholder="type passphrase to unlock"
						text={() => "•".repeat(ctrl.charCount())}
						cursor={() => ctrl.charCount()}
						onKey={ctrl.handleKey}
						onPaste={ctrl.handlePaste}
						onEdit={ctrl.handleEdit}
						onAction={(act: string) => {
							if (act === "clear") ctrl.clearSecret();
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
					<row justify="end" gap="sm">
						<button
							text="Cancel"
							variant="quiet"
							size="sm"
							keys={["esc"]}
							actions={{ click: "cancel" }}
							onAction={() => ctrl.cancel()}
						/>
						<button
							text="Unlock"
							variant="primary"
							size="sm"
							keys={["enter"]}
							actions={{ click: "submit" }}
							onAction={() => ctrl.submit()}
						/>
					</row>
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
