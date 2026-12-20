import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

const modules = process.env.PI_EXTENSION_NODE_MODULES;
if (!modules) {
	throw new Error("PI_EXTENSION_NODE_MODULES must point to the pinned Pi node_modules");
}

registerHooks({
	resolve(specifier, context, next) {
		try {
			return next(specifier, context);
		} catch (error) {
			if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.includes(":")) {
				throw error;
			}
			if (specifier.includes("/dist/")) {
				return next(pathToFileURL(join(modules, specifier)).href, context);
			}
			return next(specifier, {
				...context,
				parentURL: pathToFileURL(join(modules, "..", "package.json")).href,
			});
		}
	},
});

const { VaultMaskedOverlay, VaultFormOverlay } = await import("./overlay.ts");
const { runVaultAction } = await import("./index.ts");

function makeTheme(): Theme {
	return {
		appearance: "dark",
		fg: (_color: ThemeColor, text: string) => text,
		bg: (_color: string, text: string) => text,
		style: (text: string) => text,
		bold: (text: string) => text,
	} as unknown as Theme;
}

test("VaultMaskedOverlay masks secrets and clears buffer on cancel/dispose", () => {
	let result: Buffer | null | undefined;
	const overlay = new VaultMaskedOverlay(
		{ requestRender() {} } as never,
		makeTheme(),
		{ title: "Unlock", profile: "automation-work", label: "Master password", reason: "Unlock vault" },
		(val) => {
			result = val;
		},
	);
	overlay.focused = true;
	overlay.handleInput("s");
	overlay.handleInput("e");
	overlay.handleInput("c");
	const rendered = overlay.render(70).join("\n");
	assert.doesNotMatch(rendered, /sec/);
	assert.match(rendered, /•••/);
	overlay.handleInput("\x1b");
	assert.equal(result, null);
});

test("VaultFormOverlay masks secret fields and submits object", () => {
	let result: Record<string, string> | null | undefined;
	const overlay = new VaultFormOverlay(
		{ requestRender() {} } as never,
		makeTheme(),
		{
			title: "Save Item",
			profile: "automation-work",
			fields: [
				{ name: "alias", label: "Alias", required: true },
				{ name: "password", label: "Password", secret: true, required: true },
			],
		},
		(val) => {
			result = val;
		},
	);
	overlay.handleInput("g");
	overlay.handleInput("h");
	overlay.handleInput("\t");
	overlay.handleInput("p");
	overlay.handleInput("w");
	const rendered = overlay.render(70).join("\n");
	assert.match(rendered, /gh/);
	assert.doesNotMatch(rendered, /pw/);
	assert.match(rendered, /••/);
	overlay.handleInput("\r");
	assert.deepEqual(result, { alias: "gh", password: "pw" });
});

test("runVaultAction rejects secret args, refuses non-TUI mutations, and runs enroll+pair", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tyler-vault-"));
	const ctl = join(dir, "ctl");
	const pair = join(dir, "pair");
	const log = join(dir, "log");
	const regId = "B".repeat(43);
	try {
		writeFileSync(
			ctl,
			`#!/bin/sh
echo "CTL:$*" >> ${JSON.stringify(log)}
if printf '%s' "$*" | grep -q ' call enroll'; then
  echo '{"agent":"${regId}"}'
else
  echo '{"exists":true,"locked":false,"mode":"manual"}'
fi
`,
		);
		chmodSync(ctl, 0o700);
		writeFileSync(pair, `#!/bin/sh\necho "PAIR:$*" >> ${JSON.stringify(log)}\necho "paired"\n`);
		chmodSync(pair, 0o700);

		const baseCtx = { cwd: "/tmp", mode: "print" } as unknown as ExtensionContext;
		const badSecret = await runVaultAction(baseCtx, {
			action: "unlock",
			defaults: { password: "leak" },
			vaultCtlBin: ctl,
		});
		assert.equal(badSecret.ok, false);
		assert.equal(badSecret.details.status, "rejected_secret_arg");

		const nonTui = await runVaultAction(baseCtx, { action: "unlock", vaultCtlBin: ctl });
		assert.equal(nonTui.ok, false);
		assert.equal(nonTui.details.status, "unavailable");

		let uiCall = 0;
		const tuiCtx = {
			cwd: "/tmp",
			mode: "tui",
			ui: {
				async custom() {
					uiCall++;
					if (uiCall === 1) return { name: "pi-work" };
					return true;
				},
			},
		} as unknown as ExtensionContext;

		const enrolled = await runVaultAction(tuiCtx, {
			action: "enroll_agent",
			profile: "work",
			vaultCtlBin: ctl,
			vaultPairBin: pair,
		});
		assert.equal(enrolled.ok, true);
		const logText = readFileSync(log, "utf8");
		assert.match(logText, /PAIR:--client pi --profile automation-work --registration /);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
