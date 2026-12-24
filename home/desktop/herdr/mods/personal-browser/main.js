import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, Input, InputState } from "gpui-base";
import { exec, appHome, theme, settings, layout, window } from "herdr";
import { readFile, writeFile, mkdir, unlink, readdir } from "fs/promises";
import { reconcileTaskSelection, resolvePopOutAction, resolveSubmitTarget } from "./state.js";

function find(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

function isBrowserPanelVisible() {
  const root = layout();
  const panel = find(root, "panel");
  const body = find(root, "panel-body");
  return Boolean(panel && !panel.hidden && body?.active === "browser");
}

function normalizeUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "about:blank";
  if (/^(https?|about):/i.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return `http://${s}`;
  if (/^\d{1,3}(?:\.\d{1,3}){3}(:\d+)?(\/|$)/.test(s)) return `http://${s}`;
  if (/^[^\s/]+\.[^\s]{2,}/.test(s)) return `https://${s}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(s)}`;
}

function mapKey(event) {
  const k = String(event?.key || "").toLowerCase();
  if (k === "enter" || k === "return") return "Enter";
  if (k === "escape") return "Escape";
  if (k === "tab") return event?.modifiers?.shift ? "Shift+Tab" : "Tab";
  if (k === "backspace") return "Backspace";
  if (k === "arrowleft" || k === "left") return "ArrowLeft";
  if (k === "arrowright" || k === "right") return "ArrowRight";
  if (k === "arrowup" || k === "up") return "ArrowUp";
  if (k === "arrowdown" || k === "down") return "ArrowDown";
  if (k === "pageup") return "PageUp";
  if (k === "pagedown") return "PageDown";
  return null;
}

const MAX_FRAME_AGE_MS = 5000;

export default class PersonalBrowser extends View {
  init(_props, cx) {
    this.tasks = [];
    this.knownTaskIds = null;
    this.selectedTaskId = null;
    this.selectedPage = "main";
    this.framePath = null;
    this.frameSeq = 0;
    this.imgSize = { width: 1280, height: 800 };
    this.loc = { url: "", title: "", width: 1280, height: 800 };
    this.lastDomSig = "";
    this.vpSize = null;
    this.busy = false;
    this.polling = false;
    this.lastPoll = 0;
    this.lastMetaAt = 0;
    this.lastShotAt = 0;
    this.error = "";
    this.urlFocused = false;
    this.pinnedTarget = null;
    this.lastSyncedUrl = "";
    this.scrollAccumY = 0;
    this.scrollTimer = null;
    this.reqId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    this.reqSeq = 0;
    this.selectionGen = 0;
    this.opSeq = 0;
    this.frameMeta = null;
    this.lastScreencastSeq = 0;
    this.ownedFrames = new Set();
    this.viewportFocus = cx.focus_handle();
    this.urlInput = InputState.new({ placeholder: "URL or search…", value: "" });
    // Clean up any stale preview/request files left over from a prior session.
    this.sweepStaleFiles();
    this.urlInput.on("focus", () => {
      this.urlFocused = true;
      this.pinnedTarget = this.selectedTaskId ? { task: this.selectedTaskId, page: this.selectedPage } : null;
    });
    this.urlInput.on("blur", () => {
      this.urlFocused = false;
      this.pinnedTarget = null;
    });
    this.urlInput.on("submit", (_e, cx) => {
      const raw = this.urlInput.value().trim();
      const pinned = this.pinnedTarget;
      this.pinnedTarget = null;
      this.urlFocused = false;
      if (raw) this.openUrl(raw, cx, false, pinned);
    });
    this.refreshTasks(cx, true);
    cx.timer.every(1200, (cx) => {
      if (!window()?.visible) return;
      const visible = isBrowserPanelVisible();
      const now = Date.now();
      if (!visible && now - this.lastPoll < 6000) return;
      this.tick(cx);
    });
  }

  visibleTasks() {
    return this.tasks.filter((t) => t.state !== "finished");
  }

  selectedTask() {
    return this.tasks.find((t) => t.task === this.selectedTaskId) || null;
  }

  async sweepStaleFiles() {
    try {
      const dir = `${appHome()}/data/personal-browser`;
      const entries = await readdir(dir);
      for (const name of entries) {
        if (/^(view|req)-.*\.(png|jpg|json)$/.test(name)) {
          await unlink(`${dir}/${name}`).catch(() => {});
        }
      }
    } catch {}
  }

  clearPreview(cx) {
    const had = this.framePath !== null || this.frameMeta !== null || this.loc.url !== "";
    this.framePath = null;
    this.frameMeta = null;
    this.lastScreencastSeq = 0;
    this.lastDomSig = "";
    this.lastShotAt = 0;
    this.loc = { url: "", title: "", width: 1280, height: 800 };
    for (const abs of this.ownedFrames) {
      unlink(abs).catch(() => {});
    }
    this.ownedFrames.clear();
    if (had && cx) cx.notify();
  }

  async runTaskWithInput(args, payload) {
    if (payload === null || payload === undefined) {
      return await exec("browser-task", args, { timeout: 25000 });
    }
    // Pass action payloads over stdin from a 0600 temp file (never in process argv).
    const dir = `${appHome()}/data/personal-browser`;
    await mkdir(dir, { recursive: true });
    const reqPath = `${dir}/req-${this.reqId}-${++this.reqSeq}.json`;
    await writeFile(reqPath, JSON.stringify(payload), { mode: 0o600 });
    try {
      return await exec(
        "sh",
        ["-c", 'f="$1"; shift; exec browser-task "$@" < "$f"', "bt", reqPath, ...args],
        { timeout: 25000 },
      );
    } finally {
      await unlink(reqPath).catch(() => {});
    }
  }

  async tick(cx) {
    if (this.polling || this.busy) return;
    await this.refreshTasks(cx, false);
    const task = this.selectedTask();
    if (!task || task.assistance || task.state !== "active") {
      this.clearPreview(cx);
      return;
    }
    if (!isBrowserPanelVisible()) return;
    const now = Date.now();
    if (now - this.lastMetaAt < 2200) return;
    await this.checkAndRefresh(task, cx, !this.framePath);
  }

  async refreshTasks(cx, initial = false) {
    if (this.polling) return;
    this.polling = true;
    this.lastPoll = Date.now();
    try {
      const res = await exec("browser-task", ["list"], { timeout: 6000 });
      if (res.code !== 0) return;
      const list = JSON.parse(res.stdout || "[]");
      const all = Array.isArray(list) ? list : [];
      const sigBefore = JSON.stringify(this.tasks);
      const next = reconcileTaskSelection({
        allTasks: all,
        prevKnown: this.knownTaskIds,
        selectedTaskId: this.selectedTaskId,
        selectedPage: this.selectedPage,
        urlFocused: this.urlFocused,
      });
      this.knownTaskIds = next.knownTaskIds;
      this.tasks = all;
      if (next.switched) {
        this.selectionGen++;
        this.clearPreview(null);
      }
      this.selectedTaskId = next.selectedTaskId;
      this.selectedPage = next.selectedPage;
      const cur = this.selectedTask();
      if (!cur || cur.assistance || cur.state !== "active") {
        if (this.framePath !== null || this.frameMeta !== null) {
          this.selectionGen++;
          this.clearPreview(null);
        }
      }
      if (initial || sigBefore !== JSON.stringify(this.tasks)) {
        cx.notify();
      }
    } catch {
    } finally {
      this.polling = false;
    }
  }

  syncUrlBar(url) {
    if (!url || this.urlFocused || url === this.lastSyncedUrl) return;
    this.lastSyncedUrl = url;
    this.urlInput.set_value(url);
  }

  async publishFrameBytes(bytes, ext, expected) {
    const dir = `${appHome()}/data/personal-browser`;
    await mkdir(dir, { recursive: true });
    const seq = ++this.frameSeq;
    const rel = `data/personal-browser/view-${this.reqId}-${seq}.${ext}`;
    const abs = `${appHome()}/${rel}`;
    await writeFile(abs, bytes, { mode: 0o600 });
    // Recheck identity, generation, and active state AFTER the final await.
    if (
      this.selectionGen !== expected.gen ||
      this.selectedTaskId !== expected.task ||
      this.selectedPage !== expected.page ||
      this.selectedTask()?.assistance ||
      this.selectedTask()?.state !== "active"
    ) {
      await unlink(abs).catch(() => {});
      return false;
    }
    this.ownedFrames.add(abs);
    // Keep relative path inside appHome() so gpui-kit image() always resolves it.
    this.framePath = rel;
    this.frameMeta = {
      task: expected.task,
      page: expected.page,
      gen: expected.gen,
      domSig: expected.domSig || "",
      cssWidth: expected.cssWidth,
      cssHeight: expected.cssHeight,
    };
    if (seq > 2) {
      for (const oldExt of ["png", "jpg"]) {
        const oldAbs = `${dir}/view-${this.reqId}-${seq - 2}.${oldExt}`;
        this.ownedFrames.delete(oldAbs);
        await unlink(oldAbs).catch(() => {});
      }
    }
    return true;
  }

  async publishFrameFromPath(srcPath, expected) {
    const bytes = await readFile(srcPath);
    const ext = srcPath.endsWith(".jpg") || srcPath.endsWith(".jpeg") ? "jpg" : "png";
    return this.publishFrameBytes(bytes, ext, expected);
  }

  async checkAndRefresh(task, cx, forceShot = false) {
    if (!task || task.assistance || task.state !== "active") return;
    const gen = this.selectionGen;
    const initTask = task.task;
    const initPage = this.selectedPage;
    this.lastMetaAt = Date.now();
    try {
      const metaRes = await this.runTaskWithInput(["action", initTask, "--page", initPage, "--timeout", "10"], {
        type: "evaluate",
        expression:
          "JSON.stringify({url:location.href,title:document.title,width:innerWidth,height:innerHeight,sx:Math.round(scrollX),sy:Math.round(scrollY),len:(document.body?.innerText||'').length,inputs:[...document.querySelectorAll('input,textarea,select')].slice(0,40).map(e=>(e.type==='password'?'*':(e.checked?'1':'0')+':'+(e.value||'').length)).join(',')})",
      });
      if (this.selectionGen !== gen || this.selectedTaskId !== initTask || this.selectedPage !== initPage || this.selectedTask()?.assistance) {
        return;
      }
      if (metaRes.code !== 0) return;
      const evalOut = JSON.parse(metaRes.stdout || "{}");
      const parsed = typeof evalOut.value === "string" ? JSON.parse(evalOut.value) : evalOut.value;
      if (!parsed || typeof parsed !== "object") return;
      this.loc = {
        url: parsed.url || this.loc.url,
        title: parsed.title || "",
        width: parsed.width || this.loc.width,
        height: parsed.height || this.loc.height,
      };
      this.syncUrlBar(this.loc.url);
      const sig = `${parsed.url}|${parsed.title}|${parsed.width}x${parsed.height}|${parsed.sx},${parsed.sy}|${parsed.len}|${parsed.inputs || ""}`;
      const stale = !this.lastShotAt || Date.now() - this.lastShotAt >= MAX_FRAME_AGE_MS;
      if (!forceShot && !stale && sig === this.lastDomSig && this.framePath) return;
      this.lastDomSig = sig;
      await this.captureScreenshot(task, cx, gen, initPage);
    } catch {}
  }

  async captureScreenshot(task, cx, gen = this.selectionGen, initPage = this.selectedPage) {
    if (!task || task.assistance || task.state !== "active") return;
    const initTask = task.task;
    // Prefer demand-driven broker screencast frames (zero screenshot file I/O) with clean fallback.
    const scRes = await this.runTaskWithInput(["screencast", initTask, "--page", initPage, "--mode", "frame"], null);
    if (
      this.selectionGen !== gen ||
      this.selectedTaskId !== initTask ||
      this.selectedPage !== initPage ||
      this.selectedTask()?.assistance
    ) {
      if (this.selectedTask()?.assistance && this.framePath !== null) {
        this.framePath = null;
        cx.notify();
      }
      return;
    }
    if (scRes.code === 0) {
      try {
        const sc = JSON.parse(scRes.stdout || "{}");
        const f = sc.frame;
        const freshSeq = f && typeof f.seq === "number" && f.seq > this.lastScreencastSeq;
        const sizeMatches =
          f &&
          (!this.loc.width ||
            !f.width ||
            (Math.abs(f.width - this.loc.width) <= 2 && Math.abs(f.height - this.loc.height) <= 2));
        if (freshSeq && sizeMatches && typeof f.data === "string" && f.data.length > 0) {
          const ok = await this.publishFrameBytes(Buffer.from(f.data, "base64"), "jpg", {
            gen,
            task: initTask,
            page: initPage,
            domSig: this.lastDomSig,
            cssWidth: f.width || this.loc.width,
            cssHeight: f.height || this.loc.height,
          });
          if (ok) {
            this.lastScreencastSeq = f.seq;
            this.lastShotAt = Date.now();
            if (f.width && f.height) {
              this.imgSize = { width: f.width, height: f.height };
            }
            this.error = "";
            cx.notify();
            return;
          }
        }
      } catch {}
    }
    const shotRes = await this.runTaskWithInput(["action", initTask, "--page", initPage, "--timeout", "12"], {
      type: "screenshot",
      full_page: false,
    });
    if (
      this.selectionGen !== gen ||
      this.selectedTaskId !== initTask ||
      this.selectedPage !== initPage ||
      this.selectedTask()?.assistance
    ) {
      if (this.selectedTask()?.assistance && this.framePath !== null) {
        this.clearPreview(cx);
      }
      return;
    }
    if (shotRes.code === 0) {
      const shot = JSON.parse(shotRes.stdout || "{}");
      if (shot.path) {
        const ok = await this.publishFrameFromPath(shot.path, {
          gen,
          task: initTask,
          page: initPage,
          domSig: this.lastDomSig,
          cssWidth: shot.css_width || shot.width || this.loc.width,
          cssHeight: shot.css_height || shot.height || this.loc.height,
        });
        if (ok) {
          this.lastShotAt = Date.now();
          if (shot.width && shot.height) this.imgSize = { width: shot.width, height: shot.height };
          this.error = "";
          cx.notify();
        }
      }
    }
  }

  openUrl(raw, cx, forceNew = false, pinnedTarget = undefined) {
    const url = normalizeUrl(raw);
    const decision = resolveSubmitTarget({
      tasks: this.tasks,
      pinnedTarget,
      selectedTaskId: this.selectedTaskId,
      selectedPage: this.selectedPage,
      forceNew,
    });
    const opId = ++this.opSeq;
    this.busy = true;
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (decision.mode === "navigate") {
          const res = await this.runTaskWithInput(["action", decision.task, "--page", decision.page, "--timeout", "25"], {
            type: "navigate",
            url,
          });
          if (this.opSeq !== opId) return;
          if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Navigation failed");
          const targetTask = this.tasks.find((t) => t.task === decision.task);
          this.selectionGen++;
          this.selectedTaskId = decision.task;
          this.selectedPage = decision.page;
          this.clearPreview(null);
          if (targetTask) await this.checkAndRefresh(targetTask, cx, true);
        } else {
          // Start task without putting the private URL in argv, then navigate over stdin.
          const res = await exec("browser-task", ["start", "development", "--label", "Herdr browser"], { timeout: 25000 });
          if (this.opSeq !== opId) return;
          if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Could not start browser task");
          const created = JSON.parse(res.stdout || "{}");
          const navRes = await this.runTaskWithInput(["action", created.task, "--page", "main", "--timeout", "25"], {
            type: "navigate",
            url,
          });
          if (this.opSeq !== opId) return;
          if (navRes.code !== 0) throw new Error(navRes.stderr || navRes.stdout || "Navigation failed");
          this.selectionGen++;
          this.selectedTaskId = created.task;
          this.selectedPage = "main";
          this.clearPreview(null);
          await this.refreshTasks(cx, true);
          const fresh = this.selectedTask();
          if (fresh && this.opSeq === opId) await this.checkAndRefresh(fresh, cx, true);
        }
      } catch (e) {
        if (this.opSeq === opId) this.error = String(e?.message || e).slice(0, 220);
      } finally {
        if (this.opSeq === opId) {
          this.busy = false;
          cx.notify();
        }
      }
    });
  }

  fitViewport(cx) {
    const task = this.selectedTask();
    if (!task || task.state !== "active" || task.assistance || !this.vpSize || this.busy) return;
    const initTask = task.task;
    const initPage = this.selectedPage;
    const opId = ++this.opSeq;
    const zoom = settings()?.zoom || 1;
    const w = Math.max(360, Math.min(1600, Math.round(this.vpSize.width / zoom - 12)));
    const h = Math.max(400, Math.min(1600, Math.round(this.vpSize.height / zoom - 12)));
    this.busy = true;
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await this.runTaskWithInput(["action", initTask, "--page", initPage, "--timeout", "12"], {
          type: "viewport",
          width: w,
          height: h,
        });
        if (this.opSeq !== opId) return;
        if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Viewport resize failed");
        await this.checkAndRefresh(task, cx, true);
      } catch (e) {
        if (this.opSeq === opId) this.error = String(e?.message || e).slice(0, 220);
      } finally {
        if (this.opSeq === opId) {
          this.busy = false;
          cx.notify();
        }
      }
    });
  }

  launchAssist(cx) {
    const task = this.selectedTask();
    if (!task || this.busy) return;
    this.busy = true;
    this.error = "";
    this.framePath = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (task.state !== "active") {
          const res = await exec("browser-task", ["resume", task.task], { timeout: 10000 });
          if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Could not resume task");
        }
        const res = await exec(
          "browser-task",
          ["assist", task.task, "--page", this.selectedPage, "--prompt", "Interact with the page, then return control to the agent."],
          { timeout: 10000 },
        );
        if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Could not open Browser assistance");
        await this.refreshTasks(cx, true);
      } catch (e) {
        this.error = String(e?.message || e).slice(0, 220);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  popOutWindow(cx) {
    if (this.busy) return;
    const task = this.selectedTask();
    const plan = resolvePopOutAction({ task, page: this.selectedPage });
    if (plan.kind === "blocked") {
      this.error = plan.reason;
      cx.notify();
      return;
    }
    this.busy = true;
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (plan.kind === "show") {
          const res = await exec("browser-task", ["show", plan.task, "--page", plan.page], { timeout: 10000 });
          if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Could not show browser window");
        } else {
          const res = await exec("agent-browser-toggle", ["accounts"], { timeout: 10000 });
          if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Could not toggle Accounts Browser");
        }
        await this.refreshTasks(cx, true);
      } catch (e) {
        this.error = String(e?.message || e).slice(0, 220);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  queueScroll(dy, cx) {
    this.scrollAccumY += dy;
    if (this.scrollTimer) return;
    this.scrollTimer = cx.timer.after(90, (cx) => {
      const deltaY = Math.max(-1200, Math.min(1200, Math.round(this.scrollAccumY)));
      this.scrollAccumY = 0;
      this.scrollTimer = null;
      if (Math.abs(deltaY) < 2) return;
      const task = this.selectedTask();
      if (!task || task.state !== "active" || task.assistance) return;
      this.runTaskWithInput(["action", task.task, "--page", this.selectedPage, "--timeout", "10"], {
        type: "scroll",
        x: 0,
        y: deltaY,
      })
        .then(() => this.checkAndRefresh(task, cx, true))
        .catch(() => {});
    });
  }

  selectTask(task, cx) {
    if (task.task === this.selectedTaskId) return;
    cx.spawn(async (cx) => {
      this.selectionGen++;
      this.selectedTaskId = task.task;
      const pageNames = Object.keys(task.pages || {});
      this.selectedPage = pageNames.includes("main") ? "main" : (pageNames[0] || "main");
      this.framePath = null;
      this.lastDomSig = "";
      this.loc = { url: "", title: "", width: 1280, height: 800 };
      this.error = "";
      if (task.state === "active" && !task.assistance) await this.checkAndRefresh(task, cx, true);
      cx.notify();
    });
  }

  runHistoryAction(kind, cx) {
    const task = this.selectedTask();
    if (!task || task.state !== "active" || task.assistance || this.busy) return;
    this.busy = true;
    this.error = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await this.runTaskWithInput(["action", task.task, "--page", this.selectedPage, "--timeout", "20"], {
          type: kind,
        });
        if (res.code !== 0) throw new Error(res.stderr || res.stdout || `${kind} failed`);
        await this.checkAndRefresh(task, cx, true);
      } catch (e) {
        this.error = String(e?.message || e).slice(0, 220);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  iconButton(t, id, iconName, tip, action, disabled = false) {
    return div()
      .id(id)
      .size(26)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_color(disabled ? t.dim : t.muted)
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action))
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .child(svg(`mods/personal-browser/${iconName}.svg`).size(13.5));
  }

  pillButton(t, id, label, action, accent = false, disabled = false) {
    return div()
      .id(id)
      .px(7)
      .h(22)
      .flex_none()
      .flex()
      .items_center()
      .rounded(5)
      .text_size(11)
      .bg(accent ? t.accent : t.raised)
      .text_color(disabled ? t.dim : accent ? t.accent_foreground : t.foreground)
      .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(accent ? t.accent : t.hover)).on_click(action))
      .child(label);
  }

  render(cx) {
    const t = theme();
    const task = this.selectedTask();
    const shownTasks = this.visibleTasks();
    const inHandoff = Boolean(task?.assistance);
    const active = Boolean(task && task.state === "active" && !inHandoff);
    const pages = Object.keys(task?.pages || {});
    const zoom = settings()?.zoom || 1;
    const availW = this.vpSize ? Math.max(160, this.vpSize.width / zoom - 8) : 360;
    const availH = this.vpSize ? Math.max(160, this.vpSize.height / zoom - 8) : 600;
    const imgW0 = this.imgSize.width || this.loc.width || 1280;
    const imgH0 = this.imgSize.height || this.loc.height || 800;
    const scale = Math.min(availW / imgW0, availH / imgH0);
    const dispW = Math.max(120, Math.floor(imgW0 * scale));
    const dispH = Math.max(100, Math.floor(imgH0 * scale));

    return v_flex()
      .id("personal-browser")
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.surface)
      .text_color(t.foreground)
      // Top URL / control bar (fixed height, never grows vertically)
      .child(
        h_flex()
          .h(38)
          .flex_none()
          .px(8)
          .gap(3)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .when(active, (el) =>
            el
              .child(this.pillButton(t, "br-back", "←", (_e, cx) => this.runHistoryAction("back", cx), false, this.busy))
              .child(this.pillButton(t, "br-fwd", "→", (_e, cx) => this.runHistoryAction("forward", cx), false, this.busy)),
          )
          .child(
            this.iconButton(
              t,
              "br-reload",
              "refresh-cw",
              "Reload",
              (_e, cx) => {
                if (active) this.runHistoryAction("reload", cx);
                else this.refreshTasks(cx, true);
              },
              this.busy,
            ),
          )
          .child(
            Input.new(this.urlInput)
              .flex_1()
              .min_w(0)
              .h(26)
              .px(8)
              .rounded(6)
              .bg(t.background)
              .border_1()
              .border_color(t.border)
              .text_size(12),
          )
          .child(
            this.iconButton(
              t,
              "br-new",
              "plus",
              "New browser task",
              (_e, cx) => this.openUrl("about:blank", cx, true),
              this.busy,
            ),
          )
          .when(active, (el) => el.child(this.pillButton(t, "br-fit", "Fit", (_e, cx) => this.fitViewport(cx), false, this.busy)))
          .when(Boolean(this.loc.url && this.loc.url !== "about:blank" && !inHandoff), (el) =>
            el.child(
              this.iconButton(t, "br-open-ext", "external-link", "Open in default browser", () => {
                if (this.loc.url) cx.open_url(this.loc.url);
              }),
            ),
          )
          .when(Boolean(task) && task.state !== "active" && !inHandoff, (el) =>
            el.child(
              this.pillButton(
                t,
                "br-resume",
                "Resume",
                (_e, cx) => {
                  cx.spawn(async (cx) => {
                    await exec("browser-task", ["resume", task.task], { timeout: 10000 });
                    await this.refreshTasks(cx, true);
                    const fresh = this.selectedTask();
                    if (fresh && !fresh.assistance) await this.checkAndRefresh(fresh, cx, true);
                  });
                },
                true,
              ),
            ),
          )
          .when(Boolean(task) && !inHandoff, (el) =>
            el.child(this.pillButton(t, "br-assist", "Assist", (_e, cx) => this.launchAssist(cx), false, this.busy)),
          )
          .when(!task || task.profile === "accounts", (el) =>
            el.child(this.pillButton(t, "br-chromium", "Chromium", (_e, cx) => this.popOutWindow(cx), false, this.busy)),
          ),
      )
      // Task strip (active + kept tasks only, fixed compact height)
      .when(shownTasks.length > 0, (el) =>
        el.child(
          h_flex()
            .h(30)
            .flex_none()
            .px(8)
            .gap(4)
            .items_center()
            .bg(t.chrome)
            .border_b(1)
            .border_color(t.border)
            .overflow_x_scrollbar()
            .children(
              shownTasks.map((item) => {
                const isSel = item.task === task?.task;
                const dot = item.assistance ? t.blocked : item.state === "active" ? t.done : t.working;
                return h_flex()
                  .id(`br-task-${item.task}`)
                  .h(22)
                  .px(7)
                  .gap(5)
                  .items_center()
                  .rounded(5)
                  .max_w(180)
                  .flex_none()
                  .cursor_pointer()
                  .bg(isSel ? t.surface : t.chrome)
                  .text_color(isSel ? t.foreground : t.muted)
                  .hover((s) => s.bg(isSel ? t.surface : t.hover).text_color(t.foreground))
                  .tooltip(`${item.profile} · ${item.assistance ? "assistance" : item.state}: ${item.label}`)
                  .on_click((_e, cx) => this.selectTask(item, cx))
                  .child(div().size(6).rounded(3).flex_none().bg(dot))
                  .child(div().flex_1().min_w(0).truncate().text_size(11).child(item.label || item.profile));
              }),
            )
            .when(pages.length > 1, (el2) =>
              el2.children(
                pages.map((pName) =>
                  div()
                    .id(`br-page-${pName}`)
                    .px(5)
                    .h(20)
                    .flex_none()
                    .flex()
                    .items_center()
                    .rounded(4)
                    .text_size(10.5)
                    .cursor_pointer()
                    .bg(pName === this.selectedPage ? t.accent : t.raised)
                    .text_color(pName === this.selectedPage ? t.accent_foreground : t.muted)
                    .on_click((_e, cx) => {
                      this.selectionGen++;
                      this.selectedPage = pName;
                      this.framePath = null;
                      this.frameMeta = null;
                      cx.notify();
                      if (task?.state === "active" && !task.assistance) this.checkAndRefresh(task, cx, true);
                    })
                    .child(pName),
                ),
              ),
            ),
        ),
      )
      // Error banner
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .flex_none()
            .mx(8)
            .mt(6)
            .px(8)
            .py(6)
            .rounded(6)
            .bg(t.raised)
            .text_size(11.5)
            .text_color(t.blocked)
            .child(this.error),
        ),
      )
      // Main viewport (gets all remaining vertical space)
      .child(
        v_flex()
          .id("br-viewport-wrap")
          .flex_1()
          .min_w(0)
          .min_h(0)
          .p(4)
          .items_center()
          .justify_center()
          .bg(t.background)
          .on_size_change((size, cx) => {
            if (!this.vpSize || Math.abs(this.vpSize.width - size.width) >= 6 || Math.abs(this.vpSize.height - size.height) >= 6) {
              this.vpSize = size;
              cx.notify();
            }
          })
          .child(
            active && !inHandoff && this.framePath
              ? div()
                  .id("br-viewport")
                  .w(dispW)
                  .h(dispH)
                  .border_1()
                  .border_color(this.viewportFocus.is_focused() ? t.accent : t.border)
                  .cursor_pointer()
                  .track_focus(this.viewportFocus)
                  .on_mouse_down("left", (e, cx) => {
                    cx.stop_propagation();
                    this.viewportFocus.focus();
                    const fm = this.frameMeta;
                    const lx = e?.local_position?.x;
                    const ly = e?.local_position?.y;
                    if (
                      task?.profile === "development" &&
                      active &&
                      !this.busy &&
                      fm &&
                      fm.task === task.task &&
                      fm.page === this.selectedPage &&
                      fm.gen === this.selectionGen &&
                      fm.domSig === this.lastDomSig &&
                      lx >= 0 &&
                      ly >= 0 &&
                      lx < dispW &&
                      ly < dispH &&
                      dispW > 0 &&
                      dispH > 0
                    ) {
                      const vx = (lx / dispW) * (fm.cssWidth || this.loc.width || imgW0);
                      const vy = (ly / dispH) * (fm.cssHeight || this.loc.height || imgH0);
                      const opId = ++this.opSeq;
                      this.busy = true;
                      cx.notify();
                      cx.spawn(async (cx) => {
                        try {
                          const res = await this.runTaskWithInput(["action", fm.task, "--page", fm.page, "--timeout", "10"], {
                            type: "click",
                            x: vx,
                            y: vy,
                          });
                          if (this.opSeq !== opId) return;
                          if (res.code !== 0) throw new Error(res.stderr || res.stdout || "Click failed");
                          await this.checkAndRefresh(task, cx, true);
                        } catch (err) {
                          if (this.opSeq === opId) this.error = String(err?.message || err).slice(0, 220);
                        } finally {
                          if (this.opSeq === opId) {
                            this.busy = false;
                            cx.notify();
                          }
                        }
                      });
                      return;
                    }
                    this.launchAssist(cx);
                  })
                  .on_scroll_wheel((e, cx) => {
                    this.queueScroll(-(e.delta?.y ?? 0), cx);
                  })
                  .on_key_down((e, cx) => {
                    if (!active || !this.viewportFocus.is_focused() || this.busy) return;
                    const key = mapKey(e);
                    if (!key) return;
                    cx.stop_propagation();
                    this.busy = true;
                    cx.notify();
                    cx.spawn(async (cx) => {
                      try {
                        await this.runTaskWithInput(["action", task.task, "--page", this.selectedPage, "--timeout", "10"], {
                          type: "key",
                          key,
                        });
                        await this.checkAndRefresh(task, cx, true);
                      } finally {
                        this.busy = false;
                        cx.notify();
                      }
                    });
                  })
                  .child(image(this.framePath).w(dispW).h(dispH))
              : v_flex()
                  .p(24)
                  .gap(10)
                  .items_center()
                  .child(svg("mods/personal-browser/globe.svg").size(28).text_color(inHandoff ? t.blocked : t.accent))
                  .child(
                    div()
                      .text_size(14)
                      .font_semibold()
                      .child(inHandoff ? "Browser assistance active" : task ? (task.label || "Browser task") : "Agent Browser"),
                  )
                  .child(
                    div()
                      .text_size(12)
                      .text_color(t.muted)
                      .text_center()
                      .child(
                        inHandoff
                          ? "Preview paused during private Browser assistance. Complete or cancel in the assistance window to resume."
                          : task && task.state !== "active"
                            ? `This ${task.profile} task is ${task.state}. Click Resume to view or Assist to interact.`
                            : "Enter a URL above to open a development page, or let an agent drive `browser-task`.",
                      ),
                  ),
          ),
      )
      // Status footer (fixed compact height)
      .child(
        h_flex()
          .h(28)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .bg(t.chrome)
          .border_t(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(t.dim)
          .child(div().size(6).rounded(3).flex_none().bg(inHandoff ? t.blocked : active ? t.done : t.dim))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .child(
                inHandoff
                  ? `Private handoff active · ${task?.label}`
                  : task
                    ? `${task.profile} (${task.state}) · ${this.loc.title || task.label}`
                    : "No browser tasks",
              ),
          )
          .when(active, (el) =>
            el.child(
              this.pillButton(
                t,
                "br-finish",
                "Finish",
                (_e, cx) => {
                  cx.spawn(async (cx) => {
                    await exec("browser-task", ["finish", task.task], { timeout: 10000 });
                    this.framePath = null;
                    this.lastDomSig = "";
                    await this.refreshTasks(cx, true);
                  });
                },
                false,
                this.busy,
              ),
            ),
          ),
      );
  }
}
