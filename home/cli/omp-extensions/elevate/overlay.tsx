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

export interface InputEditEvent {
	from: number;
	to: number;
	text: string;
	len?: number;
}

export interface ElevateInputState {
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
			errorMsg.set("Enter your password to approve, or press Esc to deny.");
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
					<kv
						items={[
							{ k: "Reason", v: spec.reason },
							{ k: "Directory", v: spec.cwd },
							{ k: "Command", v: formatShellArgv(spec.argv) },
						]}
					/>
					<spacer size="xs" />
					<rule />
					<spacer size="xs" />
					<input
						key="password"
						variant="field"
						icon="lock"
						clear={true}
						placeholder="type password to approve"
						text={() => {
							const count = ctrl.charCount();
							return "•".repeat(count);
						}}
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
							text="Deny"
							variant="quiet"
							size="sm"
							keys={["esc"]}
							actions={{ click: "cancel" }}
							onAction={() => ctrl.cancel()}
						/>
						<button
							text="Approve & run"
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

export interface ElevateVaultApprovalOption {
	value: string;
	label: string;
	detail?: string;
}

export function createElevateVaultApprovalView(
	spec: {
		argv: readonly string[];
		cwd: string;
		reason: string;
		options: ElevateVaultApprovalOption[];
	},
	done: (choice: string | null) => void,
) {
	const selected = signal(0);
	let settled = false;
	const finish = (choice: string | null) => {
		if (settled) return;
		settled = true;
		done(choice);
	};

	const handleKey = (key: KeyEvent): boolean => {
		if (settled || key.kind === "release") return true;
		if (key.id === "escape" || key.id === "ctrl+c") {
			finish(null);
			return true;
		}
		if (key.id === "up" || key.id === "k") {
			if (spec.options.length > 0) {
				selected.set((selected() - 1 + spec.options.length) % spec.options.length);
			}
			return true;
		}
		if (key.id === "down" || key.id === "j") {
			if (spec.options.length > 0) {
				selected.set((selected() + 1) % spec.options.length);
			}
			return true;
		}
		if (key.id === "enter" || key.id === "return") {
			finish(spec.options[selected()]?.value ?? null);
			return true;
		}
		return true;
	};

	return (
		<col onKey={handleKey}>
			<card
				tone="warning"
				head={[
					{ t: "TYLER VAULT SUDO", s: "warning strong" },
					{ t: " · approval required", s: "dim" },
				]}
			>
				<col>
					<kv
						items={[
							{ k: "Reason", v: spec.reason },
							{ k: "Directory", v: spec.cwd },
							{ k: "Command", v: formatShellArgv(spec.argv) },
						]}
					/>
					<spacer size="xs" />
					<rule />
					<spacer size="xs" />
					<list
						selected={() => spec.options[selected()]?.value}
						onSelect={(item: string) => {
							const idx = spec.options.findIndex((o) => o.value === item);
							if (idx >= 0) selected.set(idx);
						}}
						onActivate={(item: string) => {
							const idx = spec.options.findIndex((o) => o.value === item);
							finish(idx >= 0 ? spec.options[idx].value : (spec.options[selected()]?.value ?? null));
						}}
					>
						{spec.options.map((opt, i) => (
							<item
								key={opt.value}
								label={opt.label}
								detail={opt.detail}
								actions={{ click: opt.value }}
								onAction={() => {
									selected.set(i);
									finish(opt.value);
								}}
							/>
						))}
					</list>
					<spacer size="xs" />
					<row justify="end" gap="sm">
						<button
							text="Deny"
							variant="quiet"
							size="sm"
							keys={["esc"]}
							actions={{ click: "deny" }}
							onAction={() => finish("deny")}
						/>
						<button
							text="Approve"
							variant="primary"
							size="sm"
							keys={["enter"]}
							actions={{ click: "approve" }}
							onAction={() => finish(spec.options[selected()]?.value ?? null)}
						/>
					</row>
				</col>
			</card>
		</col>
	);
}

export type ElevateVaultUnlockResult =
	| { action: "unlock"; password: Buffer }
	| { action: "fallback" }
	| { action: "cancel" };

export function createElevateVaultUnlockView(
	spec: {
		argv: readonly string[];
		cwd: string;
		reason: string;
		errorMessage?: string;
	},
	done: (result: ElevateVaultUnlockResult) => void,
) {
	const ctrl = createElevateInputController(spec.errorMessage, (pw) => {
		if (pw) done({ action: "unlock", password: pw });
		else done({ action: "cancel" });
	});
	onCleanup(() => ctrl.clearSecret());

	return (
		<col onKey={ctrl.handleKey} onPaste={ctrl.handlePaste}>
			<card
				tone="accent"
				head={[
					{ t: "TYLER VAULT LOCKED", s: "accent strong" },
					{ t: " · unlock to use sudo lease", s: "dim" },
				]}
			>
				<col>
					<kv
						items={[
							{ k: "Reason", v: spec.reason },
							{ k: "Directory", v: spec.cwd },
							{ k: "Command", v: formatShellArgv(spec.argv) },
						]}
					/>
					<spacer size="xs" />
					<rule />
					<spacer size="xs" />
					<input
						key="vault-password"
						variant="field"
						icon="lock"
						clear={true}
						placeholder="enter Tyler Vault master password"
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
							text="Use local PAM instead"
							variant="quiet"
							size="sm"
							actions={{ click: "fallback" }}
							onAction={() => {
								ctrl.clearSecret();
								done({ action: "fallback" });
							}}
						/>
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

export function renderElevateCall(args: Record<string, unknown>) {
	const cmd = Array.isArray(args.argv) ? formatShellArgv(args.argv.map(String)) : "";
	const reason = typeof args.reason === "string" ? args.reason : "";
	return (
		<col>
			<row gap="xs">
				<badge text="root" tone="warning" />
				<text spans={[{ t: "elevate ", s: "warning strong" }, { t: cmd, s: "text" }]} />
			</row>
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
	const exitLabel = ok
		? `exit 0 (${(details?.wallTimeSec ?? 0).toFixed(2)}s)`
		: `exit ${details?.exitCode ?? "?"} (${(details?.wallTimeSec ?? 0).toFixed(2)}s)`;
	const header = (
		<row gap="xs">
			<badge text={ok ? "root ok" : "root fail"} tone={ok ? "success" : "error"} />
			<text spans={[{ t: exitLabel, s: ok ? "success" : "error" }]} />
		</row>
	);

	if (!options.expanded) {
		const lines = body.split("\n").filter(Boolean);
		const summary = lines.length > 1 ? lines.slice(1, 5).join("\n") : "";
		return (
			<col>
				{header}
				{summary ? <text spans={[{ t: summary, s: "dim" }]} /> : null}
			</col>
		);
	}

	return (
		<col>
			{header}
			{body ? <text spans={[{ t: body, s: "toolOutput" }]} /> : null}
		</col>
	);
}
