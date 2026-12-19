import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";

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

const { default: codeSearchExt } = await import("./code-search.ts");
const { default: codeSummaryExt } = await import("./code-summary.ts");
const { default: astGrepExt } = await import("../ast-grep-extension.ts");
const { default: astEditExt } = await import("../ast-edit-extension.ts");
const { default: piRewriteExt, shouldAttemptRewrite } = await import(
	"../pi-rs/agent-hooks/pi-rewrite-extension.ts"
);

function collectTool(register: (pi: ExtensionAPI) => void): ToolDefinition<any, any> {
	let tool: ToolDefinition<any, any> | undefined;
	const fakePi = {
		registerTool(def: ToolDefinition<any, any>) {
			tool = def;
		},
	} as unknown as ExtensionAPI;
	register(fakePi);
	assert.ok(tool, "extension must register a tool");
	return tool;
}

test("pi-rs extensions declare Pi 1.10 metadata (promptSnippet, promptGuidelines, annotations, outputSchema, renderers)", () => {
	const tools = [
		collectTool(codeSearchExt),
		collectTool(codeSummaryExt),
		collectTool(astGrepExt),
		collectTool(astEditExt),
	];
	for (const t of tools) {
		assert.ok(t.promptSnippet && t.promptSnippet.length > 0, `${t.name} missing promptSnippet`);
		assert.ok(
			t.promptGuidelines?.some((g) => g.includes(t.name)),
			`${t.name} promptGuidelines must name the tool`,
		);
		assert.ok(t.outputSchema, `${t.name} missing outputSchema`);
		assert.ok(t.annotations, `${t.name} missing annotations`);
		assert.equal(typeof t.renderCall, "function", `${t.name} missing renderCall`);
		assert.equal(typeof t.renderResult, "function", `${t.name} missing renderResult`);
	}
	assert.equal(tools[0]!.annotations?.readOnlyHint, true);
	assert.equal(tools[1]!.annotations?.readOnlyHint, true);
	assert.equal(tools[2]!.annotations?.readOnlyHint, true);
	assert.equal(tools[3]!.annotations?.readOnlyHint, false);
	assert.equal(tools[3]!.annotations?.destructiveHint, true);
	// Hot primitives stay direct; cold AST tools defer to tool_search + codemode.
	assert.equal(tools[0]!.exposure, undefined);
	assert.equal(tools[1]!.exposure, undefined);
	assert.equal(tools[2]!.exposure, "deferred");
	assert.equal(tools[3]!.exposure, "deferred");
});

test("code_search, code_summary, ast_grep, and ast_edit respect ctx.cwd, @-paths, structuredContent, and isError", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-rs-tools-test-"));
	try {
		mkdirSync(join(dir, ".git"));
		writeFileSync(join(dir, ".git", "HEAD"), "const arrow = (x) => x + 1;\n");
		writeFileSync(
			join(dir, "sample.ts"),
			"export const inc = (x: number) => x + 1;\nexport function demo() {\n  const a = 1;\n  const b = 2;\n  const c = 3;\n  return a + b + c;\n}\n",
		);
		writeFileSync(join(dir, "sample.test.ts"), "export const inc = (x: number) => x + 2;\n");
		const ctx = { cwd: dir } as any;

		// 1. code_search: globs, --no-hash, @-path, structuredContent
		const searchTool = collectTool(codeSearchExt);
		const searchRes = await searchTool.execute(
			"c1",
			{ pattern: "inc", paths: ["@."], globs: ["*.ts", "!*.test.ts"] },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual((searchRes as any).isError, true);
		assert.equal((searchRes.structuredContent as any).matchCount, 1);
		assert.equal((searchRes.structuredContent as any).files.length, 1);
		assert.match((searchRes.content[0] as any).text, /\*1\|export const inc/);

		// 2. code_summary: @-path, --no-hash, structuredContent
		const summaryTool = collectTool(codeSummaryExt);
		const sumRes = await summaryTool.execute(
			"c2",
			{ path: "@sample.ts", unfold_until_lines: 0 },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual((sumRes as any).isError, true);
		assert.equal((sumRes.structuredContent as any).parsed, true);
		assert.match((sumRes.content[0] as any).text, /^1\|export const inc/m);

		// Missing file sets isError: true
		const sumErr = await summaryTool.execute("c2e", { path: "missing.ts" }, undefined, undefined, ctx);
		assert.equal((sumErr as any).isError, true);

		// 3. ast_grep: multi-pattern + @-path + structuredContent + empty pattern isError
		const astGrepTool = collectTool(astGrepExt);
		const agRes = await astGrepTool.execute(
			"c3",
			{ patterns: ["export const $N = $V", "export function $F() { $$$ }"], paths: ["@sample.ts"] },
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual((agRes as any).isError, true);
		assert.equal((agRes.structuredContent as any).totalMatches, 2);

		const agErr = await astGrepTool.execute("c3e", { paths: ["sample.ts"] }, undefined, undefined, ctx);
		assert.equal((agErr as any).isError, true);

		// 4. ast_edit: arrow-function pattern containing `=>` works via --ops-stdin + apply with mutation queue
		const astEditTool = collectTool(astEditExt);
		const aePreview = await astEditTool.execute(
			"c4",
			{
				ops: [{ pat: "const $F = ($X: number) => $Y", out: "const $F = ($X: number) => ($Y)" }],
				paths: ["@sample.ts"],
			},
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual((aePreview as any).isError, true);
		assert.equal((aePreview.structuredContent as any).applied, false);
		assert.equal((aePreview.structuredContent as any).totalReplacements, 1);

		const aeApply = await astEditTool.execute(
			"c5",
			{
				ops: [{ pat: "const $F = ($X: number) => $Y", out: "const $F = ($X: number) => ($Y)" }],
				paths: ["@sample.ts"],
				apply: true,
			},
			undefined,
			undefined,
			ctx,
		);
		assert.notEqual((aeApply as any).isError, true);
		assert.equal((aeApply.structuredContent as any).applied, true);
		assert.match(readFileSync(join(dir, "sample.ts"), "utf8"), /=> \(x \+ 1\)/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pi-rewrite-extension fast-path handles compound segments and skips pipelines, non-rules, and nested codemode calls", async () => {
	assert.equal(shouldAttemptRewrite("git status"), true);
	assert.equal(shouldAttemptRewrite("go test ./..."), true);
	assert.equal(shouldAttemptRewrite("nix build --no-link .#pi-rs"), true);
	assert.equal(shouldAttemptRewrite("git status && git diff"), true);
	assert.equal(shouldAttemptRewrite("cd /tmp && cargo test --workspace 2>&1"), true);
	assert.equal(shouldAttemptRewrite("RUSTFLAGS='-D warnings' cargo test --workspace"), true);
	assert.equal(shouldAttemptRewrite("nix build --no-link \\\n  .#pi-rs"), true);
	assert.equal(shouldAttemptRewrite("git log | head"), false);
	assert.equal(shouldAttemptRewrite("rg foo src/"), false);
	assert.equal(shouldAttemptRewrite("/usr/bin/git status"), false);
	assert.equal(shouldAttemptRewrite("git status # trailing comment"), false);
	assert.equal(shouldAttemptRewrite("for i in 1 2; do git status; done"), false);

	const handlers: Array<(e: any) => Promise<void> | void> = [];
	piRewriteExt({
		on(name: string, fn: (e: any) => Promise<void> | void) {
			if (name === "tool_call") handlers.push(fn);
		},
	} as unknown as ExtensionAPI);
	assert.equal(handlers.length, 1);

	// Nested call (codemode) must NOT be rewritten.
	const nested = {
		type: "tool_call",
		toolName: "bash",
		toolCallId: "cm/1",
		parentToolCallId: "cm",
		input: { command: "git status" },
	};
	await handlers[0]!(nested);
	assert.equal(nested.input.command, "git status");

	// Top-level matching call rewrites cleanly (including compound chains).
	const top = {
		type: "tool_call",
		toolName: "bash",
		toolCallId: "b1",
		input: { command: "cd /tmp && go test ./..." },
	};
	await handlers[0]!(top);
	assert.equal(top.input.command, "cd /tmp && pi-rs go test ./...");
});
