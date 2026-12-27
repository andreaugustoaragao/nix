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
	isTernNativeSurface,
	type FormFieldDef,
	type SimpleKeyEvent,
} from "./controller.ts";

export interface VaultSelectOption {
	value: string;
	label: string;
	detail?: string;
}

export function createVaultMaskedOverlayView(
	_ui: ExtensionUiHost,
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
					<input
						key="secret"
						variant="field"
						icon="lock"
						clear={true}
						placeholder={`type ${spec.label.toLowerCase()}`}
						text={() => "•".repeat(count())}
						cursor={() => count()}
						onKey={ctrl.handleKey}
						onPaste={ctrl.handlePaste}
						onEdit={ctrl.handleEdit}
						onAction={(act: string) => {
							if (act === "clear") ctrl.clearSecret();
						}}
					/>
					{() => (error() ? <text spans={[{ t: error()!, s: "error" }]} /> : null)}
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
							text="Submit"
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

export function createVaultChallengeOverlayView(
	_ui: ExtensionUiHost,
	spec: { title: string; profile: string; label: string; reason: string },
	done: (secret: Buffer | null) => void,
	env: NodeJS.ProcessEnv = process.env,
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
	const ternNative = isTernNativeSurface(env);

	return (
		<col onKey={ctrl.handleKey} onPaste={ctrl.handlePaste}>
			<card tone="accent" head={[{ t: spec.title.toUpperCase(), s: "accent strong" }, { t: ` · ${spec.profile}`, s: "dim" }]}>
				<col>
					<text spans={[{ t: spec.reason, s: "text" }]} />
					<spacer size="xs" />
					<rule />
					<spacer size="xs" />
					{() => {
						const n = count();
						const useOtp = ternNative && n <= 6 && ctrl.isNumericOnly();
						if (useOtp) {
							return (
								<otp
									key="otp"
									length={6}
									group={3}
									mask={true}
									text={() => "•".repeat(count())}
									cursor={() => count()}
									state={error() ? "error" : undefined}
									hint={error()}
									onKey={ctrl.handleKey}
									onPaste={ctrl.handlePaste}
									onEdit={ctrl.handleEdit}
								/>
							);
						}
						return (
							<col>
								<input
									key="challenge"
									variant="field"
									icon="lock"
									clear={true}
									placeholder={`type ${spec.label.toLowerCase()}`}
									text={() => "•".repeat(count())}
									cursor={() => count()}
									onKey={ctrl.handleKey}
									onPaste={ctrl.handlePaste}
									onEdit={ctrl.handleEdit}
									onAction={(act: string) => {
										if (act === "clear") ctrl.clearSecret();
									}}
								/>
								{error() ? <text spans={[{ t: error()!, s: "error" }]} /> : null}
							</col>
						);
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
							text="Submit"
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
	const isDanger = /lockdown|revoke/i.test(`${spec.title} ${spec.confirmLabel ?? ""}`);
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
					<row justify="end" gap="sm">
						<button
							text="Cancel"
							variant="quiet"
							size="sm"
							keys={["esc"]}
							actions={{ click: "cancel" }}
							onAction={() => finish(false)}
						/>
						<button
							text={spec.confirmLabel ?? "Confirm"}
							variant={isDanger ? "danger" : "primary"}
							size="sm"
							keys={["enter"]}
							actions={{ click: "confirm" }}
							onAction={() => finish(true)}
						/>
					</row>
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
					<list
						selected={() => spec.options[selected()]?.value}
						onSelect={(item: string) => {
							const idx = spec.options.findIndex((o) => o.value === item);
							if (idx >= 0) ctrl.selectIndex(idx);
						}}
						onActivate={(item: string) => {
							const idx = spec.options.findIndex((o) => o.value === item);
							if (idx >= 0) ctrl.selectIndex(idx);
							ctrl.confirm();
						}}
					>
						{spec.options.map((opt, i) => (
							<item
								key={opt.value}
								label={opt.label}
								detail={opt.detail}
								actions={{ click: opt.value }}
								onAction={() => {
									ctrl.selectIndex(i);
									ctrl.confirm();
								}}
							/>
						))}
					</list>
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
							text="Select"
							variant="primary"
							size="sm"
							keys={["enter"]}
							actions={{ click: "select" }}
							onAction={() => ctrl.confirm()}
						/>
					</row>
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
							if (active) {
								return (
									<col key={f.name}>
										<text spans={[{ t: `${f.label}${f.required ? " *" : ""}`, s: "accent strong" }]} />
										<input
											key={`field-${f.name}`}
											variant="field"
											icon={f.secret ? "lock" : undefined}
											clear={true}
											placeholder={f.secret ? `enter ${f.label.toLowerCase()}` : f.label}
											text={() => {
												rev();
												return ctrl.rawDisplayValue(i);
											}}
											cursor={() => {
												rev();
												return ctrl.fieldLength(i);
											}}
											onKey={ctrl.handleKey}
											onPaste={ctrl.handlePaste}
											onEdit={ctrl.handleEdit}
											onAction={(act: string) => {
												if (act === "clear") ctrl.handleKey({ id: "ctrl+u" });
											}}
										/>
									</col>
								);
							}
							return (
								<row
									key={f.name}
									actions={{ click: "focus" }}
									onAction={() => ctrl.setActiveIndex(i)}
								>
									<text
										spans={[
											{ t: "  ", s: "dim" },
											{ t: `${f.label}: `, s: "muted" },
											{ t: ctrl.displayValue(i), s: "text" },
										]}
									/>
								</row>
							);
						});
					}}
					{() => {
						rev();
						const err = ctrl.error();
						return err ? <text spans={[{ t: err, s: "error" }]} /> : null;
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
						{spec.fields.length > 1 ? (
							<button
								text="Next"
								variant="quiet"
								size="sm"
								keys={["tab"]}
								actions={{ click: "next" }}
								onAction={() => ctrl.nextField()}
							/>
						) : null}
						<button
							text="Submit"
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

export function renderVaultToolCall(name: string, args: Record<string, unknown>) {
	const detail = typeof args.action === "string" ? args.action : typeof args.kind === "string" ? args.kind : "status";
	return <text spans={[{ t: `${name} `, s: "accent strong" }, { t: detail, s: "text" }]} />;
}

export function renderVaultToolResult(result: AgentToolResult<unknown>) {
	const first = result.content[0];
	const body = first && first.type === "text" ? first.text : "";
	return <text spans={[{ t: body, s: result.isError ? "error" : "success" }]} />;
}
