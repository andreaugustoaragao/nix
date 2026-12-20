const GENERIC_TITLES = new Set([
  "terminal",
  "shell",
  "fish",
  "zsh",
  "bash",
  "sh",
  "nu",
  "nushell",
  "codex",
  "pi",
  "pi-task",
  "π",
  "omp",
  "oh-my-pi",
  "cursor",
  "cursor-agent",
  "grok",
  "gemini",
  "qwen",
]);

const LEADING_DECORATION_RE =
  /^[\s\u2800-\u28FF\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}●○◉·•▸▹►▻◆◇▪▫★☆✦✧⚡✓✔✕✖⚠⏳⌛🔄>!]+(?:\s+|$)/u;

export function cleanTitle(raw) {
  if (!raw) return "";
  let s = String(raw).trim();
  for (;;) {
    const next = s
      .replace(/^\s*π(?:\s*[:·•>!|-]+(?:\s+|$)|\s+)/u, "")
      .replace(LEADING_DECORATION_RE, "")
      .replace(/^TAB\s*:\s*/i, "")
      .trim();
    if (next === s) break;
    s = next;
  }
  return s.replace(/\s+/g, " ").trim();
}

export function isGenericTitle(rawTitle, program) {
  const raw = String(rawTitle ?? "").trim();
  const strippedLeading = raw.replace(/^[^\p{L}\p{N}~/]+/u, "");
  if (!strippedLeading) return true;
  if (/^[~/]|^[A-Za-z]:\\/.test(strippedLeading)) return true;
  if (/^[^\s@]+@[^\s@]+/.test(strippedLeading)) return true;

  const cleaned = cleanTitle(raw);
  if (!cleaned) return true;
  const lower = cleaned.toLowerCase();
  if (GENERIC_TITLES.has(lower)) return true;
  if (program?.name && lower === program.name.toLowerCase()) return true;
  if (program?.key && lower === program.key.toLowerCase()) return true;
  return false;
}

export const MAX_TAB_NAME_LEN = 20;

export function truncateLabel(text, max = 32) {
  const s = String(text ?? "").trim();
  if (s.length <= max) return s;
  return s.slice(0, Math.max(1, max - 1)).trimEnd() + "…";
}

export function formatTabSlug(text, max = MAX_TAB_NAME_LEN) {
  const raw = String(text ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!raw || raw.length <= max) return raw;
  const cut = raw.slice(0, max);
  if (raw[max] === "-") return cut.replace(/-+$/, "");
  const lastDash = cut.lastIndexOf("-");
  if (lastDash >= Math.floor(max * 0.5)) {
    return cut.slice(0, lastDash).replace(/-+$/, "");
  }
  return cut.replace(/-+$/, "");
}

export function withConflictSuffix(base, index, max = MAX_TAB_NAME_LEN) {
  const slug = formatTabSlug(base, max);
  if (!slug || index <= 1) return slug;
  const suffix = `-${index}`;
  const headMax = Math.max(1, max - suffix.length);
  const head = formatTabSlug(slug, headMax) || slug.slice(0, headMax).replace(/-+$/, "");
  return `${head}${suffix}`;
}

export function shortBranch(branch) {
  const b = String(branch ?? "").trim();
  if (!b || b === "main" || b === "master" || b === "(detached)" || b === "HEAD") return "";
  return b;
}

export function relativeSubdir(cwd, root) {
  if (!cwd || !root) return "";
  const cleanCwd = cwd.replace(/\/+$/, "");
  const cleanRoot = root.replace(/\/+$/, "");
  if (!cleanCwd || !cleanRoot || cleanCwd === cleanRoot) return "";
  if (!cleanCwd.startsWith(cleanRoot + "/")) return "";
  const rel = cleanCwd.slice(cleanRoot.length + 1);
  const parts = rel.split("/").filter(Boolean);
  if (!parts.length) return "";
  return parts.length <= 2 ? parts.join("/") : parts.slice(-2).join("/");
}

export const LEAD_TAB_NAME = "lead";

export function isLeadTabName(name) {
  return /^(?:lead|chief[- ]of[- ]staff)$/i.test(String(name ?? "").trim());
}

export function isAgentTerm(term, pane) {
  if (!term) return false;
  if (pane?.program?.agent || term.program?.agent || term.app || term.report?.app || term.template) {
    return true;
  }
  const cmd = Array.isArray(term.argv) ? term.argv.join(" ") : "";
  return /\b(herdr-cursor|cursor-agent|codex|omp|pi(?:-task)?|gemini|grok)\b/i.test(cmd);
}

export function selectLeadTab({ tabs, spacePanes, liveTerms, termByAddr, paneByTerm, panesByTab, autoTabs }) {
  if (!tabs?.length) return { leadTab: null, leadTerm: null };

  // 1. Explicit herdr.role=lead (or legacy chief-of-staff) / explicit name.
  for (const p of spacePanes) {
    if (!p.terminal) continue;
    const term = termByAddr.get(p.terminal);
    if (!term) continue;
    const role = term.labels?.["herdr.role"];
    const labelName = term.labels?.["herdr.name"];
    if (
      role === LEAD_TAB_NAME ||
      role === "chief-of-staff" ||
      isLeadTabName(labelName) ||
      isLeadTabName(term.name)
    ) {
      return { leadTab: tabs.find((t) => t.id === p.tab) ?? null, leadTerm: term };
    }
  }

  // 2. Existing tab named lead (or legacy chief-of-staff).
  const namedLead = tabs.find((t) => isLeadTabName(t.name)) ?? null;
  if (namedLead) {
    const leadPane = (panesByTab.get(namedLead.id) ?? []).find(
      (p) => p.terminal && isAgentTerm(termByAddr.get(p.terminal), p),
    );
    return { leadTab: namedLead, leadTerm: leadPane ? termByAddr.get(leadPane.terminal) ?? null : null };
  }

  // 3. Agent terminal in this space that has live child agents.
  for (const p of spacePanes) {
    if (!p.terminal) continue;
    const term = termByAddr.get(p.terminal);
    if (!isAgentTerm(term, p)) continue;
    const hasChildAgent = liveTerms.some(
      (k) => k.parent === term.address && isAgentTerm(k, paneByTerm.get(k.address)),
    );
    if (hasChildAgent) {
      return { leadTab: tabs.find((t) => t.id === p.tab) ?? null, leadTerm: term };
    }
  }

  // 4. Fresh-space fallback: promote the first tab (index 0) when it hosts an agent terminal
  //    and is unnamed, placeholder-named, or auto-owned (never overwrite user-named tabs).
  const firstTab = tabs[0];
  const firstPlaceholder = !firstTab.named || isPlaceholderTabName(firstTab.name);
  const firstOwnedByAuto = Boolean(firstTab.named && autoTabs && firstTab.name === autoTabs[firstTab.id]);
  if (firstPlaceholder || firstOwnedByAuto) {
    const firstAgentPane = (panesByTab.get(firstTab.id) ?? []).find(
      (p) => p.terminal && isAgentTerm(termByAddr.get(p.terminal), p),
    );
    if (firstAgentPane) {
      return { leadTab: firstTab, leadTerm: termByAddr.get(firstAgentPane.terminal) ?? null };
    }
  }

  return { leadTab: null, leadTerm: null };
}

export function localHerdrId(id) {
  const s = String(id ?? "").trim();
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export function isPlaceholderTabName(name) {
  const s = String(name ?? "").trim();
  return (
    !s ||
    /^\d+$/.test(s) ||
    /^tb\d+$/i.test(s) ||
    /^tab\s+\d+$/i.test(s) ||
    /^tbwk[a-z0-9_-]+$/i.test(s) ||
    /^t[0-9a-z]+w\d+$/i.test(s) ||
    /^w\d+(?:[:_-]p\d+)?$/i.test(s)
  );
}

export function worktreeQualifier(git) {
  if (!git?.linked) return "";
  const branch = shortBranch(git.branch);
  if (branch) return branch;
  const top = String(git.topName ?? "").trim();
  const repo = String(git.name ?? "").trim();
  if (!top) return "";
  if (repo && top.toLowerCase().startsWith(repo.toLowerCase() + "-")) {
    return top.slice(repo.length + 1);
  }
  return top !== repo ? top : "";
}

export function pickLeadPane(panesInTab) {
  if (!panesInTab?.length) return null;
  return (
    panesInTab.find((p) => p.focused && p.program?.agent) ||
    panesInTab.find((p) => p.program?.agent) ||
    panesInTab.find((p) => p.focused) ||
    panesInTab[0]
  );
}

export function classifyTabName({ space, spaceGit, panesInTab, termByAddr }) {
  if (!panesInTab?.length) return { base: null, source: null, lead: null, term: null };
  const lead = pickLeadPane(panesInTab);
  if (!lead) return { base: null, source: null, lead: null, term: null };

  if (!lead.terminal && lead.mod) {
    return { base: formatTabSlug(lead.title || lead.mod, MAX_TAB_NAME_LEN) || "mod", source: "mod", lead, term: null };
  }

  const term = lead.terminal ? termByAddr.get(lead.terminal) ?? null : null;
  const explicit = cleanTitle(term?.labels?.["herdr.name"] || term?.name || "");
  if (explicit && !isPlaceholderTabName(explicit)) {
    const slug = formatTabSlug(explicit, MAX_TAB_NAME_LEN);
    if (slug && !isPlaceholderTabName(slug)) {
      return { base: slug, source: "explicit", lead, term };
    }
  }

  const osc = cleanTitle(lead.title);
  if (osc && !isGenericTitle(lead.title, lead.program) && !isPlaceholderTabName(osc)) {
    const slug = formatTabSlug(osc, MAX_TAB_NAME_LEN);
    if (slug && !isGenericTitle(slug, lead.program) && !isPlaceholderTabName(slug)) {
      return { base: slug, source: "osc", lead, term };
    }
  }

  const briefTopic = cleanTitle(term?.labels?.["pi.topic"] || "");
  if (briefTopic && !isGenericTitle(briefTopic, lead.program) && !isPlaceholderTabName(briefTopic)) {
    const slug = formatTabSlug(briefTopic, MAX_TAB_NAME_LEN);
    if (slug && !isGenericTitle(slug, lead.program) && !isPlaceholderTabName(slug)) {
      return { base: slug, source: "brief", lead, term };
    }
  }

  const prog = lead.program?.name || "terminal";
  const branch = shortBranch(lead.branch);
  const spaceLower = String(space?.name ?? "").toLowerCase();
  const branchRedundant =
    !branch ||
    branch.toLowerCase() === spaceLower ||
    spaceLower.includes(`· ${branch.toLowerCase()}`);

  const root = spaceGit?.top || space?.folder;
  const subdir = relativeSubdir(lead.cwd, root);
  const context = !branchRedundant ? branch : subdir || (panesInTab.length > 1 ? `${panesInTab.length}-panes` : "");

  return {
    base: formatTabSlug(context ? `${prog}-${context}` : prog, MAX_TAB_NAME_LEN) || "terminal",
    source: "fallback",
    lead,
    term,
  };
}

export function desiredTabBaseName(args) {
  return classifyTabName(args)?.base ?? null;
}

export function desiredSplitBaseLabel({ pane, term, space, spaceGit }) {
  if (!pane?.terminal || !term) return null;
  if (term.name || term.labels?.["herdr.name"]) return null;

  const osc = cleanTitle(pane.title);
  if (osc && !isGenericTitle(pane.title, pane.program)) {
    return truncateLabel(osc, 28);
  }

  const briefTopic = cleanTitle(term.labels?.["pi.topic"] || "");
  if (briefTopic && !isGenericTitle(briefTopic, pane.program)) {
    return truncateLabel(briefTopic, 28);
  }

  const rawKey = pane.program?.key;
  const prog =
    rawKey && rawKey !== "program" && rawKey !== "shell"
      ? rawKey
      : (pane.program?.name || "shell").toLowerCase().replace(/\s+/g, "-");

  const branch = shortBranch(pane.branch);
  const spaceLower = String(space?.name ?? "").toLowerCase();
  const branchRedundant =
    !branch ||
    branch.toLowerCase() === spaceLower ||
    spaceLower.includes(`· ${branch.toLowerCase()}`);

  const root = spaceGit?.top || space?.folder;
  const subdir = relativeSubdir(pane.cwd, root);
  const context = subdir || (!branchRedundant ? branch : "");

  return truncateLabel(context ? `${context}:${prog}` : prog, 28);
}

export function dedupeNames(items, getBase) {
  const counts = new Map();
  const out = new Map();
  for (const item of items) {
    const base = getBase(item);
    if (!base) continue;
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
  }
  const seen = new Map();
  for (const item of items) {
    const base = getBase(item);
    if (!base) continue;
    if ((counts.get(base) ?? 0) <= 1) {
      out.set(item.id, base);
    } else {
      const idx = (seen.get(base) ?? 0) + 1;
      seen.set(base, idx);
      out.set(item.id, idx === 1 ? base : `${base} (${idx})`);
    }
  }
  return out;
}

const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const BOX_ONLY_RE = /^[\s─━│┃┌┐└┘├┤┬┴┼╭╮╯╰═║╔╗╚╝╠╣╦╩╬\-_=~·•*]+$/u;

export function fnv1aHex(text) {
  let hash = 0x811c9dc5;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function prepareTerminalSnippet(rawScreen, maxLines = 36, maxChars = 1800) {
  const stripped = String(rawScreen ?? "")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(/\r/g, "");

  const cleanedLines = [];
  for (const rawLine of stripped.split("\n")) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (BOX_ONLY_RE.test(line)) continue;
    cleanedLines.push(line);
  }

  const tail = cleanedLines.slice(-maxLines);
  let text = tail.join("\n");
  if (text.length > maxChars) {
    text = text.slice(-maxChars);
    const nl = text.indexOf("\n");
    if (nl > 0 && nl < 120) text = text.slice(nl + 1);
  }

  let meaningfulLines = 0;
  for (const line of tail) {
    const alnum = line.replace(/[^A-Za-z0-9]/g, "");
    if (alnum.length >= 4) meaningfulLines++;
  }

  return { text: text.trim(), meaningfulLines, hash: fnv1aHex(text.trim()) };
}

const LLM_REFUSAL_PREFIX_RE = /^(?:i\s+(?:cannot|can't|don't|am\s+unable)|sorry\b|no\s+(?:context|title|task)\b)/i;
const LLM_EXACT_JUNK_RE = /^(?:none|unknown|n\/a|untitled|terminal|shell|tab|new\s+tab)$/i;

export function sanitizeLlmTitle(raw, program, max = MAX_TAB_NAME_LEN) {
  if (!raw) return null;
  const withoutThink = String(raw)
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .replace(/```[a-z]*\s*/gi, "")
    .replace(/```/g, "")
    .trim();

  const firstLine = withoutThink
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return null;

  let candidate = firstLine
    .replace(/^[-*•>\s]+/, "")
    .replace(/^(?:title|tab(?:\s+name|\s+title)?|name|summary)\s*:\s*/i, "")
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "")
    .replace(/[.!?:;]+$/, "")
    .trim();

  candidate = cleanTitle(candidate);
  if (!candidate || candidate.length < 2) return null;
  if (LLM_REFUSAL_PREFIX_RE.test(candidate) || LLM_EXACT_JUNK_RE.test(candidate)) return null;
  if (isPlaceholderTabName(candidate)) return null;
  if (isLeadTabName(candidate)) return null;
  if (isGenericTitle(candidate, program)) return null;

  const slug = formatTabSlug(candidate, max);
  if (!slug || slug.length < 2) return null;
  if (LLM_REFUSAL_PREFIX_RE.test(slug) || LLM_EXACT_JUNK_RE.test(slug)) return null;
  if (isPlaceholderTabName(slug)) return null;
  if (isLeadTabName(slug)) return null;
  if (isGenericTitle(slug, program)) return null;
  return slug;
}
