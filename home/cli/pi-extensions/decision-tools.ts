/**
 * Pi extension: explicit `decision_classify` and `decision_locate` tools
 * backed by the local System One decision proxy (`d1-2b` / `clef-flash`).
 *
 * Unlike passive hooks, these explicit tool calls fall back to
 * `DEFAULT_DECISION_URL` when `LOCAL_DECISION_URL` is unset (unless
 * `PI_LOCAL_DECISION_DISABLE` is explicitly set? No — if the user calls the
 * tool explicitly, we check `resolveDecisionUrl(env) ?? DEFAULT_DECISION_URL`).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	DEFAULT_DECISION_URL,
	loadDecisionImage,
	locateTargets,
	queryDecision,
	resolveDecisionUrl,
	type DecisionQuestion,
	type FetchLike,
	type LocateDetection,
} from "./lib/decision.ts";

export interface DecisionToolsOptions {
	env?: Record<string, string | undefined>;
	fetchImpl?: FetchLike;
}

const QuestionSchema = Type.Object({
	type: Type.Union([
		Type.Literal("noul"),
		Type.Literal("choice"),
		Type.Literal("score"),
		Type.Literal("box"),
		Type.Literal("boxes"),
		Type.Literal("number"),
	]),
	instructions: Type.String({ minLength: 1 }),
	criteria: Type.Optional(
		Type.Union([
			Type.Record(Type.String(), Type.String()),
			Type.Array(Type.String()),
		]),
	),
	image: Type.Optional(Type.Integer({ minimum: 0 })),
	multiple: Type.Optional(Type.Boolean()),
	range: Type.Optional(
		Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }),
	),
});

function formatBox(det: LocateDetection): string {
	const b = det.box;
	return `(${b.left.toFixed(3)}, ${b.top.toFixed(3)}, ${b.right.toFixed(3)}, ${b.bottom.toFixed(3)})`;
}

function formatPixels(det: LocateDetection): string {
	if (!det.pixels) return "n/a";
	return `(${det.pixels.x0}, ${det.pixels.y0}, ${det.pixels.x1}, ${det.pixels.y1})`;
}

export function registerDecisionTools(
	pi: ExtensionAPI,
	options: DecisionToolsOptions = {},
): void {
	const env = options.env ?? process.env;
	const fetchImpl = options.fetchImpl;

	pi.registerTool({
		name: "decision_classify",
		label: "Decision Classify",
		description:
			"Run typed System One classification/scoring/noul/box questions against the local decision proxy (`clef-flash` / `d1-2b`).",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		parameters: Type.Object({
			state: Type.Union([
				Type.String(),
				Type.Record(Type.String(), Type.Unknown()),
			]),
			questions: Type.Record(Type.String(), QuestionSchema),
			imagePaths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
			model: Type.Optional(Type.String({ minLength: 1 })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const questionKeys = Object.keys(params.questions ?? {});
			if (questionKeys.length === 0) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: "decision_classify failed: questions must be a non-empty object",
						},
					],
					details: { error: "empty questions" },
				};
			}

			const files: string[] = [];
			if (params.imagePaths && params.imagePaths.length > 0) {
				for (const imgPath of params.imagePaths) {
					const loaded = await loadDecisionImage(imgPath, ctx.cwd);
					if (!loaded.ok) {
						return {
							isError: true,
							content: [
								{
									type: "text",
									text: `decision_classify failed: ${loaded.error}`,
								},
							],
							details: { error: loaded.error },
						};
					}
					files.push(loaded.dataUrl);
				}
			}

			const url = resolveDecisionUrl(env) ?? DEFAULT_DECISION_URL;
			const response = await queryDecision(
				{
					state: params.state,
					questions: params.questions as Record<string, DecisionQuestion>,
					...(params.model ? { model: params.model } : {}),
					...(files.length > 0 ? { files } : {}),
				},
				{
					url,
					signal,
					fetchImpl,
					...(params.model ? { model: params.model } : {}),
				},
			);

			if (!response) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `decision_classify failed: local decision backend unreachable or returned an invalid response (${url})`,
						},
					],
					details: { error: "backend unreachable", url },
				};
			}

			return {
				content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
				details: response,
			};
		},
	});

	pi.registerTool({
		name: "decision_locate",
		label: "Decision Locate",
		description:
			"Locate one or more targets in a local image using `local-decision/d1-2b` (`noul` presence gate + `box` localization in a single batched pass).",
		annotations: {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		},
		parameters: Type.Object({
			imagePath: Type.String({ minLength: 1 }),
			targets: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
			presenceThreshold: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const url = resolveDecisionUrl(env) ?? DEFAULT_DECISION_URL;
			const result = await locateTargets(params.imagePath, params.targets, {
				url,
				cwd: ctx.cwd,
				presenceThreshold: params.presenceThreshold,
				signal,
				fetchImpl,
			});

			if (!result.ok) {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `decision_locate failed: ${result.error} (${url})`,
						},
					],
					details: { error: result.error, url },
				};
			}

			const dims =
				result.width && result.height
					? `${result.width}x${result.height}`
					: "unknown dimensions";
			const lines: string[] = [
				`Located ${result.detections.length} target(s) in ${result.imagePath} (${dims}, ${result.elapsedMs}ms):`,
				"",
				"| # | Target | Status | P(present) | Confidence | Normalized (L, T, R, B) | Pixels (x0, y0, x1, y1) |",
				"| - | - | - | - | - | - | - |",
			];
			for (let i = 0; i < result.detections.length; i++) {
				const det = result.detections[i]!;
				lines.push(
					`| ${i + 1} | ${det.target.replace(/\|/g, "\\|")} | ${det.detected ? "present" : "absent"} | ${det.present.toFixed(2)} | ${det.confidence.toFixed(2)} | ${formatBox(det)} | ${formatPixels(det)} |`,
				);
			}
			lines.push("", "```json", JSON.stringify(result, null, 2), "```");

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: result,
			};
		},
	});
}

export default function (pi: ExtensionAPI): void {
	registerDecisionTools(pi);
}
