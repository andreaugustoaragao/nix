/**
 * Pure, testable UI input controllers for OMP Tyler Agent Vault overlays.
 * Separated from JSX in `overlay.tsx` so `node --experimental-strip-types --test`
 * verifies masking, zeroization, validation, and key handling directly.
 */

export interface SimpleKeyEvent {
	id: string;
	kind?: string;
	text?: string;
}

export interface SimplePasteEvent {
	text: string;
}

export function createMaskedController(
	label: string,
	onChange: (count: number, err: string | undefined) => void,
	done: (secret: Buffer | null) => void,
) {
	const chars: string[] = [];
	let errorMsg: string | undefined;
	let settled = false;

	const clearSecret = () => {
		chars.fill("");
		chars.length = 0;
		onChange(0, errorMsg);
	};

	const finish = (secret: Buffer | null) => {
		if (settled) return;
		settled = true;
		clearSecret();
		done(secret);
	};

	const appendText = (text: string) => {
		const cleaned = text.replace(/[\r\n\x00]/g, "");
		for (const ch of cleaned) {
			const cp = ch.codePointAt(0) ?? 0;
			if (cp < 0x20 || cp === 0x7f) continue;
			if (chars.length < 4096) chars.push(ch);
		}
		errorMsg = undefined;
		onChange(chars.length, errorMsg);
	};

	return {
		count: () => chars.length,
		error: () => errorMsg,
		clearSecret,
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
	let errorMsg: string | undefined;
	let settled = false;

	const clearAll = () => {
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
		for (const ch of text.replace(/[\r\n\x00]/g, "")) {
			const cp = ch.codePointAt(0) ?? 0;
			if (cp < 0x20 || cp === 0x7f) continue;
			if (buf.length < 4096) buf.push(ch);
		}
		errorMsg = undefined;
		onChange();
	};

	return {
		activeIndex: () => activeIdx,
		error: () => errorMsg,
		displayValue: (i: number) => {
			const f = fields[i];
			const buf = buffers[i] ?? [];
			return f?.secret ? "•".repeat(Math.min(buf.length, 32)) : buf.join("");
		},
		clearAll,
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
					if (f.required && buffers[i]!.length === 0) {
						activeIdx = i;
						errorMsg = `${f.label} is required.`;
						onChange();
						return true;
					}
				}
				const out: Record<string, string> = {};
				for (let i = 0; i < fields.length; i++) {
					out[fields[i]!.name] = buffers[i]!.join("");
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
) {
	let idx = 0;
	let settled = false;
	const finish = (value: string | null) => {
		if (settled) return;
		settled = true;
		done(value);
	};
	return {
		index: () => idx,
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
