import {
  cleanTitle,
  worktreeQualifier,
  LEAD_TAB_NAME,
  isLeadTabName,
  selectLeadTab,
  isAgentTerm,
  localHerdrId,
  isPlaceholderTabName,
  classifyTabName,
  desiredTabBaseName,
  desiredSplitBaseLabel,
  dedupeNames,
  truncateLabel,
  MAX_TAB_NAME_LEN,
  withConflictSuffix,
  relativeSubdir,
  shortBranch,
  prepareTerminalSnippet,
} from "./rules.js";
import { applyLlmFailureToMeta, createLocalLlmClient } from "./llm.js";

export const GIT_TTL_MS = 10000;
export const RENAME_COOLDOWN_MS = 2000;
export const MAX_SPLITS_PER_WORKER_TAB = 4;
export const AUTO_SETTLE_MS = 6000;
export const AUTO_EMPTY_COOLDOWN_MS = 15000;
export const AUTO_BUSY_COOLDOWN_MS = 10000;
export const AUTO_RETRY_COOLDOWN_MS = 45000;
export const AUTO_REFRESH_COOLDOWN_MS = 180000;
export const STORAGE_SPACES = "autoNamer.spaces.v1";
export const STORAGE_TABS = "autoNamer.tabs.v1";
export const STORAGE_LLM_TABS = "autoNamer.llmTabs.v1";

const baseName = (path) => String(path ?? "").replace(/\/+$/, "").split("/").pop() || "";

function loadMap(storage, key) {
  try {
    const raw = storage?.getItem?.(key);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveMap(storage, key, map) {
  try {
    storage?.setItem?.(key, JSON.stringify(map));
  } catch {}
}

function spaceCwd(space, allPanes) {
  const tabIds = new Set((space.tabs ?? []).map((t) => t.id));
  return allPanes.find((p) => tabIds.has(p.tab) && p.cwd)?.cwd || space.folder || "";
}

export class AutoNamerController {
  constructor(deps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.storage = deps.storage ?? null;
    this.gitCache = new Map();
    this.lastActionAt = new Map();
    this.warnedDuplicates = new Set();
    this.pendingTabForChild = new Map();
    this.tabMeta = new Map();
    this.autoSpaces = loadMap(this.storage, STORAGE_SPACES);
    this.autoTabs = loadMap(this.storage, STORAGE_TABS);
    this.llmTabs = loadMap(this.storage, STORAGE_LLM_TABS);
    this.llm =
      deps.llm ??
      createLocalLlmClient({
        readTextFile: deps.readTextFile,
        modelsPath: `${deps.home()}/.pi/agent/models.json`,
        fetchImpl: deps.fetchImpl,
        now: this.now,
      });
    this.llmBusy = false;
  }

  canAct(key, now) {
    const prev = this.lastActionAt.get(key) ?? 0;
    if (now - prev < RENAME_COOLDOWN_MS) return false;
    this.lastActionAt.set(key, now);
    return true;
  }

  async resolveGit(machine, cwd, now) {
    if (!cwd) return null;
    const key = JSON.stringify([machine ?? null, cwd]);
    const cached = this.gitCache.get(key);
    if (cached && now - cached.at < GIT_TTL_MS) return cached.value;

    try {
      const [topRes, commonRes] = await Promise.all([
        this.deps.exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on: machine }),
        this.deps.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on: machine }),
      ]);
      if (topRes.code !== 0 || commonRes.code !== 0) {
        const value = null;
        this.gitCache.set(key, { at: now, value });
        return value;
      }
      const top = topRes.stdout.trim();
      const common = commonRes.stdout.trim();
      const branchRes = await this.deps.exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on: machine });
      const branch = branchRes.code === 0 ? branchRes.stdout.trim().replace(/^refs\/heads\//, "") : "";
      const repoName = common.endsWith("/.git")
        ? baseName(common.slice(0, -5))
        : baseName(common).replace(/\.git$/, "");
      const value = {
        name: repoName,
        top,
        topName: baseName(top),
        common,
        branch,
        linked: common !== `${top}/.git`,
      };
      this.gitCache.set(key, { at: now, value });
      return value;
    } catch {
      return cached?.value ?? null;
    }
  }

  dedupeTabNameInSpace(spaceId, tabId, base) {
    const space = this.deps.spaces().find((s) => s.id === spaceId);
    const others = new Set(
      (space?.tabs ?? [])
        .filter((t) => t.id !== tabId && t.named && t.name)
        .map((t) => t.name),
    );
    const first = withConflictSuffix(base, 1, MAX_TAB_NAME_LEN);
    if (!others.has(first)) return first;
    for (let n = 2; ; n++) {
      const candidate = withConflictSuffix(base, n, MAX_TAB_NAME_LEN);
      if (!others.has(candidate)) return candidate;
    }
  }

  async readTerminalContext({ space, spaceGit, pane, tabName }) {
    const readRes = await this.deps.hc(["read", pane.terminal, "--lines", "40"]).catch(() => null);
    const snippet = prepareTerminalSnippet(readRes?.code === 0 ? readRes.stdout : "");
    const root = spaceGit?.top || space?.folder;
    const subdir = relativeSubdir(pane.cwd, root);
    const branch = shortBranch(pane.branch);
    const oscTitle = cleanTitle(pane.title);
    return {
      snippet,
      context: {
        spaceName: space?.name || "",
        programName: pane.program?.name || "Terminal",
        program: pane.program,
        subdir,
        branch,
        oscTitle: oscTitle && oscTitle !== tabName ? oscTitle : "",
        snippet: snippet.text,
      },
    };
  }

  async nameTabWithLlm(candidate, { manual }) {
    const now = this.now();
    const { space, spaceGit, tab, lead } = candidate;
    if (!lead?.terminal) return { ok: false, reason: "no_terminal" };

    const meta = this.tabMeta.get(tab.id) ?? { firstSeenAt: now };
    meta.lastAttemptAt = now;
    this.tabMeta.set(tab.id, meta);

    const { snippet, context } = await this.readTerminalContext({
      space,
      spaceGit,
      pane: lead,
      tabName: tab.name,
    });

    if (!manual) {
      if (snippet.meaningfulLines < 2) {
        meta.nextEligibleAt = now + AUTO_EMPTY_COOLDOWN_MS;
        return { ok: false, reason: "empty" };
      }
      const prevHash = this.llmTabs[tab.id]?.hash || meta.lastHash;
      if (prevHash && snippet.hash === prevHash) {
        meta.nextEligibleAt = now + AUTO_RETRY_COOLDOWN_MS;
        return { ok: false, reason: "unchanged" };
      }
    } else if (!snippet.text && !context.oscTitle && !context.subdir && !context.branch) {
      return { ok: false, reason: "empty" };
    }

    const result = await this.llm.suggestTabName(context, { allowBusy: manual });
    if (!result.title) {
      if (!manual) {
        applyLlmFailureToMeta(meta, result.reason, snippet.hash, now, {
          busyCooldownMs: AUTO_BUSY_COOLDOWN_MS,
          retryCooldownMs: AUTO_RETRY_COOLDOWN_MS,
        });
      }
      return { ok: false, reason: result.reason };
    }

    // Re-verify tab still exists and wasn't manually renamed while HTTP was in flight.
    const liveSpace = this.deps.spaces().find((s) => s.id === space.id);
    const liveTab = liveSpace?.tabs?.find((t) => t.id === tab.id);
    if (!liveTab) return { ok: false, reason: "gone" };

    if (!manual) {
      const stillPlaceholder = !liveTab.named || isPlaceholderTabName(liveTab.name);
      const stillOwned = liveTab.named && liveTab.name === this.autoTabs[tab.id];
      if (!stillPlaceholder && !stillOwned) {
        return { ok: false, reason: "manual_override" };
      }
    }

    const finalName = this.dedupeTabNameInSpace(space.id, tab.id, result.title);
    const doneAt = this.now();
    this.llmTabs[tab.id] = {
      name: result.title,
      hash: snippet.hash,
      at: doneAt,
      pinned: manual || Boolean(this.llmTabs[tab.id]?.pinned),
    };
    this.autoTabs[tab.id] = finalName;
    meta.lastHash = snippet.hash;
    meta.nextEligibleAt = doneAt + AUTO_REFRESH_COOLDOWN_MS;
    saveMap(this.storage, STORAGE_LLM_TABS, this.llmTabs);
    saveMap(this.storage, STORAGE_TABS, this.autoTabs);
    if (liveTab.name !== finalName) {
      this.deps.run("tab.rename", { id: tab.id, name: finalName });
    }
    return { ok: true, name: finalName };
  }

  async retitleFocusedTab() {
    const f = this.deps.focused();
    if (!f?.space || !f?.tab) return { ok: false, reason: "unfocused" };
    const sp = this.deps.spaces();
    const space = sp.find((s) => s.id === f.space);
    const tab = space?.tabs?.find((t) => t.id === f.tab);
    if (!space || !tab) return { ok: false, reason: "unfocused" };

    if (isLeadTabName(tab.name)) {
      this.deps.notify({
        title: "Lead tab",
        body: `Coordinator tab stays named "${LEAD_TAB_NAME}".`,
        level: "info",
        timeout: 3000,
      });
      return { ok: false, reason: "lead" };
    }
    if (this.llmBusy) {
      this.deps.notify({
        title: "Auto-namer busy",
        body: "Waiting for the current title request to finish.",
        level: "info",
        timeout: 2500,
      });
      return { ok: false, reason: "busy" };
    }

    const ps = this.deps.panes();
    const panesInTab = ps.filter((p) => p.tab === tab.id);
    const allTerms = this.deps.terminals();
    const termByAddr = new Map(allTerms.map((t) => [t.address, t]));
    const spaceGit = await this.resolveGit(space.machine ?? null, spaceCwd(space, ps), this.now());
    const info = classifyTabName({ space, spaceGit, panesInTab, termByAddr });
    if (!info.lead?.terminal) {
      this.deps.notify({
        title: "No terminal pane",
        body: "Focus a tab with a running terminal to retitle it.",
        level: "info",
        timeout: 3000,
      });
      return { ok: false, reason: "no_terminal" };
    }

    this.llmBusy = true;
    let outcome;
    try {
      outcome = await this.nameTabWithLlm({ space, spaceGit, tab, lead: info.lead }, { manual: true });
    } finally {
      this.llmBusy = false;
    }

    if (outcome.ok) {
      this.deps.notify({
        title: "Tab renamed",
        body: outcome.name,
        level: "info",
        timeout: 2500,
      });
    } else if (outcome.reason === "unavailable" || outcome.reason === "unconfigured" || outcome.reason === "http_error") {
      this.deps.notify({
        title: "Local LLM unavailable",
        body: "Start llama-server to retitle tabs with the local model.",
        level: "warning",
        timeout: 4000,
      });
    } else {
      this.deps.notify({
        title: "Not enough context",
        body: "Run a command or prompt first, then press Ctrl+F2 again.",
        level: "info",
        timeout: 3000,
      });
    }
    return outcome;
  }

  async enforceLeadTab(sp, ps, allTerms, termByAddr, paneByTerm, panesByTab, now) {
    const leadTabBySpace = new Map();
    const liveTerms = allTerms.filter((t) => t.state === "live");

    for (const s of sp) {
      const tabs = s.tabs ?? [];
      if (!tabs.length) continue;
      const tabSet = new Set(tabs.map((t) => t.id));
      const spacePanes = ps.filter((p) => tabSet.has(p.tab));

      const { leadTab, leadTerm } = selectLeadTab({
        tabs,
        spacePanes,
        liveTerms,
        termByAddr,
        paneByTerm,
        panesByTab,
        autoTabs: this.autoTabs,
      });

      if (!leadTab) continue;
      leadTabBySpace.set(s.id, leadTab.id);

      // Ensure the single coordinator tab is literally named "lead".
      if (leadTab.name !== LEAD_TAB_NAME && this.canAct(`tb:${leadTab.id}`, now)) {
        this.autoTabs[leadTab.id] = LEAD_TAB_NAME;
        this.deps.run("tab.rename", { id: leadTab.id, name: LEAD_TAB_NAME });
      }

      // Tag the lead terminal with herdr.role=lead.
      if (leadTerm && leadTerm.labels?.["herdr.role"] !== LEAD_TAB_NAME && this.canAct(`role:${leadTerm.address}`, now)) {
        await this.deps.hc(["label", leadTerm.address, `herdr.role=${LEAD_TAB_NAME}`]).catch(() => null);
      }

      // Prevent duplicate lead tabs in the same space.
      for (const tab of tabs) {
        if (tab.id !== leadTab.id && isLeadTabName(tab.name) && this.canAct(`dup:${tab.id}`, now)) {
          delete this.autoTabs[tab.id];
          this.deps.run("tab.rename", { id: tab.id, name: "" });
          if (!this.warnedDuplicates.has(tab.id)) {
            this.warnedDuplicates.add(tab.id);
            this.deps.notify({
              title: "Single lead tab per space",
              body: `Space "${s.name}" already has a lead tab.`,
              level: "warning",
              timeout: 6000,
            });
          }
        }
      }

      if (!leadTerm) continue;

      // Enforce all child agents of leadTerm open on other tabs with up to 4 splits per tab.
      const childAgents = liveTerms.filter((k) => k.parent === leadTerm.address && isAgentTerm(k, paneByTerm.get(k.address)));
      if (!childAgents.length) continue;

      const workerTabs = tabs.filter((t) => t.id !== leadTab.id);
      const workerCounts = new Map(workerTabs.map((t) => [t.id, (panesByTab.get(t.id) ?? []).length]));
      const childAddrSet = new Set(childAgents.map((k) => k.address));
      const tabsWithChildren = new Set(
        workerTabs
          .filter((t) => (panesByTab.get(t.id) ?? []).some((p) => p.terminal && childAddrSet.has(p.terminal)))
          .map((t) => t.id),
      );
      let nextSeq = 1;
      const machinePrefix = s.machine ? `${s.machine}/` : "";
      const freshTabId = () => {
        for (;;) {
          const local = `tbwk${leadTerm.address}_${nextSeq++}`;
          const full = `${machinePrefix}${local}`;
          if (!tabSet.has(full) && !workerCounts.has(full)) return full;
        }
      };

      const pickWorkerTab = () => {
        for (const t of workerTabs) {
          if (tabsWithChildren.has(t.id) && (workerCounts.get(t.id) ?? 0) < MAX_SPLITS_PER_WORKER_TAB) {
            return t.id;
          }
        }
        for (const [id, cnt] of workerCounts.entries()) {
          if (cnt < MAX_SPLITS_PER_WORKER_TAB && id !== leadTab.id && tabs.every((t) => t.id !== id || tabsWithChildren.has(t.id) || cnt === 0)) {
            return id;
          }
        }
        const id = freshTabId();
        workerCounts.set(id, 0);
        tabsWithChildren.add(id);
        return id;
      };

      for (const child of childAgents) {
        const pane = paneByTerm.get(child.address);
        if (pane) {
          this.pendingTabForChild.delete(child.address);
          const count = workerCounts.get(pane.tab) ?? (panesByTab.get(pane.tab) ?? []).length;
          if (pane.tab === leadTab.id || (pane.tab !== leadTab.id && count > MAX_SPLITS_PER_WORKER_TAB)) {
            if (this.canAct(`park:${child.address}`, now)) {
              if (pane.tab !== leadTab.id) workerCounts.set(pane.tab, count - 1);
              this.deps.run("terminal.park", { terminal: child.address });
            }
          }
          continue;
        }

        // Child is currently unpaned: adopt into a worker tab (<= 4 splits per tab).
        let targetTab = this.pendingTabForChild.get(child.address);
        if (!targetTab || (workerCounts.get(targetTab) ?? 0) >= MAX_SPLITS_PER_WORKER_TAB) {
          targetTab = pickWorkerTab();
          this.pendingTabForChild.set(child.address, targetTab);
        }
        workerCounts.set(targetTab, (workerCounts.get(targetTab) ?? 0) + 1);
        tabsWithChildren.add(targetTab);

        const wantSpace = localHerdrId(s.id);
        const wantTab = localHerdrId(targetTab);
        if (
          (child.labels?.["herdr.space"] !== wantSpace || child.labels?.["herdr.tab"] !== wantTab) &&
          this.canAct(`adopt:${child.address}`, now)
        ) {
          await this.deps.hc(["label", child.address, `herdr.space=${wantSpace}`, `herdr.tab=${wantTab}`]).catch(() => null);
        }
      }
    }

    return leadTabBySpace;
  }

  async reconcile(now = this.now()) {
    const sp = this.deps.spaces();
    const ps = this.deps.panes();
    const allTerms = this.deps.terminals();
    const termByAddr = new Map(allTerms.map((t) => [t.address, t]));
    const paneByTerm = new Map(ps.filter((p) => p.terminal).map((p) => [p.terminal, p]));

    const liveSpaceIds = new Set(sp.map((s) => s.id));
    const liveTabIds = new Set(sp.flatMap((s) => (s.tabs ?? []).map((t) => t.id)));
    let spacesDirty = false;
    let tabsDirty = false;
    let llmDirty = false;
    for (const id of Object.keys(this.autoSpaces)) {
      if (!liveSpaceIds.has(id)) {
        delete this.autoSpaces[id];
        spacesDirty = true;
      }
    }
    for (const id of Object.keys(this.autoTabs)) {
      if (!liveTabIds.has(id)) {
        delete this.autoTabs[id];
        tabsDirty = true;
      }
    }
    for (const id of Object.keys(this.llmTabs)) {
      if (!liveTabIds.has(id)) {
        delete this.llmTabs[id];
        llmDirty = true;
      }
    }
    for (const id of this.tabMeta.keys()) {
      if (!liveTabIds.has(id)) this.tabMeta.delete(id);
    }
    const panesByTab = new Map();
    for (const p of ps) {
      if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
      panesByTab.get(p.tab).push(p);
    }

    // 0. Enforce single lead tab per space & child agents in worker tabs (<= 4 splits).
    const leadTabBySpace = await this.enforceLeadTab(sp, ps, allTerms, termByAddr, paneByTerm, panesByTab, now);

    const spaceCwds = new Map(sp.map((s) => [s.id, spaceCwd(s, ps)]));
    const gitBySpace = new Map();
    await Promise.all(
      sp.map(async (s) => {
        const cwd = spaceCwds.get(s.id);
        gitBySpace.set(s.id, await this.resolveGit(s.machine ?? null, cwd, now));
      }),
    );

    // 1. Auto-name spaces (never overwrite manual space names).
    const spaceAutoAllowed = new Map();
    const spaceBaseDesired = new Map();
    for (const s of sp) {
      const manual = s.named && s.name !== this.autoSpaces[s.id];
      spaceAutoAllowed.set(s.id, !manual);
      const git = gitBySpace.get(s.id);
      if (git?.linked) {
        const qual = worktreeQualifier(git);
        spaceBaseDesired.set(s.id, truncateLabel(qual ? `${git.name} · ${qual}` : git.name, 36));
      } else if (git?.name) {
        spaceBaseDesired.set(s.id, git.name);
      } else {
        spaceBaseDesired.set(s.id, baseName(spaceCwds.get(s.id)) || "~");
      }
    }

    const spaceCounts = new Map();
    for (const s of sp) {
      const effective = spaceAutoAllowed.get(s.id) ? spaceBaseDesired.get(s.id) : s.name;
      spaceCounts.set(effective, (spaceCounts.get(effective) ?? 0) + 1);
    }

    const spaceSeen = new Map();
    for (const s of sp) {
      if (!spaceAutoAllowed.get(s.id)) continue;
      const git = gitBySpace.get(s.id);
      const base = spaceBaseDesired.get(s.id);
      const count = spaceCounts.get(base) ?? 0;
      const idx = (spaceSeen.get(base) ?? 0) + 1;
      spaceSeen.set(base, idx);

      let want = null;
      if (git?.linked) {
        want = count > 1 && idx > 1 ? `${base} (${idx})` : base;
      } else if (count > 1 && idx > 1) {
        const activeTab = (s.tabs ?? []).find((t) => t.active) ?? s.tabs?.[0];
        const hint = activeTab
          ? desiredTabBaseName({
              tab: activeTab,
              space: s,
              spaceGit: git,
              panesInTab: panesByTab.get(activeTab.id) ?? [],
              termByAddr,
            })
          : "";
        want = truncateLabel(hint && hint !== base ? `${base} · ${hint}` : `${base} (${idx})`, 36);
      } else if (s.named && s.name === this.autoSpaces[s.id]) {
        want = "";
      }

      if (want === null) continue;
      if (want === "") {
        if (s.named && this.canAct(`sp:${s.id}`, now)) {
          delete this.autoSpaces[s.id];
          spacesDirty = true;
          this.deps.run("space.rename", { id: s.id, name: "" });
        }
      } else if (s.name !== want && this.canAct(`sp:${s.id}`, now)) {
        this.autoSpaces[s.id] = want;
        spacesDirty = true;
        this.deps.run("space.rename", { id: s.id, name: want });
      }
    }

    // 2. Auto-name tabs per space (never overwrite manual tab names or lead).
    let llmCandidate = null;
    for (const s of sp) {
      const spaceGit = gitBySpace.get(s.id);
      const leadTabId = leadTabBySpace.get(s.id);
      const tabs = s.tabs ?? [];
      const manualNames = new Set();
      const autoTabsInSpace = [];

      for (const tab of tabs) {
        if (tab.id === leadTabId) {
          manualNames.add(LEAD_TAB_NAME);
          continue;
        }
        const placeholder = !tab.named || isPlaceholderTabName(tab.name);
        const ownedByAuto = tab.named && tab.name === this.autoTabs[tab.id];
        if (!placeholder && !ownedByAuto) {
          manualNames.add(tab.name);
          if (this.llmTabs[tab.id]) {
            delete this.llmTabs[tab.id];
            llmDirty = true;
          }
          continue;
        }
        autoTabsInSpace.push(tab);
      }

      const rawDesired = new Map();
      for (const tab of autoTabsInSpace) {
        const panesInTab = panesByTab.get(tab.id) ?? [];
        const info = classifyTabName({
          tab,
          space: s,
          spaceGit,
          panesInTab,
          termByAddr,
        });

        const llmEntry = this.llmTabs[tab.id];
        let chosen = info.base;
        if (llmEntry?.name && (llmEntry.pinned || info.source === "fallback")) {
          chosen = llmEntry.name;
        }
        if (chosen) rawDesired.set(tab.id, chosen);

        // Track lifecycle for automatic Tier 2 LLM naming on weak/fallback tabs.
        const meta = this.tabMeta.get(tab.id) ?? {
          firstSeenAt: now,
          lastStatus: tab.status ?? null,
          nextEligibleAt: now + AUTO_SETTLE_MS,
        };
        const settledTurn =
          meta.lastStatus === "working" && (tab.status === "done" || tab.status === "idle");
        meta.lastStatus = tab.status ?? null;
        this.tabMeta.set(tab.id, meta);

        if (info.source === "fallback" && info.lead?.terminal && !llmEntry?.pinned && !llmCandidate) {
          const neverNamed = !llmEntry?.name;
          const readyInitial = neverNamed && (settledTurn || now >= (meta.nextEligibleAt ?? 0));
          const readyRefresh =
            !neverNamed &&
            settledTurn &&
            now >= (meta.nextEligibleAt ?? 0) &&
            now - (llmEntry.at ?? 0) >= AUTO_REFRESH_COOLDOWN_MS;
          if (readyInitial || readyRefresh) {
            llmCandidate = { space: s, spaceGit, tab, lead: info.lead };
          }
        }
      }

      const used = new Set(manualNames);
      for (const tab of autoTabsInSpace) {
        const b = rawDesired.get(tab.id);
        if (!b) continue;
        let finalName = withConflictSuffix(b, 1, MAX_TAB_NAME_LEN);
        if (used.has(finalName)) {
          for (let n = 2; ; n++) {
            const candidate = withConflictSuffix(b, n, MAX_TAB_NAME_LEN);
            if (!used.has(candidate)) {
              finalName = candidate;
              break;
            }
          }
        }
        used.add(finalName);
        if (tab.name !== finalName && this.canAct(`tb:${tab.id}`, now)) {
          this.autoTabs[tab.id] = finalName;
          tabsDirty = true;
          this.deps.run("tab.rename", { id: tab.id, name: finalName });
        }
      }
    }

    // 3. Auto-label unnamed terminal splits (sets herdr.auto_name via hc label).
    for (const s of sp) {
      const spaceGit = gitBySpace.get(s.id);
      for (const tab of s.tabs ?? []) {
        const tabPanes = panesByTab.get(tab.id) ?? [];
        const labeled = tabPanes
          .filter((p) => p.terminal && termByAddr.has(p.terminal))
          .map((p) => ({
            id: p.pane,
            pane: p,
            term: termByAddr.get(p.terminal),
          }));

        const deduped = dedupeNames(labeled, (item) =>
          desiredSplitBaseLabel({
            pane: item.pane,
            term: item.term,
            space: s,
            spaceGit,
          }),
        );

        for (const item of labeled) {
          const want = deduped.get(item.id);
          if (!want) continue;
          const current = cleanTitle(item.term.labels?.["herdr.auto_name"] ?? "");
          if (current !== want && this.canAct(`term:${item.term.address}`, now)) {
            await this.deps.hc(["label", item.term.address, `herdr.auto_name=${want}`]).catch(() => null);
          }
        }
      }
    }

    if (spacesDirty) saveMap(this.storage, STORAGE_SPACES, this.autoSpaces);
    if (tabsDirty) saveMap(this.storage, STORAGE_TABS, this.autoTabs);
    if (llmDirty) saveMap(this.storage, STORAGE_LLM_TABS, this.llmTabs);
    return llmCandidate;
  }
}
