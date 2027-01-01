/**
 * Lightweight, zero-dependency client for the local System One decision proxy.
 *
 * Test-isolation invariant: `resolveDecisionUrl()` returns `null` unless
 * `LOCAL_DECISION_URL` is explicitly set (non-empty trimmed string) AND
 * `PI_LOCAL_DECISION_DISABLE` is not truthy. Automatic hooks must gate on
 * `resolveDecisionUrl()` so unit tests never contact `127.0.0.1:8090`.
 * Explicit tool invocations may fall back to `DEFAULT_DECISION_URL`.
 */

import { constants as fsConstants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";

export const DEFAULT_DECISION_URL = "http://127.0.0.1:8090/v1/systemone";
export const DEFAULT_DECISION_TIMEOUT_MS = 1800;
export const DEFAULT_LOCATE_TIMEOUT_MS = 10_000;
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

export type SupportedImageFormat = "png" | "jpeg" | "webp" | "gif";

export type DecisionQuestion =
	| {
			type: "noul";
			instructions: string;
			criteria?: { true?: string; false?: string };
	  }
	| {
			type: "choice";
			instructions: string;
			criteria: Record<string, string>;
			multiple?: boolean;
	  }
	| {
			type: "score";
			instructions: string;
			criteria: string[];
	  }
	| {
			type: "box";
			instructions: string;
			image?: number;
	  }
	| {
			type: "boxes";
			instructions: string;
			image?: number;
	  }
	| {
			type: "number";
			instructions: string;
			range?: [number, number];
	  };

export interface DecisionRequest {
	state: unknown;
	questions: Record<string, DecisionQuestion>;
	model?: string;
	files?: string[];
}

export interface DecisionBox {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

export interface DecisionAnswer {
	type?: string;
	noul?: number;
	choice?: string;
	choices?: string[];
	score?: number;
	number?: number;
	probability?: number;
	confidence?: number;
	probabilities?: Record<string, number>;
	box?: Partial<DecisionBox> | null;
	boxes?: Array<Partial<DecisionBox>>;
	found?: number;
	count?: number;
	[key: string]: unknown;
}

export interface DecisionResponse {
	model?: string;
	answers: Record<string, DecisionAnswer>;
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cost?: number;
	};
}

export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export interface DecisionOptions {
	url?: string | null;
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
	signal?: AbortSignal;
	fetchImpl?: FetchLike;
	model?: string;
}

export interface ChoiceClassification {
	choice: string;
	probability: number;
	probabilities: Record<string, number>;
}

export type LoadedDecisionImage =
	| {
			ok: true;
			resolvedPath: string;
			format: SupportedImageFormat;
			dataUrl: string;
			bytes: number;
			dimensions?: { width: number; height: number };
	  }
	| {
			ok: false;
			error: string;
	  };

export interface LocateTargetsOptions extends DecisionOptions {
	presenceThreshold?: number;
	state?: string;
	cwd?: string;
}

export interface LocateDetection {
	target: string;
	present: number;
	detected: boolean;
	confidence: number;
	box: DecisionBox;
	pixels?: { x0: number; y0: number; x1: number; y1: number };
}

export type LocateTargetsResult =
	| {
			ok: true;
			imagePath: string;
			format: SupportedImageFormat;
			width?: number;
			height?: number;
			elapsedMs: number;
			detections: LocateDetection[];
	  }
	| {
			ok: false;
			error: string;
	  };

function isTruthyDisableFlag(raw: string | undefined): boolean {
	if (!raw) return false;
	const normalized = raw.trim().toLowerCase();
	return (
		normalized === "1" ||
		normalized === "true" ||
		normalized === "yes" ||
		normalized === "off"
	);
}

function clampUnit(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 0;
	if (value < 0) return 0;
	if (value > 1) return 1;
	return value;
}

/**
 * Resolve the configured local decision endpoint URL.
 *
 * Returns `null` unless `LOCAL_DECISION_URL` is explicitly set to a non-empty
 * string AND `PI_LOCAL_DECISION_DISABLE` is not truthy. Never falls back to
 * `DEFAULT_DECISION_URL`.
 */
export function resolveDecisionUrl(
	env: Record<string, string | undefined> = process.env,
): string | null {
	if (isTruthyDisableFlag(env.PI_LOCAL_DECISION_DISABLE)) return null;
	const raw = env.LOCAL_DECISION_URL;
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * Send a System One decision request. Fail-open: returns `null` on disabled
 * config, missing URL, network error, timeout, non-2xx status, or bad JSON.
 */
export async function queryDecision(
	req: DecisionRequest,
	options: DecisionOptions = {},
): Promise<DecisionResponse | null> {
	const resolvedUrl =
		options.url !== undefined
			? options.url
			: resolveDecisionUrl(options.env ?? process.env);
	if (typeof resolvedUrl !== "string" || resolvedUrl.trim().length === 0) {
		return null;
	}
	const questionKeys = Object.keys(req.questions ?? {});
	if (questionKeys.length === 0) {
		return null;
	}

	const fetchFn = options.fetchImpl ?? globalThis.fetch;
	if (typeof fetchFn !== "function") {
		return null;
	}

	const timeoutMs =
		typeof options.timeoutMs === "number" &&
		Number.isFinite(options.timeoutMs) &&
		options.timeoutMs > 0
			? Math.floor(options.timeoutMs)
			: DEFAULT_DECISION_TIMEOUT_MS;

	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const signal = options.signal
		? AbortSignal.any([options.signal, timeoutSignal])
		: timeoutSignal;

	const model = options.model ?? req.model;
	const payload: Record<string, unknown> = {
		state: req.state,
		questions: req.questions,
	};
	if (typeof model === "string" && model.trim().length > 0) {
		payload.model = model.trim();
	}
	const hasFiles = Array.isArray(req.files) && req.files.length > 0;
	if (hasFiles) {
		payload.files = req.files;
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json",
	};
	if (hasFiles) {
		headers["TypeSafe-Danger-Zone-Images"] = "true";
	}

	try {
		const response = await fetchFn(resolvedUrl.trim(), {
			method: "POST",
			headers,
			body: JSON.stringify(payload),
			signal,
		});
		if (!response || !response.ok) {
			return null;
		}
		const data = (await response.json()) as unknown;
		if (!data || typeof data !== "object" || Array.isArray(data)) {
			return null;
		}
		const record = data as Record<string, unknown>;
		if (
			!record.answers ||
			typeof record.answers !== "object" ||
			Array.isArray(record.answers)
		) {
			return null;
		}
		return {
			model: typeof record.model === "string" ? record.model : undefined,
			answers: record.answers as Record<string, DecisionAnswer>,
			usage:
				record.usage &&
				typeof record.usage === "object" &&
				!Array.isArray(record.usage)
					? (record.usage as DecisionResponse["usage"])
					: undefined,
		};
	} catch {
		return null;
	}
}

export function extractChoiceResult(
	answer: DecisionAnswer | undefined,
): ChoiceClassification | null {
	if (!answer || typeof answer !== "object") return null;
	if (typeof answer.choice !== "string" || answer.choice.length === 0) {
		return null;
	}

	const probabilities: Record<string, number> = {};
	if (
		answer.probabilities &&
		typeof answer.probabilities === "object" &&
		!Array.isArray(answer.probabilities)
	) {
		for (const [key, val] of Object.entries(answer.probabilities)) {
			if (typeof val === "number" && Number.isFinite(val)) {
				probabilities[key] = val;
			}
		}
	}

	const fromMap = probabilities[answer.choice];
	let probability = 0;
	if (typeof fromMap === "number" && Number.isFinite(fromMap)) {
		probability = fromMap;
	} else if (
		typeof answer.probability === "number" &&
		Number.isFinite(answer.probability)
	) {
		probability = answer.probability;
	} else if (
		typeof answer.confidence === "number" &&
		Number.isFinite(answer.confidence)
	) {
		probability = answer.confidence;
	}

	if (Object.keys(probabilities).length === 0 && probability > 0) {
		probabilities[answer.choice] = probability;
	}

	return {
		choice: answer.choice,
		probability,
		probabilities,
	};
}

export async function classifyChoice(
	state: unknown,
	questionId: string,
	instructions: string,
	criteria: Record<string, string>,
	options: DecisionOptions = {},
): Promise<ChoiceClassification | null> {
	const res = await queryDecision(
		{
			state,
			questions: {
				[questionId]: {
					type: "choice",
					instructions,
					criteria,
				},
			},
		},
		options,
	);
	if (!res) return null;
	return extractChoiceResult(res.answers[questionId]);
}

export function detectImageFormat(buf: Buffer): SupportedImageFormat | undefined {
	if (
		buf.length >= 8 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47 &&
		buf[4] === 0x0d &&
		buf[5] === 0x0a &&
		buf[6] === 0x1a &&
		buf[7] === 0x0a
	) {
		return "png";
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return "jpeg";
	}
	if (buf.length >= 6) {
		const header = buf.toString("ascii", 0, 6);
		if (header === "GIF87a" || header === "GIF89a") {
			return "gif";
		}
	}
	if (
		buf.length >= 12 &&
		buf.toString("ascii", 0, 4) === "RIFF" &&
		buf.toString("ascii", 8, 12) === "WEBP"
	) {
		return "webp";
	}
	return undefined;
}

export function parseImageDimensions(
	buf: Buffer,
	format: SupportedImageFormat,
): { width: number; height: number } | undefined {
	if (format === "png") {
		if (buf.length < 24) return undefined;
		if (buf.toString("ascii", 12, 16) !== "IHDR") return undefined;
		const width = buf.readUInt32BE(16);
		const height = buf.readUInt32BE(20);
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (format === "gif") {
		if (buf.length < 10) return undefined;
		const width = buf.readUInt16LE(6);
		const height = buf.readUInt16LE(8);
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (format === "jpeg") {
		let offset = 2;
		while (offset < buf.length) {
			if (buf[offset] !== 0xff) {
				offset++;
				continue;
			}
			while (offset < buf.length && buf[offset] === 0xff) {
				offset++;
			}
			if (offset >= buf.length) break;
			const marker = buf[offset]!;
			offset++;
			if (marker === 0xd9 || marker === 0xda) {
				break;
			}
			if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
				continue;
			}
			if (offset + 2 > buf.length) break;
			const segmentLength = buf.readUInt16BE(offset);
			if (segmentLength < 2 || offset + segmentLength > buf.length) break;
			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf);
			if (isSof) {
				if (segmentLength < 7 || offset + 7 > buf.length) return undefined;
				const height = buf.readUInt16BE(offset + 3);
				const width = buf.readUInt16BE(offset + 5);
				return width > 0 && height > 0 ? { width, height } : undefined;
			}
			offset += segmentLength;
		}
		return undefined;
	}
	// WebP dimensions are left undefined (no pure-Buffer VP8/VP8L/VP8X parser).
	return undefined;
}

export async function loadDecisionImage(
	imagePath: string,
	cwd = process.cwd(),
): Promise<LoadedDecisionImage> {
	const cleaned = imagePath.trim().replace(/^@+/, "");
	if (!cleaned) {
		return { ok: false, error: "imagePath must be a non-empty file path" };
	}
	const resolvedPath = resolve(cwd, cleaned);
	let fh: FileHandle | undefined;
	let buf: Buffer;
	try {
		const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
		fh = await open(resolvedPath, flags);
		const info = await fh.stat();
		if (!info.isFile()) {
			return { ok: false, error: `image path "${cleaned}" is not a regular file` };
		}
		if (info.size <= 0) {
			return { ok: false, error: `image file "${cleaned}" is empty` };
		}
		if (info.size > MAX_IMAGE_BYTES) {
			return {
				ok: false,
				error: `image file "${cleaned}" exceeds ${MAX_IMAGE_BYTES} byte limit (${info.size} bytes)`,
			};
		}

		const cap = MAX_IMAGE_BYTES + 1;
		const chunks: Buffer[] = [];
		let total = 0;
		while (total < cap) {
			const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, cap - total));
			const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
			if (bytesRead === 0) break;
			chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
			total += bytesRead;
		}
		buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
	} catch (err) {
		return {
			ok: false,
			error: `failed to read image "${cleaned}": ${err instanceof Error ? err.message : String(err)}`,
		};
	} finally {
		if (fh) {
			await fh.close().catch(() => {});
		}
	}
	if (buf.length <= 0) {
		return { ok: false, error: `image file "${cleaned}" is empty` };
	}
	if (buf.length > MAX_IMAGE_BYTES) {
		return {
			ok: false,
			error: `image file "${cleaned}" exceeds ${MAX_IMAGE_BYTES} byte limit (${buf.length} bytes)`,
		};
	}

	const format = detectImageFormat(buf);
	if (!format) {
		return {
			ok: false,
			error: `unsupported image format for "${cleaned}" (expected PNG, JPEG, WebP, or GIF)`,
		};
	}

	return {
		ok: true,
		resolvedPath,
		format,
		dataUrl: `data:image/${format};base64,${buf.toString("base64")}`,
		bytes: buf.length,
		dimensions: parseImageDimensions(buf, format),
	};
}

export async function locateTargets(
	imagePath: string,
	targets: readonly string[],
	options: LocateTargetsOptions = {},
): Promise<LocateTargetsResult> {
	const cleanedTargets = targets
		.map((t) => (typeof t === "string" ? t.trim() : ""))
		.filter((t) => t.length > 0);
	if (cleanedTargets.length === 0) {
		return { ok: false, error: "targets must contain at least one non-empty string" };
	}

	const img = await loadDecisionImage(imagePath, options.cwd);
	if (!img.ok) {
		return img;
	}

	const questions: Record<string, DecisionQuestion> = {};
	for (let i = 0; i < cleanedTargets.length; i++) {
		const target = cleanedTargets[i]!;
		questions[`present_${i}`] = {
			type: "noul",
			instructions: `Is ${target} clearly visible in the image?`,
		};
		questions[`box_${i}`] = {
			type: "box",
			instructions: target,
			image: 0,
		};
	}

	const threshold =
		typeof options.presenceThreshold === "number" &&
		Number.isFinite(options.presenceThreshold)
			? clampUnit(options.presenceThreshold)
			: 0.5;

	const startedAt = performance.now();
	const res = await queryDecision(
		{
			state: options.state ?? "Locate each requested target in the attached image.",
			questions,
			files: [img.dataUrl],
			model: options.model ?? "d1-2b",
		},
		{
			...options,
			model: options.model ?? "d1-2b",
			timeoutMs: options.timeoutMs ?? DEFAULT_LOCATE_TIMEOUT_MS,
		},
	);
	const elapsedMs = Math.round((performance.now() - startedAt) * 10) / 10;

	if (!res) {
		return {
			ok: false,
			error: "decision backend unreachable or returned an invalid response",
		};
	}

	const detections: LocateDetection[] = [];
	for (let i = 0; i < cleanedTargets.length; i++) {
		const target = cleanedTargets[i]!;
		const presentAns = res.answers[`present_${i}`];
		const boxAns = res.answers[`box_${i}`];
		const present = clampUnit(presentAns?.noul);
		const rawBox = boxAns?.box ?? {};
		const box: DecisionBox = {
			left: clampUnit(rawBox.left),
			top: clampUnit(rawBox.top),
			right: clampUnit(rawBox.right),
			bottom: clampUnit(rawBox.bottom),
		};
		const confidence = clampUnit(boxAns?.confidence);
		const detected = present >= threshold;
		const detection: LocateDetection = {
			target,
			present,
			detected,
			confidence,
			box,
		};
		if (img.dimensions) {
			const w = img.dimensions.width;
			const h = img.dimensions.height;
			const x0 = Math.min(box.left * w, box.right * w);
			const x1 = Math.max(box.left * w, box.right * w);
			const y0 = Math.min(box.top * h, box.bottom * h);
			const y1 = Math.max(box.top * h, box.bottom * h);
			detection.pixels = {
				x0: Math.round(x0),
				y0: Math.round(y0),
				x1: Math.round(x1),
				y1: Math.round(y1),
			};
		}
		detections.push(detection);
	}

	return {
		ok: true,
		imagePath: img.resolvedPath,
		format: img.format,
		...(img.dimensions
			? { width: img.dimensions.width, height: img.dimensions.height }
			: {}),
		elapsedMs,
		detections,
	};
}
