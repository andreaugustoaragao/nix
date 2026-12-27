/**
 * Shared host publishing, live SSE HTML card server, Herdr Desktop sync,
 * and Tern `pi-outline-tsp` split management for both Pi and OMP outline extensions.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import {
	formatCost,
	formatDuration,
	formatTokens,
	summarizeSessionTiming,
	type ResolvedOutlineTurn,
	type UsageStatisticsLike,
} from "./model.ts";

export type OutlineHostKind = "herdr" | "tern" | "rex" | "tui";
export type OutlineHarnessSource = "pi" | "omp";

export interface HerdrOutlineTurn {
	i: number;
	id: string;
	topic: string;
	bullets: string[];
	err?: boolean;
	toolErrs?: number;
	tools?: number;
	files?: number;
	time?: string;
	durMs?: number;
	dur?: string;
	gap?: string;
	tok?: string;
	cache?: string;
	cost?: string;
	imgs?: string[];
}

export interface HerdrOutlinePayload {
	v: 1;
	count: number;
	toolErrorCount?: number;
	timing?: string;
	dataFile?: string;
	turns: HerdrOutlineTurn[];
	updatedAt: number;
}

export interface OpenCardResult {
	opened: boolean;
	method: string;
	error?: string;
	blockId?: string;
}

const MAX_HERDR_TURNS = 24;
const MAX_HERDR_JSON_BYTES = 8000;

export function readOutlineEnv(
	name: string,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	return env[`OMP_OUTLINE_${name}`] ?? env[`PI_OUTLINE_${name}`];
}

export function detectOutlineHost(env: Record<string, string | undefined> = process.env): OutlineHostKind {
	if (env.HC_TERMINAL_ID?.trim()) return "herdr";
	if (env.TERN_PANE?.trim() || env.TERN_WINDOW_KEY?.trim()) return "tern";
	if (env.REX_BLOCK?.trim()) return "rex";
	return "tui";
}

export function buildHerdrOutlinePayload(
	items: readonly ResolvedOutlineTurn[],
	updatedAt = Date.now(),
	allEntries?: readonly unknown[],
	dataFile?: string,
	mirroredImgs?: ReadonlyMap<string, string>,
	usageStats?: UsageStatisticsLike,
): HerdrOutlinePayload {
	const recent = items.slice(-MAX_HERDR_TURNS);
	const turns: HerdrOutlineTurn[] = recent.map(({ turn, summary }) => {
		const entry: HerdrOutlineTurn = {
			i: turn.index,
			id: turn.userEntryId,
			topic: summary.topic,
			bullets: summary.bullets.slice(0, 4),
		};
		if (turn.hasError) entry.err = true;
		if (turn.toolErrors.length > 0) entry.toolErrs = turn.toolErrors.length;
		if (turn.tools.length > 0) entry.tools = turn.tools.length;
		if (turn.touchedFiles.length > 0) entry.files = turn.touchedFiles.length;
		const time = formatTime(turn.timestamp);
		if (time) entry.time = time;
		if (turn.durationMs !== undefined && turn.durationMs >= 0) {
			entry.durMs = Math.round(turn.durationMs);
			entry.dur = formatDuration(turn.durationMs);
		}
		if (turn.gapMs !== undefined && turn.gapMs >= 120_000) {
			entry.gap = formatDuration(turn.gapMs);
		}
		const tok = formatTokens(turn.tokens);
		if (tok) entry.tok = tok;
		if (turn.cacheHitPct !== undefined) entry.cache = `${turn.cacheHitPct}%⚡`;
		const cost = formatCost(turn.costUsd);
		if (cost) entry.cost = cost;
		if (turn.images.length > 0) {
			entry.imgs = turn.images.slice(0, 4).map((p) => mirroredImgs?.get(p) ?? p);
		}
		return entry;
	});

	const timing = summarizeSessionTiming(items, allEntries, usageStats).label || undefined;
	let toolErrorCount = 0;
	for (const { turn } of items) toolErrorCount += turn.toolErrors?.length ?? 0;
	let payload: HerdrOutlinePayload = {
		v: 1,
		count: items.length,
		...(toolErrorCount > 0 ? { toolErrorCount } : {}),
		...(timing ? { timing } : {}),
		...(dataFile ? { dataFile } : {}),
		turns,
		updatedAt,
	};

	while (turns.length > 1 && Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_HERDR_JSON_BYTES) {
		turns.shift();
		payload = {
			v: 1,
			count: items.length,
			...(toolErrorCount > 0 ? { toolErrorCount } : {}),
			...(timing ? { timing } : {}),
			...(dataFile ? { dataFile } : {}),
			turns,
			updatedAt,
		};
	}

	return payload;
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function formatTime(ts: number | undefined): string {
	if (!ts) return "";
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return "";
	return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export interface OutlineCardMeta {
	sessionId: string;
	cwd: string;
	updatedAt: number;
	liveEventsUrl?: string;
	allEntries?: readonly unknown[];
	usageStats?: UsageStatisticsLike;
	source?: OutlineHarnessSource;
}

export interface CardToolError {
	id: string;
	tool: string;
	target?: string;
	args?: string;
	snippet: string;
	output: string;
}

interface OutlineCardPayload {
	updated: string;
	count: number;
	toolErrorCount: number;
	timing: string;
	maxDurMs: number;
	turns: Array<{
		i: number;
		id: string;
		topic: string;
		bullets: string[];
		prompt: string;
		response: string;
		files: string[];
		tools: number;
		err: boolean;
		toolErrors: CardToolError[];
		time: string;
		durMs: number;
		dur: string;
		gap: string;
		tok: string;
		cache: string;
		cost: string;
		imgs: string[];
	}>;
}

function toCardPayload(
	items: readonly ResolvedOutlineTurn[],
	updatedAt: number,
	allEntries?: readonly unknown[],
	usageStats?: UsageStatisticsLike,
): OutlineCardPayload {
	let maxDurMs = 1000;
	let toolErrorCount = 0;
	for (const { turn } of items) {
		if (turn.durationMs && turn.durationMs > maxDurMs) maxDurMs = turn.durationMs;
		toolErrorCount += turn.toolErrors?.length ?? 0;
	}
	const timing = summarizeSessionTiming(items, allEntries, usageStats).label;
	return {
		updated: formatTime(updatedAt),
		count: items.length,
		toolErrorCount,
		timing,
		maxDurMs,
		turns: items.map(({ turn, summary }) => ({
			i: turn.index,
			id: turn.userEntryId,
			topic: summary.topic,
			bullets: summary.bullets,
			prompt: turn.userPrompt,
			response: turn.assistantText,
			files: turn.touchedFiles,
			tools: turn.tools.length,
			err: turn.hasError,
			toolErrors: (turn.toolErrors ?? []).map((e) => ({
				id: e.toolCallId,
				tool: e.tool,
				target: e.target,
				args: e.argsText,
				snippet: e.snippet,
				output: e.output,
			})),
			time: formatTime(turn.timestamp),
			durMs: turn.durationMs ?? 0,
			dur: turn.durationMs !== undefined ? formatDuration(turn.durationMs) : "",
			gap: turn.gapMs !== undefined && turn.gapMs >= 120_000 ? formatDuration(turn.gapMs) : "",
			tok: formatTokens(turn.tokens),
			cache: turn.cacheHitPct !== undefined ? `${turn.cacheHitPct}%⚡` : "",
			cost: formatCost(turn.costUsd),
			imgs: turn.images.slice(0, 4),
		})),
	};
}

function escapeJsonForScript(data: unknown): string {
	return JSON.stringify(data).replace(/<\//g, "<\\/");
}

export function renderOutlineHtml(
	items: readonly ResolvedOutlineTurn[],
	meta: OutlineCardMeta,
): string {
	const titlePrefix = meta.source === "omp" ? "OMP" : "Pi";
	let maxDurMs = 1000;
	for (const { turn } of items) {
		if (turn.durationMs && turn.durationMs > maxDurMs) maxDurMs = turn.durationMs;
	}
	const cards = items
		.map(({ turn, summary }) => {
			const time = formatTime(turn.timestamp);
			const dur = turn.durationMs !== undefined ? formatDuration(turn.durationMs) : "";
			const gap = turn.gapMs !== undefined && turn.gapMs >= 120_000 ? formatDuration(turn.gapMs) : "";
			const tok = formatTokens(turn.tokens);
			const cache = turn.cacheHitPct !== undefined ? `${turn.cacheHitPct}%⚡` : "";
			const cost = formatCost(turn.costUsd);
			const pct =
				turn.durationMs && turn.durationMs > 0
					? Math.max(4, Math.min(100, Math.round((turn.durationMs / maxDurMs) * 100)))
					: 0;
			const bullets = summary.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("");
			const badges: string[] = [];
			if (turn.toolErrors && turn.toolErrors.length > 0) {
				badges.push(`<span class="badge err">✗${turn.toolErrors.length} err</span>`);
			} else if (turn.hasError) {
				badges.push(`<span class="badge err">error</span>`);
			}
			if (turn.tools.length > 0) {
				badges.push(`<span class="badge">${turn.tools.length} tool${turn.tools.length === 1 ? "" : "s"}</span>`);
			}
			if (turn.touchedFiles.length > 0) {
				badges.push(
					`<span class="badge">${turn.touchedFiles.length} file${turn.touchedFiles.length === 1 ? "" : "s"}</span>`,
				);
			}
			if (dur) badges.push(`<span class="badge dur">${escapeHtml(dur)}</span>`);
			if (tok) badges.push(`<span class="badge">${escapeHtml(tok)}</span>`);
			if (cache) badges.push(`<span class="badge">${escapeHtml(cache)}</span>`);
			if (cost) badges.push(`<span class="badge cost">${escapeHtml(cost)}</span>`);
			if (time) badges.push(`<span class="badge time">${escapeHtml(time)}</span>`);
			const searchText = escapeHtml(
				`${summary.topic} ${summary.bullets.join(" ")} ${turn.userPrompt} ${turn.assistantText}`.toLowerCase(),
			);
			const gapDivider = gap ? `<div class="gap-divider"><span>${escapeHtml(gap)} later</span></div>` : "";
			const durBar =
				pct > 0
					? `<div class="dur-track"><div class="dur-fill${turn.hasError ? " is-error" : ""}" style="width:${pct}%"></div></div>`
					: "";
			const imgsHtml =
				turn.images.length > 0
					? `<div class="imgs">${turn.images.map((p) => `<span class="img-chip">🖼 ${escapeHtml(p.split("/").pop() || p)}</span>`).join("")}</div>`
					: "";
			const toolErrorsHtml =
				turn.toolErrors && turn.toolErrors.length > 0
					? `<div class="section-label err-label">Tool Errors (${turn.toolErrors.length})</div>` +
						turn.toolErrors
							.map((e) => {
								const head = `${e.tool}${e.target ? ` · ${e.target}` : ""}`;
								return `<div class="tool-err"><div class="tool-err-head">✗ ${escapeHtml(head)}</div><pre class="err-pre">${escapeHtml(e.output || e.snippet)}</pre></div>`;
							})
							.join("")
					: "";
			const hasErr = turn.hasError || (turn.toolErrors && turn.toolErrors.length > 0);
			return `${gapDivider}
			<article class="card${hasErr ? " is-error" : ""}" data-id="${escapeHtml(turn.userEntryId)}" data-search="${searchText}" data-has-err="${hasErr ? "1" : "0"}">
				<div class="card-head">
					<span class="num">${turn.index}</span>
					<h2 class="topic">${escapeHtml(summary.topic)}</h2>
					<div class="badges">${badges.join("")}</div>
				</div>
				${durBar}
				${bullets ? `<ul class="bullets">${bullets}</ul>` : ""}
				${imgsHtml}
				<details class="detail">
					<summary>View prompt &amp; response</summary>
					<div class="section-label">Prompt</div>
					<pre>${escapeHtml(turn.userPrompt)}</pre>
					${toolErrorsHtml}
					${turn.assistantText ? `<div class="section-label">Response</div><pre>${escapeHtml(turn.assistantText)}</pre>` : ""}
					${turn.touchedFiles.length > 0 ? `<div class="section-label">Files</div><div class="files">${turn.touchedFiles.map((f) => `<code>${escapeHtml(f)}</code>`).join(" ")}</div>` : ""}
				</details>
			</article>`;
		})
		.join("\n");

	const updated = formatTime(meta.updatedAt);
	const timingLabel = summarizeSessionTiming(items, meta.allEntries, meta.usageStats).label;
	const initialPayload = escapeJsonForScript(
		toCardPayload(items, meta.updatedAt, meta.allEntries, meta.usageStats),
	);
	const liveUrlJson = escapeJsonForScript(meta.liveEventsUrl ?? "");
	const prefixJson = escapeJsonForScript(titlePrefix);
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${titlePrefix} Outline (${items.length} turns)</title>
<style>
  :root {
    --bg: #1d2021;
    --surface: #282828;
    --raised: #32302f;
    --border: #3c3836;
    --fg: #ebdbb2;
    --muted: #a89984;
    --dim: #7c6f64;
    --accent: #fabd2f;
    --err: #fb4934;
    --ok: #b8bb26;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    background: var(--bg);
    color: var(--fg);
    line-height: 1.45;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 10;
    background: rgba(29, 32, 33, 0.94);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .header-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .title { font-size: 14px; font-weight: 700; color: var(--accent); margin: 0; }
  .meta { font-size: 11px; color: var(--dim); display: flex; align-items: center; gap: 6px; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--dim); display: inline-block; }
  .dot.live { background: var(--ok); }
  .dot.err { background: var(--err); }
  .controls { display: flex; gap: 6px; }
  input[type="search"] {
    flex: 1;
    background: var(--surface);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 6px 10px;
    font-size: 12px;
    outline: none;
  }
  input[type="search"]:focus { border-color: var(--accent); }
  button {
    background: var(--raised);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 5px 10px;
    font-size: 11px;
    cursor: pointer;
  }
  button:hover { border-color: var(--accent); color: var(--accent); }
  main { padding: 12px 14px 28px; display: flex; flex-direction: column; gap: 10px; }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
  }
  .card.is-error { border-color: rgba(251, 73, 52, 0.5); }
  .card-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
  .num {
    font-size: 11px;
    font-weight: 700;
    color: var(--bg);
    background: var(--accent);
    border-radius: 4px;
    padding: 1px 6px;
    flex-shrink: 0;
  }
  .topic { font-size: 13px; font-weight: 600; margin: 0; flex: 1; min-width: 140px; }
  .badges { display: flex; gap: 4px; flex-wrap: wrap; }
  .badge {
    font-size: 10px;
    color: var(--muted);
    background: var(--raised);
    border-radius: 4px;
    padding: 1px 5px;
  }
  .badge.err { color: var(--err); }
  .badge.dur { color: var(--accent); }
  .badge.cost { color: var(--ok); }
  .badge.time { color: var(--dim); }
  .dur-track { height: 3px; background: var(--bg); border-radius: 2px; margin-top: 6px; overflow: hidden; }
  .dur-fill { height: 100%; background: var(--accent); border-radius: 2px; }
  .dur-fill.is-error { background: var(--err); }
  .gap-divider {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 10px;
    color: var(--dim);
    margin: 2px 4px;
  }
  .gap-divider::before, .gap-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .bullets { margin: 8px 0 0; padding-left: 18px; color: var(--muted); font-size: 12px; }
  .bullets li { margin: 2px 0; }
  .detail { margin-top: 8px; border-top: 1px solid var(--border); padding-top: 6px; }
  .detail summary { font-size: 11px; color: var(--dim); cursor: pointer; }
  .detail summary:hover { color: var(--accent); }
  .section-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--accent); margin: 8px 0 3px; }
  .section-label.err-label { color: var(--err); }
  .tool-err { margin-top: 4px; }
  .tool-err-head { font-size: 11px; color: var(--err); font-weight: 600; margin-bottom: 2px; }
  pre.err-pre { border-color: var(--err); color: var(--err); }
  button.is-active { border-color: var(--err); color: var(--err); }
  pre {
    margin: 0;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px;
    font-size: 11px;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--fg);
  }
  .files code {
    display: inline-block;
    font-size: 11px;
    background: var(--raised);
    padding: 1px 5px;
    border-radius: 4px;
    margin: 2px 2px 0 0;
  }
  .imgs { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
  .img-chip { font-size: 10px; color: var(--fg); background: var(--raised); border: 1px solid var(--border); border-radius: 4px; padding: 2px 6px; }
  .hidden { display: none; }
  .empty { text-align: center; color: var(--dim); font-size: 12px; padding: 24px 0; }
</style>
</head>
<body>
  <header>
    <div class="header-row">
      <h1 class="title" id="title">Outline (${items.length} turn${items.length === 1 ? "" : "s"}${timingLabel ? ` · ${escapeHtml(timingLabel)}` : ""})</h1>
      <span class="meta">
        ${meta.liveEventsUrl ? '<span class="dot" id="live-dot"></span><span id="live-label">connecting</span>' : ""}
        <span id="updated">${updated ? `updated ${escapeHtml(updated)}` : ""}</span>
      </span>
    </div>
    <div class="controls">
      <input id="filter" type="search" placeholder="Filter turns, bullets, tools…" />
      <button id="errors-btn">Errors (${items.reduce((s, r) => s + (r.turn.toolErrors?.length ?? 0), 0)})</button>
      <button id="toggle">Compact</button>
      <button id="reload">Reload</button>
    </div>
  </header>
  <main id="list">
    ${cards || '<div class="empty">No turns yet.</div>'}
  </main>
<script>
  const filter = document.getElementById("filter");
  const errorsBtn = document.getElementById("errors-btn");
  const toggle = document.getElementById("toggle");
  const reload = document.getElementById("reload");
  const list = document.getElementById("list");
  const titleEl = document.getElementById("title");
  const updatedEl = document.getElementById("updated");
  const liveDot = document.getElementById("live-dot");
  const liveLabel = document.getElementById("live-label");
  const liveUrl = ${liveUrlJson};
  const titlePrefix = ${prefixJson};
  let compact = false;
  let errorsOnly = false;
  let current = ${initialPayload};

  function esc(s) {
    return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;");
  }

  function applyFilter() {
    const q = filter.value.trim().toLowerCase();
    for (const card of list.querySelectorAll(".card")) {
      const matchText = !q || card.dataset.search.includes(q);
      const matchErr = !errorsOnly || card.dataset.hasErr === "1";
      card.classList.toggle("hidden", !(matchText && matchErr));
    }
    if (errorsBtn) errorsBtn.classList.toggle("is-active", errorsOnly);
  }
  if (errorsBtn) {
    errorsBtn.addEventListener("click", () => {
      errorsOnly = !errorsOnly;
      applyFilter();
    });
  }

  function applyCompact() {
    toggle.textContent = compact ? "Expand" : "Compact";
    for (const ul of list.querySelectorAll(".bullets")) {
      ul.classList.toggle("hidden", compact);
    }
  }

  function renderPayload(payload) {
    const nearBottom = (window.innerHeight + window.scrollY) >= (document.documentElement.scrollHeight - 80);
    const prevCount = current.count;
    current = payload;
    const openIds = new Set(
      [...list.querySelectorAll(".card")]
        .filter((c) => c.querySelector("details")?.open)
        .map((c) => c.dataset.id)
    );
    titleEl.textContent = "Outline (" + payload.count + " turn" + (payload.count === 1 ? "" : "s") + (payload.timing ? " · " + payload.timing : "") + ")";
    document.title = titlePrefix + " " + titleEl.textContent;
    updatedEl.textContent = payload.updated ? "updated " + payload.updated : "";
    if (errorsBtn) errorsBtn.textContent = "Errors (" + (payload.toolErrorCount || 0) + ")";
    if (!payload.turns.length) {
      list.innerHTML = '<div class="empty">No turns yet.</div>';
      return;
    }
    const maxDur = Math.max(1000, payload.maxDurMs || 1000);
    list.innerHTML = payload.turns.map((t) => {
      const badges = [];
      const toolErrs = Array.isArray(t.toolErrors) ? t.toolErrors : [];
      if (toolErrs.length > 0) badges.push('<span class="badge err">✗' + toolErrs.length + ' err</span>');
      else if (t.err) badges.push('<span class="badge err">error</span>');
      if (t.tools > 0) badges.push('<span class="badge">' + t.tools + ' tool' + (t.tools === 1 ? '' : 's') + '</span>');
      if (Array.isArray(t.files) && t.files.length > 0) badges.push('<span class="badge">' + t.files.length + ' file' + (t.files.length === 1 ? '' : 's') + '</span>');
      if (t.dur) badges.push('<span class="badge dur">' + esc(t.dur) + '</span>');
      if (t.tok) badges.push('<span class="badge">' + esc(t.tok) + '</span>');
      if (t.cache) badges.push('<span class="badge">' + esc(t.cache) + '</span>');
      if (t.cost) badges.push('<span class="badge cost">' + esc(t.cost) + '</span>');
      if (t.time) badges.push('<span class="badge time">' + esc(t.time) + '</span>');
      const pct = t.durMs > 0 ? Math.max(4, Math.min(100, Math.round((t.durMs / maxDur) * 100))) : 0;
      const gapDiv = t.gap ? '<div class="gap-divider"><span>' + esc(t.gap) + ' later</span></div>' : '';
      const durBar = pct > 0 ? '<div class="dur-track"><div class="dur-fill' + (t.err ? ' is-error' : '') + '" style="width:' + pct + '%"></div></div>' : '';
      const bullets = t.bullets.length ? '<ul class="bullets">' + t.bullets.map((b) => '<li>' + esc(b) + '</li>').join('') + '</ul>' : '';
      const imgsHtml = (t.imgs && t.imgs.length) ? '<div class="imgs">' + t.imgs.map((p) => '<span class="img-chip">🖼 ' + esc(p.split('/').pop() || p) + '</span>').join('') + '</div>' : '';
      const hasErr = Boolean(t.err) || toolErrs.length > 0;
      const toolErrorsHtml = toolErrs.length
        ? '<div class="section-label err-label">Tool Errors (' + toolErrs.length + ')</div>' +
          toolErrs.map((e) => '<div class="tool-err"><div class="tool-err-head">✗ ' + esc(e.tool + (e.target ? ' · ' + e.target : '')) + '</div><pre class="err-pre">' + esc(e.output || e.snippet) + '</pre></div>').join('')
        : '';
      const search = esc((t.topic + ' ' + t.bullets.join(' ') + ' ' + t.prompt + ' ' + t.response + ' ' + toolErrs.map((e) => e.tool + ' ' + (e.target || '') + ' ' + e.snippet).join(' ')).toLowerCase());
      const openAttr = openIds.has(t.id) ? ' open' : '';
      return gapDiv + '<article class="card' + (hasErr ? ' is-error' : '') + '" data-id="' + esc(t.id) + '" data-search="' + search + '" data-has-err="' + (hasErr ? '1' : '0') + '">' +
        '<div class="card-head"><span class="num">' + t.i + '</span><h2 class="topic">' + esc(t.topic) + '</h2><div class="badges">' + badges.join('') + '</div></div>' +
        durBar +
        bullets +
        imgsHtml +
        '<details class="detail"' + openAttr + '><summary>View prompt &amp; response</summary>' +
        '<div class="section-label">Prompt</div><pre>' + esc(t.prompt) + '</pre>' +
        toolErrorsHtml +
        (t.response ? '<div class="section-label">Response</div><pre>' + esc(t.response) + '</pre>' : '') +
        (t.files.length ? '<div class="section-label">Files</div><div class="files">' + t.files.map((f) => '<code>' + esc(f) + '</code>').join(' ') + '</div>' : '') +
        '</details></article>';
    }).join('');
    applyCompact();
    applyFilter();
    if (nearBottom && !filter.value.trim() && payload.count >= prevCount) {
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
    }
  }
  window.scrollTo({ top: document.documentElement.scrollHeight });

  filter.addEventListener("input", applyFilter);
  toggle.addEventListener("click", () => { compact = !compact; applyCompact(); });
  reload.addEventListener("click", () => location.reload());

  if (liveUrl && typeof EventSource !== "undefined") {
    const es = new EventSource(liveUrl);
    es.onopen = () => {
      if (liveDot) liveDot.className = "dot live";
      if (liveLabel) liveLabel.textContent = "live";
    };
    es.onerror = () => {
      if (liveDot) liveDot.className = "dot err";
      if (liveLabel) liveLabel.textContent = "reconnecting";
    };
    es.addEventListener("update", (ev) => {
      try { renderPayload(JSON.parse(ev.data)); } catch {}
    });
  }
</script>
</body>
</html>
`;
}

export class OutlineLiveServer {
	private server: Server | undefined;
	private clients = new Set<ServerResponse>();
	private url = "";
	private latestItems: readonly ResolvedOutlineTurn[] = [];
	private latestMeta: OutlineCardMeta = { sessionId: "session", cwd: "", updatedAt: Date.now() };

	getUrl(): string {
		return this.url;
	}

	isRunning(): boolean {
		return Boolean(this.server && this.url);
	}

	async start(
		items: readonly ResolvedOutlineTurn[],
		meta: Omit<OutlineCardMeta, "liveEventsUrl">,
	): Promise<string> {
		this.latestItems = items;
		this.latestMeta = { ...meta, liveEventsUrl: "/events" };
		if (this.server && this.url) return this.url;

		const server = createServer((req, res) => {
			if (req.url === "/events") {
				res.writeHead(200, {
					"Content-Type": "text/event-stream",
					"Cache-Control": "no-cache",
					Connection: "keep-alive",
				});
				res.write(
					`event: update\ndata: ${JSON.stringify(
						toCardPayload(
							this.latestItems,
							this.latestMeta.updatedAt,
							this.latestMeta.allEntries,
							this.latestMeta.usageStats,
						),
					)}\n\n`,
				);
				this.clients.add(res);
				req.on("close", () => {
					this.clients.delete(res);
				});
				return;
			}
			const html = renderOutlineHtml(this.latestItems, this.latestMeta);
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Cache-Control": "no-store",
			});
			res.end(html);
		});

		const { promise: listenReady, resolve: resolveListen, reject: rejectListen } = Promise.withResolvers<void>();
		server.once("error", rejectListen);
		server.listen(0, "127.0.0.1", () => resolveListen());
		await listenReady;
		server.unref();
		const addr = server.address();
		if (!addr || typeof addr === "string") {
			server.close();
			throw new Error("Failed to bind OutlineLiveServer");
		}
		this.server = server;
		this.url = `http://127.0.0.1:${addr.port}/`;
		return this.url;
	}

	push(items: readonly ResolvedOutlineTurn[], meta: Omit<OutlineCardMeta, "liveEventsUrl">): void {
		this.latestItems = items;
		this.latestMeta = { ...meta, liveEventsUrl: "/events" };
		if (this.clients.size === 0) return;
		const frame = `event: update\ndata: ${JSON.stringify(
			toCardPayload(items, meta.updatedAt, meta.allEntries, meta.usageStats),
		)}\n\n`;
		for (const client of this.clients) {
			try {
				client.write(frame);
			} catch {
				this.clients.delete(client);
			}
		}
	}

	close(): void {
		for (const client of this.clients) {
			try {
				client.end();
			} catch {
				// Ignore close errors.
			}
		}
		this.clients.clear();
		if (this.server) {
			try {
				this.server.close();
			} catch {
				// Ignore close errors.
			}
			this.server = undefined;
		}
		this.url = "";
	}
}

export function getOutlineHtmlPath(
	sessionId: string,
	env: Record<string, string | undefined> = process.env,
): string {
	const safeId = sessionId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "session";
	const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(stateHome, "pi-outline", `${safeId}.html`);
}

export function writeOutlineHtml(
	sessionId: string,
	html: string,
	env: Record<string, string | undefined> = process.env,
): string {
	const filePath = getOutlineHtmlPath(sessionId, env);
	const dir = join(filePath, "..");
	mkdirSync(dir, { recursive: true });
	writeFileSync(filePath, html, "utf8");
	return filePath;
}

export function getHerdrOutlineDataDir(env: Record<string, string | undefined> = process.env): string {
	const configHome = env.XDG_CONFIG_HOME || join(homedir(), ".config");
	return join(configHome, "herdr-app", "data", "personal-outline");
}

function mirrorImageForHerdr(
	absPath: string,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	try {
		if (!existsSync(absPath)) return undefined;
		const st = statSync(absPath);
		if (!st.isFile() || st.size > 10 * 1024 * 1024) return undefined;
		const ext = extname(absPath).toLowerCase() || ".png";
		const hash = createHash("sha1")
			.update(`${absPath}:${st.mtimeMs}:${st.size}`)
			.digest("hex")
			.slice(0, 16);
		const fileName = `img-${hash}${ext}`;
		const dir = getHerdrOutlineDataDir(env);
		mkdirSync(dir, { recursive: true });
		const dest = join(dir, fileName);
		if (!existsSync(dest)) copyFileSync(absPath, dest);
		return `data/personal-outline/${fileName}`;
	} catch {
		return undefined;
	}
}

export function writeHerdrOutlineData(
	sessionId: string,
	items: readonly ResolvedOutlineTurn[],
	updatedAt: number,
	allEntries?: readonly unknown[],
	usageStats?: UsageStatisticsLike,
	env: Record<string, string | undefined> = process.env,
	source: OutlineHarnessSource = "pi",
): { dataFile: string; mirroredImgs: Map<string, string> } {
	const safeId = sessionId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "session";
	const dir = getHerdrOutlineDataDir(env);
	mkdirSync(dir, { recursive: true });
	const mirroredImgs = new Map<string, string>();
	for (const { turn } of items) {
		for (const imgPath of turn.images) {
			if (!mirroredImgs.has(imgPath)) {
				const rel = mirrorImageForHerdr(imgPath, env);
				if (rel) mirroredImgs.set(imgPath, rel);
			}
		}
	}
	const payload = toCardPayload(items, updatedAt, allEntries, usageStats);
	const enrichedTurns = payload.turns.map((t) => ({
		...t,
		imgs: t.imgs.map((p) => mirroredImgs.get(p) ?? p),
	}));
	const fileName = `${safeId}.json`;
	writeFileSync(
		join(dir, fileName),
		JSON.stringify({ v: 1, source, sessionId, updatedAt, ...payload, turns: enrichedTurns }),
		"utf8",
	);
	return { dataFile: `data/personal-outline/${fileName}`, mirroredImgs };
}

export interface TernOutlineSnapshot extends OutlineCardPayload {
	v: 1;
	source: OutlineHarnessSource;
	pid?: number;
	pane: string;
	sessionId: string;
	cwd: string;
	updatedAt: number;
}

export function getTernOutlineDataDir(env: Record<string, string | undefined> = process.env): string {
	const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(stateHome, "pi-outline", "panes");
}

export function getTernOutlinePanePath(
	paneId: string,
	env: Record<string, string | undefined> = process.env,
): string {
	const safePaneId = paneId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "pane";
	return join(getTernOutlineDataDir(env), `${safePaneId}.json`);
}

export function writeTernOutlineData(
	paneId: string,
	sessionId: string,
	cwd: string,
	items: readonly ResolvedOutlineTurn[],
	updatedAt: number,
	allEntries?: readonly unknown[],
	env: Record<string, string | undefined> = process.env,
	usageStats?: UsageStatisticsLike,
	source: OutlineHarnessSource = "pi",
	pid: number = process.pid,
): string {
	const filePath = getTernOutlinePanePath(paneId, env);
	const dir = getTernOutlineDataDir(env);
	mkdirSync(dir, { recursive: true });
	const snapshot: TernOutlineSnapshot = {
		v: 1,
		source,
		pid,
		pane: paneId,
		sessionId,
		cwd,
		updatedAt,
		...toCardPayload(items, updatedAt, allEntries, usageStats),
	};
	const tmpPath = `${filePath}.tmp-${pid}`;
	writeFileSync(tmpPath, JSON.stringify(snapshot), "utf8");
	renameSync(tmpPath, filePath);
	return filePath;
}

export function removeTernOutlineData(
	paneId: string,
	env: Record<string, string | undefined> = process.env,
): void {
	const filePath = getTernOutlinePanePath(paneId, env);
	try {
		unlinkSync(filePath);
	} catch {
		// Ignore missing or already-removed snapshot files.
	}
}

export function removeTernOutlineDataIfOwned(
	paneId: string,
	pid: number = process.pid,
	env: Record<string, string | undefined> = process.env,
): boolean {
	const filePath = getTernOutlinePanePath(paneId, env);
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as { pid?: unknown };
		if (typeof parsed.pid === "number" && parsed.pid !== pid) {
			return false;
		}
		unlinkSync(filePath);
		return true;
	} catch {
		return false;
	}
}

function runExec(cmd: string, args: string[], timeout = 5000): Promise<OpenCardResult & { stdout?: string }> {
	const { promise, resolve } = Promise.withResolvers<OpenCardResult & { stdout?: string }>();
	execFile(cmd, args, { timeout }, (err, stdout) => {
		if (err) {
			resolve({ opened: false, method: cmd, error: err.message });
		} else {
			resolve({ opened: true, method: cmd, stdout: typeof stdout === "string" ? stdout : "" });
		}
	});
	return promise;
}

export function resolveTernTspBin(env: Record<string, string | undefined> = process.env): string | undefined {
	if (env.TERN_TSP === "0" || readOutlineEnv("TERN_TSP", env) === "0") return undefined;
	const pathDirs = (env.PATH ?? "")
		.split(":")
		.map((d) => d.trim())
		.filter(Boolean)
		.map((d) => join(d, "pi-outline-tsp"));
	const candidates = [
		readOutlineEnv("TSP_BIN", env)?.trim(),
		...pathDirs,
		join(homedir(), ".local", "bin", "pi-outline-tsp"),
		join(homedir(), "projects", "personal", "pi-outline-tsp", "target", "release", "pi-outline-tsp"),
	].filter((p): p is string => Boolean(p));
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

export function findExistingTernTspBlock(rawJson: string, paneId: string): string | undefined {
	try {
		const data = JSON.parse(rawJson) as unknown;
		const needle = `--pane ${paneId}`;
		const visit = (node: unknown): string | undefined => {
			if (!node || typeof node !== "object") return undefined;
			if (Array.isArray(node)) {
				for (const item of node) {
					const found = visit(item);
					if (found) return found;
				}
				return undefined;
			}
			const obj = node as Record<string, unknown>;
			const live = obj.live !== false && !obj.exited;
			const cmd = typeof obj.command === "string" ? obj.command : "";
			if (live && cmd.includes("pi-outline-tsp") && cmd.includes(needle) && obj.id !== undefined) {
				return String(obj.id);
			}
			for (const value of Object.values(obj)) {
				const found = visit(value);
				if (found) return found;
			}
			return undefined;
		};
		return visit(data);
	} catch {
		return undefined;
	}
}

export async function openTernTspSplit(
	paneId: string,
	env: Record<string, string | undefined> = process.env,
): Promise<OpenCardResult> {
	const bin = resolveTernTspBin(env);
	if (!bin) {
		return { opened: false, method: "tern-tsp", error: "pi-outline-tsp binary not found" };
	}
	const inspectRes = await runExec("tern", ["inspect", "--json"], 4000);
	if (inspectRes.opened && inspectRes.stdout) {
		const existingId = findExistingTernTspBlock(inspectRes.stdout, paneId);
		if (existingId) {
			return { opened: true, method: "tern-tsp", blockId: existingId };
		}
	}
	const res = await runExec("tern", ["split", paneId, "right", "--", bin, "--pane", paneId], 6000);
	if (!res.opened) {
		return { opened: false, method: "tern-tsp", error: res.error };
	}
	const blockId = res.stdout?.trim() || undefined;
	return { opened: true, method: "tern-tsp", ...(blockId ? { blockId } : {}) };
}

export async function closeTernTspSplit(blockId: string): Promise<void> {
	if (!blockId.trim()) return;
	await runExec("tern", ["close", blockId.trim()], 4000);
}

export async function openHostCard(
	host: OutlineHostKind,
	targetUrlOrPath: string,
	env: Record<string, string | undefined> = process.env,
	fallbackFilePath?: string,
): Promise<OpenCardResult> {
	const isHttp = /^https?:\/\//i.test(targetUrlOrPath);
	const browserUrl = isHttp ? targetUrlOrPath : `file://${targetUrlOrPath}`;
	if (host === "tern") {
		const pane = env.TERN_PANE?.trim();
		if (pane) {
			const tspRes = await openTernTspSplit(pane, env);
			if (tspRes.opened) return tspRes;
			const op = JSON.stringify({
				op: "open",
				owner: pane,
				url: browserUrl,
				how: "beside",
			});
			const res = await runExec("tern", ["browser", op], 6000);
			if (res.opened) return { opened: true, method: "tern-browser" };
		}
		return runExec("tern", ["open", "--preview", fallbackFilePath ?? targetUrlOrPath], 6000);
	}
	if (host === "rex") {
		return runExec(
			"terminal-browser",
			["open", targetUrlOrPath, "--split", "right", "--size", "0.35"],
			8000,
		);
	}
	return { opened: false, method: host, error: "no external card surface" };
}
