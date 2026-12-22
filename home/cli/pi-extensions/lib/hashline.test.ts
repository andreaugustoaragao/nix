import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
	applyHashlineEdits,
	computeLineHash,
	formatHashLine,
	formatHashLines,
	formatReadOutputWithHashlines,
	parseAnchor,
} from "./hashline.ts";

test("computeLineHash matches pi-rs hash golden vectors bit-for-bit", () => {
	// Verified directly against `pi-rs hash -`
	const vectors: Array<[string, string]> = [
		["hello", "tv"],
		["hello   ", "tv"],
		["hello\r", "tv"],
		["", "yy"],
		["  trailing space  ", "ss"],
		["function hi() {", "tz"],
		['  return "world";', "ry"],
		["}", "rk"],
		["export function computeVeryLongLineHashCheck(alpha: number, beta: string): boolean {", "rz"],
		['  const emoji = "café 🚀 — smart";', "ft"],
	];
	for (const [line, expected] of vectors) {
		assert.equal(computeLineHash(line), expected, `hash mismatch for ${JSON.stringify(line)}`);
	}
	assert.equal(formatHashLine(4, "function hi() {"), "4tz|function hi() {");
	assert.equal(formatHashLines("hello\n}", 10), "10tv|hello\n11rk|}");
});

test("parseAnchor supports compact, colon, and pasted full-line anchors", () => {
	assert.deepEqual(parseAnchor("42sr"), { line: 42, hash: "sr" });
	assert.deepEqual(parseAnchor("42:sr"), { line: 42, hash: "sr" });
	assert.deepEqual(parseAnchor(" 42SR|function hi() { "), { line: 42, hash: "sr" });
	assert.throws(() => parseAnchor("bad"), /Invalid hashline anchor/);
	assert.throws(() => parseAnchor("0aa"), /1-indexed/);
});

test("formatReadOutputWithHashlines preserves offset and leaves truncation footers un-hashed", () => {
	const raw = 'function hi() {\n  return "world";\n\n[Showing lines 4-5 of 20. Use offset=6 to continue.]';
	const formatted = formatReadOutputWithHashlines(raw, 4);
	assert.equal(
		formatted,
		'4tz|function hi() {\n5ry|  return "world";\n\n[Showing lines 4-5 of 20. Use offset=6 to continue.]',
	);

	const oversize = "[Line 1 is 100KB, exceeds 50KB limit. Use bash: sed -n '1p' foo | head -c 51200]";
	assert.equal(formatReadOutputWithHashlines(oversize, 1), oversize);
});

test("applyHashlineEdits handles replace, insert_after, insert_before, and delete", () => {
	const content = ["alpha", "beta", "gamma", "delta"].join("\n");
	const a1 = `1${computeLineHash("alpha")}`;
	const a2 = `2${computeLineHash("beta")}`;
	const a3 = `3${computeLineHash("gamma")}`;
	const a4 = `4${computeLineHash("delta")}`;

	const replaced = applyHashlineEdits(
		content,
		[{ op: "replace", start: a2, end: a3, content: "BETA\nGAMMA" }],
		"test.txt",
	);
	assert.equal(replaced.newContent, ["alpha", "BETA", "GAMMA", "delta"].join("\n"));

	const multi = applyHashlineEdits(
		content,
		[
			{ op: "insert_before", start: a1, content: "HEADER" },
			{ op: "insert_after", start: a4, content: "FOOTER" },
			{ op: "delete", start: a2 },
		],
		"test.txt",
	);
	assert.equal(multi.newContent, ["HEADER", "alpha", "gamma", "delta", "FOOTER"].join("\n"));
	assert.equal(multi.replacedCount, 3);

	// Simultaneous replace + insert_before + insert_after on the exact same anchor.
	const sameLine = applyHashlineEdits(
		content,
		[
			{ op: "replace", start: a2, content: "BETA_REPLACED" },
			{ op: "insert_before", start: a2, content: "BEFORE_BETA" },
			{ op: "insert_after", start: a2, content: "AFTER_BETA" },
		],
		"same.txt",
	);
	assert.equal(
		sameLine.newContent,
		["alpha", "BEFORE_BETA", "BETA_REPLACED", "AFTER_BETA", "gamma", "delta"].join("\n"),
	);
});

test("applyHashlineEdits reports all hash mismatches with refreshed lines and relocation hints", () => {
	const content = ["top", "moved line", "mid", "other", "bottom"].join("\n");
	const movedHash = computeLineHash("moved line");
	const wrongHash = movedHash === "aa" ? "bb" : "aa";

	assert.throws(
		() =>
			applyHashlineEdits(
				content,
				[
					{ op: "replace", start: `4${movedHash}`, content: "x" },
					{ op: "replace", start: `1${wrongHash}`, content: "y" },
				],
				"doc.txt",
			),
		(err: unknown) => {
			assert.ok(err instanceof Error);
			const msg = err.message;
			assert.match(msg, /lines\[0\]/);
			assert.match(msg, /hash mismatch at line 4/);
			assert.match(msg, new RegExp(`hash ${movedHash} now at line 2`));
			assert.match(msg, /Updated lines in doc\.txt:/);
			assert.match(msg, /lines\[1\]/);
			assert.match(msg, /hash mismatch at line 1/);
			return true;
		},
	);
});

test("applyHashlineEdits rejects overlapping ranges", () => {
	const content = ["l1", "l2", "l3", "l4"].join("\n");
	const a1 = `1${computeLineHash("l1")}`;
	const a2 = `2${computeLineHash("l2")}`;
	const a3 = `3${computeLineHash("l3")}`;
	assert.throws(
		() =>
			applyHashlineEdits(
				content,
				[
					{ op: "replace", start: a1, end: a2, content: "A" },
					{ op: "replace", start: a2, end: a3, content: "B" },
				],
				"o.txt",
			),
		/overlap/,
	);
});

test("applyHashlineEdits auto-strips accidental hashline prefixes from content", () => {
	const content = ['function hi() {', '  return "world";', "}"].join("\n");
	const a2 = `2${computeLineHash('  return "world";')}`;
	const res = applyHashlineEdits(
		content,
		[{ op: "replace", start: a2, content: '2ry|  return "earth";' }],
		"hi.ts",
	);
	assert.equal(res.strippedPrefixes, true);
	assert.equal(res.newContent, ['function hi() {', '  return "earth";', "}"].join("\n"));
});

test("applyHashlineEdits boundary-duplication guard catches long duplicates and ignores short braces", () => {
	const content = [
		"const untouchedAboveLine = 12345;",
		"const targetLineToChange = 1;",
		"const untouchedBelowLine = 67890;",
	].join("\n");
	const a2 = `2${computeLineHash("const targetLineToChange = 1;")}`;
	assert.throws(
		() =>
			applyHashlineEdits(
				content,
				[
					{
						op: "replace",
						start: a2,
						content: "const untouchedAboveLine = 12345;\nconst targetLineToChange = 2;",
					},
				],
				"b.ts",
			),
		/duplicates untouched line 1/,
	);

	// Short lines like "}" must not trigger false positives.
	const braces = ["}", "const x = 1;", "}"].join("\n");
	const b2 = `2${computeLineHash("const x = 1;")}`;
	const ok = applyHashlineEdits(braces, [{ op: "replace", start: b2, content: "}\nconst x = 2;" }], "braces.ts");
	assert.equal(ok.newContent, ["}", "}", "const x = 2;", "}"].join("\n"));

	// Missing `end` anchor when content restates line `start` and untouched line `start + 1`.
	const nix = [
		'  hyprDropdown = pkgs.writeShellScriptBin "hypr-dropdown" \'\'',
		"    echo ok",
		"  '';",
		"in",
	].join("\n");
	const n1 = `1${computeLineHash(nix.split("\n")[0]!)}`;
	assert.throws(
		() =>
			applyHashlineEdits(
				nix,
				[
					{
						op: "replace",
						start: n1,
						content: '  hyprDropdown = pkgs.writeShellScriptBin "hypr-dropdown" \'\'\n    echo ok\n  \'\';\n  hyprStatus = 1;',
					},
				],
				"hyprland.nix",
			),
		/missing `end` anchor — content restates untouched line 2/,
	);
});

test("formatHashLines matches live `pi-rs hash -` output byte-for-byte across edge cases", () => {
	const piRsBin = process.env.PI_RS_BIN || "pi-rs";
	const fixture = [
		"",
		"a",
		"0123456789abcdef", // exact 16-byte xxHash32 stripe boundary
		"0123456789abcdef0", // 17 bytes
		"  trailing spaces   ",
		"\t\tindented with tabs\t",
		"export function computeVeryLongLineHashCheck(alpha: number, beta: string): boolean {",
		'  const unicode = "café 🚀 — “smart” quotes 日本語";',
		"const symbols = `~!@#$%^&*()_+-=[]{}|;:',.<>?/`;",
		"final line",
	].join("\n");

	const proc = spawnSync(piRsBin, ["hash", "--full", "-"], {
		input: fixture,
		encoding: "utf8",
	});
	assert.equal(proc.error, undefined, `failed to spawn ${piRsBin}: ${proc.error?.message}`);
	assert.equal(proc.status, 0, `pi-rs hash exited ${proc.status}: ${proc.stderr}`);
	assert.equal(`${formatHashLines(fixture, 1)}\n`, proc.stdout);
});
