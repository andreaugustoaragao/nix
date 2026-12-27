/**
 * OMP extension entrypoint: Markdown-viewer-style conversation outline navigator.
 */

import { completeSimple } from "@oh-my-pi/pi-ai";
import { createOutlineOverlayView } from "./overlay.tsx";
import { createOutlineExtension, type CompleteReplyLike } from "./runtime.ts";

export * from "../../outline-ext/model.ts";
export * from "../../outline-ext/host.ts";
export * from "./controller.ts";
export * from "./runtime.ts";

export default createOutlineExtension({
	complete: (model, context, options) =>
		completeSimple(model as never, context as never, options as never) as Promise<CompleteReplyLike>,
	createOverlayView: createOutlineOverlayView,
});
