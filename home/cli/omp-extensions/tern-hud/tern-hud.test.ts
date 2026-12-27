import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	aggregateSessionEntries,
	buildHudSnapshot,
	formatDockHudSpans,
	removeHudSnapshotIfOwned,
	resolveHudPanePath,
	sanitizePaneId,
	writeHudSnapshotAtomic,
} from "./telemetry.ts";

test("aggregateSessionEntries computes cache hits, savings, tokens, tools, and compactions", () => {
	const metrics = aggregateSessionEntries(
		[
			{ type: "session", timestamp: "2026-12-26T10:00:00.000Z" },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "t1", name: "read" }],
					usage: {
						input: 1000,
						output: 200,
						cacheRead: 9000,
						cacheWrite: 0,
						cost: { total: 0.015 },
					},
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					isError: true,
				},
			},
			{ type: "compaction", timestamp: "2026-12-26T10:05:00.000Z" },
			{
				type: "message",
				message: {
					role: "assistant",
					usage: {
						input: 2000,
						output: 400,
						cacheRead: 6000,
						cacheWrite: 2000,
					},
				},
			},
		],
		{ input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.5 },
	);

	assert.equal(metrics.turns, 2);
	assert.equal(metrics.compactions, 1);
	assert.equal(metrics.toolCalls, 1);
	assert.equal(metrics.toolErrors, 1);
	assert.equal(metrics.input, 3000);
	assert.equal(metrics.output, 600);
	assert.equal(metrics.cacheRead, 15000);
	assert.equal(metrics.cacheWrite, 2000);
	assert.equal(metrics.totalTokens, 20600);
	assert.equal(metrics.latestCacheHit, 60);
	assert.equal(metrics.overallCacheHit, 75);
	assert.deepEqual(metrics.recentCacheHits, [90, 60]);
	assert.ok(metrics.costUsd > 0.015);
	assert.ok(metrics.cacheSavingsUsd > 0.02);
	assert.equal(metrics.startedAtMs, Date.parse("2026-12-26T10:00:00.000Z"));
});

test("buildHudSnapshot computes avg/peak throughput and atomic write + PID-guarded cleanup", () => {
	const dir = mkdtempSync(join(tmpdir(), "tern-hud-test-"));
	try {
		const path = resolveHudPanePath("64424509450", { XDG_STATE_HOME: dir });
		assert.equal(sanitizePaneId("64424509450"), "64424509450");
		assert.equal(sanitizePaneId("a/b:c"), "a_b_c");

		const metrics = aggregateSessionEntries([]);
		const snap = buildHudSnapshot({
			pid: 4242,
			paneId: "64424509450",
			nowMs: 1_700_000_000_000,
			cwd: "/home/aragao/projects/personal/nix",
			model: "gemini-4-neon",
			provider: "cursor",
			thinkingLevel: "high",
			sessionName: "tern-hud",
			contextPercent: 42.36,
			contextTokens: 84_000,
			contextWindow: 200_000,
			metrics,
			live: {
				streaming: true,
				phase: "streaming",
				liveTokPerSec: 72.44,
				lastTokPerSec: 65.12,
				lastTtftMs: 412.7,
				recentRates: [40, 60, 80],
			},
		});

		assert.equal(snap.context.percent, 42.4);
		assert.equal(snap.throughput.avgTokPerSec, 60);
		assert.equal(snap.throughput.peakTokPerSec, 80);
		assert.equal(snap.throughput.lastTtftMs, 413);

		writeHudSnapshotAtomic(path, snap);
		assert.equal(existsSync(path), true);
		const onDisk = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(onDisk.v, 1);
		assert.equal(onDisk.pid, 4242);

		// Different PID must not remove another process's snapshot
		assert.equal(removeHudSnapshotIfOwned(path, 9999), false);
		assert.equal(existsSync(path), true);

		// Owning PID removes cleanly
		assert.equal(removeHudSnapshotIfOwned(path, 4242), true);
		assert.equal(existsSync(path), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("usageStats override aligns session totals/cost and preserves activeMs", () => {
	const metrics = aggregateSessionEntries(
		[],
		undefined,
		{
			input: 3_300_000,
			output: 254_000,
			cacheRead: 47_000_000,
			cacheWrite: 0,
			cost: 23.02,
			subagentCost: 0.82,
		},
	);
	assert.equal(metrics.costUsd, 23.02);
	assert.equal(metrics.subagentCostUsd, 0.82);
	assert.equal(metrics.input, 3_300_000);
	assert.equal(metrics.output, 254_000);
	assert.equal(metrics.overallCacheHit, 93.4);

	const snap = buildHudSnapshot({
		pid: 123,
		paneId: "64424509450",
		nowMs: 1_700_000_000_000,
		cwd: "/tmp",
		model: "gemini-4-neon",
		provider: "litellm",
		thinkingLevel: "high",
		sessionName: "test",
		contextPercent: 34,
		contextTokens: 352_000,
		contextWindow: 1_048_576,
		metrics,
		live: {
			streaming: false,
			phase: "idle",
			liveTokPerSec: null,
			lastTokPerSec: 64.8,
			lastTtftMs: 5000,
			recentRates: [64.8],
		},
		activeMs: 272_000,
		activeSinceMs: null,
	});
	assert.equal(snap.session.costUsd, 23.02);
	assert.equal(snap.session.subagentCostUsd, 0.82);
	assert.equal(snap.session.activeMs, 272_000);
	assert.equal(snap.session.activeSinceMs, null);
});

test("formatDockHudSpans renders compact mobile HUD with active duration", () => {
	const metrics = aggregateSessionEntries([], undefined, {
		input: 3_300_000,
		output: 254_000,
		cacheRead: 47_000_000,
		cacheWrite: 0,
		cost: 23.02,
	});
	const snap = buildHudSnapshot({
		pid: 1,
		paneId: "64424509450",
		nowMs: 1_700_000_005_000,
		cwd: "/tmp",
		model: "gemini-4-neon",
		provider: "litellm",
		thinkingLevel: "high",
		sessionName: "mobile",
		contextPercent: 34,
		contextTokens: 352_000,
		contextWindow: 1_048_576,
		metrics,
		live: {
			streaming: true,
			phase: "streaming",
			liveTokPerSec: 64.8,
			lastTokPerSec: 64.8,
			lastTtftMs: 4000,
			recentRates: [64.8],
		},
		activeMs: 267_000,
		activeSinceMs: 1_700_000_000_000,
	});
	const rendered = formatDockHudSpans(snap, 1_700_000_005_000)
		.map((s) => s.t)
		.join("");
	assert.equal(rendered, "ctx 34% 352k  ·  cache 93%  ·  64.8 tok/s  ·  $23.02 · 4m 32s");
});
