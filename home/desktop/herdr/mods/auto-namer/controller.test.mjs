import test from "node:test";
import assert from "node:assert/strict";
import { AUTO_RETRY_COOLDOWN_MS, AUTO_SETTLE_MS, AutoNamerController, STORAGE_LLM_TABS, STORAGE_TABS } from "./controller.js";

const SAMPLE_MODELS_JSON = JSON.stringify({
  providers: {
    "llama-cpp": {
      api: "openai-completions",
      apiKey: "local",
      baseUrl: "http://mac-work.local:8080/v1",
      models: [{ id: "qwen4-35b-a3b-local" }],
    },
  },
});

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    dump: () => Object.fromEntries(map.entries()),
  };
}

function makeHarness({ spacesData, panesData, termsData, focusData = null, screenByTerm = {}, fetchImpl, initialStorage = {} }) {
  let clock = 10_000;
  const renames = [];
  const notices = [];
  const storage = createMemoryStorage(initialStorage);

  const run = (cmd, args) => {
    if (cmd === "tab.rename") {
      renames.push({ ...args });
      for (const s of spacesData) {
        const tab = (s.tabs ?? []).find((t) => t.id === args.id);
        if (tab) {
          tab.name = args.name;
          tab.named = Boolean(args.name);
        }
      }
    }
  };

  const controller = new AutoNamerController({
    spaces: () => spacesData,
    panes: () => panesData,
    terminals: () => termsData,
    focused: () => focusData,
    home: () => "/home/test",
    readTextFile: async () => SAMPLE_MODELS_JSON,
    exec: async () => ({ code: 1, stdout: "", stderr: "" }),
    hc: async (args) => {
      if (args[0] === "read") {
        return { code: 0, stdout: screenByTerm[args[1]] ?? "" };
      }
      return { code: 0, stdout: "" };
    },
    run,
    notify: (n) => notices.push(n),
    storage,
    fetchImpl,
    now: () => clock,
  });

  return {
    controller,
    renames,
    notices,
    storage,
    setClock: (ms) => {
      clock = ms;
    },
    advance: (ms) => {
      clock += ms;
    },
    getClock: () => clock,
  };
}

test("reconcile + nameTabWithLlm recovers from offline to online on the exact same screen", async () => {
  let online = false;
  let completionCalls = 0;
  const spacesData = [
    {
      id: "sp1",
      name: "nix",
      named: true,
      folder: "/repo",
      tabs: [
        { id: "tb1", name: "lead", named: true, status: "idle" },
        { id: "tb2", name: "tbwkt1_1", named: true, status: "idle" },
      ],
    },
  ];
  const panesData = [
    { pane: "p1", tab: "tb1", terminal: "t1", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
    { pane: "p2", tab: "tb2", terminal: "t2", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
  ];
  const termsData = [
    { address: "t1", state: "live", labels: { "herdr.role": "lead" }, argv: ["omp"] },
    { address: "t2", state: "live", labels: {}, argv: ["omp"] },
  ];

  const h = makeHarness({
    spacesData,
    panesData,
    termsData,
    screenByTerm: {
      t2: "Running nix flake check\nDebugging herdr auto-namer tab slug formatting\n",
    },
    fetchImpl: async (url) => {
      if (!online) throw new Error("ECONNREFUSED");
      if (url.endsWith("/slots")) return { ok: true, status: 200, json: async () => [{ id: 0, is_processing: false }] };
      completionCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "fix-tab-slug-format" } }] }),
      };
    },
  });

  // First tick adopts placeholder tbwkt1_1 -> omp and schedules settle window.
  assert.equal(await h.controller.reconcile(), null);
  assert.equal(spacesData[0].tabs[1].name, "omp");

  // After settle delay, candidate is picked and fails offline (transient).
  h.advance(AUTO_SETTLE_MS + 100);
  const cand1 = await h.controller.reconcile();
  assert.equal(cand1?.tab?.id, "tb2");
  const res1 = await h.controller.nameTabWithLlm(cand1, { manual: false });
  assert.deepEqual(res1, { ok: false, reason: "unavailable" });
  assert.equal(h.controller.tabMeta.get("tb2").lastHash, undefined);

  // Server comes back online after retry cooldown; exact same terminal screen now gets named.
  online = true;
  h.advance(AUTO_RETRY_COOLDOWN_MS + 100);
  const cand2 = await h.controller.reconcile();
  assert.equal(cand2?.tab?.id, "tb2");
  const res2 = await h.controller.nameTabWithLlm(cand2, { manual: false });
  assert.deepEqual(res2, { ok: true, name: "fix-tab-slug-format" });
  assert.equal(spacesData[0].tabs[1].name, "fix-tab-slug-format");
  assert.equal(completionCalls, 1);
});

test("definitive LLM rejection caches snippet hash so unchanged screen is not re-queried", async () => {
  let completionCalls = 0;
  const spacesData = [
    {
      id: "sp1",
      name: "nix",
      named: true,
      folder: "/repo",
      tabs: [
        { id: "tb1", name: "lead", named: true, status: "idle" },
        { id: "tb2", name: "t2w1", named: true, status: "idle" },
      ],
    },
  ];
  const panesData = [
    { pane: "p1", tab: "tb1", terminal: "t1", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
    { pane: "p2", tab: "tb2", terminal: "t2", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
  ];
  const termsData = [
    { address: "t1", state: "live", labels: { "herdr.role": "lead" }, argv: ["omp"] },
    { address: "t2", state: "live", labels: {}, argv: ["omp"] },
  ];

  const h = makeHarness({
    spacesData,
    panesData,
    termsData,
    screenByTerm: { t2: "Line one of ambiguous output\nLine two of ambiguous output\n" },
    fetchImpl: async (url) => {
      if (url.endsWith("/slots")) return { ok: true, status: 200, json: async () => [{ id: 0, is_processing: false }] };
      completionCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "I cannot determine a title" } }] }),
      };
    },
  });

  await h.controller.reconcile();
  h.advance(AUTO_SETTLE_MS + 100);
  const cand1 = await h.controller.reconcile();
  const res1 = await h.controller.nameTabWithLlm(cand1, { manual: false });
  assert.deepEqual(res1, { ok: false, reason: "rejected" });
  assert.equal(completionCalls, 1);

  h.advance(AUTO_RETRY_COOLDOWN_MS + 100);
  const cand2 = await h.controller.reconcile();
  const res2 = await h.controller.nameTabWithLlm(cand2, { manual: false });
  assert.deepEqual(res2, { ok: false, reason: "unchanged" });
  assert.equal(completionCalls, 1);
});

test("reconcile never overwrites unowned manual tabs (including fish / OMP) and preserves in-flight F2 renames", async () => {
  const spacesData = [
    {
      id: "sp1",
      name: "infinity",
      named: true,
      folder: "/repo",
      tabs: [
        { id: "tb1", name: "fish", named: true, status: "idle" },
        { id: "tb2", name: "OMP", named: true, status: "idle" },
        { id: "tb3", name: "t3w1", named: true, status: "idle" },
      ],
    },
  ];
  const panesData = [
    { pane: "p1", tab: "tb1", terminal: "t1", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
    { pane: "p2", tab: "tb2", terminal: "t2", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
    { pane: "p3", tab: "tb3", terminal: "t3", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
  ];
  const termsData = [
    { address: "t1", state: "live", labels: {}, argv: ["omp"] },
    { address: "t2", state: "live", labels: {}, argv: ["omp"] },
    { address: "t3", state: "live", labels: {}, argv: ["omp"] },
  ];

  const h = makeHarness({
    spacesData,
    panesData,
    termsData,
    screenByTerm: { t3: "Working on parser refactor\nUpdating unit tests for AST\n" },
    fetchImpl: async (url) => {
      if (url.endsWith("/slots")) return { ok: true, status: 200, json: async () => [{ id: 0, is_processing: false }] };
      // Simulate user pressing F2 and manually renaming tb3 while HTTP is in flight.
      spacesData[0].tabs[2].name = "my-custom-name";
      spacesData[0].tabs[2].named = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "ast-parser-refactor" } }] }),
      };
    },
  });

  await h.controller.reconcile();
  // Manual fish tab 0 was NOT promoted to lead; manual OMP tab was NOT touched.
  assert.equal(spacesData[0].tabs[0].name, "fish");
  assert.equal(spacesData[0].tabs[1].name, "OMP");
  assert.equal(spacesData[0].tabs[2].name, "omp");

  h.advance(AUTO_SETTLE_MS + 100);
  const cand = await h.controller.reconcile();
  assert.equal(cand?.tab?.id, "tb3");
  const outcome = await h.controller.nameTabWithLlm(cand, { manual: false });
  assert.deepEqual(outcome, { ok: false, reason: "manual_override" });
  assert.equal(spacesData[0].tabs[2].name, "my-custom-name");
});

test("retitleFocusedTab opts in an unowned tab, pins it across reconciles, and yields to subsequent F2 rename", async () => {
  const spacesData = [
    {
      id: "sp1",
      name: "notes",
      named: true,
      folder: "/notes",
      tabs: [
        { id: "tb1", name: "lead", named: true, status: "idle" },
        { id: "tb2", name: "OMP", named: true, status: "idle" },
      ],
    },
  ];
  const panesData = [
    { pane: "p1", tab: "tb1", terminal: "t1", title: "π", cwd: "/notes", program: { key: "omp", name: "OMP", agent: true } },
    { pane: "p2", tab: "tb2", terminal: "t2", title: "π 󰓩 TAB: Raw OSC Title", cwd: "/notes", program: { key: "omp", name: "OMP", agent: true } },
  ];
  const termsData = [
    { address: "t1", state: "live", labels: { "herdr.role": "lead" }, argv: ["omp"] },
    { address: "t2", state: "live", labels: {}, argv: ["omp"] },
  ];

  const h = makeHarness({
    spacesData,
    panesData,
    termsData,
    focusData: { space: "sp1", tab: "tb2", pane: "p2", terminal: "t2" },
    screenByTerm: { t2: "Syncing shared vault notes\nnotes-sync.service exited 0\n" },
    fetchImpl: async (url) => {
      if (url.endsWith("/slots")) return { ok: true, status: 200, json: async () => [{ id: 0, is_processing: false }] };
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: "notes-sync-fix" } }] }),
      };
    },
  });

  const outcome = await h.controller.retitleFocusedTab();
  assert.deepEqual(outcome, { ok: true, name: "notes-sync-fix" });
  assert.equal(spacesData[0].tabs[1].name, "notes-sync-fix");
  const savedLlm = JSON.parse(h.storage.getItem(STORAGE_LLM_TABS));
  assert.equal(savedLlm.tb2.pinned, true);

  // Subsequent reconcile respects pinned LLM title instead of overwriting with OSC title.
  h.advance(3000);
  await h.controller.reconcile();
  assert.equal(spacesData[0].tabs[1].name, "notes-sync-fix");

  // User presses F2 and manually renames -> reconcile drops llmTabs entry and never touches it.
  spacesData[0].tabs[1].name = "vault-manual";
  h.advance(3000);
  await h.controller.reconcile();
  assert.equal(spacesData[0].tabs[1].name, "vault-manual");
  assert.equal(JSON.parse(h.storage.getItem(STORAGE_LLM_TABS)).tb2, undefined);
});

test("reconcile resolves sibling tab conflicts with -2/-3 suffixes capped at 20 chars", async () => {
  const spacesData = [
    {
      id: "sp1",
      name: "nix",
      named: true,
      folder: "/repo",
      tabs: [
        { id: "tb1", name: "lead", named: true, status: "idle" },
        { id: "tb2", name: "2", named: false, status: "idle" },
        { id: "tb3", name: "3", named: false, status: "idle" },
        { id: "tb4", name: "4", named: false, status: "idle" },
      ],
    },
  ];
  const osc = "π 󰓩 TAB: Browser Task Phase Review";
  const panesData = [
    { pane: "p1", tab: "tb1", terminal: "t1", title: "π", cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
    { pane: "p2", tab: "tb2", terminal: "t2", title: osc, cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
    { pane: "p3", tab: "tb3", terminal: "t3", title: osc, cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
    { pane: "p4", tab: "tb4", terminal: "t4", title: osc, cwd: "/repo", program: { key: "omp", name: "OMP", agent: true } },
  ];
  const termsData = [
    { address: "t1", state: "live", labels: { "herdr.role": "lead" }, argv: ["omp"] },
    { address: "t2", state: "live", labels: {}, argv: ["omp"] },
    { address: "t3", state: "live", labels: {}, argv: ["omp"] },
    { address: "t4", state: "live", labels: {}, argv: ["omp"] },
  ];

  const h = makeHarness({
    spacesData,
    panesData,
    termsData,
    fetchImpl: async () => {
      throw new Error("should not call LLM for OSC-named tabs");
    },
  });

  await h.controller.reconcile();
  const names = spacesData[0].tabs.slice(1).map((t) => t.name);
  assert.deepEqual(names, ["browser-task-phase", "browser-task-phase-2", "browser-task-phase-3"]);
  for (const name of names) {
    assert.ok(name.length <= 20, `${name} exceeds 20 chars`);
    assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  }
  assert.deepEqual(JSON.parse(h.storage.getItem(STORAGE_TABS)), {
    tb2: "browser-task-phase",
    tb3: "browser-task-phase-2",
    tb4: "browser-task-phase-3",
  });
});
