/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Theme-native floating OMP TUI modals and tool renderers for Tyler Agent Vault.
 */

import type { AgentToolResult, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { onCleanup, signal } from "@oh-my-pi/pi-tui";
import {
	createFormController,
	createMaskedController,
	createSelectController,
	type FormFieldDef,
	type SimpleKeyEvent,
} from "./controller.ts";

export interface VaultSelectOption {
	value: string;
	label: string;
	detail?: string;
}

export function createVaultMaskedOverlayView(
	ui: ExtensionUiHost,
	spec: { title: string; profile: string; label: string; reason: string },
	done: (secret: Buffer | null) => void,
) {
	const count = signal(0);
	const error = signal<string | undefined>(undefined);
	const ctrl = createMaskedController(
		spec.label,
		(n, err) => {
			count.set(n);
			error.set(err);
		},
		done,
	);
	onCleanup(() => ctrl.clearSecret());

	return (
		<col onKey={ctrl.handleKey} onPaste={ctrl.handlePaste}>
			<card tone="accent" head={[{ t: spec.title.toUpperCase(), s: "accent strong" }, { t: ` · ${spec.profile}`, s: "dim" }]}>
				<col>
					<text spans={[{ t: spec.reason, s: "text" }]} />
					<spacer size="xs" />
					<rule />
					<spacer size="xs" />
					<text
						spans={() => {
							const n = count();
							const maxDots = Math.max(8, Math.min(44, ui.size().columns - 20));
							const dots = n <= maxDots ? "•".repeat(n) : `…${"•".repeat(Math.max(1, maxDots - 1))}`;
							return n > 0
								? [{ t: `${spec.label} `, s: "muted" }, { t: dots, s: "text" }, { t: "▌", s: "accent" }]
								: [{ t: `${spec.label} `, s: "muted" }, { t: "▌", s: "accent" }, { t: `type ${spec.label.toLowerCase()}`, s: "dim" }];
						}}
					/>
					{() => (error() ? <text spans={[{ t: error()!, s: "error" }]} /> : null)}
					<spacer size="xs" />
					<text spans={[{ t: "Enter submit · Ctrl+U clear · Esc cancel", s: "dim" }]} />
				</col>
			</card>
		</col>
	);
}

export function createVaultConfirmOverlayView(
	spec: { title: string; profile: string; message: string; confirmLabel?: string },
	done: (confirmed: boolean) => void,
) {
	let settled = false;
	const finish = (v: boolean) => {
		if (settled) return;
		settled = true;
		done(v);
	};
	return (
		<col
			onKey={(k: SimpleKeyEvent) => {
				if (k.kind === "release") return true;
				if (k.id === "escape" || k.id === "ctrl+c" || k.id === "n") finish(false);
				if (k.id === "enter" || k.id === "return" || k.id === "y") finish(true);
				return true;
			}}
		>
			<card tone="warning" head={[{ t: spec.title.toUpperCase(), s: "warning strong" }, { t: ` · ${spec.profile}`, s: "dim" }]}>
				<col>
					<text spans={[{ t: spec.message, s: "text" }]} />
					<spacer size="xs" />
					<text spans={[{ t: `Enter/y ${spec.confirmLabel ?? "confirm"} · Esc/n cancel`, s: "dim" }]} />
				</col>
			</card>
		</col>
	);
}

export function createVaultSelectOverlayView(
	spec: { title: string; profile: string; prompt?: string; options: VaultSelectOption[]; ready?: AbortSignal },
	done: (value: string | null) => void,
) {
	const selected = signal(0);
	const ctrl = createSelectController(spec.options, (i) => selected.set(i), done, spec.ready);
	onCleanup(ctrl.dispose);
	return (
		<col onKey={ctrl.handleKey}>
			<card tone="accent" head={[{ t: spec.title.toUpperCase(), s: "accent strong" }, { t: ` · ${spec.profile}`, s: "dim" }]}>
				<col>
					{spec.prompt ? <text spans={[{ t: spec.prompt, s: "muted" }]} /> : null}
					{() =>
						spec.options.map((opt, i) => {
							const active = i === selected();
							return (
								<text
									spans={[
										{ t: active ? "▸ " : "  ", s: active ? "accent" : "dim" },
										{ t: opt.label, s: active ? "accent strong" : "text" },
										...(opt.detail ? [{ t: ` — ${opt.detail}`, s: "dim" }] : []),
									]}
								/>
							);
						})
					}
					<spacer size="xs" />
					<text spans={[{ t: "↑/↓ or j/k move · Enter select · Esc cancel", s: "dim" }]} />
				</col>
			</card>
		</col>
	);
}

export function createVaultFormOverlayView(
	spec: { title: string; profile: string; description?: string; fields: FormFieldDef[] },
	done: (values: Record<string, string> | null) => void,
) {
	const rev = signal(0);
	const ctrl = createFormController(spec.fields, () => rev.set(rev() + 1), done);
	onCleanup(() => ctrl.clearAll());

	return (
		<col onKey={ctrl.handleKey} onPaste={ctrl.handlePaste}>
			<card tone="accent" head={[{ t: spec.title.toUpperCase(), s: "accent strong" }, { t: ` · ${spec.profile}`, s: "dim" }]}>
				<col>
					{spec.description ? <text spans={[{ t: spec.description, s: "muted" }]} /> : null}
					{() => {
						rev();
						const idx = ctrl.activeIndex();
						return spec.fields.map((f, i) => {
							const active = i === idx;
							return (
								<text
									spans={[
										{ t: active ? "▸ " : "  ", s: active ? "accent" : "dim" },
										{ t: `${f.label}: `, s: "muted" },
										{ t: ctrl.displayValue(i), s: "text" },
										...(active ? [{ t: "▌", s: "accent" }] : []),
									]}
								/>
							);
						});
					}}
					{() => {
						rev();
						const err = ctrl.error();
						return err ? <text spans={[{ t: err, s: "error" }]} /> : null;
					}}
					<spacer size="xs" />
					<text spans={[{ t: "Tab next field · Enter submit · Ctrl+U clear · Esc cancel", s: "dim" }]} />
				</col>
			</card>
		</col>
	);
}

export function renderVaultToolCall(name: string, args: Record<string, unknown>) {
	const detail = typeof args.action === "string" ? args.action : typeof args.kind === "string" ? args.kind : "status";
	return <text spans={[{ t: `${name} `, s: "accent strong" }, { t: detail, s: "text" }]} />;
}

export function renderVaultToolResult(result: AgentToolResult<unknown>) {
	const first = result.content[0];
	const body = first && first.type === "text" ? first.text : "";
	return <text spans={[{ t: body, s: result.isError ? "error" : "success" }]} />;
}
