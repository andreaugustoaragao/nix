import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "./lib/test-setup.ts";

const { DEFAULT_DECISION_URL } = await import("./lib/decision.ts");
const { registerDecisionTools } = await import("./decision-tools.ts");

type ToolDef = {
	name: string;
	parameters: {
		properties: Record<string, unknown>;
		required?: string[];
	};
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: { cwd: string },
	) => Promise<{
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
		details?: unknown;
	}>;
};

function makePng(width: number, height: number): Buffer {
	const buf = Buffer.alloc(24);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return buf;
}

function captureTools(options?: {
	env?: Record<string, string | undefined>;
	fetchImpl?: typeof fetch;
}) {
	const tools = new Map<string, ToolDef>();
	const pi = {
		registerTool(def: ToolDef) {
			tools.set(def.name, def);
		},
	};
	registerDecisionTools(pi as never, options);
	return tools;
}

test("decision-tools registers decision_classify and decision_locate with expected schemas", () => {
	const tools = captureTools({ env: {} });
	assert.deepEqual([...tools.keys()].sort(), ["decision_classify", "decision_locate"]);

	const classify = tools.get("decision_classify")!;
	assert.ok("state" in classify.parameters.properties);
	assert.ok("questions" in classify.parameters.properties);
	assert.ok("imagePaths" in classify.parameters.properties);
	assert.deepEqual(classify.parameters.required?.sort(), ["questions", "state"]);

	const locate = tools.get("decision_locate")!;
	assert.ok("imagePath" in locate.parameters.properties);
	assert.ok("targets" in locate.parameters.properties);
	assert.ok("presenceThreshold" in locate.parameters.properties);
	assert.deepEqual(locate.parameters.required?.sort(), ["imagePath", "targets"]);
});

test("decision_classify uses DEFAULT_DECISION_URL fallback, attaches images, and handles unreachable errors", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-decision-tools-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const pngPath = join(dir, "sample.png");
	await writeFile(pngPath, makePng(200, 100));

	let seenUrl = "";
	let seenBody: Record<string, unknown> = {};
	const tools = captureTools({
		env: {},
		fetchImpl: async (url, init) => {
			seenUrl = String(url);
			seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					model: "clef-flash",
					answers: { verdict: { type: "choice", choice: "pass", probabilities: { pass: 0.95 } } },
				}),
				{ status: 200 },
			);
		},
	});

	const res = await tools.get("decision_classify")!.execute(
		"tc-1",
		{
			state: "all green",
			questions: {
				verdict: {
					type: "choice",
					instructions: "Pass or fail?",
					criteria: { pass: "passes", fail: "fails" },
				},
			},
			imagePaths: ["sample.png"],
		},
		undefined,
		undefined,
		{ cwd: dir },
	);

	assert.equal(res.isError, undefined);
	assert.equal(seenUrl, DEFAULT_DECISION_URL);
	assert.ok(Array.isArray(seenBody.files) && (seenBody.files as string[]).length === 1);
	const parsed = JSON.parse(res.content[0]!.text) as { answers: { verdict: { choice: string } } };
	assert.equal(parsed.answers.verdict.choice, "pass");

	// Unreachable backend returns isError: true
	const offlineTools = captureTools({
		env: { LOCAL_DECISION_URL: "http://127.0.0.1:1/v1/systemone" },
		fetchImpl: async () => {
			throw new Error("ECONNREFUSED");
		},
	});
	const errRes = await offlineTools.get("decision_classify")!.execute(
		"tc-2",
		{
			state: "x",
			questions: { q: { type: "noul", instructions: "ok?" } },
		},
		undefined,
		undefined,
		{ cwd: dir },
	);
	assert.equal(errRes.isError, true);
	assert.match(errRes.content[0]!.text, /unreachable/i);
});

test("decision_locate formats markdown table with pixel coords and reports unreachable/invalid errors", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-decision-locate-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const pngPath = join(dir, "ui.png");
	await writeFile(pngPath, makePng(800, 600));

	const tools = captureTools({
		env: { LOCAL_DECISION_URL: "http://decision.test/v1/systemone" },
		fetchImpl: async () =>
			new Response(
				JSON.stringify({
					model: "d1-2b",
					answers: {
						present_0: { type: "noul", noul: 0.94 },
						box_0: {
							type: "box",
							box: { left: 0.25, top: 0.5, right: 0.75, bottom: 0.75 },
							confidence: 0.89,
						},
					},
				}),
				{ status: 200 },
			),
	});

	const res = await tools.get("decision_locate")!.execute(
		"tc-loc-1",
		{ imagePath: pngPath, targets: ["Save button"] },
		undefined,
		undefined,
		{ cwd: dir },
	);
	assert.equal(res.isError, undefined);
	assert.match(res.content[0]!.text, /Save button/);
	assert.match(res.content[0]!.text, /\(200, 300, 600, 450\)/);
	assert.match(res.content[0]!.text, /present/);
	assert.match(res.content[0]!.text, /800x600/);

	// Invalid image path returns isError: true
	const bad = await tools.get("decision_locate")!.execute(
		"tc-loc-2",
		{ imagePath: join(dir, "missing.png"), targets: ["Save button"] },
		undefined,
		undefined,
		{ cwd: dir },
	);
	assert.equal(bad.isError, true);
	assert.match(bad.content[0]!.text, /decision_locate failed/);

	// Unreachable backend returns isError: true
	const downTools = captureTools({
		env: {},
		fetchImpl: async () => new Response("down", { status: 503 }),
	});
	const down = await downTools.get("decision_locate")!.execute(
		"tc-loc-3",
		{ imagePath: pngPath, targets: ["Save button"] },
		undefined,
		undefined,
		{ cwd: dir },
	);
	assert.equal(down.isError, true);
	assert.match(down.content[0]!.text, /unreachable/i);
});
