import test from "node:test";
import assert from "node:assert/strict";
import {
  LEAD_TAB_NAME,
  MAX_TAB_NAME_LEN,
  classifyTabName,
  cleanTitle,
  desiredSplitBaseLabel,
  formatTabSlug,
  isGenericTitle,
  isLeadTabName,
  isPlaceholderTabName,
  prepareTerminalSnippet,
  sanitizeLlmTitle,
  selectLeadTab,
  withConflictSuffix,
} from "./rules.js";

function makeInput({ tabs, panes, terms }) {
  const termByAddr = new Map(terms.map((t) => [t.address, t]));
  const paneByTerm = new Map(panes.filter((p) => p.terminal).map((p) => [p.terminal, p]));
  const panesByTab = new Map();
  for (const p of panes) {
    if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
    panesByTab.get(p.tab).push(p);
  }
  return { tabs, spacePanes: panes, liveTerms: terms, termByAddr, paneByTerm, panesByTab };
}

test("fresh space with a single unlabeled agent on tab 0 promotes tab 0 to lead", () => {
  const input = makeInput({
    tabs: [{ id: "tb1", name: "1", named: false }],
    panes: [{ id: "p1", tab: "tb1", terminal: "t1", program: { name: "omp", agent: true } }],
    terms: [{ address: "t1", state: "live", labels: {}, argv: ["omp"] }],
  });
  const { leadTab, leadTerm } = selectLeadTab(input);
  assert.equal(leadTab?.id, "tb1");
  assert.equal(leadTerm?.address, "t1");
});

test("fresh space with only a plain shell on tab 0 is not promoted to lead", () => {
  const input = makeInput({
    tabs: [{ id: "tb1", name: "1", named: false }],
    panes: [{ id: "p1", tab: "tb1", terminal: "t1", program: { name: "fish", agent: false } }],
    terms: [{ address: "t1", state: "live", labels: {}, argv: ["fish"] }],
  });
  const { leadTab, leadTerm } = selectLeadTab(input);
  assert.equal(leadTab, null);
  assert.equal(leadTerm, null);
});

test("explicit herdr.role=lead takes precedence over tab 0", () => {
  const input = makeInput({
    tabs: [
      { id: "tb1", name: "Review", named: true },
      { id: "tb2", name: "2", named: false },
    ],
    panes: [
      { id: "p1", tab: "tb1", terminal: "t1", program: { name: "omp", agent: true } },
      { id: "p2", tab: "tb2", terminal: "t2", program: { name: "codex", agent: true } },
    ],
    terms: [
      { address: "t1", state: "live", labels: {}, argv: ["omp"] },
      { address: "t2", state: "live", labels: { "herdr.role": LEAD_TAB_NAME }, argv: ["codex"] },
    ],
  });
  const { leadTab, leadTerm } = selectLeadTab(input);
  assert.equal(leadTab?.id, "tb2");
  assert.equal(leadTerm?.address, "t2");
});

test("legacy chief-of-staff tab and label are recognized for migration to lead", () => {
  assert.equal(isLeadTabName("lead"), true);
  assert.equal(isLeadTabName("chief-of-staff"), true);
  assert.equal(isLeadTabName("Chief of Staff"), true);
  assert.equal(isLeadTabName("Auth review"), false);

  const input = makeInput({
    tabs: [
      { id: "tb1", name: "Auth review", named: true },
      { id: "tb2", name: "chief-of-staff", named: true },
    ],
    panes: [
      { id: "p1", tab: "tb1", terminal: "t1", program: { name: "omp", agent: true } },
      { id: "p2", tab: "tb2", terminal: "t2", program: { name: "omp", agent: true } },
    ],
    terms: [
      { address: "t1", state: "live", labels: {}, argv: ["omp"] },
      { address: "t2", state: "live", labels: { "herdr.role": "chief-of-staff" }, argv: ["omp"] },
    ],
  });
  const { leadTab, leadTerm } = selectLeadTab(input);
  assert.equal(leadTab?.id, "tb2");
  assert.equal(leadTerm?.address, "t2");
});

test("agent with live child agents is selected as lead even if not on tab 0", () => {
  const input = makeInput({
    tabs: [
      { id: "tb1", name: "Shell", named: true },
      { id: "tb2", name: "Work", named: true },
    ],
    panes: [
      { id: "p1", tab: "tb1", terminal: "t1", program: { name: "fish", agent: false } },
      { id: "p2", tab: "tb2", terminal: "t2", program: { name: "omp", agent: true } },
    ],
    terms: [
      { address: "t1", state: "live", labels: {}, argv: ["fish"] },
      { address: "t2", state: "live", labels: {}, argv: ["omp"] },
      { address: "t3", state: "live", parent: "t2", labels: {}, argv: ["codex"] },
    ],
  });
  const { leadTab, leadTerm } = selectLeadTab(input);
  assert.equal(leadTab?.id, "tb2");
  assert.equal(leadTerm?.address, "t2");
});

test("fresh-space tab-0 fallback never overwrites a manually named tab", () => {
  const input = makeInput({
    tabs: [{ id: "tb1", name: "Auth review", named: true }],
    panes: [{ id: "p1", tab: "tb1", terminal: "t1", program: { name: "omp", agent: true } }],
    terms: [{ address: "t1", state: "live", labels: {}, argv: ["omp"] }],
  });
  const { leadTab, leadTerm } = selectLeadTab({ ...input, autoTabs: {} });
  assert.equal(leadTab, null);
  assert.equal(leadTerm, null);
});

test("fresh-space tab-0 fallback promotes an auto-named tab hosting an agent", () => {
  const input = makeInput({
    tabs: [{ id: "tb1", name: "omp · main", named: true }],
    panes: [{ id: "p1", tab: "tb1", terminal: "t1", program: { name: "omp", agent: true } }],
    terms: [{ address: "t1", state: "live", labels: {}, argv: ["omp"] }],
  });
  const { leadTab, leadTerm } = selectLeadTab({ ...input, autoTabs: { tb1: "omp · main" } });
  assert.equal(leadTab?.id, "tb1");
  assert.equal(leadTerm?.address, "t1");
});

test("cleanTitle normalizes OMP working, idle (>), attention (!), and bare π states identically", () => {
  for (const variant of [
    "π ⠋ Fix auth flow",
    "π ⠙ Fix auth flow",
    "π > Fix auth flow",
    "π ! Fix auth flow",
    "π: Fix auth flow",
    "π : Fix auth flow",
    "π Fix auth flow",
    "⠋ Fix auth flow",
  ]) {
    assert.equal(cleanTitle(variant), "Fix auth flow", `variant: ${variant}`);
  }
  assert.equal(cleanTitle("π 󰊪 ARCH: Vault v2"), "ARCH: Vault v2");
  assert.equal(cleanTitle("󰓩 TAB: Name Herd tabs with loc…"), "Name Herd tabs with loc…");
  for (const bare of ["π", "π >", "π !", "π ⠋"]) {
    assert.equal(isGenericTitle(bare, { name: "omp" }), true, `bare: ${bare}`);
  }
});

test("isPlaceholderTabName recognizes default tab N, tbN, and synthetic worker IDs without clobbering manual names", () => {
  for (const placeholder of ["", "4", "tab 4", "Tab 12", "tb3", "tbwkt2_1", "tbwkt5bb_2", "t2w1", "t5bw2", "w1", "w1:p1"]) {
    assert.equal(isPlaceholderTabName(placeholder), true, `expected placeholder: ${placeholder}`);
  }
  for (const manual of ["immich", "work-intake", "Auth review", "t020-impl", "api-2", "browser-task", "fish", "OMP", "OMP (2)", "Terminal"]) {
    assert.equal(isPlaceholderTabName(manual), false, `expected manual name preserved: ${manual}`);
  }
});

test("fresh-space tab-0 fallback never overwrites a tab manually renamed via F2 to fish or OMP", () => {
  for (const name of ["fish", "OMP"]) {
    const input = makeInput({
      tabs: [{ id: "tb1", name, named: true }],
      panes: [{ id: "p1", tab: "tb1", terminal: "t1", program: { name: "omp", agent: true } }],
      terms: [{ address: "t1", state: "live", labels: {}, argv: ["omp"] }],
    });
    const { leadTab, leadTerm } = selectLeadTab({ ...input, autoTabs: {} });
    assert.equal(leadTab, null, `manual tab "${name}" must not be promoted to lead`);
    assert.equal(leadTerm, null);
  }
});

test("cleanTitle strips Nerd Font BMP and Supplementary PUA glyph prefixes from OMP titles", () => {
  assert.equal(cleanTitle("\uf120 HERDR: Improve Herdr App Experience"), "HERDR: Improve Herdr App Experience");
  assert.equal(cleanTitle("\u{F04E9} TAB: Local LLM tab naming"), "Local LLM tab naming");
  assert.equal(isGenericTitle("oh-my-pi", { key: "omp", name: "OMP" }), true);
});

test("classifyTabName skips placeholder explicit names and formats lowercase dash-separated names <=20 chars", () => {
  const termByAddr = new Map([
    ["t2", { address: "t2", name: "t2w1", labels: {} }],
    ["t3", { address: "t3", name: "Auth Review Session", labels: {} }],
  ]);
  const fallback = classifyTabName({
    space: { name: "nix", folder: "/repo" },
    spaceGit: { top: "/repo" },
    panesInTab: [{ tab: "tb2", terminal: "t2", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } }],
    termByAddr,
  });
  assert.equal(fallback.source, "fallback");
  assert.equal(fallback.base, "omp");

  const explicit = classifyTabName({
    space: { name: "nix", folder: "/repo" },
    spaceGit: { top: "/repo" },
    panesInTab: [{ tab: "tb3", terminal: "t3", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } }],
    termByAddr,
  });
  assert.equal(explicit.source, "explicit");
  assert.equal(explicit.base, "auth-review-session");
  assert.ok(explicit.base.length <= MAX_TAB_NAME_LEN);
});

test("formatTabSlug and withConflictSuffix enforce <=20 char lowercase kebab-case with -2/-3 suffixes", () => {
  assert.equal(formatTabSlug("LLM Tab Auto-Naming"), "llm-tab-auto-naming");
  assert.equal(formatTabSlug("WHYNOT: Update Vault from Steve WHynot Call"), "whynot-update-vault");
  assert.equal(formatTabSlug("Fix Auth Flow!"), "fix-auth-flow");
  assert.equal(withConflictSuffix("llm-tab-auto-naming", 1), "llm-tab-auto-naming");
  assert.equal(withConflictSuffix("llm-tab-auto-naming", 2), "llm-tab-auto-2");
  assert.equal(withConflictSuffix("auth-review", 2), "auth-review-2");
  assert.equal(withConflictSuffix("auth-review", 3), "auth-review-3");
  for (const n of [1, 2, 3, 12]) {
    const res = withConflictSuffix("very-long-tab-title-for-work", n);
    assert.ok(res.length <= MAX_TAB_NAME_LEN, `${res} exceeds 20 chars`);
    assert.match(res, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  }
});

test("prepareTerminalSnippet strips ANSI and box noise and counts meaningful lines", () => {
  const raw = [
    "\x1b[32m────────────────────\x1b[0m",
    "~/nix ❯",
    "\x1b[1mInvestigating herdr auto-namer tab titles\x1b[0m",
    "Editing home/desktop/herdr/mods/auto-namer/main.js",
  ].join("\n");
  const snap = prepareTerminalSnippet(raw);
  assert.equal(snap.meaningfulLines, 2);
  assert.equal(snap.text.includes("\x1b["), false);
  assert.equal(snap.text.includes("────"), false);
  assert.match(snap.hash, /^[0-9a-f]{8}$/);

  const emptyPrompt = prepareTerminalSnippet("~/nix ❯\n");
  assert.equal(emptyPrompt.meaningfulLines, 0);
  const longPrompt = prepareTerminalSnippet("~/projects/nix ❯\n");
  assert.equal(longPrompt.meaningfulLines, 1);
});

test("sanitizeLlmTitle strips thinking tags, quotes, prefixes, enforces lowercase kebab-case <=20 chars, and rejects unsafe or generic titles", () => {
  assert.equal(sanitizeLlmTitle('<think>reasoning</think>\n"LLM Tab Auto-Naming."', { name: "OMP" }), "llm-tab-auto-naming");
  assert.equal(sanitizeLlmTitle("Title: TAB: Fix Flake Checks!", { name: "OMP" }), "fix-flake-checks");
  assert.equal(sanitizeLlmTitle("Infinity project directory", { name: "fish" }), "infinity-project");
  assert.equal(sanitizeLlmTitle("lead", { name: "OMP" }), null);
  assert.equal(sanitizeLlmTitle("t2w1", { name: "OMP" }), null);
  assert.equal(sanitizeLlmTitle("OMP", { key: "omp", name: "OMP" }), null);
  assert.equal(sanitizeLlmTitle("I cannot determine a title", { name: "OMP" }), null);
  assert.equal(sanitizeLlmTitle("<think>truncated reasoning without closing tag", { name: "OMP" }), null);
});

test("classifyTabName and desiredSplitBaseLabel use pi.topic label when explicit name and OSC title are absent", () => {
  const termByAddr = new Map([
    ["t5", { address: "t5", name: "", labels: { "pi.topic": "Auth Middleware Cleanup" } }],
  ]);
  const pane = {
    pane: "p5",
    tab: "tb5",
    terminal: "t5",
    title: "π",
    cwd: "/repo",
    program: { key: "pi", name: "Pi", agent: true },
  };
  const res = classifyTabName({
    space: { name: "nix", folder: "/repo" },
    spaceGit: { top: "/repo" },
    panesInTab: [pane],
    termByAddr,
  });
  assert.equal(res.source, "brief");
  assert.equal(res.base, "auth-middleware");

  const split = desiredSplitBaseLabel({
    pane,
    term: termByAddr.get("t5"),
    space: { name: "nix", folder: "/repo" },
    spaceGit: { top: "/repo" },
  });
  assert.equal(split, "Auth Middleware Cleanup");
});
