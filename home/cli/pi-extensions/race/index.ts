/**
 * Pi RACE mode extension: opt-in, prefix-stable epoch masking of older tool
 * outputs with exact branch-safe recall (`race_recall`).
 *
 * Default OFF: when `--race` is not passed and `/race on` has not been used on
 * the active branch, `race_recall` is never registered and `context_with_system`
 * returns `undefined` (zero tool/prompt/runtime overhead).
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_ENGINE_CONFIG,
  applyCommittedStubs,
  applyStagedCommit,
  createCommittedState,
  estimateMessageTokens,
  isRecord,
  parseCacheRatioFlag,
  planRequest,
  reconstructCommittedState,
} from "./engine.ts";
import type {
  CommittedEngineState,
  EngineConfig,
  ModelLike,
  RacePolicy,
  RaceStateEntryData,
  StagedEpochCommit,
} from "./engine.ts";
import { RaceRecallParams, executeRecall } from "./recall.ts";

export const RACE_STATE_ENTRY_TYPE = "race.state.v1";
export const RACE_EPOCH_ENTRY_TYPE = "race.epoch.v1";
export const RACE_RECALL_TOOL_NAME = "race_recall";
const STATUS_KEY = "race";

export interface RegisterRaceOptions {
  /** Override wall clock for deterministic tests. */
  now?: () => number;
  /** Override telemetry sink path (defaults to startup PI_RACE_TELEMETRY_FILE). */
  telemetryPath?: string;
}

function parsePolicy(raw: unknown, fallback: RacePolicy): RacePolicy {
  return raw === "mask" || raw === "auto" ? raw : fallback;
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw !== "string" && typeof raw !== "number") return undefined;
  const n = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) return undefined;
  return n;
}

function resolveEffectiveReserveTokens(pi: ExtensionAPI, model: ModelLike | undefined): number {
  try {
    const settings = pi.getSettings() as unknown as Record<string, unknown>;
    const compaction = isRecord(settings) && isRecord(settings.compaction) ? settings.compaction : undefined;
    const baseReserve =
      compaction && typeof compaction.reserveTokens === "number" && Number.isFinite(compaction.reserveTokens)
        ? compaction.reserveTokens
        : 16_384;
    if (compaction && isRecord(compaction.modelOverrides) && model?.provider && model?.id) {
      const key = `${model.provider}/${model.id}`;
      const override = compaction.modelOverrides[key];
      if (isRecord(override) && typeof override.reserveTokens === "number" && Number.isFinite(override.reserveTokens)) {
        return override.reserveTokens;
      }
    }
    return baseReserve;
  } catch {
    return 16_384;
  }
}

function reconstructBranchMode(
  ctx: ExtensionContext,
  flagEnabled: boolean,
  flagPolicy: RacePolicy,
): RaceStateEntryData {
  let persisted: RaceStateEntryData | undefined;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "custom" && entry.customType === RACE_STATE_ENTRY_TYPE && isRecord(entry.data)) {
      if (typeof entry.data.enabled === "boolean") {
        persisted = {
          enabled: entry.data.enabled,
          policy: parsePolicy(entry.data.policy, flagPolicy),
        };
      }
    }
  }
  // Explicit `--race` on CLI overrides an older persisted `enabled: false` on resume.
  if (flagEnabled) {
    return { enabled: true, policy: flagPolicy };
  }
  if (persisted) {
    return persisted;
  }
  return { enabled: false, policy: flagPolicy };
}

function lookupCatalogModel(ctx: ExtensionContext, model: ModelLike | undefined): ModelLike | undefined {
  if (!model?.id || (model.cost?.input ?? 0) > 0) return undefined;
  try {
    const all = ctx.modelRegistry.getAll() as unknown as ModelLike[];
    const idLower = model.id.toLowerCase();
    const stripped = idLower.replace(/^webai-/, "");
    return all.find((candidate) => {
      if (!candidate?.id || (candidate.cost?.input ?? 0) <= 0) return false;
      const cid = candidate.id.toLowerCase();
      return cid === idLower || cid === stripped;
    });
  } catch {
    return undefined;
  }
}

function writeTelemetryLine(path: string | undefined, record: Record<string, unknown>): void {
  if (!path) return;
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Telemetry I/O errors must never disrupt a live session.
  }
}

export function registerRace(pi: ExtensionAPI, options: RegisterRaceOptions = {}): void {
  const now = options.now ?? (() => Date.now());
  // Capture telemetry path once at extension load so mid-session env changes cannot redirect writes.
  const telemetryPath = options.telemetryPath ?? (process.env.PI_RACE_TELEMETRY_FILE?.trim() || undefined);

  pi.registerFlag("race", {
    description: "Enable opt-in RACE context masking mode with exact recall",
    type: "boolean",
    default: false,
  });
  pi.registerFlag("race-policy", {
    description: "RACE masking policy: auto (cost-gated voluntary + cold + forced) or mask (forced only)",
    type: "string",
    default: "auto",
  });
  pi.registerFlag("race-cache-ratio", {
    description: "Override cache read/write price ratio r or r:w (e.g. 0.10 or 0.10:1.25)",
    type: "string",
  });
  pi.registerFlag("race-ceiling", {
    description: "Override forced-cut token ceiling (positive integer) for testing or tighter budgets",
    type: "string",
  });

  let enabled = false;
  let config: EngineConfig = { ...DEFAULT_ENGINE_CONFIG };
  let committed: CommittedEngineState = createCommittedState();
  let stagedCommit: StagedEpochCommit | undefined;
  let recallToolRegistered = false;
  let recallToolActive = false;
  let disposed = false;

  const updateStatus = (ctx: ExtensionContext) => {
    if (disposed || !ctx.hasUI) return;
    if (!enabled) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    let saved = 0;
    for (const rec of committed.masked.values()) {
      saved += Math.max(0, rec.rawTokens - rec.stubTokens);
    }
    const savedLabel = saved >= 1_000 ? `${(saved / 1_000).toFixed(1)}k` : `${saved}`;
    ctx.ui.setStatus(
      STATUS_KEY,
      `RACE(${config.policy}): ${committed.masked.size} masked (~${savedLabel}t, ${committed.stats.epochs} cuts)`,
    );
  };

  const registerRecallTool = (exposure: "direct" | "hidden") => {
    pi.registerTool({
      name: RACE_RECALL_TOOL_NAME,
      label: "RACE Recall",
      description:
        "Retrieve exact text from a tool output that RACE mode replaced with a [race] id:<id> stub. " +
        "Supports full retrieval (auto-digested above 16k chars), line slicing (offset/limit), " +
        "case-insensitive substring search, and char_offset/char_limit for single-line outputs.",
      promptSnippet: "Recall exact text for any [race] id:<id> masked tool output on the active branch",
      promptGuidelines: [
        "Only call race_recall when a [race] id:<id> stub preview is not enough and you need exact lines from that earlier tool output.",
        "Prefer search or offset/limit when inspecting large masked outputs.",
      ],
      exposure,
      defaultActive: exposure === "direct",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      parameters: RaceRecallParams,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const projection = ctx.sessionManager.buildSessionProjection();
        const result = executeRecall(projection, params);
        committed.stats.recalls++;
        committed.stats.recallChars += result.text.length;
        writeTelemetryLine(telemetryPath, {
          type: "recall",
          ts: now(),
          ok: result.ok,
          charsReturned: result.text.length,
          totalChars: result.totalChars,
          truncated: result.truncated,
          sliced: result.sliced,
        });
        return {
          content: [{ type: "text", text: result.text }],
          details: {
            targetId: result.targetId,
            totalLines: result.totalLines,
            totalChars: result.totalChars,
            truncated: result.truncated,
            sliced: result.sliced,
          },
          isError: !result.ok,
        };
      },
    });
    recallToolRegistered = true;
  };

  const ensureRecallExposure = (wantEnabled: boolean, ctx?: ExtensionContext): boolean => {
    if (wantEnabled) {
      if (!recallToolRegistered || !recallToolActive) {
        registerRecallTool("direct");
        const active = pi.getActiveTools();
        if (!active.includes(RACE_RECALL_TOOL_NAME)) {
          pi.setActiveTools([...active, RACE_RECALL_TOOL_NAME]);
        }
        const nowActive = pi.getActiveTools().includes(RACE_RECALL_TOOL_NAME);
        if (!nowActive) {
          recallToolActive = false;
          if (ctx?.hasUI) {
            ctx.ui.notify(
              "RACE mode could not activate race_recall (blocked by --tools allowlist); disabling RACE to avoid un-recallable stubs.",
              "warning",
            );
          }
          return false;
        }
        recallToolActive = true;
      }
      return true;
    } else if (recallToolRegistered && recallToolActive) {
      // Withdraw tool from future declarations without crashing; never registers in off-only sessions.
      registerRecallTool("hidden");
      const active = pi.getActiveTools().filter((name) => name !== RACE_RECALL_TOOL_NAME);
      pi.setActiveTools(active);
      recallToolActive = false;
    }
    return false;
  };

  const refreshConfigFromFlags = () => {
    const policy = parsePolicy(pi.getFlag("race-policy"), "auto");
    const explicitCacheRatio = parseCacheRatioFlag(
      typeof pi.getFlag("race-cache-ratio") === "string" ? (pi.getFlag("race-cache-ratio") as string) : undefined,
    );
    const explicitCeiling = parsePositiveInt(pi.getFlag("race-ceiling"));
    config = {
      ...DEFAULT_ENGINE_CONFIG,
      policy,
      explicitCacheRatio,
      explicitCeiling,
    };
  };

  const restoreFromBranch = (ctx: ExtensionContext) => {
    refreshConfigFromFlags();
    const flagEnabled = pi.getFlag("race") === true;
    const mode = reconstructBranchMode(ctx, flagEnabled, config.policy);
    enabled = mode.enabled;
    config = { ...config, policy: mode.policy };
    stagedCommit = undefined;

    if (enabled) {
      committed = reconstructCommittedState(
        ctx.sessionManager.getBranch(),
        ctx.sessionManager.buildSessionProjection(),
      );
      if (!ensureRecallExposure(true, ctx)) {
        enabled = false;
        committed = createCommittedState();
      }
    } else {
      committed = createCommittedState();
      ensureRecallExposure(false, ctx);
    }
    updateStatus(ctx);
  };

  pi.on("session_start", (_event, ctx) => {
    restoreFromBranch(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    restoreFromBranch(ctx);
  });

  pi.on("session_compact", (_event, ctx) => {
    if (!enabled) return;
    // Prune stale pre-compaction stubs and reset landed-token baseline so voluntary cuts keep working.
    const projection = ctx.sessionManager.buildSessionProjection();
    const activeIds = new Set<string>();
    for (const entry of projection.entries) {
      if (entry.messages.length > 0) activeIds.add(entry.sourceEntry.id);
    }
    for (const id of [...committed.masked.keys()]) {
      if (!activeIds.has(id)) committed.masked.delete(id);
    }
    committed.lastLandedTokens = 0;
    committed.prevSentCount = 0;
    committed.prevSentHashes = [];
    stagedCommit = undefined;
    updateStatus(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (disposed) return;
    disposed = true;
    stagedCommit = undefined;
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  pi.on("context_with_system", (event, ctx) => {
    if (!enabled) return undefined;
    const projection = ctx.sessionManager.buildSessionProjection();
    try {
      const activeModel = ctx.model as ModelLike | undefined;
      const effectiveReserveTokens = resolveEffectiveReserveTokens(pi, activeModel);
      const planned = planRequest({
        messages: event.messages,
        projection,
        branch: ctx.sessionManager.getBranch(),
        cwd: ctx.cwd,
        model: activeModel,
        catalogModel: lookupCatalogModel(ctx, activeModel),
        effectiveReserveTokens,
        nowMs: now(),
        config,
        committed,
      });
      stagedCommit = planned.staged;
      writeTelemetryLine(telemetryPath, { ...planned.requestTelemetry, ts: now() });
      if (planned.staged.epochTelemetry) {
        writeTelemetryLine(telemetryPath, { ...planned.staged.epochTelemetry, ts: now() });
      }
      if (!planned.changed) return undefined;
      return { messages: planned.messages };
    } catch {
      // Fail-safe: never drop already-committed stubs if candidate classification throws.
      stagedCommit = undefined;
      const fallback = applyCommittedStubs(event.messages, projection, committed.masked);
      return fallback.changed ? { messages: fallback.messages } : undefined;
    }
  });

  pi.on("turn_end", (event, ctx) => {
    if (!enabled || !stagedCommit) return undefined;
    const pending = stagedCommit;
    stagedCommit = undefined;

    // Only commit epoch state & persist deltas for completed responses; discard on error/abort.
    if (event.outcome !== "completed") {
      return undefined;
    }

    applyStagedCommit(committed, pending);
    updateStatus(ctx);

    const hasAdded = Object.keys(pending.delta.added).length > 0;
    if (!hasAdded) return undefined;

    return {
      entries: [
        ...event.entries,
        {
          type: "custom",
          customType: RACE_EPOCH_ENTRY_TYPE,
          data: pending.delta,
        },
      ],
    };
  });

  pi.on("agent_end", () => {
    // Safety net: clear any leftover staged commit if a loop exited without completing turn_end.
    stagedCommit = undefined;
  });

  pi.registerCommand("race", {
    description: "Toggle or inspect opt-in RACE context masking mode: /race [on|off|status|policy <auto|mask>|cut]",
    getArgumentCompletions: (prefix) => {
      const choices = ["on", "off", "status", "policy auto", "policy mask", "cut"];
      return choices
        .filter((c) => c.startsWith(prefix))
        .map((c) => ({ value: c, label: c }));
    },
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "status").toLowerCase();

      if (sub === "status") {
        let saved = 0;
        for (const rec of committed.masked.values()) {
          saved += Math.max(0, rec.rawTokens - rec.stubTokens);
        }
        const s = committed.stats;
        const summary = [
          `RACE mode: ${enabled ? "ON" : "OFF"} (policy=${config.policy})`,
          `Masked: ${committed.masked.size} entries (~${saved} est tokens saved)`,
          `Epochs: ${s.epochs} total (voluntary=${s.voluntaryEpochs}, cold=${s.coldEpochs}, forced=${s.forcedEpochs}, manual=${s.manualEpochs}, refused=${s.epochsRefused})`,
          `Requests: ${s.requests}, prefix breaks: ${s.prefixBreaks}, recalls: ${s.recalls} (${s.recallChars} chars)`,
        ].join("\n");
        ctx.ui.notify(summary, "info");
        return;
      }

      if (!ctx.isIdle()) {
        ctx.ui.notify("Wait for the current response to finish before changing RACE mode.", "warning");
        return;
      }

      if (sub === "on") {
        if (!ensureRecallExposure(true, ctx)) {
          enabled = false;
          updateStatus(ctx);
          return;
        }
        enabled = true;
        committed = reconstructCommittedState(
          ctx.sessionManager.getBranch(),
          ctx.sessionManager.buildSessionProjection(),
        );
        pi.appendEntry(RACE_STATE_ENTRY_TYPE, { enabled: true, policy: config.policy } satisfies RaceStateEntryData);
        updateStatus(ctx);
        ctx.ui.notify(`RACE mode enabled (policy=${config.policy}).`, "info");
        return;
      }

      if (sub === "off") {
        const projection = ctx.sessionManager.buildSessionProjection();
        const rawTokens = projection.messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
        const contextWindow = ctx.model?.contextWindow ?? 0;
        const effectiveReserve = resolveEffectiveReserveTokens(pi, ctx.model as ModelLike | undefined);
        const willOverflow = contextWindow > 0 && rawTokens > Math.max(0, contextWindow - effectiveReserve);

        enabled = false;
        stagedCommit = undefined;
        ensureRecallExposure(false);
        pi.appendEntry(RACE_STATE_ENTRY_TYPE, { enabled: false, policy: config.policy } satisfies RaceStateEntryData);
        updateStatus(ctx);
        if (willOverflow) {
          ctx.ui.notify(
            `RACE mode disabled. Warning: raw unmasked history (~${rawTokens}t) exceeds this model's safe budget (${contextWindow - effectiveReserve}t); run /compact before your next message to avoid overflow.`,
            "warning",
          );
        } else {
          ctx.ui.notify("RACE mode disabled.", "info");
        }
        return;
      }

      if (sub === "policy") {
        const nextPolicy = parts[1]?.toLowerCase();
        if (nextPolicy !== "auto" && nextPolicy !== "mask") {
          ctx.ui.notify("Usage: /race policy <auto|mask>", "warning");
          return;
        }
        config = { ...config, policy: nextPolicy };
        pi.appendEntry(RACE_STATE_ENTRY_TYPE, { enabled, policy: nextPolicy } satisfies RaceStateEntryData);
        updateStatus(ctx);
        ctx.ui.notify(`RACE policy set to ${nextPolicy}.`, "info");
        return;
      }

      if (sub === "cut") {
        if (!enabled) {
          ctx.ui.notify("RACE mode is OFF. Run /race on first.", "warning");
          return;
        }
        const projection = ctx.sessionManager.buildSessionProjection();
        const activeModel = ctx.model as ModelLike | undefined;
        const effectiveReserve = resolveEffectiveReserveTokens(pi, activeModel);
        const planned = planRequest({
          messages: projection.messages,
          projection,
          branch: ctx.sessionManager.getBranch(),
          cwd: ctx.cwd,
          model: activeModel,
          catalogModel: lookupCatalogModel(ctx, activeModel),
          effectiveReserveTokens: effectiveReserve,
          nowMs: now(),
          config,
          committed,
          forceManualCut: true,
        });
        const newlyEntries = Object.entries(planned.staged.delta.added);
        if (newlyEntries.length === 0) {
          ctx.ui.notify("No eligible Tier 0-2 tool outputs to mask right now.", "info");
          return;
        }
        // Apply manual cut without mutating prevSentHashes/prevSentCount/requests/modelCalls,
        // so the next real LLM request accurately detects and records the prefix change.
        for (const [id, rec] of newlyEntries) {
          committed.masked.set(id, rec);
        }
        committed.lastLandedTokens = planned.staged.nextLastLandedTokens;
        committed.stats.epochs++;
        committed.stats.manualEpochs++;
        pi.appendEntry(RACE_EPOCH_ENTRY_TYPE, {
          added: planned.staged.delta.added,
          lastLandedTokens: committed.lastLandedTokens,
          modelCalls: committed.modelCalls,
          emaGrowthPerStep: Math.round(committed.emaGrowthPerStep),
          kind: "manual",
        });
        updateStatus(ctx);
        const saved = planned.staged.epochTelemetry?.tokensSaved ?? 0;
        ctx.ui.notify(`RACE cut masked ${newlyEntries.length} tool outputs (~${saved} est tokens saved).`, "info");
        return;
      }

      ctx.ui.notify("Usage: /race [on|off|status|policy <auto|mask>|cut]", "warning");
    },
  });
}

export default function raceExtension(pi: ExtensionAPI): void {
  registerRace(pi);
}
