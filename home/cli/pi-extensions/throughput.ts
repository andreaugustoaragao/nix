/**
 * pi extension: tokens/sec throughput metric in the footer status bar.
 *
 * While an assistant message streams, shows a live estimate (~4 chars per
 * token) refreshed at most every LIVE_UPDATE_MS. On message_end, replaces it
 * with the exact rate: provider-reported usage.output divided by the measured
 * stream duration. The last rate persists in the footer until the next
 * response or session start.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Rough heuristic for the live estimate; the final value uses real usage. */
const CHARS_PER_TOKEN = 4;
/** Minimum milliseconds between live status updates. */
const LIVE_UPDATE_MS = 250;

function show(ctx: ExtensionContext, text: string) {
  ctx.ui.setStatus("throughput", ctx.ui.theme.fg("dim", ` ${text}`));
}

export default function (pi: ExtensionAPI) {
  let streamStart = 0;
  let streamedChars = 0;
  let lastLiveUpdate = 0;

  function reset() {
    streamStart = 0;
    streamedChars = 0;
    lastLiveUpdate = 0;
  }

  pi.on("session_start", (_event, ctx) => {
    reset();
    ctx.ui.setStatus("throughput", undefined);
  });

  pi.on("message_start", (event) => {
    if (event.message.role !== "assistant") return;
    reset();
    streamStart = Date.now();
    // Anchor the live-update throttle so the first estimate lands after a
    // brief warm-up instead of on the very first delta.
    lastLiveUpdate = streamStart;
  });

  pi.on("message_update", (event, ctx) => {
    if (!streamStart) return;
    const evt = event.assistantMessageEvent;
    if (evt.type !== "text_delta" && evt.type !== "thinking_delta" && evt.type !== "toolcall_delta") return;
    streamedChars += evt.delta.length;
    const now = Date.now();
    if (now - lastLiveUpdate < LIVE_UPDATE_MS) return;
    lastLiveUpdate = now;
    const elapsedSec = (now - streamStart) / 1000;
    if (elapsedSec <= 0) return;
    const estimate = streamedChars / CHARS_PER_TOKEN / elapsedSec;
    show(ctx, `~${estimate.toFixed(0)} tok/s`);
  });

  pi.on("message_end", (event, ctx) => {
    if (event.message.role !== "assistant") return;
    const start = streamStart;
    const output = event.message.usage?.output ?? 0;
    reset();
    if (!start || output <= 0) return;
    const elapsedSec = (Date.now() - start) / 1000;
    if (elapsedSec <= 0) return;
    show(ctx, `${(output / elapsedSec).toFixed(1)} tok/s (${output} out)`);
  });
}