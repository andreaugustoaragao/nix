import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ResolvedOutlineTurn } from "./model.ts";

export type OutlineHostKind = "herdr" | "tern" | "rex" | "tui";

export interface HerdrOutlineTurn {
	i: number;
	id: string;
	topic: string;
	bullets: string[];
	err?: boolean;
	tools?: number;
	files?: number;
}

export interface HerdrOutlinePayload {
	v: 1;
	count: number;
	turns: HerdrOutlineTurn[];
	updatedAt: number;
}

export interface OpenCardResult {
	opened: boolean;
	method: string;
	error?: string;
}

const MAX_HERDR_TURNS = 24;
const MAX_HERDR_JSON_BYTES = 8000;

export function detectOutlineHost(env: Record<string, string | undefined> = process.env): OutlineHostKind {
	if (env.HC_TERMINAL_ID?.trim()) return "herdr";
	if (env.TERN_PANE?.trim() || env.TERN_WINDOW_KEY?.trim()) return "tern";
	if (env.REX_BLOCK?.trim()) return "rex";
	return "tui";
}

export function buildHerdrOutlinePayload(
	items: readonly ResolvedOutlineTurn[],
	updatedAt = Date.now(),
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
		if (turn.tools.length > 0) entry.tools = turn.tools.length;
		if (turn.touchedFiles.length > 0) entry.files = turn.touchedFiles.length;
		return entry;
	});

	let payload: HerdrOutlinePayload = {
		v: 1,
		count: items.length,
		turns,
		updatedAt,
	};

	while (
		turns.length > 1 &&
		Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_HERDR_JSON_BYTES
	) {
		turns.shift();
		payload = { v: 1, count: items.length, turns, updatedAt };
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

export function renderOutlineHtml(
	items: readonly ResolvedOutlineTurn[],
	meta: { sessionId: string; cwd: string; updatedAt: number },
): string {
	const cards = items
		.map(({ turn, summary }) => {
			const time = formatTime(turn.timestamp);
			const bullets = summary.bullets
				.map((b) => `<li>${escapeHtml(b)}</li>`)
				.join("");
			const badges: string[] = [];
			if (turn.hasError) badges.push(`<span class="badge err">error</span>`);
			if (turn.tools.length > 0) {
				badges.push(`<span class="badge">${turn.tools.length} tool${turn.tools.length === 1 ? "" : "s"}</span>`);
			}
			if (turn.touchedFiles.length > 0) {
				badges.push(`<span class="badge">${turn.touchedFiles.length} file${turn.touchedFiles.length === 1 ? "" : "s"}</span>`);
			}
			if (time) badges.push(`<span class="badge time">${escapeHtml(time)}</span>`);
			const searchText = escapeHtml(
				`${summary.topic} ${summary.bullets.join(" ")} ${turn.userPrompt} ${turn.assistantText}`.toLowerCase(),
			);
			return `
			<article class="card${turn.hasError ? " is-error" : ""}" data-search="${searchText}">
				<div class="card-head">
					<span class="num">${turn.index}</span>
					<h2 class="topic">${escapeHtml(summary.topic)}</h2>
					<div class="badges">${badges.join("")}</div>
				</div>
				${bullets ? `<ul class="bullets">${bullets}</ul>` : ""}
				<details class="detail">
					<summary>View prompt &amp; response</summary>
					<div class="section-label">Prompt</div>
					<pre>${escapeHtml(turn.userPrompt)}</pre>
					${turn.assistantText ? `<div class="section-label">Response</div><pre>${escapeHtml(turn.assistantText)}</pre>` : ""}
					${turn.touchedFiles.length > 0 ? `<div class="section-label">Files</div><div class="files">${turn.touchedFiles.map((f) => `<code>${escapeHtml(f)}</code>`).join(" ")}</div>` : ""}
				</details>
			</article>`;
		})
		.join("\n");

	const updated = formatTime(meta.updatedAt);
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Pi Outline (${items.length} turns)</title>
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
  .meta { font-size: 11px; color: var(--dim); }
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
  .badge.time { color: var(--dim); }
  .bullets { margin: 8px 0 0; padding-left: 18px; color: var(--muted); font-size: 12px; }
  .bullets li { margin: 2px 0; }
  .detail { margin-top: 8px; border-top: 1px solid var(--border); padding-top: 6px; }
  .detail summary { font-size: 11px; color: var(--dim); cursor: pointer; }
  .detail summary:hover { color: var(--accent); }
  .section-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--accent); margin: 8px 0 3px; }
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
  .hidden { display: none; }
  .empty { text-align: center; color: var(--dim); font-size: 12px; padding: 24px 0; }
</style>
</head>
<body>
  <header>
    <div class="header-row">
      <h1 class="title">Outline (${items.length} turn${items.length === 1 ? "" : "s"})</h1>
      <span class="meta">${updated ? `updated ${escapeHtml(updated)}` : ""}</span>
    </div>
    <div class="controls">
      <input id="filter" type="search" placeholder="Filter turns, bullets, tools…" />
      <button id="toggle">Compact</button>
      <button id="reload">Reload</button>
    </div>
  </header>
  <main id="list">
    ${cards || '<div class="empty">No turns yet.</div>'}
  </main>
<script>
  const filter = document.getElementById("filter");
  const toggle = document.getElementById("toggle");
  const reload = document.getElementById("reload");
  const cards = [...document.querySelectorAll(".card")];
  let compact = false;
  filter.addEventListener("input", () => {
    const q = filter.value.trim().toLowerCase();
    for (const card of cards) {
      card.classList.toggle("hidden", Boolean(q) && !card.dataset.search.includes(q));
    }
  });
  toggle.addEventListener("click", () => {
    compact = !compact;
    toggle.textContent = compact ? "Expand" : "Compact";
    for (const ul of document.querySelectorAll(".bullets")) {
      ul.classList.toggle("hidden", compact);
    }
  });
  reload.addEventListener("click", () => location.reload());
</script>
</body>
</html>
`;
}

export function getOutlineHtmlPath(sessionId: string): string {
	const safeId = sessionId.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "session";
	const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
	return join(stateHome, "pi-outline", `${safeId}.html`);
}

export function writeOutlineHtml(sessionId: string, html: string): string {
	const filePath = getOutlineHtmlPath(sessionId);
	const dir = join(filePath, "..");
	mkdirSync(dir, { recursive: true });
	writeFileSync(filePath, html, "utf8");
	return filePath;
}

function runExec(cmd: string, args: string[], timeout = 5000): Promise<OpenCardResult> {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout }, (err) => {
			if (err) {
				resolve({ opened: false, method: cmd, error: err.message });
			} else {
				resolve({ opened: true, method: cmd });
			}
		});
	});
}

export async function openHostCard(
	host: OutlineHostKind,
	filePath: string,
	env: Record<string, string | undefined> = process.env,
): Promise<OpenCardResult> {
	if (host === "tern") {
		const pane = env.TERN_PANE?.trim();
		if (pane) {
			const op = JSON.stringify({
				op: "open",
				owner: pane,
				url: `file://${filePath}`,
				how: "beside",
			});
			const res = await runExec("tern", ["browser", op], 6000);
			if (res.opened) return { opened: true, method: "tern-browser" };
		}
		return runExec("tern", ["open", "--preview", filePath], 6000);
	}
	if (host === "rex") {
		return runExec("terminal-browser", ["open", filePath, "--split", "right", "--size", "0.35"], 8000);
	}
	return { opened: false, method: host, error: "no external card surface" };
}
