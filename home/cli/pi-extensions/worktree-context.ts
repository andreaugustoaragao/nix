/**
 * Pi extension: Worktree Context injector.
 *
 * When Pi runs inside a linked git worktree, appends a compact, cache-stable
 * topology guideline via `before_agent_start` (omitting mutable branch names so
 * mid-session `git checkout` does not invalidate the prompt cache).
 * Zero overhead when not inside a linked worktree.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { detectWorktreeTopologySync } from "./lib/worktree.ts";

export function formatWorktreeGuideline(cwd: string): string | undefined {
	const topo = detectWorktreeTopologySync(cwd);
	if (!topo || !topo.isLinkedWorktree) return undefined;
	const mainPart = topo.mainRepoRoot ? `; main checkout: ${topo.mainRepoRoot}` : "";
	return `Linked git worktree: ${topo.worktreeRoot} (slug: ${topo.slug}${mainPart}). Keep file edits, builds, and git commands scoped inside ${topo.worktreeRoot}.`;
}

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event, ctx) => {
		const guideline = formatWorktreeGuideline(ctx.cwd);
		if (!guideline) return;
		const guidelines = event.systemPromptOptions?.promptGuidelines;
		if (Array.isArray(guidelines) && !guidelines.includes(guideline)) {
			guidelines.push(guideline);
		}
	});
}
