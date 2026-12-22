import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { fileURLToPath } from "node:url";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	getImageDimensions,
	Image,
	Text,
	type Component,
	type EditorComponent,
	type TUI,
} from "@earendil-works/pi-tui";

type EditorFactory = NonNullable<
	Parameters<ExtensionContext["ui"]["setEditorComponent"]>[0]
>;

export type SupportedImageMimeType =
	| "image/png"
	| "image/jpeg"
	| "image/webp"
	| "image/gif";

export interface DraftImage {
	id: number;
	hash: string;
	mimeType: SupportedImageMimeType;
	data: string;
	bytes: number;
	widthPx?: number;
	heightPx?: number;
	filename?: string;
	isTemp: boolean;
}

export interface ImageEntryItem {
	n: number;
	hash: string;
	mimeType: SupportedImageMimeType;
	bytes: number;
	widthPx?: number;
	heightPx?: number;
	filename?: string;
}

export interface InlineImagesEntryData {
	items: ImageEntryItem[];
}

export interface CachedImage {
	data: string;
	mimeType: string;
	widthPx?: number;
	heightPx?: number;
}

const WRAPPED_FACTORY = Symbol("inline-images:wrapped-factory");
const PREVIEW_WIDGET_KEY = "inline-images:preview";
const ENTRY_TYPE = "inline-images";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_PASTE_FILES = 16;
const MAX_BRACKETED_PASTE_CHARS = 8192;
const BRACKETED_START = "\x1b[200~";
const BRACKETED_END = "\x1b[201~";
const TOKEN_REGEX = /\[Image #(\d+)\]/g;
const POSITION_HEADER_MARKER = "[Image positions:";

export function shortImageHash(base64Data: string): string {
	return createHash("sha256").update(base64Data, "base64").digest("hex").slice(0, 16);
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function shortMimeFormat(mimeType: string): string {
	switch (mimeType.toLowerCase()) {
		case "image/png":
			return "PNG";
		case "image/jpeg":
			return "JPEG";
		case "image/webp":
			return "WEBP";
		case "image/gif":
			return "GIF";
		default:
			return mimeType.toUpperCase();
	}
}

export function detectImageMimeType(
	bytes: Uint8Array,
	filePath?: string,
): SupportedImageMimeType | undefined {
	if (bytes.length >= 8) {
		// PNG: 89 50 4E 47 0D 0A 1A 0A
		if (
			bytes[0] === 0x89 &&
			bytes[1] === 0x50 &&
			bytes[2] === 0x4e &&
			bytes[3] === 0x47 &&
			bytes[4] === 0x0d &&
			bytes[5] === 0x0a &&
			bytes[6] === 0x1a &&
			bytes[7] === 0x0a
		) {
			return "image/png";
		}
	}
	if (bytes.length >= 3) {
		// JPEG: FF D8 FF
		if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
			return "image/jpeg";
		}
	}
	if (bytes.length >= 6) {
		// GIF: GIF87a or GIF89a
		if (
			bytes[0] === 0x47 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x38 &&
			(bytes[4] === 0x37 || bytes[4] === 0x39) &&
			bytes[5] === 0x61
		) {
			return "image/gif";
		}
	}
	if (bytes.length >= 12) {
		// WebP: RIFF....WEBP
		if (
			bytes[0] === 0x52 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x46 &&
			bytes[8] === 0x57 &&
			bytes[9] === 0x45 &&
			bytes[10] === 0x42 &&
			bytes[11] === 0x50
		) {
			return "image/webp";
		}
	}
	if (filePath) {
		switch (extname(filePath).toLowerCase()) {
			case ".png":
				return "image/png";
			case ".jpg":
			case ".jpeg":
				return "image/jpeg";
			case ".webp":
				return "image/webp";
			case ".gif":
				return "image/gif";
		}
	}
	return undefined;
}

function unquoteSingleToken(raw: string): string | undefined {
	let s = raw.trim();
	if (!s) return undefined;
	if (
		(s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
		(s.startsWith('"') && s.endsWith('"') && s.length >= 2)
	) {
		s = s.slice(1, -1);
	} else {
		// Unescape backslash-escaped spaces and common shell escapes.
		s = s.replace(/\\([ \\'"()])/g, "$1");
	}
	if (s.startsWith("file://")) {
		try {
			return fileURLToPath(s);
		} catch {
			return undefined;
		}
	}
	return s;
}

function hasImageExtension(filePath: string): boolean {
	const ext = extname(filePath).toLowerCase();
	return (
		ext === ".png" ||
		ext === ".jpg" ||
		ext === ".jpeg" ||
		ext === ".webp" ||
		ext === ".gif"
	);
}

/**
 * Extract valid existing image file paths only when the entire trimmed paste
 * consists solely of image file paths (1..MAX_PASTE_FILES).
 */
export function extractImagePaths(text: string): string[] | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	const lines = trimmed
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length === 0 || lines.length > MAX_PASTE_FILES) return undefined;

	const paths: string[] = [];
	for (const line of lines) {
		const candidate = unquoteSingleToken(line);
		if (!candidate || candidate.includes("\0")) return undefined;
		if (!hasImageExtension(candidate)) return undefined;
		if (!existsSync(candidate)) return undefined;
		let st;
		try {
			st = statSync(candidate);
		} catch {
			return undefined;
		}
		if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) {
			return undefined;
		}
		paths.push(candidate);
	}
	return paths.length > 0 ? paths : undefined;
}

export function loadDraftImage(filePath: string, id: number): DraftImage | undefined {
	let buf: Buffer;
	try {
		const st = statSync(filePath);
		if (!st.isFile() || st.size === 0 || st.size > MAX_IMAGE_BYTES) {
			return undefined;
		}
		buf = readFileSync(filePath);
	} catch {
		return undefined;
	}
	const mimeType = detectImageMimeType(buf, filePath);
	if (!mimeType) return undefined;

	const data = buf.toString("base64");
	const dims = getImageDimensions(data, mimeType);
	const base = basename(filePath);
	const isTemp = base.startsWith("pi-clipboard-");
	return {
		id,
		hash: shortImageHash(data),
		mimeType,
		data,
		bytes: buf.length,
		widthPx: dims?.widthPx,
		heightPx: dims?.heightPx,
		filename: isTemp ? undefined : base,
		isTemp,
	};
}

export function extractTokenIds(text: string): number[] {
	const ids: number[] = [];
	const seen = new Set<number>();
	TOKEN_REGEX.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = TOKEN_REGEX.exec(text)) !== null) {
		const id = Number(match[1]);
		if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
			seen.add(id);
			ids.push(id);
		}
	}
	return ids;
}

export interface ResolvedPromptImages {
	text: string;
	images: ImageContent[];
	items: ImageEntryItem[];
	consumedIds: number[];
}

/**
 * Resolve `[Image #N]` tokens in order of first appearance, deduplicating
 * repeated references and renumbering sequentially (offset by any pre-existing
 * `existingImages`).
 */
export function resolvePromptImages(
	text: string,
	drafts: Map<number, DraftImage>,
	existingImages: ImageContent[] = [],
): ResolvedPromptImages | undefined {
	const orderedIds = extractTokenIds(text).filter((id) => drafts.has(id));
	if (orderedIds.length === 0) return undefined;

	const offset = existingImages.length;
	const idToNewNum = new Map<number, number>();
	const images: ImageContent[] = [...existingImages];
	const items: ImageEntryItem[] = [];

	for (const id of orderedIds) {
		const draft = drafts.get(id)!;
		const n = offset + items.length + 1;
		idToNewNum.set(id, n);
		images.push({
			type: "image",
			data: draft.data,
			mimeType: draft.mimeType,
		});
		items.push({
			n,
			hash: draft.hash,
			mimeType: draft.mimeType,
			bytes: draft.bytes,
			widthPx: draft.widthPx,
			heightPx: draft.heightPx,
			filename: draft.filename,
		});
	}

	const nextText = text.replace(TOKEN_REGEX, (full, rawId: string) => {
		const id = Number(rawId);
		const mapped = idToNewNum.get(id);
		return mapped !== undefined ? `[Image #${mapped}]` : full;
	});

	return {
		text: nextText,
		images,
		items,
		consumedIds: orderedIds,
	};
}

export function formatImageMetaLine(item: {
	n: number;
	widthPx?: number;
	heightPx?: number;
	mimeType: string;
	bytes: number;
	filename?: string;
}): string {
	const parts = [`Image #${item.n}`];
	if (item.widthPx && item.heightPx) {
		parts.push(`${item.widthPx}×${item.heightPx}`);
	}
	parts.push(shortMimeFormat(item.mimeType));
	parts.push(formatBytes(item.bytes));
	if (item.filename) {
		parts.push(item.filename);
	}
	return `📷 ${parts.join(" · ")}`;
}

/**
 * Deterministically annotate a user message containing image blocks with a
 * concise positional index so the model can map `[Image #N]` references to
 * the exact 1-based attachment order, pixel dimensions, MIME type, and name.
 */
export function annotateUserMessageWithImagePositions(
	content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
	metadataByHash?: Map<string, { filename?: string }>,
): Array<{ type: string; text?: string; data?: string; mimeType?: string }> {
	const imageBlocks = content.filter(
		(block): block is { type: "image"; data: string; mimeType: string } =>
			block.type === "image" &&
			typeof block.data === "string" &&
			typeof block.mimeType === "string",
	);
	if (imageBlocks.length === 0) return content;

	const firstTextIdx = content.findIndex(
		(block) => block.type === "text" && typeof block.text === "string",
	);
	const firstText = firstTextIdx >= 0 ? content[firstTextIdx]!.text ?? "" : "";
	if (firstText.includes(POSITION_HEADER_MARKER)) return content;

	const hasToken = /\[Image #\d+\]/.test(firstText);
	if (!hasToken && imageBlocks.length < 2) return content;

	const lines = imageBlocks.map((img, idx) => {
		const n = idx + 1;
		const dims = getImageDimensions(img.data, img.mimeType);
		const hash = shortImageHash(img.data);
		const meta = metadataByHash?.get(hash);
		const details: string[] = [];
		if (dims) details.push(`${dims.widthPx}×${dims.heightPx}`);
		details.push(img.mimeType);
		if (meta?.filename) details.push(meta.filename);
		return `- #${n}: ${details.join(", ")}`;
	});
	const hintBlock = `${POSITION_HEADER_MARKER}\n${lines.join("\n")}\n]`;

	const next = content.slice();
	if (firstTextIdx >= 0) {
		next[firstTextIdx] = {
			...next[firstTextIdx]!,
			text: `${hintBlock}\n${firstText}`,
		};
	} else {
		next.unshift({ type: "text", text: hintBlock });
	}
	return next;
}

export function hydrateSessionImageCache(
	entries: Array<{
		type?: string;
		message?: {
			role?: string;
			content?: unknown;
		};
	}>,
	cache: Map<string, CachedImage>,
): void {
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (!msg || msg.role !== "user" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (
				block &&
				typeof block === "object" &&
				(block as { type?: unknown }).type === "image" &&
				typeof (block as { data?: unknown }).data === "string" &&
				typeof (block as { mimeType?: unknown }).mimeType === "string"
			) {
				const data = (block as { data: string }).data;
				const mimeType = (block as { mimeType: string }).mimeType;
				const hash = shortImageHash(data);
				if (!cache.has(hash)) {
					const dims = getImageDimensions(data, mimeType);
					cache.set(hash, {
						data,
						mimeType,
						widthPx: dims?.widthPx,
						heightPx: dims?.heightPx,
					});
				}
			}
		}
	}
}

export interface InlineImageEditorController {
	drafts: Map<number, DraftImage>;
	imageComponents: Map<number, InstanceType<typeof Image>>;
	nextId: number;
	attachFiles: (filePaths: string[], target: EditorComponent) => boolean;
	syncPreview: (target: EditorComponent) => void;
	clearConsumed: (ids: number[], target?: EditorComponent) => void;
	clearAll: () => void;
}

function insertTextSmart(target: EditorComponent, tokenText: string): void {
	const withCursor = target as EditorComponent & {
		getCursor?: () => { line: number; col: number };
		insertTextAtCursor?: (text: string) => void;
	};
	const currentText = target.getText();
	const cursor = withCursor.getCursor?.();
	const lines = currentText.split("\n");
	const line = cursor ? (lines[cursor.line] ?? "") : currentText;
	const col = cursor ? cursor.col : line.length;
	const before = col > 0 ? line[col - 1]! : "";
	const after = col < line.length ? line[col]! : "";
	const lead = before && !/\s/.test(before) ? " " : "";
	const trail = after && !/\s/.test(after) ? " " : "";
	const formatted = `${lead}${tokenText}${trail}`;
	if (typeof withCursor.insertTextAtCursor === "function") {
		withCursor.insertTextAtCursor(formatted);
	} else {
		target.setText(`${currentText}${formatted}`);
	}
}

export function wrapEditorWithInlineImages(
	inner: EditorComponent,
	tui: TUI,
	controller: InlineImageEditorController,
): EditorComponent {
	let pasteBuffer = "";
	let bufferingPaste = false;

	const processMaybeImagePaste = (
		rawText: string,
		target: EditorComponent,
	): boolean => {
		if (target.getText().trimStart().startsWith("!")) return false;
		const paths = extractImagePaths(rawText);
		if (!paths) return false;
		return controller.attachFiles(paths, target);
	};

	return new Proxy(inner, {
		get(target, prop) {
			if (prop === "insertTextAtCursor") {
				const orig = Reflect.get(target, prop, target);
				return (text: string) => {
					if (processMaybeImagePaste(text, target)) {
						tui.requestRender();
						return;
					}
					if (typeof orig === "function") {
						orig.call(target, text);
					}
					controller.syncPreview(target);
				};
			}
			if (prop === "setText") {
				const orig = Reflect.get(target, prop, target);
				return (text: string) => {
					if (typeof orig === "function") {
						orig.call(target, text);
					}
					controller.syncPreview(target);
				};
			}
			if (prop === "handleInput") {
				const orig = Reflect.get(target, prop, target);
				return (data: string) => {
					if (bufferingPaste) {
						pasteBuffer += data;
						const endIdx = pasteBuffer.indexOf(BRACKETED_END);
						if (endIdx >= 0) {
							const payload = pasteBuffer.slice(0, endIdx);
							const remainder = pasteBuffer.slice(endIdx + BRACKETED_END.length);
							bufferingPaste = false;
							pasteBuffer = "";
							if (processMaybeImagePaste(payload, target)) {
								if (remainder && typeof orig === "function") {
									orig.call(target, remainder);
								}
								tui.requestRender();
								return;
							}
							if (typeof orig === "function") {
								orig.call(target, `${BRACKETED_START}${payload}${BRACKETED_END}${remainder}`);
							}
							controller.syncPreview(target);
							return;
						}
						if (pasteBuffer.length > MAX_BRACKETED_PASTE_CHARS) {
							const flush = `${BRACKETED_START}${pasteBuffer}`;
							bufferingPaste = false;
							pasteBuffer = "";
							if (typeof orig === "function") {
								orig.call(target, flush);
							}
							controller.syncPreview(target);
						}
						return;
					}

					const startIdx = data.indexOf(BRACKETED_START);
					if (startIdx >= 0) {
						const prefix = data.slice(0, startIdx);
						const afterStart = data.slice(startIdx + BRACKETED_START.length);
						const endIdx = afterStart.indexOf(BRACKETED_END);
						if (endIdx >= 0) {
							const payload = afterStart.slice(0, endIdx);
							const remainder = afterStart.slice(endIdx + BRACKETED_END.length);
							if (processMaybeImagePaste(payload, target)) {
								if (prefix && typeof orig === "function") {
									orig.call(target, prefix);
								}
								if (remainder && typeof orig === "function") {
									orig.call(target, remainder);
								}
								tui.requestRender();
								return;
							}
						} else {
							if (prefix && typeof orig === "function") {
								orig.call(target, prefix);
							}
							bufferingPaste = true;
							pasteBuffer = afterStart;
							return;
						}
					}

					if (typeof orig === "function") {
						orig.call(target, data);
					}
					controller.syncPreview(target);
				};
			}
			const value = Reflect.get(target, prop, target);
			if (typeof value === "function") {
				return (...args: unknown[]) =>
					(value as (...a: unknown[]) => unknown).apply(target, args);
			}
			return value;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
	});
}

export default function inlineImagesExtension(pi: ExtensionAPI): void {
	const drafts = new Map<number, DraftImage>();
	const imageComponents = new Map<number, InstanceType<typeof Image>>();
	const sessionImageCache = new Map<string, CachedImage>();
	const metadataByHash = new Map<string, { filename?: string }>();
	let nextId = 1;
	let pendingEntryItems: ImageEntryItem[] | undefined;
	let activeCtx: ExtensionContext | undefined;
	let activeEditor: EditorComponent | undefined;
	let wrapTimer: ReturnType<typeof setTimeout> | undefined;
	let previewMounted = false;
	let lastPreviewSignature = "";

	const clearWrapTimer = () => {
		if (wrapTimer !== undefined) {
			clearTimeout(wrapTimer);
			wrapTimer = undefined;
		}
	};

	const unmountPreview = (ctx?: ExtensionContext) => {
		const target = ctx ?? activeCtx;
		if (previewMounted && target?.mode === "tui") {
			target.ui.setWidget(PREVIEW_WIDGET_KEY, undefined);
		}
		previewMounted = false;
		lastPreviewSignature = "";
	};

	const syncPreview = (targetEditor: EditorComponent) => {
		const ctx = activeCtx;
		if (!ctx || ctx.mode !== "tui") return;
		const ids = extractTokenIds(targetEditor.getText()).filter((id) =>
			drafts.has(id),
		);
		// Prune deleted draft IDs from component cache (keep draft in case of undo? No, prune widget only).
		if (ids.length === 0) {
			unmountPreview(ctx);
			return;
		}
		const signature = ids.join(",");
		if (previewMounted && signature === lastPreviewSignature) return;
		lastPreviewSignature = signature;
		previewMounted = true;
		ctx.ui.setWidget(
			PREVIEW_WIDGET_KEY,
			(_tui, theme): Component => {
				const container = new Container();
				for (const id of ids) {
					const draft = drafts.get(id);
					if (!draft) continue;
					container.addChild(
						new Text(
							theme.fg(
								"accent",
								formatImageMetaLine({
									n: id,
									widthPx: draft.widthPx,
									heightPx: draft.heightPx,
									mimeType: draft.mimeType,
									bytes: draft.bytes,
									filename: draft.filename,
								}),
							),
							0,
							0,
						),
					);
					let img = imageComponents.get(id);
					if (!img) {
						img = new Image(
							draft.data,
							draft.mimeType,
							{ fallbackColor: (s) => theme.fg("muted", s) },
							{
								maxWidthCells: 48,
								maxHeightCells: 10,
								filename: draft.filename,
							},
							draft.widthPx && draft.heightPx
								? { widthPx: draft.widthPx, heightPx: draft.heightPx }
								: undefined,
						);
						imageComponents.set(id, img);
					}
					container.addChild(img);
				}
				return container;
			},
			{ placement: "aboveEditor" },
		);
	};

	const controller: InlineImageEditorController = {
		drafts,
		imageComponents,
		nextId,
		attachFiles(filePaths: string[], target: EditorComponent): boolean {
			const tokens: string[] = [];
			for (const filePath of filePaths) {
				const id = nextId++;
				const draft = loadDraftImage(filePath, id);
				if (!draft) {
					nextId--;
					continue;
				}
				drafts.set(id, draft);
				sessionImageCache.set(draft.hash, {
					data: draft.data,
					mimeType: draft.mimeType,
					widthPx: draft.widthPx,
					heightPx: draft.heightPx,
				});
				if (draft.filename) {
					metadataByHash.set(draft.hash, { filename: draft.filename });
				}
				tokens.push(`[Image #${id}]`);
			}
			if (tokens.length === 0) return false;
			insertTextSmart(target, tokens.join(" "));
			syncPreview(target);
			return true;
		},
		syncPreview,
		clearConsumed(ids: number[], target?: EditorComponent) {
			for (const id of ids) {
				drafts.delete(id);
				imageComponents.delete(id);
			}
			if (drafts.size === 0) {
				nextId = 1;
			}
			if (target) {
				syncPreview(target);
			} else if (drafts.size === 0) {
				unmountPreview();
			}
		},
		clearAll() {
			drafts.clear();
			imageComponents.clear();
			nextId = 1;
			pendingEntryItems = undefined;
			unmountPreview();
		},
	};

	const ensureWrapped = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		activeCtx = ctx;
		const current = ctx.ui.getEditorComponent?.();
		if (
			current &&
			(current as unknown as Record<symbol, unknown>)[WRAPPED_FACTORY]
		) {
			return;
		}
		const baseFactory: EditorFactory =
			(typeof current === "function" ? (current as EditorFactory) : undefined) ??
			((tui, theme, keybindings) => new CustomEditor(tui, theme, keybindings));
		const wrapped: EditorFactory = (tui, theme, keybindings) => {
			const inner = (baseFactory as (t: typeof tui, th: typeof theme, kb: typeof keybindings) => EditorComponent)(
				tui,
				theme,
				keybindings,
			);
			const editor = wrapEditorWithInlineImages(inner, tui, controller);
			activeEditor = editor;
			return editor;
		};
		(wrapped as unknown as Record<symbol, unknown>)[WRAPPED_FACTORY] = true;
		ctx.ui.setEditorComponent(wrapped);
	};

	const scheduleWrap = (ctx: ExtensionContext) => {
		clearWrapTimer();
		wrapTimer = setTimeout(() => {
			wrapTimer = undefined;
			ensureWrapped(ctx);
		}, 0);
	};

	const hydrateFromBranch = (ctx: ExtensionContext) => {
		hydrateSessionImageCache(ctx.sessionManager.getBranch(), sessionImageCache);
	};

	pi.registerEntryRenderer<InlineImagesEntryData>(
		ENTRY_TYPE,
		(entry, options, theme) => {
			const items = entry.data?.items;
			if (!items || items.length === 0) return undefined;
			const container = new Container();
			for (const item of items) {
				container.addChild(
					new Text(theme.fg("muted", formatImageMetaLine(item)), 0, 0),
				);
				const cached = sessionImageCache.get(item.hash);
				if (cached) {
					container.addChild(
						new Image(
							cached.data,
							cached.mimeType,
							{ fallbackColor: (s) => theme.fg("muted", s) },
							{
								maxWidthCells: options.expanded ? 72 : 44,
								maxHeightCells: options.expanded ? 24 : 12,
								filename: item.filename,
							},
							item.widthPx && item.heightPx
								? { widthPx: item.widthPx, heightPx: item.heightPx }
								: cached.widthPx && cached.heightPx
									? { widthPx: cached.widthPx, heightPx: cached.heightPx }
									: undefined,
						),
					);
				} else {
					container.addChild(
						new Text(
							theme.fg("dim", "  (image data unavailable in session cache)"),
							0,
							0,
						),
					);
				}
			}
			return container;
		},
	);

	pi.on("session_start", (_event, ctx) => {
		activeCtx = ctx;
		hydrateFromBranch(ctx);
		scheduleWrap(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		activeCtx = ctx;
		hydrateFromBranch(ctx);
		scheduleWrap(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		clearWrapTimer();
		unmountPreview(ctx);
		drafts.clear();
		imageComponents.clear();
		sessionImageCache.clear();
		metadataByHash.clear();
		pendingEntryItems = undefined;
		activeEditor = undefined;
		activeCtx = undefined;
	});

	pi.on("input", (event) => {
		if (event.source !== "interactive") return { action: "continue" };
		const resolved = resolvePromptImages(
			event.text,
			drafts,
			event.images ?? [],
		);
		if (!resolved) return { action: "continue" };

		pendingEntryItems = resolved.items;
		controller.clearConsumed(resolved.consumedIds, activeEditor);
		return {
			action: "transform",
			text: resolved.text,
			images: resolved.images,
		};
	});

	pi.on("message_end", (event) => {
		if (!pendingEntryItems || event.message.role !== "user") return;
		const items = pendingEntryItems;
		pendingEntryItems = undefined;
		pi.appendEntry<InlineImagesEntryData>(ENTRY_TYPE, { items });
	});

	pi.on("context", (event) => {
		let changed = false;
		const nextMessages = event.messages.map((msg) => {
			if (msg.role !== "user" || !Array.isArray(msg.content)) return msg;
			const annotated = annotateUserMessageWithImagePositions(
				msg.content as Array<{
					type: string;
					text?: string;
					data?: string;
					mimeType?: string;
				}>,
				metadataByHash,
			);
			if (annotated !== msg.content) {
				changed = true;
				return { ...msg, content: annotated as typeof msg.content };
			}
			return msg;
		});
		return changed ? { messages: nextMessages } : undefined;
	});
}
