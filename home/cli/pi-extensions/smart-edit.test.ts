import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import "./lib/test-setup.ts";

const {
	applySmartEdits,
	checkPostEditSyntax,
	createFileStalenessStore,
	createSmartEditToolDefinition,
	default: smartEdit,
	formatBestWindowMismatch,
	matchSingleEdit,
	prepareSmartEditArguments,
	resolveEditMode,
} = await import("./smart-edit.ts");
const { computeLineHash } = await import("./lib/hashline.ts");

test("exact tier counts occurrences strictly (does not confuse ASCII quotes with smart quotes)", () => {
	const content = ['const a = "hello";', "const b = \u201Chello\u201D;"].join("\n");
	const applied = applySmartEdits(content, [{ oldText: '"hello"', newText: '"world"' }], "quotes.ts");
	assert.deepEqual(applied.matchTiers, ["exact"]);
	assert.equal(applied.replacedCount, 1);
	assert.equal(applied.newContent, ['const a = "world";', "const b = \u201Chello\u201D;"].join("\n"));
});

test("trimmed-unicode tier is scoped per edit and preserves smart quotes in sibling edits", () => {
	const content = [
		"const note = \u201Ckeep me\u201D;",
		"const dash = \u2014 untouched;",
		"const target = \u2018value\u2019;   ",
	].join("\n");
	const applied = applySmartEdits(
		content,
		[
			{ oldText: "const note = \u201Ckeep me\u201D;", newText: "const note = \u201Ckept!\u201D;" },
			{ oldText: "const target = 'value';", newText: "const target = 'updated';" },
		],
		"unicode.ts",
	);
	assert.deepEqual(applied.matchTiers, ["exact", "trimmed-unicode"]);
	assert.ok(applied.newContent.includes("const note = \u201Ckept!\u201D;"));
	assert.ok(applied.newContent.includes("const dash = \u2014 untouched;"));
	assert.ok(applied.newContent.includes("const target = 'updated';"));
});

test("replaceAll and replace_all alias replace every non-overlapping occurrence", () => {
	const content = "foo();\nbar();\nfoo();\nbaz();\nfoo();\n";
	const args = prepareSmartEditArguments({
		path: "multi.ts",
		edits: [{ oldText: "foo();", newText: "qux();", replace_all: true }],
	}) as { edits: Array<{ oldText: string; newText: string; replaceAll?: boolean }> };
	assert.equal(args.edits[0]?.replaceAll, true);
	const applied = applySmartEdits(content, args.edits, "multi.ts");
	assert.deepEqual(applied.matchTiers, ["exact"]);
	assert.equal(applied.replacedCount, 3);
	assert.equal(applied.newContent, "qux();\nbar();\nqux();\nbaz();\nqux();\n");
});

test("line-trimmed-indent handles PromptCard JSX indent shift and tabs-vs-spaces", () => {
	// PromptCard.tsx-like 4-space deeper JSX block
	const jsx = [
		"        <div>",
		"          {outboundReceipt ? (",
		"            <OutboundReceiptPanel",
		"              outcome={outboundReceipt.outcome}",
		"            />",
		"          ) : null}",
		"        </div>",
	].join("\n");
	const appliedJsx = applySmartEdits(
		jsx,
		[
			{
				oldText: [
					"      {outboundReceipt ? (",
					"        <OutboundReceiptPanel",
					"          outcome={outboundReceipt.outcome}",
					"        />",
				].join("\n"),
				newText: [
					"      {outboundReceipt ? (",
					"        <ReceiptCard",
					"          outcome={outboundReceipt.outcome}",
					"        />",
				].join("\n"),
			},
		],
		"PromptCard.tsx",
	);
	assert.deepEqual(appliedJsx.matchTiers, ["line-trimmed-indent"]);
	assert.equal(
		appliedJsx.newContent.split("\n")[2],
		"            <ReceiptCard",
		"newText should be re-indented to match file depth",
	);

	// Tabs in file, spaces in oldText/newText
	const tabbed = "func f() {\n\tif ok {\n\t\tdoA()\n\t\tdoB()\n\t}\n}\n";
	const appliedTab = applySmartEdits(
		tabbed,
		[
			{
				oldText: "  if ok {\n    doA()\n    doB()\n  }",
				newText: "  if ok {\n    doC()\n    doD()\n  }",
			},
		],
		"main.go",
	);
	assert.deepEqual(appliedTab.matchTiers, ["line-trimmed-indent"]);
	assert.ok(appliedTab.newContent.includes("\tif ok {\n\t\tdoC()\n\t\tdoD()\n\t}"));

	// Same-style tabs with a dedented line in newText must not quadruple tabs.
	const tabDedentFile = "func g() {\n\tif a {\n\t\tif b {\n\t\t\tdoX()\n\t\t}\n\t}\n}\n";
	const appliedTabDedent = applySmartEdits(
		tabDedentFile,
		[
			{
				oldText: "\tif b {\n\t\tdoX()\n\t}",
				newText: "\tif b {\n\t\tdoY()\n\t}\n\touter()",
			},
		],
		"dedent.go",
	);
	assert.deepEqual(appliedTabDedent.matchTiers, ["line-trimmed-indent"]);
	assert.ok(appliedTabDedent.newContent.includes("\t\tif b {\n\t\t\tdoY()\n\t\t}\n\t\touter()"));
});

test("escape-unescaped tier handles literal \\n and \\t sequences", () => {
	const content = "  inherit (pkgs.stdenv.hostPlatform) isLinux;\n  inherit (pkgs) jq;\n";
	const applied = applySmartEdits(
		content,
		[
			{
				oldText: "  inherit (pkgs.stdenv.hostPlatform) isLinux;\\n  inherit (pkgs) jq;",
				newText: "  inherit (pkgs.stdenv.hostPlatform) isLinux;\\n  inherit (pkgs) jq git;",
			},
		],
		"default.nix",
	);
	assert.deepEqual(applied.matchTiers, ["escape-unescaped"]);
	assert.equal(applied.newContent, "  inherit (pkgs.stdenv.hostPlatform) isLinux;\n  inherit (pkgs) jq git;\n");
});

test("strip-line-prefixes tier strips line numbers and hashline anchors", () => {
	const content = ["function hi() {", "  const x = 1;", "  return x;", "}"].join("\n");
	const applied = applySmartEdits(
		content,
		[
			{
				oldText: ["1ab|function hi() {", "2cd|  const x = 1;", "3ef|  return x;"].join("\n"),
				newText: ["1ab|function hi() {", "2cd|  const x = 2;", "3ef|  return x;"].join("\n"),
			},
		],
		"hi.ts",
	);
	assert.deepEqual(applied.matchTiers, ["strip-line-prefixes"]);
	assert.equal(applied.newContent, ["function hi() {", "  const x = 2;", "  return x;", "}"].join("\n"));

	const colonRes = matchSingleEdit(
		content,
		"1: function hi() {\n2:   const x = 1;",
		"1: function hi() {\n2:   const x = 9;",
	);
	assert.equal(colonRes.ok, true);
	if (colonRes.ok) assert.equal(colonRes.tier, "strip-line-prefixes");
});

test("adversarial negative safety suite rejects all near-miss / inverted edits (0% false positives)", () => {
	const cases: Array<{ name: string; file: string; oldText: string; newText: string }> = [
		{
			name: "sibling function with 1-char identifier diff",
			file: [
				"export function getUserById(id: string) {",
				"  const row = db.users.get(id);",
				"  if (!row) return null;",
				"  return row;",
				"}",
				"export function getItemById(id: string) {",
				"  const row = db.items.get(id);",
				"  if (!row) return null;",
				"  return row;",
				"}",
			].join("\n"),
			oldText: [
				"export function getUserById(id: string) {",
				"  const row = db.items.get(id);",
				"  if (!row) return null;",
				"  return row;",
				"}",
			].join("\n"),
			newText: "// wrong",
		},
		{
			name: "inverted boolean inside 8-line block",
			file: [
				"function startWorker(cfg: Config) {",
				"  const pool = createPool(cfg.size);",
				"  const queue = createQueue(cfg.limit);",
				"  const logger = createLogger(cfg.name);",
				"  if (!cfg.ready) return pool.shutdown();",
				"  const metrics = attachMetrics(pool);",
				"  logger.info('started', metrics.id);",
				"  return { pool, queue, metrics };",
				"}",
			].join("\n"),
			oldText: [
				"function startWorker(cfg: Config) {",
				"  const pool = createPool(cfg.size);",
				"  const queue = createQueue(cfg.limit);",
				"  const logger = createLogger(cfg.name);",
				"  if (cfg.ready) return pool.shutdown();",
				"  const metrics = attachMetrics(pool);",
				"  logger.info('started', metrics.id);",
				"  return { pool, queue, metrics };",
				"}",
			].join("\n"),
			newText: "// inverted",
		},
		{
			name: "operator swap (>= vs >)",
			file: [
				"function checkQuota(used: number, limit: number) {",
				"  const normalizedUsed = Math.max(0, used);",
				"  const normalizedLimit = Math.max(1, limit);",
				"  const remaining = normalizedLimit - normalizedUsed;",
				"  if (normalizedUsed >= normalizedLimit) {",
				"    throw new Error('Quota exceeded');",
				"  }",
				"  return remaining;",
				"}",
			].join("\n"),
			oldText: [
				"function checkQuota(used: number, limit: number) {",
				"  const normalizedUsed = Math.max(0, used);",
				"  const normalizedLimit = Math.max(1, limit);",
				"  const remaining = normalizedLimit - normalizedUsed;",
				"  if (normalizedUsed > normalizedLimit) {",
				"    throw new Error('Quota exceeded');",
				"  }",
				"  return remaining;",
				"}",
			].join("\n"),
			newText: "// operator",
		},
		{
			name: "numeric constant diff (300 vs 600)",
			file: [
				"export const DEFAULT_CONFIG = {",
				"  host: '127.0.0.1',",
				"  port: 8080,",
				"  retries: 3,",
				"  timeoutSec: 300,",
				"  maxPayloadBytes: 65536,",
				"  keepAlive: true,",
				"};",
			].join("\n"),
			oldText: [
				"export const DEFAULT_CONFIG = {",
				"  host: '127.0.0.1',",
				"  port: 8080,",
				"  retries: 3,",
				"  timeoutSec: 600,",
				"  maxPayloadBytes: 65536,",
				"  keepAlive: true,",
				"};",
			].join("\n"),
			newText: "// constant",
		},
		{
			name: "ambiguous trimmed lines at different indent depths",
			file: "if (a) {\n  cleanup();\n  return;\n}\nif (b) {\n    cleanup();\n    return;\n}",
			oldText: "cleanup();\nreturn;",
			newText: "abort();",
		},
		{
			name: "two nearly identical switch cases",
			file: [
				"case 'read': {",
				"  const p = resolve(cwd, args.path);",
				"  log('access', p);",
				"  return runRead(p);",
				"}",
				"case 'write': {",
				"  const p = resolve(cwd, args.path);",
				"  log('access', p);",
				"  return runWrite(p);",
				"}",
			].join("\n"),
			oldText: [
				"case 'read': {",
				"  const p = resolve(cwd, args.path);",
				"  log('audit', p);",
				"  return runWrite(p);",
				"}",
			].join("\n"),
			newText: "// wrong case",
		},
		{
			name: "deleted/missing guard clause",
			file: [
				"function transfer(from: Account, to: Account, amt: number) {",
				"  validateAccount(from);",
				"  validateAccount(to);",
				"  if (!from.isAdmin) throw new Error('forbidden');",
				"  from.balance -= amt;",
				"  to.balance += amt;",
				"  recordLedger(from, to, amt);",
				"  return true;",
				"}",
			].join("\n"),
			oldText: [
				"function transfer(from: Account, to: Account, amt: number) {",
				"  validateAccount(from);",
				"  validateAccount(to);",
				"  from.balance -= amt;",
				"  to.balance += amt;",
				"  recordLedger(from, to, amt);",
				"  return true;",
				"}",
			].join("\n"),
			newText: "// dropped auth",
		},
		{
			name: "whitespace-only oldText",
			file: "a\n   \nb\n   \nc\n",
			oldText: "  ",
			newText: "x",
		},
	];

	for (const c of cases) {
		assert.throws(
			() => applySmartEdits(c.file, [{ oldText: c.oldText, newText: c.newText }], "adv.ts"),
			Error,
			`expected rejection for adversarial case: ${c.name}`,
		);
	}
});

test("multi-edit reports ALL failures in one call and detects incremental edits", () => {
	const content = ["line 1", "line 2", "line 3", "line 4", "line 5"].join("\n");
	assert.throws(
		() =>
			applySmartEdits(
				content,
				[
					{ oldText: "line 1", newText: "LINE ONE" },
					{ oldText: "missing alpha", newText: "x" },
					{ oldText: "LINE ONE\nline 2", newText: "merged" },
				],
				"doc.txt",
			),
		(err: unknown) => {
			assert.ok(err instanceof Error);
			const msg = err.message;
			assert.match(msg, /edits\[1\]/);
			assert.match(msg, /edits\[2\]/);
			assert.match(msg, /matched after applying earlier edit\(s\)/);
			return true;
		},
	);
});

test("overlap rejection catches overlapping edits across different indices", () => {
	const content = "alpha\nbeta\ngamma\ndelta\n";
	assert.throws(
		() =>
			applySmartEdits(
				content,
				[
					{ oldText: "alpha\nbeta", newText: "1" },
					{ oldText: "beta\ngamma", newText: "2" },
				],
				"o.txt",
			),
		/edits\[0\] and edits\[1\] overlap/,
	);
});

test("formatBestWindowMismatch pinpoints the real divergence inside a 65-line block", () => {
	const fileLines = Array.from({ length: 80 }, (_, i) => `  const line_${i + 1} = ${i + 1};`);
	fileLines[45] = "  const line_46 = ACTUAL_VALUE;";
	const content = fileLines.join("\n");

	const oldLines = fileLines.slice(10, 75);
	oldLines[35] = "  const line_46 = EXPECTED_VALUE;";
	const ctx = formatBestWindowMismatch("minimal-ui.ts", content, oldLines.join("\n"));
	assert.ok(ctx);
	assert.match(ctx, /First mismatch at line 46:/);
	assert.match(ctx, /- expected:   const line_46 = EXPECTED_VALUE;/);
	assert.match(ctx, /\+ actual:     const line_46 = ACTUAL_VALUE;/);
});

test("prepareSmartEditArguments handles JSON-stringified edits, single object, and legacy fields", () => {
	const fromString = prepareSmartEditArguments({
		path: "a.ts",
		edits: JSON.stringify([{ oldText: "a", newText: "b" }]),
	}) as { edits: unknown[] };
	assert.deepEqual(fromString.edits, [{ oldText: "a", newText: "b" }]);

	const fromObj = prepareSmartEditArguments({
		path: "a.ts",
		edits: { oldText: "a", newText: "b" },
	}) as { edits: unknown[] };
	assert.deepEqual(fromObj.edits, [{ oldText: "a", newText: "b" }]);

	const fromLegacy = prepareSmartEditArguments({
		path: "a.ts",
		oldText: "a",
		newText: "b",
		replace_all: true,
	}) as { edits: unknown[]; replaceAll?: boolean };
	assert.equal(fromLegacy.replaceAll, true);
	assert.deepEqual(fromLegacy.edits, [{ oldText: "a", newText: "b", replaceAll: true }]);

	const fromLines = prepareSmartEditArguments({
		path: "a.ts",
		lines: JSON.stringify({ op: "replace", start_anchor: "1tv", end_anchor: "2yy", content: "x" }),
	}) as { lines: unknown[] };
	assert.deepEqual(fromLines.lines, [{ op: "replace", start: "1tv", end: "2yy", content: "x" }]);
});

test("createSmartEditToolDefinition preserves UTF-8 BOM and CRLF line endings", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-smart-edit-"));
	try {
		const target = join(dir, "win.txt");
		writeFileSync(target, "\uFEFFline1\r\nline2\r\nline3\r\n", "utf8");
		const def = createSmartEditToolDefinition();
		const res = await def.execute(
			"call-1",
			{ path: "win.txt", edits: [{ oldText: "line2", newText: "line2a\nline2b" }] },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.match(res.content[0]!.text, /Successfully replaced 1 block\(s\) in win\.txt\./);
		assert.deepEqual(res.details.matchTiers, ["exact"]);
		assert.equal(res.details.replacedCount, 1);
		assert.ok(res.details.diff.includes("+"));
		assert.ok(res.details.patch.includes("@@"));
		assert.equal(readFileSync(target, "utf8"), "\uFEFFline1\r\nline2a\r\nline2b\r\nline3\r\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createSmartEditToolDefinition supports hashline lines[] preserving BOM and CRLF", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-smart-edit-hl-"));
	try {
		const target = join(dir, "win.txt");
		writeFileSync(target, "\uFEFFalpha\r\nbeta\r\ngamma\r\n", "utf8");
		const a2 = `2${computeLineHash("beta")}`;
		const a3 = `3${computeLineHash("gamma")}`;
		const def = createSmartEditToolDefinition();
		const res = await def.execute(
			"call-hl-1",
			{
				path: "win.txt",
				lines: [
					{ op: "replace", start: a2, content: "BETA_1\nBETA_2" },
					{ op: "delete", start: a3 },
				],
			},
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.deepEqual(res.details.matchTiers, ["hashline", "hashline"]);
		assert.equal(res.details.replacedCount, 2);
		assert.equal(readFileSync(target, "utf8"), "\uFEFFalpha\r\nBETA_1\r\nBETA_2\r\n");

		// Mixing edits[] and lines[] is rejected clearly.
		await assert.rejects(
			() =>
				def.execute(
					"call-hl-mix",
					{
						path: "win.txt",
						edits: [{ oldText: "alpha", newText: "a" }],
						lines: [{ op: "delete", start: `1${computeLineHash("alpha")}` }],
					},
					undefined,
					undefined,
					{ cwd: dir },
				),
			/not both in one call/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("resolveEditMode routes models adaptively and honors env overrides", () => {
	assert.equal(resolveEditMode("gemini-4-hydrogen", {}), "hashline");
	assert.equal(resolveEditMode("gemini-helium", {}), "hashline");
	assert.equal(resolveEditMode("qwen4-35b-a3b-local", {}), "hashline");
	assert.equal(resolveEditMode("bonsai-2-27b-local", {}), "hashline");
	assert.equal(resolveEditMode("gemini-4-neon", {}), "replace");
	assert.equal(resolveEditMode("claude-opus-4-7", {}), "replace");
	assert.equal(resolveEditMode("orchestrator", {}), "replace");
	assert.equal(resolveEditMode("gemini-4-neon", { PI_EDIT_MODE: "hashline" }), "hashline");
	assert.equal(resolveEditMode("gemini-4-hydrogen", { PI_EDIT_MODE: "replace" }), "replace");
	assert.equal(resolveEditMode("custom-model-x", { PI_HASHLINE_MODELS: "custom-model" }), "hashline");
});

test("file staleness store annotates mismatch by default and blocks in strict mode", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-smart-edit-stale-"));
	try {
		const target = join(dir, "s.ts");
		writeFileSync(target, "const a = 1;\n", "utf8");
		const store = createFileStalenessStore();
		store.recordFromDisk(target);

		// External modification
		writeFileSync(target, "const a = 999;\n", "utf8");

		// Default mode: mismatch includes external-change note
		const defDefault = createSmartEditToolDefinition(undefined, { staleness: store, env: {} });
		await assert.rejects(
			() =>
				defDefault.execute(
					"s1",
					{ path: "s.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
					undefined,
					undefined,
					{ cwd: dir },
				),
			/changed on disk since your last read\/edit/,
		);

		// Strict mode: blocks even if edit would otherwise match
		const defStrict = createSmartEditToolDefinition(undefined, {
			staleness: store,
			env: { PI_EDIT_STRICT_STALENESS: "1" },
		});
		await assert.rejects(
			() =>
				defStrict.execute(
					"s2",
					{ path: "s.ts", edits: [{ oldText: "const a = 999;", newText: "const a = 2;" }] },
					undefined,
					undefined,
					{ cwd: dir },
				),
			/Re-read the file before editing/,
		);

		// Successful edit refreshes snapshot so follow-up edit is not stale
		await defDefault.execute(
			"s3",
			{ path: "s.ts", edits: [{ oldText: "const a = 999;", newText: "const a = 2;" }] },
			undefined,
			undefined,
			{ cwd: dir },
		);
		await defStrict.execute(
			"s4",
			{ path: "s.ts", edits: [{ oldText: "const a = 2;", newText: "const a = 3;" }] },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.equal(readFileSync(target, "utf8"), "const a = 3;\n");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("smartEdit enriches read results with hashlines in hashline mode and preserves structuredContent", () => {
	const handlers = new Map<string, Array<(e: any, ctx?: any) => any>>();
	let registeredName = "";
	smartEdit({
		registerTool(def: { name: string }) {
			registeredName = def.name;
		},
		on(name: string, fn: (e: any, ctx?: any) => any) {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
	} as never);
	assert.equal(registeredName, "edit");

	const onResult = handlers.get("tool_result")?.[0]!;
	const onBeforeStart = handlers.get("before_agent_start")?.[0]!;
	const prevMode = process.env.PI_EDIT_MODE;
	delete process.env.PI_EDIT_MODE;
	try {
		const raw = 'function hi() {\n  return "world";\n\n[Showing lines 4-5 of 10. Use offset=6 to continue.]';
		const readEvent = {
			type: "tool_result",
			toolName: "read",
			toolCallId: "r1",
			input: { path: "hi.ts", offset: 4 },
			content: [{ type: "text", text: raw }],
			structuredContent: raw,
			isError: false,
		};

		// Non-hashline model -> untouched
		assert.equal(onResult(readEvent, { cwd: "/tmp", model: { id: "gemini-4-neon" } }), undefined);

		// Nested codemode call -> untouched even on hashline model
		assert.equal(
			onResult({ ...readEvent, parentToolCallId: "cm1" }, { cwd: "/tmp", model: { id: "gemini-4-hydrogen" } }),
			undefined,
		);

		// Hashline model -> anchored output, footer un-hashed, structuredContent preserved
		const res = onResult(readEvent, { cwd: "/tmp", model: { id: "gemini-4-hydrogen" } });
		assert.equal(
			res.content[0].text,
			'4tz|function hi() {\n5ry|  return "world";\n\n[Showing lines 4-5 of 10. Use offset=6 to continue.]',
		);
		assert.equal(res.structuredContent, raw);

		// Image read -> untouched
		const imgEvent = {
			...readEvent,
			content: [
				{ type: "text", text: "Read image file [image/png]" },
				{ type: "image", data: "abc", mimeType: "image/png" },
			],
		};
		assert.equal(onResult(imgEvent, { cwd: "/tmp", model: { id: "gemini-4-hydrogen" } }), undefined);

		// before_agent_start appends guideline only in hashline mode, idempotently
		const guidelines: string[] = [];
		onBeforeStart({ systemPromptOptions: { promptGuidelines: guidelines } }, { model: { id: "gemini-4-neon" } });
		assert.equal(guidelines.length, 0);
		onBeforeStart({ systemPromptOptions: { promptGuidelines: guidelines } }, { model: { id: "gemini-4-hydrogen" } });
		onBeforeStart({ systemPromptOptions: { promptGuidelines: guidelines } }, { model: { id: "gemini-4-hydrogen" } });
		assert.equal(guidelines.length, 1);
		assert.match(guidelines[0]!, /LINE\+HASH\|TEXT anchors/);
	} finally {
		if (prevMode === undefined) delete process.env.PI_EDIT_MODE;
		else process.env.PI_EDIT_MODE = prevMode;
	}
});

test("checkPostEditSyntax validates .json edits with zero spawns", async () => {
	assert.equal(checkPostEditSyntax("ok.json", '\uFEFF{"a": 1}\n'), undefined);
	assert.equal(checkPostEditSyntax("notes.jsonc", "{ // comment\n}\n"), undefined);
	assert.match(checkPostEditSyntax("bad.json", '{"a": }') ?? "", /invalid JSON in bad\.json/);

	const dir = mkdtempSync(join(tmpdir(), "pi-smart-edit-json-"));
	try {
		const target = join(dir, "cfg.json");
		writeFileSync(target, '{"ok": true}\n', "utf8");
		const def = createSmartEditToolDefinition();

		const bad = await def.execute(
			"j1",
			{ path: "cfg.json", edits: [{ oldText: "true", newText: "tru" }] },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.match(bad.content[0]!.text, /\[Syntax check — invalid JSON in cfg\.json:/);

		const fixed = await def.execute(
			"j2",
			{ path: "cfg.json", edits: [{ oldText: "tru", newText: "false" }] },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.doesNotMatch(fixed.content[0]!.text, /Syntax check/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("formatBestWindowMismatch falls back to token overlap on single-line typos", () => {
	const content = [
		"  packages = [ pkgs.jq ];",
		"  env = {",
		'    PI_HUD_FONT_DIR = "${pkgs.nerd-fonts.fira-code}/share/fonts/truetype/NerdFonts/FiraCode";',
		"  };",
	].join("\n");
	const ctx = formatBestWindowMismatch("flake.nix", content, '    PI_HUD_FONT_DIR = "${pkgs.inter}/share/fonts/truetype";');
	assert.ok(ctx);
	assert.match(ctx, /First mismatch at line 3:/);
	assert.match(ctx, /PI_HUD_FONT_DIR/);
});
