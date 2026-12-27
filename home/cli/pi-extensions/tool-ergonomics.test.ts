import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import "./lib/test-setup.ts";

const {
	default: toolErgonomics,
	checkGitBashGuardrails,
	collapseCarriageReturns,
	formatEditDiffSnippet,
	formatEditMismatchContext,
	handleToolResult,
	maybeAutoFormatNix,
	realignEditIndentation,
	resolveConfig,
	splitBashStatusSuffix,
	truncateMiddle,
	truncateMiddleFromFile,
} = await import("./tool-ergonomics.ts");

test("collapseCarriageReturns collapses progress bars and preserves CRLF", () => {
	assert.equal(collapseCarriageReturns("plain\nlines"), "plain\nlines");
	assert.equal(collapseCarriageReturns("a\r\nb\r\n"), "a\nb\n");
	assert.equal(collapseCarriageReturns("10%\r50%\r100%\ndone\r"), "100%\ndone");
	assert.equal(collapseCarriageReturns("\r\r"), "");
});

test("truncateMiddle keeps 1/3 head and 2/3 tail with line counts and path", () => {
	const short = "line 1\nline 2\n";
	assert.deepEqual(truncateMiddle(short, 100), { text: short, truncated: false });

	const lines = Array.from({ length: 200 }, (_, i) => `line-${String(i + 1).padStart(3, "0")}: payload`);
	const big = `${lines.join("\n")}\n`;
	const out = truncateMiddle(big, 600, "/tmp/full.log");
	assert.equal(out.truncated, true);
	assert.match(out.text, /^line-001: payload/);
	assert.match(out.text, /line-200: payload\n$/);
	assert.match(out.text, /Full output \(200 lines\): \/tmp\/full\.log/);
	assert.ok(!out.text.includes("line-100: payload"));
});

test("truncateMiddleFromFile recovers progress-bar logs and slices >2MiB files", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tool-ergo-test-"));
	try {
		const progressFile = join(dir, "progress.log");
		writeFileSync(progressFile, `${"downloading 10%\r".repeat(500)}downloading 100%\ndone\n`);
		const recovered = truncateMiddleFromFile(progressFile, 500);
		assert.deepEqual(recovered, { text: "downloading 100%\ndone\n", truncated: false });

		const largeFile = join(dir, "large.log");
		const header = "FIRST_ERROR: boom at line 1\n";
		const middle = "x".repeat(2 * 1024 * 1024 + 4096) + "\n";
		const footer = "FINAL_SUMMARY: failed with 1 error\n";
		writeFileSync(largeFile, header + middle + footer);
		const sliced = truncateMiddleFromFile(largeFile, 600);
		assert.ok(sliced);
		assert.equal(sliced.truncated, true);
		assert.ok(sliced.text.includes("FIRST_ERROR: boom at line 1"));
		assert.ok(sliced.text.includes("FINAL_SUMMARY: failed with 1 error"));
		assert.ok(sliced.text.includes(`Full output: ${largeFile}`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("splitBashStatusSuffix isolates trailing exit/timeout notes", () => {
	assert.deepEqual(splitBashStatusSuffix("ok\n"), { body: "ok\n", suffix: "" });
	assert.deepEqual(splitBashStatusSuffix("err line\n\nCommand exited with code 2"), {
		body: "err line",
		suffix: "\n\nCommand exited with code 2",
	});
	assert.deepEqual(splitBashStatusSuffix("Command exited with code 1"), {
		body: "",
		suffix: "Command exited with code 1",
	});
	assert.deepEqual(splitBashStatusSuffix("partial\n\nCommand timed out after 300 seconds"), {
		body: "partial",
		suffix: "\n\nCommand timed out after 300 seconds",
	});
});

test("formatEditDiffSnippet caps at line boundary", () => {
	assert.equal(formatEditDiffSnippet("-a\n+b", 100), "-a\n+b");
	const longDiff = Array.from({ length: 40 }, (_, i) => `+line ${i} ${"x".repeat(20)}`).join("\n");
	const capped = formatEditDiffSnippet(longDiff, 120);
	assert.ok(capped.endsWith("[... diff truncated; use read to inspect the rest]"));
	assert.ok(capped.length < longDiff.length);
});

test("handleToolResult enriches edit results and skips errors or nested calls", () => {
	const cfg = resolveConfig({});
	const baseEvent: ToolResultEvent = {
		type: "tool_result",
		toolName: "edit",
		toolCallId: "tc-1",
		input: { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] },
		content: [{ type: "text", text: "Successfully replaced 1 block(s) in a.ts." }],
		details: { diff: " 1 -const a = 1;\n 1 +const a = 2;", firstChangedLine: 1 },
		isError: false,
	};

	const res = handleToolResult(baseEvent, cfg);
	assert.ok(res?.content);
	assert.equal(res.content[0]?.type, "text");
	assert.match(res.content[0].text, /Successfully replaced 1 block\(s\) in a\.ts\./);
	assert.match(res.content[0].text, /Changed lines \(- old, \+ new\):/);
	assert.match(res.content[0].text, /\+const a = 2;/);

	assert.equal(handleToolResult({ ...baseEvent, isError: true }, cfg), undefined);
	assert.equal(handleToolResult({ ...baseEvent, parentToolCallId: "codemode-1" }, cfg), undefined);
});

test("handleToolResult adds path to read image results and preserves structuredContent", () => {
	const cfg = resolveConfig({});
	const structured = { type: "image", data: "abc", mimeType: "image/png", note: "Read image file [image/png]" };
	const event: ToolResultEvent = {
		type: "tool_result",
		toolName: "read",
		toolCallId: "tc-2",
		input: { path: "shots/chart.png" },
		content: [
			{ type: "text", text: "Read image file [image/png]\n[Image resized]" },
			{ type: "image", data: "abc", mimeType: "image/png" },
		],
		structuredContent: structured,
		details: undefined,
		isError: false,
	};

	const res = handleToolResult(event, cfg);
	assert.ok(res?.content);
	assert.equal(res.content[0]?.type, "text");
	assert.equal(res.content[0].text, "Image shots/chart.png [image/png]\n[Image resized]");
	assert.deepEqual(res.structuredContent, structured);

	// Non-image read is left untouched.
	const textRead: ToolResultEvent = {
		type: "tool_result",
		toolName: "read",
		toolCallId: "tc-3",
		input: { path: "README.md" },
		content: [{ type: "text", text: "# Hello" }],
		structuredContent: "# Hello",
		details: undefined,
		isError: false,
	};
	assert.equal(handleToolResult(textRead, cfg), undefined);
});

test("handleToolResult collapses \\r, head/tail truncates bash output, and preserves structuredContent", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tool-ergo-bash-"));
	try {
		const cfg = resolveConfig({ PI_BASH_MAX_OUTPUT_CHARS: "300", PI_BASH_OUTPUT_DIR: dir });
		const structured = { output: "raw", truncated: false, exit_code: 1, wall_time_seconds: 0.4 };
		const body = Array.from({ length: 60 }, (_, i) => `row-${i + 1}: 10%\rrow-${i + 1}: 100%`).join("\n");
		const event: ToolResultEvent = {
			type: "tool_result",
			toolName: "bash",
			toolCallId: "tc-4",
			input: { command: "run" },
			content: [{ type: "text", text: `${body}\n\nCommand exited with code 1` }],
			structuredContent: structured,
			details: undefined,
			isError: true,
		};

		const res = handleToolResult(event, cfg);
		assert.ok(res?.content);
		assert.equal(res.content[0]?.type, "text");
		assert.ok(res.content[0].text.startsWith("row-1: 100%"));
		assert.ok(res.content[0].text.includes("row-60: 100%"));
		assert.ok(res.content[0].text.endsWith("\n\nCommand exited with code 1"));
		assert.ok(!res.content[0].text.includes("10%"));
		assert.deepEqual(res.structuredContent, structured);

		const savedPath = (res.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
		assert.ok(savedPath && savedPath.startsWith(dir));
		const savedContent = readFileSync(savedPath, "utf8");
		assert.ok(savedContent.includes("row-30: 100%"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("handleToolResult rebuilds head+tail from Pi's pre-truncated fullOutputPath", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tool-ergo-pretrunc-"));
	try {
		const fullPath = join(dir, "pi-bash-orig.log");
		const lines = Array.from({ length: 120 }, (_, i) => `step-${i + 1}: detail`);
		writeFileSync(fullPath, `${lines.join("\n")}\n`);

		const cfg = resolveConfig({ PI_BASH_MAX_OUTPUT_CHARS: "350" });
		const event: ToolResultEvent = {
			type: "tool_result",
			toolName: "bash",
			toolCallId: "tc-5",
			input: { command: "build" },
			content: [{ type: "text", text: "step-100: detail\n[Showing lines 100-120 of 120]" }],
			details: {
				fullOutputPath: fullPath,
				truncation: {
					content: "step-100: detail",
					truncated: true,
					truncatedBy: "lines",
					totalLines: 120,
					totalBytes: 2000,
					outputLines: 20,
					outputBytes: 400,
					lastLinePartial: false,
					firstLineExceedsLimit: false,
					maxLines: 20,
					maxBytes: 50_000,
				},
			},
			isError: false,
		};

		const res = handleToolResult(event, cfg);
		assert.ok(res?.content);
		assert.equal(res.content[0]?.type, "text");
		assert.ok(res.content[0].text.includes("step-1: detail"));
		assert.ok(res.content[0].text.includes("step-120: detail"));
		assert.ok(res.content[0].text.includes(fullPath));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("extension registers default bash timeout and idempotent prompt guideline", () => {
	const handlers = new Map<string, Array<(event: any) => any>>();
	const fakePi = {
		on(event: string, handler: (e: any) => any) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
	} as unknown as ExtensionAPI;

	toolErgonomics(fakePi);

	const beforeStart = handlers.get("before_agent_start") ?? [];
	assert.equal(beforeStart.length, 1);
	const guidelines: string[] = [];
	const sections: Record<string, string> = {};
	const fakeEvent = {
		systemPromptOptions: {
			promptGuidelines: guidelines,
			selectedTools: ["read", "bash", "code_search", "codemode"],
			sections,
		},
		get systemPrompt() {
			return `<rules>\n- Use bash for file operations like ls, rg, find\n${guidelines.map((g) => `- ${g}`).join("\n")}\n</rules>`;
		},
	};
	beforeStart[0]!(fakeEvent);
	beforeStart[0]!(fakeEvent);
	assert.equal(guidelines.length, 2);
	assert.match(guidelines[0]!, /300s timeout/);
	assert.match(guidelines[1]!, /In codemode scripts/);
	assert.match(guidelines[1]!, /setTimeout/);
	assert.match(guidelines[1]!, /isError/);
	assert.ok(sections.rules?.includes("use code_search instead of bash rg/grep"));
	assert.ok(!sections.rules?.includes("like ls, rg, find"));

	const toolCall = handlers.get("tool_call") ?? [];
	assert.equal(toolCall.length, 1);
	const bashDefault = { type: "tool_call", toolName: "bash", toolCallId: "1", input: { command: "echo hi" } };
	toolCall[0]!(bashDefault);
	assert.equal((bashDefault.input as { timeout?: number }).timeout, 300);

	const bashExplicit = {
		type: "tool_call",
		toolName: "bash",
		toolCallId: "2",
		input: { command: "nix build", timeout: 900 },
	};
	toolCall[0]!(bashExplicit);
	assert.equal(bashExplicit.input.timeout, 900);

	const readCall = { type: "tool_call", toolName: "read", toolCallId: "3", input: { path: "a.txt" } };
	toolCall[0]!(readCall);
	assert.equal("timeout" in readCall.input, false);
});

test("handleToolResult reuses existing pi-rs recovery path instead of double-teeing", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tool-ergo-pirs-"));
	try {
		const cfg = resolveConfig({ PI_BASH_MAX_OUTPUT_CHARS: "300", PI_BASH_OUTPUT_DIR: dir });
		const piRsPath = "/home/user/.local/share/pi-rs/tee/abcdef123456.log.gz";
		const body =
			Array.from({ length: 40 }, (_, i) => `row-${i + 1}: payload`).join("\n") +
			`\n[full output: ${piRsPath}]\n`;
		const event: ToolResultEvent = {
			type: "tool_result",
			toolName: "bash",
			toolCallId: "tc-pirs",
			input: { command: "pi-rs cargo test" },
			content: [{ type: "text", text: body }],
			details: undefined,
			isError: false,
		};

		const res = handleToolResult(event, cfg);
		assert.ok(res?.content);
		assert.equal((res.details as { fullOutputPath?: string } | undefined)?.fullOutputPath, piRsPath);
		assert.equal(res.content[0]?.type, "text");
		assert.ok(res.content[0].text.includes(piRsPath));
		assert.match(res.content[0].text, /pi-rs read .*\.log\.gz --grep PATTERN/);
		assert.ok(!res.content[0].text.includes("rg -n PATTERN"));
		// No duplicate /tmp/pi-bash-*.log written into outputDir.
		const created = readFileSync; // keep import used
		assert.ok(created);
		assert.equal(
			(res.details as { fullOutputPath?: string } | undefined)?.fullOutputPath?.startsWith(dir),
			false,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("tool_call blocks single-quoted pi-rs cross-system nix build and ignores quoted string literals", () => {
	const handlers = new Map<string, Array<(e: any) => any>>();
	toolErgonomics({
		on: (name: string, fn: (e: any) => any) => {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
	} as never);
	const toolCall = handlers.get("tool_call")?.[0]!;
	assert.ok(toolCall);

	const otherSys = process.arch === "arm64" ? "x86_64-linux" : "aarch64-linux";
	const quoted = {
		type: "tool_call",
		toolName: "bash",
		toolCallId: "q1",
		input: { command: `pi-rs nix build --builders '' --no-link '.#checks.${otherSys}.fast'` },
	};
	const blockedQuoted = toolCall(quoted);
	assert.equal(blockedQuoted?.block, true);
	assert.match(blockedQuoted?.reason ?? "", /Blocked cross-system local nix build/);

	// Must not false-positive when `nix build` only appears inside a script literal.
	const inScript = {
		type: "tool_call",
		toolName: "bash",
		toolCallId: "s1",
		input: { command: `python3 -c 'print("nix build .#checks.${otherSys}.fast")'` },
	};
	assert.equal(toolCall(inScript), undefined);
});

test("tool_call blocks raw node --test on pi extensions without PI_EXTENSION_NODE_MODULES", () => {
	const handlers = new Map<string, Array<(e: any) => any>>();
	toolErgonomics({
		on: (name: string, fn: (e: any) => any) => {
			handlers.set(name, [...(handlers.get(name) ?? []), fn]);
		},
	} as never);
	const toolCall = handlers.get("tool_call")?.[0]!;
	assert.ok(toolCall);

	const raw = {
		type: "tool_call",
		toolName: "bash",
		toolCallId: "n1",
		input: { command: "node --experimental-strip-types --test home/cli/pi-extensions/outline/outline.test.ts" },
	};
	const blocked = toolCall(raw);
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /nix run \.#check -- pi-ext home\/cli\/pi-extensions\/outline\/outline\.test\.ts/);

	const withEnv = {
		type: "tool_call",
		toolName: "bash",
		toolCallId: "n2",
		input: { command: "PI_EXTENSION_NODE_MODULES=/nix/store/x node --test home/cli/pi-extensions/outline/outline.test.ts" },
	};
	assert.equal(toolCall(withEnv), undefined);
});

test("tool_call blocks raw sudo and classifySerializedLock detects nix and git index ops", async () => {
	const { classifySerializedLock } = await import("./tool-ergonomics.ts");
	assert.equal(classifySerializedLock("nix build --no-link .#checks.x86_64-linux.fast"), "nix");
	assert.equal(classifySerializedLock("nix run .#check -- fast"), "nix");
	assert.equal(classifySerializedLock("git add foo.ts"), "git");
	assert.equal(classifySerializedLock("git -C /tmp/repo commit -m msg"), "git");
	assert.equal(classifySerializedLock("git status --short"), undefined);
	assert.equal(classifySerializedLock("ls -la"), undefined);

	const handlers = new Map<string, Array<(e: any) => any>>();
	toolErgonomics({
		on: (name: string, fn: (e: any) => any) => {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
	} as any);
	const toolCall = handlers.get("tool_call")![0]!;
	const res = await toolCall({ toolName: "bash", toolCallId: "s1", input: { command: "sudo ls /root" } });
	assert.equal(res?.block, true);
	assert.match(res?.reason ?? "", /elevate/);
	assert.equal(await toolCall({ toolName: "bash", toolCallId: "s2", input: { command: "echo sudo is cool" } }), undefined);
});

test("tool_call synchronously blocks concurrent nix/git locks instead of deadlocking and releases cleanly", async () => {
	const handlers = new Map<string, Array<(e: any, ctx?: any) => any>>();
	toolErgonomics({
		on: (name: string, fn: (e: any, ctx?: any) => any) => {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
	} as any);
	const toolCall = handlers.get("tool_call")![0]!;
	const toolExecEnd = handlers.get("tool_execution_end")![0]!;
	const toolResult = handlers.get("tool_result")![0]!;
	const agentEnd = handlers.get("agent_end")![0]!;

	// Two nix calls in the same batch: first allowed, second synchronously blocked (never awaits a Promise).
	const firstNix = toolCall({ toolName: "bash", toolCallId: "n1", input: { command: "nix build --no-link .#checks.x86_64-linux.fast" } }, { cwd: "/repo" });
	assert.equal(firstNix, undefined);
	const secondNix = toolCall({ toolName: "bash", toolCallId: "n2", input: { command: "nix run .#check -- cross-eval" } }, { cwd: "/repo" });
	assert.equal(secondNix?.block, true);
	assert.match(secondNix?.reason ?? "", /concurrent nix/);

	// Non-lock commands remain unaffected while nix lock is held.
	assert.equal(toolCall({ toolName: "bash", toolCallId: "ls1", input: { command: "ls -la" } }, { cwd: "/repo" }), undefined);

	// Releasing via tool_execution_end frees the lock for a subsequent nix command.
	toolExecEnd({ toolCallId: "n1" });
	assert.equal(toolCall({ toolName: "bash", toolCallId: "n3", input: { command: "nix run .#check -- cross-eval" } }, { cwd: "/repo" }), undefined);

	// Releasing via tool_result also frees the lock.
	toolResult({ toolName: "bash", toolCallId: "n3", isError: false, content: [] }, { cwd: "/repo" });
	assert.equal(toolCall({ toolName: "bash", toolCallId: "n4", input: { command: "nix build --no-link .#checks.x86_64-linux.fast" } }, { cwd: "/repo" }), undefined);

	// Same synchronous block/release behavior for git index ops in the same cwd.
	assert.equal(toolCall({ toolName: "bash", toolCallId: "g1", input: { command: "git add foo.ts" } }, { cwd: "/repo" }), undefined);
	const secondGit = toolCall({ toolName: "bash", toolCallId: "g2", input: { command: "git commit -m test" } }, { cwd: "/repo" });
	assert.equal(secondGit?.block, true);
	assert.match(secondGit?.reason ?? "", /concurrent git index/);

	// Different cwd is independent.
	assert.equal(toolCall({ toolName: "bash", toolCallId: "g3", input: { command: "git add bar.ts" } }, { cwd: "/other" }), undefined);

	// agent_end clears all held locks.
	agentEnd({});
	assert.equal(toolCall({ toolName: "bash", toolCallId: "n5", input: { command: "nix build --no-link .#checks.x86_64-linux.fast" } }, { cwd: "/repo" }), undefined);
	assert.equal(toolCall({ toolName: "bash", toolCallId: "g4", input: { command: "git add baz.ts" } }, { cwd: "/repo" }), undefined);
});

test("tool_call completes Pi's two-phase executeToolCallsParallel prepare loop synchronously without deadlocking", () => {
	type HookFn = (event: Record<string, unknown>, ctx?: Record<string, unknown>) => unknown;
	const handlers = new Map<string, HookFn[]>();
	const fakePi = {
		on: (name: string, fn: HookFn) => {
			const list = handlers.get(name) ?? [];
			list.push(fn);
			handlers.set(name, list);
		},
	} as unknown as Parameters<typeof toolErgonomics>[0];
	toolErgonomics(fakePi);
	const toolCall = handlers.get("tool_call")![0]!;
	const toolExecEnd = handlers.get("tool_execution_end")![0]!;

	const batch = [
		{ toolCallId: "p1", command: "nix build --builders '' --no-link .#checks.x86_64-linux.fast" },
		{ toolCallId: "p2", command: "nix run .#check -- pi-ext home/cli/pi-extensions/outline/outline.test.ts" },
		{ toolCallId: "p3", command: "git add home/desktop/tern/plugins/outline/window.luau" },
		{ toolCallId: "p4", command: "git commit -m 'test'" },
	];

	// Phase 1 (Pi's executeToolCallsParallel prepare loop): prepare ALL calls BEFORE any prepared call executes.
	const prepared: string[] = [];
	const blocked: string[] = [];
	for (const item of batch) {
		const res = toolCall({ toolName: "bash", toolCallId: item.toolCallId, input: { command: item.command } }, { cwd: "/repo" }) as { block?: boolean; then?: unknown } | undefined;
		assert.notEqual(typeof res?.then, "function", `tool_call for ${item.toolCallId} must return synchronously, never a Promise`);
		if (res?.block) {
			// Blocked calls emit tool_execution_end immediately during Phase 1 and must NOT release the lock holder.
			toolExecEnd({ toolCallId: item.toolCallId });
			blocked.push(item.toolCallId);
		} else {
			prepared.push(item.toolCallId);
		}
	}

	assert.deepEqual(prepared, ["p1", "p3"]);
	assert.deepEqual(blocked, ["p2", "p4"]);

	// While p1 and p3 are still prepared/running, another concurrent nix/git call stays blocked.
	assert.equal((toolCall({ toolName: "bash", toolCallId: "p5", input: { command: "nix eval .#foo" } }, { cwd: "/repo" }) as { block?: boolean } | undefined)?.block, true);
	assert.equal((toolCall({ toolName: "bash", toolCallId: "p6", input: { command: "git stash" } }, { cwd: "/repo" }) as { block?: boolean } | undefined)?.block, true);

	// Phase 2: execution completes and releases locks; also verify a downstream blocker releasing via tool_execution_end.
	for (const id of prepared) toolExecEnd({ toolCallId: id });

	assert.equal(toolCall({ toolName: "bash", toolCallId: "p7", input: { command: "nix eval .#foo" } }, { cwd: "/repo" }), undefined);
	// Simulate a downstream extension (e.g. safety-net) blocking p7 after tool-ergonomics claimed the lock.
	toolExecEnd({ toolCallId: "p7" });
	assert.equal(toolCall({ toolName: "bash", toolCallId: "p8", input: { command: "nix eval .#bar" } }, { cwd: "/repo" }), undefined);
});

test("formatEditMismatchContext anchors on most distinctive line and lists non-unique line numbers", () => {
	const content = [
		"{",
		'  "models": [',
		"    {",
		'      "id": "model-a",',
		'      "name": "A"',
		"    },",
		"    {",
		'      "id": "model-b",',
		'      "name": "B_ACTUAL"',
		"    }",
		"  ]",
		"}",
	].join("\n");
	const needle = ["    {", '      "id": "model-b",', '      "name": "B_EXPECTED"'].join("\n");
	const res = formatEditMismatchContext("models.json", content, needle);
	assert.ok(res);
	assert.match(res, /First mismatch at line 9:/);
	assert.match(res, /- expected:       "name": "B_EXPECTED"/);
	assert.match(res, /\+ actual:         "name": "B_ACTUAL"/);

	const dupContent = ["a", "x", "y", "b", "x", "y", "c", "x", "y"].join("\n");
	const dupRes = formatEditMismatchContext("dup.txt", dupContent, "x\ny", "Found 3 occurrences of edits[0]");
	assert.ok(dupRes);
	assert.match(dupRes, /Matches at line 2, line 5, line 8 in dup\.txt:/);
});

test("realignEditIndentation handles uniform indent/dedent and rejects ambiguous or exact matches", () => {
	const file = [
		"function demo() {",
		"    if (ok) {",
		"        doA();",
		"        doB();",
		"    }",
		"}",
	].join("\n");

	// Verbatim match -> null (no-op)
	assert.equal(realignEditIndentation(file, "        doA();\n        doB();", "        doC();"), null);

	// Under-indented unique match -> adds 4 spaces
	const added = realignEditIndentation(file, "    doA();\n    doB();", "    doC();\n    doD();");
	assert.deepEqual(added, {
		oldText: "        doA();\n        doB();",
		newText: "        doC();\n        doD();",
	});

	// Over-indented unique match -> strips 4 spaces
	const stripped = realignEditIndentation(file, "            doA();\n            doB();", "            doC();");
	assert.deepEqual(stripped, {
		oldText: "        doA();\n        doB();",
		newText: "        doC();",
	});

	// Mixed indentation delta -> null
	assert.equal(realignEditIndentation(file, "    doA();\n  doB();", "    doC();"), null);

	// Ambiguous (>1 match) -> null
	const dup = "    x();\n    y();\n        x();\n        y();\n";
	assert.equal(realignEditIndentation(dup, "x();\ny();", "z();"), null);
});

test("checkGitBashGuardrails blocks pre-staged sweeps and remote-ahead pushes", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-git-guard-"));
	const remoteDir = join(dir, "remote.git");
	const repoA = join(dir, "repoA");
	const repoB = join(dir, "repoB");
	try {
		const git = (cwd: string, args: string[]) =>
			execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
				cwd,
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
		git(dir, ["init", "--bare", "-b", "main", remoteDir]);
		git(dir, ["clone", remoteDir, repoA]);
		git(repoA, ["checkout", "-B", "main"]);
		writeFileSync(join(repoA, "a.txt"), "1\n");
		git(repoA, ["add", "a.txt"]);
		git(repoA, ["commit", "-m", "init"]);
		git(repoA, ["push", "-u", "origin", "main"]);

		// 1. Pre-staged file sweep guard
		writeFileSync(join(repoA, "other.txt"), "other\n");
		git(repoA, ["add", "other.txt"]);
		writeFileSync(join(repoA, "mine.txt"), "mine\n");
		const blockedSweep = checkGitBashGuardrails('git add mine.txt && git commit -m "mine"', repoA);
		assert.equal(blockedSweep?.block, true);
		assert.match(blockedSweep?.reason ?? "", /other\.txt/);
		assert.equal(checkGitBashGuardrails('git add mine.txt && git commit --only mine.txt -m "mine"', repoA), undefined);

		// 2. Remote-ahead push guard
		git(dir, ["clone", remoteDir, repoB]);
		writeFileSync(join(repoB, "b.txt"), "2\n");
		git(repoB, ["add", "b.txt"]);
		git(repoB, ["commit", "-m", "remote-commit"]);
		git(repoB, ["push", "origin", "main"]);

		const blockedPush = checkGitBashGuardrails("git push origin main", repoA);
		assert.equal(blockedPush?.block, true);
		assert.match(blockedPush?.reason ?? "", /ahead of local HEAD/);
		assert.equal(checkGitBashGuardrails("git push --dry-run origin main", repoA), undefined);
		assert.equal(checkGitBashGuardrails("git push --force-with-lease origin main", repoA), undefined);
		// repoB is up to date with remote -> allowed
		assert.equal(checkGitBashGuardrails("git push origin main", repoB), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("handleToolResult resolves relative edit error paths against ctx.cwd and skips duplicate context", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tool-ergo-cwd-"));
	try {
		const target = join(dir, "sample.ts");
		writeFileSync(target, "const a = 1;\nconst b = 2;\nconst c = ACTUAL;\n", "utf8");
		const cfg = resolveConfig({});

		// Relative path resolved via ctx.cwd
		const errEvent: ToolResultEvent = {
			type: "tool_result",
			toolName: "edit",
			toolCallId: "tc-cwd-1",
			input: { path: "sample.ts", edits: [{ oldText: "const b = 2;\nconst c = EXPECTED;", newText: "x" }] },
			content: [{ type: "text", text: "Could not find the exact text in sample.ts." }],
			details: undefined,
			isError: true,
		};
		const enriched = handleToolResult(errEvent, cfg, dir);
		assert.ok(enriched?.content);
		assert.equal(enriched.content[0]?.type, "text");
		assert.match(enriched.content[0].text, /Nearby context in sample\.ts:/);
		assert.match(enriched.content[0].text, /First mismatch at line 3:/);

		// Already enriched by smart-edit -> skip duplicate append
		const alreadyEnriched: ToolResultEvent = {
			...errEvent,
			content: [{ type: "text", text: "Could not find edits[0]\nNearby context in sample.ts:\n   1| const a = 1;" }],
		};
		assert.equal(handleToolResult(alreadyEnriched, cfg, dir), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("formatEditMismatchContext handles long blocks and fuzzy duplicate occurrences", () => {
	const fileLines = Array.from({ length: 70 }, (_, i) => `  const item_${i + 1} = ${i + 1};`);
	fileLines[50] = "  const item_51 = ACTUAL;";
	const oldLines = fileLines.slice(10, 65);
	oldLines[40] = "  const item_51 = EXPECTED;";
	const ctx = formatEditMismatchContext("long.ts", fileLines.join("\n"), oldLines.join("\n"));
	assert.ok(ctx);
	assert.match(ctx, /First mismatch at line 51:/);
	assert.match(ctx, /- expected:   const item_51 = EXPECTED;/);
	assert.match(ctx, /\+ actual:     const item_51 = ACTUAL;/);

	// Fuzzy duplicate match (smart quotes in file vs ASCII in oldText)
	const dupFuzzy = ["const a = \u201Chi\u201D;", "other();", "const a = \u201Chi\u201D;"].join("\n");
	const dupCtx = formatEditMismatchContext("fuzzy.ts", dupFuzzy, 'const a = "hi";', "Found 2 occurrences");
	assert.ok(dupCtx);
	assert.match(dupCtx, /Matches at line 1, line 3 in fuzzy\.ts:/);

	// Token-overlap fallback when no line matches verbatim.
	const flakeSample = [
		"  env = {",
		'    PI_HUD_FONT_DIR = "${pkgs.nerd-fonts.fira-code}/share/fonts/truetype/NerdFonts/FiraCode";',
		"  };",
	].join("\n");
	const tokCtx = formatEditMismatchContext(
		"flake.nix",
		flakeSample,
		'    PI_HUD_FONT_DIR = "${pkgs.inter}/share/fonts/truetype";',
	);
	assert.ok(tokCtx);
	assert.match(tokCtx, /First mismatch at line 2:/);
	assert.match(tokCtx, /PI_HUD_FONT_DIR/);
});

test("maybeAutoFormatNix formats .nix files on write/edit, skips non-.nix, and respects PI_AUTO_NIXFMT=0", () => {
	assert.equal(resolveConfig({}).autoFormatNix, true);
	assert.equal(resolveConfig({ PI_AUTO_NIXFMT: "0" }).autoFormatNix, false);

	const dir = mkdtempSync(join(tmpdir(), "pi-tool-ergo-nixfmt-"));
	const binDir = join(dir, "bin");
	mkdirSync(binDir);
	const fakeNixfmt = join(binDir, "nixfmt");
	writeFileSync(
		fakeNixfmt,
		'#!/bin/sh\nfor f in "$@"; do\n  sed -i \'s/a=1/a = 1/g\' "$f"\ndone\n',
	);
	chmodSync(fakeNixfmt, 0o755);

	const origPath = process.env.PATH;
	process.env.PATH = `${binDir}:${origPath ?? ""}`;
	try {
		const nixFile = join(dir, "sample.nix");
		const txtFile = join(dir, "sample.txt");
		writeFileSync(nixFile, "{ a=1; }\n");
		writeFileSync(txtFile, "{ a=1; }\n");

		// Disabled flag and non-.nix files are no-ops.
		assert.equal(maybeAutoFormatNix("sample.nix", dir, false), false);
		assert.equal(maybeAutoFormatNix("sample.txt", dir, true), false);
		assert.equal(readFileSync(nixFile, "utf8"), "{ a=1; }\n");

		// Successful write triggers auto-format and appends note.
		const cfg = resolveConfig({});
		const writeEvent = {
			type: "tool_result",
			toolCallId: "w1",
			toolName: "write",
			input: { path: "sample.nix", content: "{ a=1; }\n" },
			content: [{ type: "text", text: "Successfully wrote to sample.nix" }],
			details: undefined,
			isError: false,
		} as unknown as ToolResultEvent;
		const res = handleToolResult(writeEvent, cfg, dir);
		assert.ok(res?.content?.[0] && res.content[0].type === "text");
		assert.match(res.content[0].text, /\[auto-formatted with nixfmt\]/);
		assert.equal(readFileSync(nixFile, "utf8"), "{ a = 1; }\n");

		// Already-formatted file returns false (no spurious note).
		assert.equal(maybeAutoFormatNix("sample.nix", dir, true), false);
	} finally {
		process.env.PATH = origPath;
		rmSync(dir, { recursive: true, force: true });
	}
});
