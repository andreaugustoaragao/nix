import assert from "node:assert/strict";
import { test } from "node:test";
import { createFormController, createMaskedController, createSelectController } from "./controller.ts";

test("createMaskedController masks input, handles paste/backspace/clear, and submits Buffer", () => {
	let submitted: Buffer | null | undefined;
	let lastCount = 0;
	let lastErr: string | undefined;
	const ctrl = createMaskedController(
		"Master password",
		(n, err) => {
			lastCount = n;
			lastErr = err;
		},
		(val) => {
			submitted = val;
		},
	);
	ctrl.handleKey({ id: "enter" });
	assert.equal(submitted, undefined);
	assert.match(lastErr ?? "", /Enter master password/);
	ctrl.handlePaste({ text: "ab\nc" });
	ctrl.handleKey({ id: "backspace" });
	ctrl.handleKey({ id: "x", text: "z" });
	assert.equal(lastCount, 3);
	ctrl.handleKey({ id: "enter" });
	assert.ok(Buffer.isBuffer(submitted));
	assert.equal((submitted as Buffer).toString("utf8"), "abz");
	assert.equal(ctrl.count(), 0);
});

test("createFormController hides secret display values and enforces required fields", () => {
	let out: Record<string, string> | null | undefined;
	const ctrl = createFormController(
		[
			{ name: "alias", label: "Alias", required: true },
			{ name: "password", label: "Password", secret: true, required: true },
		],
		() => {},
		(v) => {
			out = v;
		},
	);
	ctrl.handleKey({ id: "a", text: "g" });
	ctrl.handleKey({ id: "enter" });
	assert.equal(out, undefined);
	assert.equal(ctrl.activeIndex(), 1);
	assert.match(ctrl.error() ?? "", /Password is required/);
	ctrl.handleKey({ id: "s", text: "s" });
	ctrl.handleKey({ id: "e", text: "e" });
	assert.equal(ctrl.displayValue(0), "g");
	assert.equal(ctrl.displayValue(1), "••");
	ctrl.handleKey({ id: "enter" });
	assert.deepEqual(out, { alias: "g", password: "se" });
});

test("createSelectController navigates with j/k and arrow keys and cancels on escape", () => {
	let choice: string | null | undefined;
	const ctrl = createSelectController(
		[{ value: "a" }, { value: "b" }, { value: "c" }],
		() => {},
		(v) => {
			choice = v;
		},
	);
	ctrl.handleKey({ id: "j" });
	ctrl.handleKey({ id: "down" });
	ctrl.handleKey({ id: "enter" });
	assert.equal(choice, "c");

	let cancelled: string | null | undefined;
	const ctrl2 = createSelectController([{ value: "a" }], () => {}, (v) => {
		cancelled = v;
	});
	ctrl2.handleKey({ id: "escape" });
	assert.equal(cancelled, null);
});
