/**
 * Pure, testable UI input controllers for OMP Tyler Agent Vault overlays.
 * Separated from JSX in `overlay.tsx` so `node --experimental-strip-types --test`
 * verifies masking, zeroization, validation, and key handling directly.
 */

import { appendVaultText } from "../../tyler-vault-ext/vault-core.ts";

export interface SimpleKeyEvent {
	id: string;
	kind?: string;
	text?: string;
}

export interface SimplePasteEvent {
	text: string;
}

export interface SimpleEditEvent {
	from: number;
	to: number;
	text: string;
	len?: number;
}

export function isTernNativeSurface(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.TERN_PANE?.trim()) && env.TERN_TSP !== "0";
}

let nextBlockedSeq = 0;

export async function withTernBlockedStatus<T>(
	spec: { kind: "auth" | "permission"; title: string; msg: string },
	fn: () => Promise<T>,
	deps?: {
		env?: NodeJS.ProcessEnv;
		write?: (chunk: string) => unknown;
		isTTY?: boolean;
	},
): Promise<T> {
	const env = deps?.env ?? process.env;
	const isTTY = deps?.isTTY ?? Boolean(process.stdout.isTTY);
	const write = deps?.write ?? ((chunk: string) => process.stdout.write(chunk));
	const enabled = Boolean(env.TERN_PANE?.trim()) && isTTY;
	if (!enabled) return fn();
	const id = `omp-tyler-vault-${++nextBlockedSeq}`;
	const titleB64 = Buffer.from(spec.title, "utf8").toString("base64");
	const msgB64 = Buffer.from(spec.msg, "utf8").toString("base64");
	write(`\x1b]7501;state=blocked:id=${id}:kind=${spec.kind}:title=${titleB64}:msg=${msgB64}\x1b\\`);
	try {
		return await fn();
	} finally {
		write(`\x1b]7501;state=clear:id=${id}\x1b\\`);
	}
}

function applyEditToBuffer(
	chars: string[],
	ev: SimpleEditEvent,
	appendFn: (text: string) => void,
): boolean {
	const count = chars.length;
	if (ev.text === "" && ev.from === ev.to) return false;
	if (ev.from === 0 && ev.to >= count && ev.text === "") {
		chars.fill("");
		chars.length = 0;
		return true;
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
		return true;
	}
	if (ev.text.length > 0) {
		if (ev.from < ev.to && ev.from >= 0 && ev.to <= count) {
			for (let i = ev.from; i < ev.to; i++) chars[i] = "";
			chars.splice(ev.from, ev.to - ev.from);
		}
		appendFn(ev.text);
		return true;
	}
	return false;
}

export function createMaskedController(
	label: string,
	onChange: (count: number, err: string | undefined) => void,
	done: (secret: Buffer | null) => void,
) {
	const chars: string[] = [];
	let invalidInput = false;
	let errorMsg: string | undefined;
	let settled = false;

	const clearSecret = () => {
		chars.fill("");
		chars.length = 0;
		invalidInput = false;
		onChange(0, errorMsg);
	};

	const finish = (secret: Buffer | null) => {
		if (settled) return;
		settled = true;
		clearSecret();
		done(secret);
	};

	const appendText = (text: string) => {
		if (invalidInput) return;
		errorMsg = appendVaultText(chars, text);
		invalidInput = Boolean(errorMsg);
		onChange(chars.length, errorMsg);
	};

	const submit = (): boolean => {
		if (settled) return true;
		if (invalidInput) return false;
		if (chars.length === 0) {
			errorMsg = `Enter ${label.toLowerCase()}, or press Esc to cancel.`;
			onChange(0, errorMsg);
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
		count: () => chars.length,
		isNumericOnly: () => chars.every((ch) => ch >= "0" && ch <= "9"),
		error: () => errorMsg,
		clearSecret,
		submit,
		cancel,
		handleEdit(ev: SimpleEditEvent): void {
			if (settled) return;
			if (applyEditToBuffer(chars, ev, (t) => {
				errorMsg = appendVaultText(chars, t);
				invalidInput = Boolean(errorMsg);
			})) {
				if (ev.text === "") {
					errorMsg = undefined;
					invalidInput = false;
				}
				onChange(chars.length, errorMsg);
			}
		},
		handlePaste(paste: SimplePasteEvent): boolean {
			if (settled) return true;
			appendText(paste.text);
			return true;
		},
		handleKey(key: SimpleKeyEvent): boolean {
			if (settled || key.kind === "release") return true;
			if (key.id === "escape" || key.id === "ctrl+c") {
				finish(null);
				return true;
			}
			if (key.id === "enter" || key.id === "return") {
				if (invalidInput) return true;
				if (chars.length === 0) {
					errorMsg = `Enter ${label.toLowerCase()}, or press Esc to cancel.`;
					onChange(0, errorMsg);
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
					errorMsg = undefined;
					onChange(chars.length, errorMsg);
				}
				return true;
			}
			if (key.id === "ctrl+u" || key.id === "ctrl+w") {
				errorMsg = undefined;
				clearSecret();
				return true;
			}
			if (key.text) {
				appendText(key.text);
			}
			return true;
		},
	};
}

export interface FormFieldDef {
	name: string;
	label: string;
	secret?: boolean;
	required?: boolean;
	defaultValue?: string;
}

export function createFormController(
	fields: FormFieldDef[],
	onChange: () => void,
	done: (values: Record<string, string> | null) => void,
) {
	const buffers = fields.map((f) => (f.defaultValue ? [...f.defaultValue] : []));
	let activeIdx = 0;
	const invalid = new Map<number, string>();
	let errorMsg: string | undefined;
	let settled = false;

	const clearAll = () => {
		invalid.clear();
		for (const buf of buffers) {
			buf.fill("");
			buf.length = 0;
		}
	};

	const finish = (values: Record<string, string> | null) => {
		if (settled) return;
		settled = true;
		clearAll();
		done(values);
	};

	const appendText = (text: string) => {
		const buf = buffers[activeIdx];
		if (!buf) return;
		errorMsg = invalid.get(activeIdx) ?? appendVaultText(buf, text);
		if (errorMsg) invalid.set(activeIdx, errorMsg);
		onChange();
	};

	const submit = (): boolean => {
		if (settled) return true;
		for (let i = 0; i < fields.length; i++) {
			const f = fields[i]!;
			if (invalid.has(i) || (f.required && buffers[i]!.length === 0)) {
				activeIdx = i;
				errorMsg = invalid.get(i) ?? `${f.label} is required.`;
				onChange();
				return false;
			}
		}
		const out: Record<string, string> = {};
		for (let i = 0; i < fields.length; i++) {
			out[fields[i]!.name] = buffers[i]!.join("");
		}
		const confirm = fields.findIndex((f) => f.name === "confirm_password");
		if (confirm >= 0 && out.password !== out.confirm_password) {
			activeIdx = confirm;
			buffers[confirm]!.fill("");
			buffers[confirm]!.length = 0;
			errorMsg = "Passwords differ. Confirm again or Shift+Tab to edit.";
			onChange();
			return false;
		}
		finish(out);
		return true;
	};

	const cancel = (): void => {
		finish(null);
	};

	const setActiveIndex = (i: number): void => {
		if (settled || i < 0 || i >= fields.length) return;
		activeIdx = i;
		onChange();
	};

	const nextField = (): void => {
		if (settled || fields.length === 0) return;
		activeIdx = (activeIdx + 1) % fields.length;
		onChange();
	};

	return {
		activeIndex: () => activeIdx,
		setActiveIndex,
		nextField,
		submit,
		cancel,
		error: () => errorMsg,
		fieldLength: (i: number) => (buffers[i] ?? []).length,
		displayValue: (i: number) => {
			const f = fields[i];
			const buf = buffers[i] ?? [];
			return f?.secret && buf.length ? `(${buf.length}) ${"•".repeat(Math.min(buf.length, 24))}` : buf.join("");
		},
		rawDisplayValue: (i: number) => {
			const f = fields[i];
			const buf = buffers[i] ?? [];
			return f?.secret ? "•".repeat(buf.length) : buf.join("");
		},
		clearAll,
		handleEdit(ev: SimpleEditEvent): void {
			if (settled) return;
			const buf = buffers[activeIdx];
			if (!buf) return;
			if (applyEditToBuffer(buf, ev, (t) => {
				errorMsg = invalid.get(activeIdx) ?? appendVaultText(buf, t);
				if (errorMsg) invalid.set(activeIdx, errorMsg);
			})) {
				if (ev.text === "") {
					errorMsg = undefined;
					invalid.delete(activeIdx);
				}
				onChange();
			}
		},
		handlePaste(paste: SimplePasteEvent): boolean {
			if (settled) return true;
			appendText(paste.text);
			return true;
		},
		handleKey(key: SimpleKeyEvent): boolean {
			if (settled || key.kind === "release") return true;
			if (key.id === "escape" || key.id === "ctrl+c") {
				finish(null);
				return true;
			}
			if (key.id === "tab" || key.id === "down") {
				activeIdx = (activeIdx + 1) % Math.max(1, fields.length);
				onChange();
				return true;
			}
			if (key.id === "shift+tab" || key.id === "up") {
				activeIdx = (activeIdx - 1 + fields.length) % Math.max(1, fields.length);
				onChange();
				return true;
			}
			if (key.id === "enter" || key.id === "return") {
				for (let i = 0; i < fields.length; i++) {
					const f = fields[i]!;
					if (invalid.has(i) || (f.required && buffers[i]!.length === 0)) {
						activeIdx = i;
						errorMsg = invalid.get(i) ?? `${f.label} is required.`;
						onChange();
						return true;
					}
				}
				const out: Record<string, string> = {};
				for (let i = 0; i < fields.length; i++) {
					out[fields[i]!.name] = buffers[i]!.join("");
				}
				const confirm = fields.findIndex((f) => f.name === "confirm_password");
				if (confirm >= 0 && out.password !== out.confirm_password) {
					activeIdx = confirm;
					buffers[confirm]!.fill("");
					buffers[confirm]!.length = 0;
					errorMsg = "Passwords differ. Confirm again or Shift+Tab to edit.";
					onChange();
					return true;
				}
				finish(out);
				return true;
			}
			const buf = buffers[activeIdx];
			if (!buf) return true;
			if (key.id === "backspace") {
				if (buf.length > 0) {
					buf[buf.length - 1] = "";
					buf.pop();
					errorMsg = undefined;
					onChange();
				}
				return true;
			}
			if (key.id === "ctrl+u") {
				invalid.delete(activeIdx);
				buf.fill("");
				buf.length = 0;
				errorMsg = undefined;
				onChange();
				return true;
			}
			if (key.text) {
				appendText(key.text);
			}
			return true;
		},
	};
}

export function createSelectController<T extends { value: string }>(
	options: T[],
	onChange: (idx: number) => void,
	done: (value: string | null) => void,
	ready?: AbortSignal,
) {
	let idx = 0;
	let settled = false;
	const dispose = () => {
		settled = true;
		ready?.removeEventListener("abort", onReady);
	};
	const finish = (value: string | null) => {
		if (settled) return;
		dispose();
		done(value);
	};
	const onReady = () => finish("check");
	ready?.addEventListener("abort", onReady, { once: true });
	if (ready?.aborted) queueMicrotask(onReady);
	return {
		dispose,
		index: () => idx,
		selectIndex(i: number): void {
			if (settled || i < 0 || i >= options.length) return;
			idx = i;
			onChange(idx);
		},
		confirm(): void {
			if (settled) return;
			finish(options[idx]?.value ?? null);
		},
		cancel(): void {
			finish(null);
		},
		handleKey(key: SimpleKeyEvent): boolean {
			if (settled || key.kind === "release") return true;
			if (key.id === "escape" || key.id === "ctrl+c") {
				finish(null);
				return true;
			}
			if (key.id === "up" || key.id === "k") {
				if (options.length > 0) {
					idx = (idx - 1 + options.length) % options.length;
					onChange(idx);
				}
				return true;
			}
			if (key.id === "down" || key.id === "j") {
				if (options.length > 0) {
					idx = (idx + 1) % options.length;
					onChange(idx);
				}
				return true;
			}
			if (key.id === "enter" || key.id === "return") {
				finish(options[idx]?.value ?? null);
			}
			return true;
		},
	};
}
