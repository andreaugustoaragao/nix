import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, before, after } from "node:test";
import "./lib/test-setup.ts";

const {
	default: inlineImagesExtension,
	annotateUserMessageWithImagePositions,
	detectImageMimeType,
	extractImagePaths,
	hydrateSessionImageCache,
	loadDraftImage,
	resolvePromptImages,
	shortImageHash,
	wrapEditorWithInlineImages,
} = await import("./inline-images.ts");
import type { DraftImage, InlineImageEditorController } from "./inline-images.ts";

// 1x1 transparent PNG
const ONE_PX_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);
const ONE_PX_PNG_B64 = ONE_PX_PNG.toString("base64");

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_MAGIC = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
const WEBP_MAGIC = Buffer.from("RIFF\x10\x00\x00\x00WEBP", "binary");

describe("inline-images", () => {
	let tempDir: string;
	let img1Path: string;
	let img2Path: string;
	let spacedPath: string;
	let textFilePath: string;

	before(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-inline-images-test-"));
		img1Path = join(tempDir, "shot1.png");
		img2Path = join(tempDir, "shot2.png");
		spacedPath = join(tempDir, "my screen shot.png");
		textFilePath = join(tempDir, "notes.txt");
		writeFileSync(img1Path, ONE_PX_PNG);
		writeFileSync(img2Path, ONE_PX_PNG);
		writeFileSync(spacedPath, ONE_PX_PNG);
		writeFileSync(textFilePath, "hello world");
	});

	after(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	describe("detectImageMimeType", () => {
		it("detects PNG, JPEG, GIF, and WebP from magic bytes", () => {
			assert.equal(detectImageMimeType(ONE_PX_PNG), "image/png");
			assert.equal(detectImageMimeType(JPEG_MAGIC), "image/jpeg");
			assert.equal(detectImageMimeType(GIF_MAGIC), "image/gif");
			assert.equal(detectImageMimeType(WEBP_MAGIC), "image/webp");
		});

		it("returns undefined for invalid bytes without known extension", () => {
			assert.equal(detectImageMimeType(Buffer.from("not an image")), undefined);
		});
	});

	describe("extractImagePaths", () => {
		it("extracts a single existing image path", () => {
			assert.deepEqual(extractImagePaths(img1Path), [img1Path]);
		});

		it("extracts quoted paths with spaces", () => {
			assert.deepEqual(extractImagePaths(`'${spacedPath}'`), [spacedPath]);
			assert.deepEqual(extractImagePaths(`"${spacedPath}"`), [spacedPath]);
		});

		it("extracts backslash-escaped spaces", () => {
			const escaped = spacedPath.replace(/ /g, "\\ ");
			assert.deepEqual(extractImagePaths(escaped), [spacedPath]);
		});

		it("extracts file:// URIs", () => {
			const uri = `file://${encodeURI(spacedPath)}`;
			assert.deepEqual(extractImagePaths(uri), [spacedPath]);
		});

		it("extracts newline-separated multi-file pastes", () => {
			assert.deepEqual(extractImagePaths(`${img1Path}\n${img2Path}`), [
				img1Path,
				img2Path,
			]);
		});

		it("rejects non-image files and mixed prose", () => {
			assert.equal(extractImagePaths(textFilePath), undefined);
			assert.equal(
				extractImagePaths(`look at ${img1Path}`),
				undefined,
			);
			assert.equal(
				extractImagePaths(`${img1Path}\n${textFilePath}`),
				undefined,
			);
			assert.equal(extractImagePaths(join(tempDir, "missing.png")), undefined);
		});
	});

	describe("wrapEditorWithInlineImages", () => {
		function makeMockEditor(initial = "") {
			let text = initial;
			const calls: string[] = [];
			return {
				calls,
				getText: () => text,
				setText: (next: string) => {
					text = next;
				},
				getCursor: () => ({ line: 0, col: text.length }),
				insertTextAtCursor: (chunk: string) => {
					text += chunk;
				},
				handleInput: (data: string) => {
					calls.push(data);
					text += data;
				},
				render: () => [text],
				invalidate: () => {},
			};
		}

		function makeController() {
			const drafts = new Map<number, DraftImage>();
			const imageComponents = new Map<number, any>();
			let syncCount = 0;
			let nextId = 1;
			const controller: InlineImageEditorController = {
				drafts,
				imageComponents,
				nextId,
				attachFiles(filePaths, target) {
					const tokens: string[] = [];
					for (const p of filePaths) {
						const d = loadDraftImage(p, nextId++);
						if (!d) continue;
						drafts.set(d.id, d);
						tokens.push(`[Image #${d.id}]`);
					}
					if (tokens.length === 0) return false;
					const cur = target.getText();
					const sep = cur && !/\s$/.test(cur) ? " " : "";
					target.setText(`${cur}${sep}${tokens.join(" ")}`);
					return true;
				},
				syncPreview() {
					syncCount++;
				},
				clearConsumed(ids) {
					for (const id of ids) drafts.delete(id);
				},
				clearAll() {
					drafts.clear();
				},
			};
			return { controller, getSyncCount: () => syncCount };
		}

		it("converts insertTextAtCursor image path into [Image #1]", () => {
			const inner = makeMockEditor("check ");
			const { controller } = makeController();
			let renderCount = 0;
			const wrapped = wrapEditorWithInlineImages(
				inner as any,
				{ requestRender: () => renderCount++ } as any,
				controller,
			);
			(wrapped as any).insertTextAtCursor(img1Path);
			assert.equal(wrapped.getText(), "check [Image #1]");
			assert.equal(controller.drafts.size, 1);
			assert.equal(renderCount, 1);
		});

		it("handles single and chunked bracketed pastes", () => {
			const inner = makeMockEditor();
			const { controller } = makeController();
			const wrapped = wrapEditorWithInlineImages(
				inner as any,
				{ requestRender: () => {} } as any,
				controller,
			);
			wrapped.handleInput(`\x1b[200~${img1Path}\x1b[201~`);
			assert.equal(wrapped.getText(), "[Image #1]");

			// Chunked paste
			const part1 = `\x1b[200~${img2Path.slice(0, 10)}`;
			const part2 = `${img2Path.slice(10)}\x1b[201~`;
			wrapped.handleInput(part1);
			wrapped.handleInput(part2);
			assert.equal(wrapped.getText(), "[Image #1] [Image #2]");
		});

		it("bypasses image interception in bash mode (!)", () => {
			const inner = makeMockEditor("!ls ");
			const { controller } = makeController();
			const wrapped = wrapEditorWithInlineImages(
				inner as any,
				{ requestRender: () => {} } as any,
				controller,
			);
			(wrapped as any).insertTextAtCursor(img1Path);
			assert.equal(wrapped.getText(), `!ls ${img1Path}`);
			assert.equal(controller.drafts.size, 0);
		});
	});

	describe("resolvePromptImages", () => {
		it("preserves order, renumbers gaps/reordering, and deduplicates references", () => {
			const drafts = new Map<number, DraftImage>();
			const d1 = loadDraftImage(img1Path, 1)!;
			const d2 = loadDraftImage(img2Path, 2)!;
			const d3 = loadDraftImage(spacedPath, 3)!;
			drafts.set(1, d1);
			drafts.set(2, d2);
			drafts.set(3, d3);

			// Reference #3 first, then #1 twice (#2 was deleted by user).
			const resolved = resolvePromptImages(
				"Compare [Image #3] with [Image #1] and again [Image #1]",
				drafts,
			);
			assert.ok(resolved);
			assert.equal(
				resolved!.text,
				"Compare [Image #1] with [Image #2] and again [Image #2]",
			);
			assert.equal(resolved!.images.length, 2);
			assert.deepEqual(resolved!.consumedIds, [3, 1]);
			assert.equal(resolved!.items[0]!.n, 1);
			assert.equal(resolved!.items[0]!.filename, "my screen shot.png");
			assert.equal(resolved!.items[1]!.n, 2);
			assert.equal(resolved!.items[1]!.filename, "shot1.png");
		});

		it("offsets numbering by pre-existing event.images", () => {
			const drafts = new Map<number, DraftImage>();
			drafts.set(1, loadDraftImage(img1Path, 1)!);
			const existing = [{ type: "image" as const, data: ONE_PX_PNG_B64, mimeType: "image/png" }];
			const resolved = resolvePromptImages("See [Image #1]", drafts, existing);
			assert.ok(resolved);
			assert.equal(resolved!.text, "See [Image #2]");
			assert.equal(resolved!.images.length, 2);
			assert.equal(resolved!.items[0]!.n, 2);
		});
	});

	describe("annotateUserMessageWithImagePositions", () => {
		it("prepends a positional index for messages with image markers", () => {
			const content = [
				{ type: "text", text: "Compare [Image #1] and [Image #2]" },
				{ type: "image", data: ONE_PX_PNG_B64, mimeType: "image/png" },
				{ type: "image", data: ONE_PX_PNG_B64, mimeType: "image/png" },
			];
			const hash = shortImageHash(ONE_PX_PNG_B64);
			const meta = new Map([[hash, { filename: "shot1.png" }]]);
			const out = annotateUserMessageWithImagePositions(content, meta);
			assert.notEqual(out, content);
			assert.match(out[0]!.text!, /^\[Image positions:/);
			assert.match(out[0]!.text!, /- #1: 1×1, image\/png, shot1\.png/);
			assert.match(out[0]!.text!, /- #2: 1×1, image\/png, shot1\.png/);
			assert.match(out[0]!.text!, /Compare \[Image #1\] and \[Image #2\]$/);
		});

		it("is a no-op when already annotated or no images exist", () => {
			const plain = [{ type: "text", text: "hello" }];
			assert.equal(annotateUserMessageWithImagePositions(plain), plain);
		});
	});

	describe("hydrateSessionImageCache & extension wiring", () => {
		it("hydrates image cache from branch user messages", () => {
			const cache = new Map();
			hydrateSessionImageCache(
				[
					{
						type: "message",
						message: {
							role: "user",
							content: [
								{ type: "text", text: "hi" },
								{ type: "image", data: ONE_PX_PNG_B64, mimeType: "image/png" },
							],
						},
					},
				],
				cache,
			);
			const hash = shortImageHash(ONE_PX_PNG_B64);
			assert.ok(cache.has(hash));
			assert.equal(cache.get(hash).widthPx, 1);
			assert.equal(cache.get(hash).heightPx, 1);
		});

		it("registers entry renderer with fallback when cache is empty", () => {
			let entryRenderer: any;
			const handlers = new Map<string, any>();
			const pi = {
				registerEntryRenderer: (_type: string, fn: any) => {
					entryRenderer = fn;
				},
				on: (event: string, fn: any) => {
					handlers.set(event, fn);
				},
				appendEntry: () => {},
			};
			inlineImagesExtension(pi as any);
			assert.ok(entryRenderer);
			assert.ok(handlers.has("input"));
			assert.ok(handlers.has("context"));
			assert.ok(handlers.has("message_end"));
			const comp = entryRenderer(
				{
					data: {
						items: [
							{
								n: 1,
								hash: "deadbeef",
								mimeType: "image/png",
								bytes: 68,
								widthPx: 1,
								heightPx: 1,
							},
						],
					},
				},
				{ expanded: false },
				{ fg: (_c: string, s: string) => s },
			);
			assert.ok(comp);
			const rendered = comp.render(80).join("\n");
			assert.match(rendered, /Image #1/);
			assert.match(rendered, /unavailable/);
		});
	});
});
