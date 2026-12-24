// Spaces sidebar with Gruvbox-harmonized avatars, fast ref-only worktree
// grouping, and quiet fleet status rollup dots (blocked, working, done).

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, layout } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const rowHeight = ({ tree }) => (tree ? 30 : 38);
const RAIL_CELL = 32;
const railCell = (el) => h_flex().flex_none().justify_center().child(el);
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
const FALLBACK = 60000;

// Gruvbox-harmonized pod LED accents paired with the embossed pod SVG ramps.
const POD_RAMPS = new Set(["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"]);
const POD_LED = {
  ansi6: "#99f6e4",
  ansi3: "#fabd2f",
  ansi4: "#93c5fd",
  ansi5: "#d8b4fe",
  ansi2: "#b8f2c2",
  ansi1: "#fdba74",
};
const POD_CHASSIS = ["folder", "wedge", "folder", "deck", "slab"];

function hashName(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function podSpec(w, colorKey) {
  const h = hashName(w.name || w.id || "");
  const chassis = w.name === "~" ? "folder" : POD_CHASSIS[h % POD_CHASSIS.length];
  const ramp = POD_RAMPS.has(colorKey) ? colorKey : "ansi6";
  return { chassis, ramp, led: POD_LED[ramp], phaseOffset: (h % 5) * 240 };
}

export function glyph(status) {
  if (status === "blocked" || status === "done" || status === "working") return "●";
  return "·";
}

export function tone(t, status) {
  return t[status] ?? t.dim;
}

export default class PersonalSpaces extends View {
  init(_props, cx) {
    this.git = {};
    this.checked = {};
    this.unsure = new Set();
    this.pending = new Set();
    this.busy = {};
    this.ready = {};
    this.at = {};
    this.watching = new Set();
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.machines = [];
    this.reconnecting = JSON.parse(localStorage.getItem("machines.reconnecting") ?? "{}");
    for (const state of Object.values(this.reconnecting)) state.busy = false;
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    this.refreshMachines(cx);
    cx.timer.every(15000, (cx) => {
      if (window()?.visible) this.refreshMachines(cx);
    });
    cx.timer.every(1000, (cx) => {
      if (window()?.visible) this.checkNew(cx);
    });
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id)) || this.orderingDue(now)) cx.notify();
  }

  due(now, sp, ps) {
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window()?.active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
      } catch {}
      cx.notify();
    });
  }

  rebuilt(machine) {
    return machine?.state === "unreachable" && /^a different core answers there \("[^"]+"\)$/.test(machine.why ?? "");
  }

  reconnect(machine, cx) {
    const name = machine.name;
    if (this.reconnecting[name]?.busy) return;
    const state = (this.reconnecting[name] ??= { machine, removed: false });
    state.busy = true;
    state.error = null;
    localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const ask = async (args) => {
          const r = await hc([...args, "--json"]);
          if (r.code !== 0) {
            let error;
            try {
              error = JSON.parse(r.stdout || r.stderr).error?.message;
            } catch {}
            throw new Error(error || r.stderr || r.stdout || "Couldn't connect.");
          }
        };
        if (!state.removed) {
          await ask(["machine", "rm", name]);
          state.removed = true;
          localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
        }
        const args = ["machine", "add"];
        if (machine.via) args.push("--via", machine.target);
        else args.push(machine.target);
        args.push("--name", name);
        if (machine.session) args.push("--session", machine.session);
        if (machine.temporary) args.push("--temp");
        await ask(args);
        this.folded.delete(name);
        localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
        delete this.reconnecting[name];
      } catch (e) {
        state.error = String(e.message ?? e);
        state.busy = false;
      }
      localStorage.setItem("machines.reconnecting", JSON.stringify(this.reconnecting));
      this.refreshMachines(cx);
      cx.notify();
    });
  }

  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const batch = [...this.pending];
        this.pending.clear();
        await Promise.all(batch.map((key) => this.check(key, cx)));
      }
      const used = new Set(
        Object.values(this.git)
          .filter(Boolean)
          .map((g) => JSON.parse(g.repo))
          .filter(([on]) => !on)
          .map(([, repo]) => repo),
      );
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      cx.notify();
    });
  }

  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      const [r, common] = await Promise.all([
        exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel"], { cwd, on }),
        exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, on }),
      ]);
      if (r.code !== 0 || common.code !== 0) {
        if (!/not a git repository/i.test(r.code !== 0 ? r.stderr : common.stderr)) this.unsure.add(key);
        this.git[key] = null;
        return;
      }
      const top = r.stdout.replace(/\n$/, "");
      const repo = common.stdout.replace(/\n$/, "");
      const [branch, counts] = await Promise.all([
        exec("git", ["symbolic-ref", "-q", "HEAD"], { cwd, on }),
        exec("git", ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { cwd, on }),
      ]);
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const [ahead, behind] = counts.code === 0 ? counts.stdout.trim().split(/\s+/).map(Number) : [0, 0];
      const info = {
        name,
        branch: branch.code === 0 ? branch.stdout.trim().replace(/^refs\/heads\//, "") : "(detached)",
        ahead,
        behind,
        repo: JSON.stringify([on, repo]),
        linked: repo !== `${top}/.git`,
      };
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch {
        this.watching.delete(repo);
      }
    });
  }

  menu(w) {
    openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  orderingDue(now) {
    return (
      this.ordering &&
      now - this.ordering.at >= 1000 &&
      this.ordering.machines.every((name) => machines().some((m) => m.name === name && m.layout === "ready"))
    );
  }

  ordered() {
    const sp = spaces();
    const ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null }));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set();
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    const order = sp.map((w) => w.id);
    const target = out.map((r) => r.w.id);
    const key = JSON.stringify([order, target, machines()]);
    if (order.every((id, i) => id === target[i])) {
      this.ordering = null;
    } else if (this.ordering?.key !== key || this.orderingDue(Date.now())) {
      const moved = new Set();
      this.ordering = { key, at: Date.now(), machines: [] };
      for (let i = 0; i < out.length; i++) {
        const from = order.indexOf(out[i].w.id);
        if (from === i) continue;
        run("space.move", { id: out[i].w.id, index: i + 1 });
        moved.add(out[i].w.machine ?? null);
        order.splice(i, 0, order.splice(from, 1)[0]);
      }
      this.ordering.machines = [...moved];
    }
    return out.filter((r) => this.shown.has(r.w.id));
  }

  statusDot(w, t) {
    if (w.status === "blocked") {
      return h_flex()
        .size(13)
        .flex_none()
        .rounded(7)
        .bg(t.blocked + "26")
        .items_center()
        .justify_center()
        .child(div().size(6.5).rounded(4).bg(t.blocked));
    }
    if (w.status === "working") {
      return svg("mods/personal-spaces/spinner.svg").size(11.5).flex_none().text_color(t.working).spin(900);
    }
    if (w.status === "done") {
      return div().size(6.5).mx(2).flex_none().rounded(4).bg(t.done);
    }
    return null;
  }

  grouped(t, collapsed) {
    const rows = this.ordered();
    const draw = (r) => (collapsed ? this.compact(r, t) : this.row(r, t));
    const remote = [
      ...new Set([...rows.map((r) => r.w.machine).filter(Boolean), ...this.machines.map((m) => m.name), ...Object.keys(this.reconnecting)]),
    ].sort();
    const loading = (m) => {
      const l = machines().find((k) => k.name === m)?.layout;
      return (
        l === "loading" ||
        (!l && this.machines.some((k) => k.name === m && k.state === "connected")) ||
        spaces().some((s) => (s.machine ?? null) === m && !this.shown.has(s.id))
      );
    };
    const loadingRow = (m) =>
      h_flex()
        .id(`machine-loading-${m ?? "local"}`)
        .h(28)
        .flex_none()
        .px(collapsed ? 0 : 8)
        .items_center()
        .when(collapsed, (el) => el.justify_center())
        .text_size(12)
        .text_color(t.dim)
        .child(collapsed ? "…" : "Loading…");
    if (!remote.length) return loading(null) && !rows.length ? [loadingRow(null)] : rows.map(draw);
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const repair = this.reconnecting[m];
      const machine = this.machines.find((k) => k.name === m) ?? repair?.machine;
      const connected = !m || machine?.state === "connected";
      const rebuilt = this.rebuilt(machine) || !!repair;
      const login = machine?.state === "needs_login" ? `hc machine login ${m}` : null;
      const folded = this.folded.has(m);
      const machineIcon = svg(`mods/personal-spaces/${m ? "server" : "monitor"}.svg`).size(13).flex_none();
      const badge = div().absolute().right(-3).bottom(-2).size(6).rounded(3).border_1().border_color(t.chrome).bg(connected ? t.ansi2 : t.dim);
      const head = h_flex()
        .id(`machine-${m ?? "local"}`)
        .h(26)
        .flex_none()
        .px(collapsed ? 0 : 8)
        .gap(7)
        .items_center()
        .text_size(11)
        .text_color(t.dim)
        .when(collapsed, (el) =>
          el
            .mt(4)
            .w(RAIL_CELL)
            .justify_center()
            .rounded(6)
            .tooltip(
              login
                ? `${m} needs a login: run ${login}. Click for Copy.`
                : m
                  ? `${m} · ${connected ? "connected" : (machine?.state ?? "asleep").replace(/_/g, " ")}`
                  : "This computer",
            ),
        )
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => {
          if (collapsed && login) {
            run("app.settings", { section: "machines" });
            return;
          }
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .when(!collapsed, (el) => el.child(machineIcon))
        .when(collapsed, (el) => el.child(div().relative().flex_none().child(machineIcon).when(Boolean(m), (b) => b.child(badge))))
        .when(!collapsed, (el) =>
          el
            .child(div().flex_1().truncate().child(m ?? "This computer"))
            .when(!connected && !rebuilt && !login, (sub) => sub.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
            .when(rebuilt, (sub) =>
              sub.child(
                h_flex()
                  .flex_none()
                  .gap(3)
                  .items_center()
                  .child(div().max_w(140).truncate().child(repair?.error || "rebuilt ·"))
                  .child(
                    div()
                      .id(`machine-connect-${m}`)
                      .text_color(repair?.error ? t.blocked : t.muted)
                      .hover((s) => s.text_color(t.foreground))
                      .tooltip(repair?.error || "This machine was rebuilt or replaced. Click to connect to the new one.")
                      .on_click((_e, cx) => {
                        cx.stop_propagation();
                        this.reconnect(machine, cx);
                      })
                      .child(repair?.busy ? "Connecting…" : "Connect"),
                  ),
              ),
            )
            .when(connected, (sub) =>
              sub.child(
                div()
                  .id(`machine-add-${m ?? "local"}`)
                  .flex_none()
                  .px(4)
                  .rounded(4)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    run("space.new", { machine: m ?? "" });
                  })
                  .child("+"),
              ),
            )
            .child(div().size(6).rounded(3).flex_none().bg(connected ? t.ansi2 : t.dim))
            .child(svg(`mods/personal-spaces/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none()),
        );
      const empty = h_flex()
        .id(`machine-new-${m ?? "local"}`)
        .h(28)
        .flex_none()
        .px(collapsed ? 0 : 8)
        .gap(7)
        .items_center()
        .rounded(7)
        .text_size(12)
        .text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => run("space.new", { machine: m ?? "" }))
        .when(collapsed, (el) =>
          el
            .w(RAIL_CELL)
            .rounded(6)
            .justify_center()
            .tooltip(`New space on ${m ?? "this computer"}`)
            .child(
              h_flex().size(18).rounded(5).border_1().border_color(t.dim).items_center().justify_center().child(svg("mods/personal-spaces/plus.svg").size(10)),
            ),
        )
        .when(!collapsed, (el) => el.child(svg("mods/personal-spaces/plus.svg").size(12)).child("New space there"));
      if (!collapsed && rebuilt) return [head];
      const cell = collapsed ? railCell : (el) => el;
      const guidance =
        !collapsed && login
          ? [
              v_flex()
                .px(8)
                .pb(6)
                .gap(3)
                .flex_none()
                .child(div().text_size(11).text_color(t.blocked).child("needs a login: run"))
                .child(
                  h_flex()
                    .gap(5)
                    .items_center()
                    .child(div().flex_1().min_w(0).truncate().tooltip(login).text_size(11).text_color(t.muted).child(login))
                    .child(
                      div()
                        .id(`machine-login-copy-${m}`)
                        .flex_none()
                        .px(5)
                        .py(2)
                        .rounded(4)
                        .text_size(11)
                        .text_color(t.foreground)
                        .bg(t.raised)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          cx.stop_propagation();
                          cx.write_to_clipboard(login);
                          this.copiedLogin = login;
                          cx.notify();
                        })
                        .child(this.copiedLogin === login ? "Copied" : "Copy"),
                    ),
                ),
            ]
          : [];
      return [cell(head), ...guidance, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : cell(empty)])];
    });
  }

  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const same = (a) =>
      a.toLowerCase() === name.toLowerCase() ||
      name
        .toLowerCase()
        .split("·")
        .some((part) => part.trim() === a.toLowerCase());
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const whereText = [repo, branch].filter(Boolean).join(" · ");
    return h_flex()
      .flex_1()
      .min_w(0)
      .gap(5)
      .justify_end()
      .items_center()
      .text_size(11.5)
      .text_color(t.dim)
      .when(Boolean(whereText), (el) => el.child(div().min_w(0).truncate().child(whereText)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`↑${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`↓${g.behind}`)));
  }

  row({ w, i, g, tree }, t) {
    const on = w.active;
    const fromIndex = this.pressed === null ? -1 : spaces().findIndex((s) => s.id === this.pressed);
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const dot = this.statusDot(w, t);
    return v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      .h(rowHeight({ tree }))
      .flex_none()
      .justify_center()
      .rounded(7)
      .cursor_pointer()
      .when(on, (el) =>
        el
          .bg(t.selected)
          .child(div().absolute().left(2).top(8).bottom(8).w(2.5).rounded(2).bg(t.accent)),
      )
      .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
      .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) =>
        el.child(
          div()
            .absolute()
            .left(0)
            .right(0)
            .h(2)
            .bg(t.accent)
            .when(fromIndex < i, (line) => line.bottom(0))
            .when(fromIndex > i, (line) => line.top(0)),
        ),
      )
      .on_mouse_down("left", () => {
        this.pressed = w.id;
        this.over = w.id;
      })
      .on_mouse_move((_e, cx) => {
        const source = spaces().find((s) => s.id === this.pressed);
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? w.id : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === w.id && from !== w.id) {
          const index = spaces().findIndex((s) => s.id === w.id);
          if (index !== -1) run("space.move", { id: from, index: index + 1 });
        } else if (from === w.id) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(
        h_flex()
          .gap(tree ? 8 : 10)
          .items_center()
          .when(Boolean(tree), (el) => el.pl(26).child(svg("mods/personal-spaces/branch.svg").size(13).text_color(t.dim)))
          .when(!tree, (el) => el.child(this.spacePod(w, color, 28)))
          .child(
            div()
              .flex_shrink(0)
              .max_w(145)
              .truncate()
              .when(on, (el) => el.font_medium())
              .text_color(on ? t.foreground : t.muted)
              .child(w.name),
          )
          .child(g ? this.gitTail(g, tree, w.name, t) : div().flex_1())
          .when(Boolean(dot), (el) => el.child(dot)),
      );
  }

  spacePod(w, colorKey, size = 28) {
    const { chassis, ramp, led, phaseOffset } = podSpec(w, colorKey);
    const s = size / 28;
    const working = w.status === "working";
    const blocked = w.status === "blocked";
    const done = w.status === "done";
    const eyeColor = blocked ? "#ff6b6b" : done ? "#b8bb26" : led;
    const slitY = (chassis === "wedge" ? 13.88 : 15.34) * s;
    const period = working ? 1350 : 3200 + phaseOffset;

    const visor = () => {
      if (blocked) {
        const barY = chassis === "deck" ? 14.3 * s : chassis === "slab" ? 12.25 * s : slitY;
        return [
          div()
            .id(`pod-alert-${w.id}`)
            .absolute()
            .left(9.5 * s)
            .top(barY - 1.2 * s)
            .w(9.0 * s)
            .h(2.4 * s)
            .rounded(1.2 * s)
            .bg("#ff6b6b")
            .loop("opacity", { from: 0.45, to: 1.0, period: 950, easing: "ease-in-out" }),
        ];
      }
      if (chassis === "deck") {
        const cx = 14.0 * s;
        const cy = 14.29 * s;
        return [
          div()
            .id(`pod-ring-${w.id}`)
            .absolute()
            .left(cx - 3.6 * s)
            .top(cy - 3.6 * s)
            .size(7.2 * s)
            .rounded(4 * s)
            .border_1()
            .border_color(eyeColor)
            .when(working, (el) =>
              el.loop("opacity", { from: 0.45, to: 1.0, period: 1150, easing: "ease-in-out" }),
            ),
          div()
            .id(`pod-iris-${w.id}`)
            .absolute()
            .top(cy - 1.6 * s)
            .size(3.2 * s)
            .rounded(2 * s)
            .bg(eyeColor)
            .left(cx - 1.6 * s)
            .when(working, (el) =>
              el.loop("left", { from: cx - 2.4 * s, to: cx - 0.8 * s, period, easing: "ease-in-out" }),
            ),
          div()
            .id(`pod-glint-${w.id}`)
            .absolute()
            .top(cy - 1.2 * s)
            .size(1.3 * s)
            .rounded(1 * s)
            .bg("#ffffff")
            .left(cx - 1.2 * s)
            .when(working, (el) =>
              el.loop("left", { from: cx - 2.0 * s, to: cx - 0.4 * s, period, easing: "ease-in-out" }),
            ),
        ];
      }
      if (chassis === "slab") {
        const cy = 12.25 * s;
        const p = 950;
        return [
          div()
            .id(`pod-eq1-${w.id}`)
            .absolute()
            .left(10.0 * s)
            .w(2.1 * s)
            .rounded(1.1 * s)
            .bg(eyeColor)
            .h(4.2 * s)
            .top(cy - 2.1 * s)
            .when(working, (el) =>
              el
                .loop("height", { from: 3.0 * s, to: 6.2 * s, period: p, easing: "ease-in-out" })
                .loop("top", { from: cy - 1.5 * s, to: cy - 3.1 * s, period: p, easing: "ease-in-out" }),
            ),
          div()
            .id(`pod-eq2-${w.id}`)
            .absolute()
            .left(12.95 * s)
            .w(2.1 * s)
            .rounded(1.1 * s)
            .bg("#ffffff")
            .h(5.2 * s)
            .top(cy - 2.6 * s)
            .when(working, (el) =>
              el
                .loop("height", { from: 6.2 * s, to: 3.0 * s, period: p, easing: "ease-in-out" })
                .loop("top", { from: cy - 3.1 * s, to: cy - 1.5 * s, period: p, easing: "ease-in-out" }),
            ),
          div()
            .id(`pod-eq3-${w.id}`)
            .absolute()
            .left(15.9 * s)
            .w(2.1 * s)
            .rounded(1.1 * s)
            .bg(eyeColor)
            .h(4.2 * s)
            .top(cy - 2.1 * s)
            .when(working, (el) =>
              el
                .loop("height", { from: 3.4 * s, to: 5.8 * s, period: p + 220, easing: "ease-in-out" })
                .loop("top", { from: cy - 1.7 * s, to: cy - 2.9 * s, period: p + 220, easing: "ease-in-out" }),
            ),
        ];
      }
      return [
        h_flex()
          .id(`pod-slit-${w.id}`)
          .absolute()
          .top(slitY - 1.25 * s)
          .gap(1.5 * s)
          .items_center()
          .left(9.6 * s)
          .when(working, (el) =>
            el.loop("left", { from: 7.8 * s, to: 11.4 * s, period, easing: "ease-in-out" }),
          )
          .child(div().w(5.2 * s).h(2.5 * s).rounded(1.25 * s).bg(eyeColor))
          .child(div().size(2.1 * s).rounded(1.1 * s).bg("#ffffff")),
      ];
    };

    return div()
      .relative()
      .size(size)
      .flex_none()
      .child(
        div()
          .id(`pod-body-${w.id}`)
          .relative()
          .size(size)
          .when(working, (el) => el.loop("top", { from: -0.7 * s, to: 0.7 * s, period: 1600, easing: "ease-in-out" }))
          .child(image(`mods/personal-spaces/pods/${chassis}-${ramp}.svg`).size(size))
          .children(visor()),
      );
  }

  compact({ w }, t) {
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    return railCell(
      h_flex()
        .id(`space-${w.id}`)
        .relative()
        .w(RAIL_CELL)
        .h(32)
        .rounded(6)
        .justify_center()
        .items_center()
        .cursor_pointer()
        .when(w.active, (el) => el.bg(t.selected))
        .when(!w.active, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => run("space.select", { id: w.id }))
        .child(this.spacePod(w, color, 22))
        .when(Boolean(w.status && w.status !== "idle"), (el) =>
          el.child(div().absolute().right(3).bottom(2).size(6).rounded(3).border_1().border_color(t.chrome).bg(tone(t, w.status))),
        ),
    );
  }

  render() {
    const t = theme();
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map((p) => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = (c) => Object.values(kept).filter((v) => v === c).length;
      kept[p.id] = palette.reduce((best, c) => (uses(c) < uses(best) ? c : best));
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .text_size(13)
      .child(
        h_flex()
          .h(32)
          .pl(14)
          .pr(10)
          .items_center()
          .justify_between()
          .text_size(11.5)
          .font_medium()
          .text_color(t.dim)
          .when(collapsed, (el) => el.pl(0).pr(0).justify_center())
          .when(!collapsed, (el) => el.child("Spaces"))
          .child(
            div()
              .id("space-new")
              .size(24)
              .flex_none()
              .flex()
              .items_center()
              .justify_center()
              .rounded(6)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => run("space.new"))
              .child(svg("mods/personal-spaces/plus.svg").size(13.5)),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .px(collapsed ? 0 : 6)
          .pb(10)
          .gap(1)
          .overflow_y_scrollbar()
          .on_mouse_up("left", (_e, cx) => {
            this.pressed = null;
            cx.notify();
          })
          .children(this.grouped(t, collapsed)),
      );
  }
}
