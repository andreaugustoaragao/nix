import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	DEFAULT_DECISION_URL,
	MAX_IMAGE_BYTES,
	classifyChoice,
	detectImageFormat,
	extractChoiceResult,
	locateTargets,
	parseImageDimensions,
	queryDecision,
	resolveDecisionUrl,
} from "./decision.ts";

function makePng(width: number, height: number): Buffer {
	const buf = Buffer.alloc(24);
	// PNG signature
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return buf;
}

function makeGif(width: number, height: number): Buffer {
	const buf = Buffer.alloc(10);
	buf.write("GIF89a", 0, "ascii");
	buf.writeUInt16LE(width, 6);
	buf.writeUInt16LE(height, 8);
	return buf;
}

function makeJpeg(width: number, height: number): Buffer {
	// SOI + APP0 (length 4) + SOF0 (length 11: len=2, prec=1, h=2, w=2, nf=1, comp=3) + EOI
	const buf = Buffer.alloc(21);
	buf[0] = 0xff;
	buf[1] = 0xd8;
	buf[2] = 0xff;
	buf[3] = 0xe0;
	buf.writeUInt16BE(4, 4);
	buf[8] = 0xff;
	buf[9] = 0xc0;
	buf.writeUInt16BE(11, 10);
	buf[12] = 8;
	buf.writeUInt16BE(height, 13);
	buf.writeUInt16BE(width, 15);
	buf[19] = 0xff;
	buf[20] = 0xd9;
	return buf;
}

function makeWebp(): Buffer {
	const buf = Buffer.alloc(16);
	buf.write("RIFF", 0, "ascii");
	buf.writeUInt32LE(8, 4);
	buf.write("WEBP", 8, "ascii");
	return buf;
}

test("resolveDecisionUrl enforces test isolation and disable flags", () => {
	assert.equal(resolveDecisionUrl({}), null);
	assert.equal(resolveDecisionUrl({ LOCAL_DECISION_URL: "" }), null);
	assert.equal(resolveDecisionUrl({ LOCAL_DECISION_URL: "   " }), null);
	assert.equal(
		resolveDecisionUrl({ LOCAL_DECISION_URL: "  http://127.0.0.1:8090/v1/systemone  " }),
		"http://127.0.0.1:8090/v1/systemone",
	);
	assert.notEqual(resolveDecisionUrl({}), DEFAULT_DECISION_URL);

	for (const flag of ["1", "true", "TRUE", "yes", "Off", "  off  "]) {
		assert.equal(
			resolveDecisionUrl({
				LOCAL_DECISION_URL: "http://127.0.0.1:8090/v1/systemone",
				PI_LOCAL_DECISION_DISABLE: flag,
			}),
			null,
			`flag=${flag} should disable`,
		);
	}
	assert.equal(
		resolveDecisionUrl({
			LOCAL_DECISION_URL: "http://127.0.0.1:8090/v1/systemone",
			PI_LOCAL_DECISION_DISABLE: "0",
		}),
		"http://127.0.0.1:8090/v1/systemone",
	);
});

test("queryDecision sends valid POST requests and fails open on errors, timeouts, non-2xx, and bad JSON", async () => {
	let called = 0;
	let capturedUrl = "";
	let capturedInit: RequestInit | undefined;

	const skipped = await queryDecision(
		{
			state: "hello",
			questions: { q: { type: "noul", instructions: "ok?" } },
		},
		{
			env: {},
			fetchImpl: async () => {
				called++;
				return new Response("{}", { status: 200 });
			},
		},
	);
	assert.equal(skipped, null);
	assert.equal(called, 0);

	const ok = await queryDecision(
		{
			state: "check",
			questions: { q: { type: "noul", instructions: "ready?" } },
			files: ["data:image/png;base64,AAAA"],
			model: "d1-2b",
		},
		{
			url: "http://decision.test/v1/systemone",
			fetchImpl: async (url, init) => {
				called++;
				capturedUrl = String(url);
				capturedInit = init;
				return new Response(
					JSON.stringify({
						model: "d1-2b",
						answers: { q: { type: "noul", noul: 0.9 } },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		},
	);
	assert.equal(called, 1);
	assert.equal(capturedUrl, "http://decision.test/v1/systemone");
	assert.equal(capturedInit?.method, "POST");
	const headers = capturedInit?.headers as Record<string, string>;
	assert.equal(headers["TypeSafe-Danger-Zone-Images"], "true");
	assert.equal(ok?.answers.q?.noul, 0.9);

	// Non-2xx
	assert.equal(
		await queryDecision(
			{ state: "x", questions: { q: { type: "noul", instructions: "y" } } },
			{
				url: "http://decision.test/v1/systemone",
				fetchImpl: async () => new Response("nope", { status: 503 }),
			},
		),
		null,
	);

	// Malformed JSON
	assert.equal(
		await queryDecision(
			{ state: "x", questions: { q: { type: "noul", instructions: "y" } } },
			{
				url: "http://decision.test/v1/systemone",
				fetchImpl: async () => new Response("{bad", { status: 200 }),
			},
		),
		null,
	);

	// Missing answers
	assert.equal(
		await queryDecision(
			{ state: "x", questions: { q: { type: "noul", instructions: "y" } } },
			{
				url: "http://decision.test/v1/systemone",
				fetchImpl: async () => new Response(JSON.stringify({ model: "x" }), { status: 200 }),
			},
		),
		null,
	);

	// Network throw
	assert.equal(
		await queryDecision(
			{ state: "x", questions: { q: { type: "noul", instructions: "y" } } },
			{
				url: "http://decision.test/v1/systemone",
				fetchImpl: async () => {
					throw new Error("ECONNREFUSED");
				},
			},
		),
		null,
	);

	// Abort / timeout
	assert.equal(
		await queryDecision(
			{ state: "x", questions: { q: { type: "noul", instructions: "y" } } },
			{
				url: "http://decision.test/v1/systemone",
				timeoutMs: 10,
				fetchImpl: async (_url, init) =>
					new Promise<Response>((_resolve, reject) => {
						// AbortSignal.timeout() is unref'd in Node, so keep a ref'd guard timer.
						const guard = setTimeout(() => {
							reject(new Error("expected abort signal before guard timer"));
						}, 500);
						init?.signal?.addEventListener(
							"abort",
							() => {
								clearTimeout(guard);
								reject(new DOMException("aborted", "TimeoutError"));
							},
							{ once: true },
						);
					}),
			},
		),
		null,
	);
});

test("classifyChoice extracts probabilities, falls back to confidence, and fails open", async () => {
	const r1 = await classifyChoice(
		"state",
		"risk",
		"Classify risk",
		{ safe_dev: "safe", destructive_local: "bad" },
		{
			url: "http://decision.test/v1/systemone",
			fetchImpl: async () =>
				new Response(
					JSON.stringify({
						answers: {
							risk: {
								type: "choice",
								choice: "destructive_local",
								probabilities: { safe_dev: 0.08, destructive_local: 0.92 },
							},
						},
					}),
					{ status: 200 },
				),
		},
	);
	assert.deepEqual(r1, {
		choice: "destructive_local",
		probability: 0.92,
		probabilities: { safe_dev: 0.08, destructive_local: 0.92 },
	});

	const r2 = extractChoiceResult({ type: "choice", choice: "done", confidence: 0.87 });
	assert.deepEqual(r2, {
		choice: "done",
		probability: 0.87,
		probabilities: { done: 0.87 },
	});

	assert.equal(extractChoiceResult({ type: "noul", noul: 0.5 }), null);
	assert.equal(
		await classifyChoice("s", "q", "i", { a: "a" }, {
			url: "http://decision.test/v1/systemone",
			fetchImpl: async () => new Response("err", { status: 500 }),
		}),
		null,
	);
});

test("detectImageFormat and parseImageDimensions support PNG, JPEG, GIF, and leave WebP undefined", () => {
	const png = makePng(1280, 720);
	assert.equal(detectImageFormat(png), "png");
	assert.deepEqual(parseImageDimensions(png, "png"), { width: 1280, height: 720 });

	const gif = makeGif(320, 240);
	assert.equal(detectImageFormat(gif), "gif");
	assert.deepEqual(parseImageDimensions(gif, "gif"), { width: 320, height: 240 });

	const jpeg = makeJpeg(1920, 1080);
	assert.equal(detectImageFormat(jpeg), "jpeg");
	assert.deepEqual(parseImageDimensions(jpeg, "jpeg"), { width: 1920, height: 1080 });

	const webp = makeWebp();
	assert.equal(detectImageFormat(webp), "webp");
	assert.equal(parseImageDimensions(webp, "webp"), undefined);

	assert.equal(detectImageFormat(Buffer.from("not an image")), undefined);
});

test("locateTargets batches noul+box in one d1-2b request, computes pixels, and rejects bad files", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-decision-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));

	const pngPath = join(dir, "screen.png");
	await writeFile(pngPath, makePng(1000, 500));

	const webpPath = join(dir, "screen.webp");
	await writeFile(webpPath, makeWebp());

	const badTextPath = join(dir, "fake.png");
	await writeFile(badTextPath, "plain text pretending to be png");

	const emptyPath = join(dir, "empty.png");
	await writeFile(emptyPath, Buffer.alloc(0));

	const bigPath = join(dir, "huge.png");
	await writeFile(bigPath, Buffer.alloc(MAX_IMAGE_BYTES + 1));

	let calls = 0;
	let sentBody: Record<string, unknown> = {};
	const res = await locateTargets(pngPath, ["Submit button", "Missing cat"], {
		url: "http://decision.test/v1/systemone",
		presenceThreshold: 0.5,
		fetchImpl: async (_url, init) => {
			calls++;
			sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					model: "d1-2b",
					answers: {
						present_0: { type: "noul", noul: 0.91 },
						box_0: {
							type: "box",
							box: { left: 0.1, top: 0.2, right: 0.4, bottom: 0.6 },
							confidence: 0.85,
						},
						present_1: { type: "noul", noul: 0.12 },
						box_1: {
							type: "box",
							box: { left: 0.0, top: 0.0, right: 0.2, bottom: 0.2 },
							confidence: 0.1,
						},
					},
				}),
				{ status: 200 },
			);
		},
	});

	assert.equal(calls, 1);
	assert.equal(sentBody.model, "d1-2b");
	const qs = sentBody.questions as Record<string, Record<string, unknown>>;
	assert.deepEqual(Object.keys(qs).sort(), ["box_0", "box_1", "present_0", "present_1"]);
	assert.equal(qs.present_0?.type, "noul");
	assert.equal(qs.box_0?.type, "box");
	assert.equal(qs.box_0?.image, 0);

	assert.equal(res.ok, true);
	if (!res.ok) return;
	assert.equal(res.format, "png");
	assert.equal(res.width, 1000);
	assert.equal(res.height, 500);
	assert.equal(typeof res.elapsedMs, "number");
	assert.equal(res.detections.length, 2);
	assert.equal(res.detections[0]?.detected, true);
	assert.deepEqual(res.detections[0]?.pixels, { x0: 100, y0: 100, x1: 400, y1: 300 });
	assert.equal(res.detections[1]?.detected, false);

	// WebP leaves pixels undefined.
	const webpRes = await locateTargets(webpPath, ["Logo"], {
		url: "http://decision.test/v1/systemone",
		fetchImpl: async () =>
			new Response(
				JSON.stringify({
					answers: {
						present_0: { type: "noul", noul: 0.8 },
						box_0: {
							type: "box",
							box: { left: 0.1, top: 0.1, right: 0.3, bottom: 0.3 },
							confidence: 0.7,
						},
					},
				}),
				{ status: 200 },
			),
	});
	assert.equal(webpRes.ok, true);
	if (webpRes.ok) {
		assert.equal(webpRes.width, undefined);
		assert.equal(webpRes.height, undefined);
		assert.equal(webpRes.detections[0]?.pixels, undefined);
	}

	// File validation rejects before hitting fetchImpl.
	let badFetchCalls = 0;
	const failFetch = async () => {
		badFetchCalls++;
		return new Response("{}", { status: 200 });
	};
	const fifoPath = join(dir, "pipe.fifo");
	execFileSync("mkfifo", [fifoPath]);
	for (const badTarget of [dir, badTextPath, emptyPath, bigPath, fifoPath, "/dev/zero"]) {
		const failed = await locateTargets(badTarget, ["x"], {
			url: "http://decision.test/v1/systemone",
			fetchImpl: failFetch,
		});
		assert.equal(failed.ok, false, `expected rejection for ${badTarget}`);
	}
	assert.equal(badFetchCalls, 0);
});
