import { View, div } from "gpui-kit";
import * as gpuiBase from "gpui-base";
import { h_flex, v_flex, Slider, SliderState, SliderTrack, SliderIndicator, SliderThumb } from "gpui-base";
import { agents, terminals, panes, focused, props, home, appHome, theme, exec, shared, readTextFile, writeTextFile, nextCommand, window } from "herdr";
import Reader from "./reader.js";
import { selectedAgent } from "./selection.js";

export default class Preview extends View {
  init(_props, cx) {
    const options = props() || _props || {};
    this.sidebar = Boolean(options.sidebar);
    this.source = options.file ? "file" : "agent";
    this.selections = new Map();
    this.replies = [];
    this.question = "";
    this.questionExpanded = false;
    this.briefExpanded = false;
    this.session = null;
    this.reply = -1;
    this.follow = true;
    this.outlineScroll = gpuiBase.ScrollHandle?.new?.() ?? null;
    this.outlineFollow = true;
    this.outlineKey = "";
    this.replySlider = SliderState.new({ min: 0, max: 1, step: 0.001, value: 1 });
    this.replySlider.on("change", (value, cx) => {
      if (this.replies.length < 2) return;
      this.selectReply(Math.round(value * (this.replies.length - 1)), cx);
    });
    this.generation = 0;
    this.error = "";
    this.loading = false;
    this.nextRead = 0;
    this.handle = cx.focus_handle();
    this.pendingFocus = false;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "focus") {
          this.pendingFocus = true;
          this.handle.focus();
          cx.notify();
        }
      }
    });
    const renderer = appHome() + "/mods/preview/renderer/render.mjs";
    const onOpenFile = (file, on, cx) => this.openFile(file, on, cx);
    this.fileReader = new Reader();
    this.fileReader.init({ embedded: true, readonly: true, renderer, onOpenFile }, cx);
    this.agentReader = new Reader();
    this.agentReader.init({ embedded: true, readonly: true, liveDocument: true, renderer, onOpenFile }, cx);
    if (options.file) this.openFile(options.file, options.on, cx);
    if (this.sidebar) {
      this.pollOpen(cx);
      cx.timer.every(1000, cx => this.pollOpen(cx));
    }
    cx.timer.every(1500, cx => {
      if (this.source === "agent" || this.source === "outline") this.refreshAgent(cx);
    });
  }

  chooseAgent(cx) {
    const focus = focused();
    const selected = selectedAgent(focus, agents(), this.selections.get(focus?.tab), { terminals: terminals(), panes: panes() });
    if (selected) this.selections.set(focus.tab, selected.address);
    if (selected?.address === this.agent?.address) { this.agent = selected; return; }
    this.agent = selected;
    this.generation++;
    this.replies = [];
    this.question = "";
    this.questionExpanded = false;
    this.briefExpanded = false;
    this.session = null;
    this.reply = -1;
    this.follow = true;
    this.outlineFollow = true;
    this.outlineKey = "";
    this.error = "";
    this.loading = false;
    this.nextRead = 0;
    this.agentReader.mediaGeneration++;
    this.agentReader.text = this.agentReader.saved = null;
    this.agentReader.media = null;
    this.agentReader.mediaKey = "";
  }

  refreshAgent(cx, force = false) {
    this.chooseAgent(cx);
    if (!this.agent || this.loading || (!force && Date.now() < this.nextRead)) return;
    const generation = this.generation;
    const address = this.agent.address;
    this.loading = true;
    this.nextRead = Date.now() + 1500;
    cx.spawn(async cx => {
      try {
        const result = await exec("node", [appHome() + "/mods/preview/lib/read-agent.mjs", address]);
        if (generation !== this.generation || (this.source !== "agent" && this.source !== "outline")) return;
        if (result.code !== 0) throw new Error(result.stderr || "Could not read this agent.");
        const data = JSON.parse(result.stdout);
        const previous = this.replies[this.reply]?.id;
        this.replies = data.messages;
        if (this.follow) this.reply = this.replies.length - 1;
        else {
          const index = this.replies.findIndex(reply => reply.id === previous);
          this.reply = index < 0 ? 0 : index;
        }
        this.session = data.session;
        this.agentBase = data.cwd || home();
        this.agentReader.machine = data.machine ?? null;
        this.truncated = data.truncated;
        this.error = "";
        this.showReply();
      } catch (error) {
        if (generation === this.generation) {
          this.question = "";
          this.questionExpanded = false;
          this.error = String(error?.message || error).slice(0, 500);
          this.agentReader.text = this.agentReader.saved = null;
          this.agentReader.media = null;
          this.agentReader.mediaGeneration++;
        }
      } finally {
        if (generation === this.generation) { this.loading = false; cx.notify(); }
      }
    });
  }

  showReply() {
    const question = this.replies[this.reply]?.question || "";
    if (question !== this.question) { this.question = question; this.questionExpanded = false; }
    this.replySlider.set_value(this.replies.length < 2 ? 1 : this.reply / (this.replies.length - 1));
    const text = this.replies[this.reply]?.text ?? null;
    const file = (this.agentBase || home()) + "/.agent-output.md";
    const reader = this.agentReader;
    if (reader.text === text && reader.file === file) return;
    reader.text = reader.saved = text;
    reader.file = file;
    reader.mediaGeneration++;
    reader.mediaKey = "";
    reader.media = null;
    reader.mediaError = "";
  }

  toggleQuestion(cx) {
    this.questionExpanded = !this.questionExpanded;
    cx.notify();
  }

  selectReply(index, cx) {
    const next = Math.max(0, Math.min(this.replies.length - 1, index));
    if (next === this.reply) return;
    this.reply = next;
    this.follow = this.reply === this.replies.length - 1;
    this.showReply();
    cx.notify();
  }

  openFile(file, on, cx, cwd) {
    this.source = "file";
    this.generation++;
    this.loading = false;
    this.fileReader.machine = on ?? null;
    this.fileReader.base = cwd || focused()?.cwd || home();
    this.fileReader.open(file, cx);
    cx.notify();
  }

  pollOpen(cx) {
    if (this.openBusy) return;
    this.openBusy = true;
    cx.spawn(async cx => {
      try {
        const raw = await readTextFile(appHome() + "/data/herdr-preview/open.json");
        if (!raw) return;
        const request = JSON.parse(raw);
        if (typeof request.id !== "string" || typeof request.file !== "string"
          || request.layout !== shared("layout")
          || request.id === localStorage.getItem("preview-opened")) return;
        this.openFile(request.file, null, cx, request.cwd);
        localStorage.setItem("preview-opened", request.id);
        const ack = appHome() + "/data/herdr-preview/opened.json";
        await writeTextFile(ack, JSON.stringify({ id: request.id }), await readTextFile(ack));
      } catch (error) { console.log("Preview open request:", String(error?.message || error)); }
      finally { this.openBusy = false; }
    });
  }

  syncOpen(cx) {
    const request = shared("herdr-preview.open");
    if (request && request.id !== this.openRequest) {
      this.openRequest = request.id;
      cx.timer.after(0, cx => {
        if (this.openRequest !== request.id) return;
        this.openFile(request.file, request.on, cx, request.cwd);
      });
    }
  }

  openExternal(cx) {
    const file = this.fileReader.file;
    if (!file || this.fileReader.machine) return;
    const isMac = window()?.platform === "macos";
    cx.spawn(async () => {
      try {
        if (isMac) {
          await exec("open", [file]);
        } else {
          await exec("sh", ["-c", 'xdg-open "$1" </dev/null >/dev/null 2>&1 &', "open", file]);
        }
      } catch (e) {
        console.log("Open external failed:", String(e?.message || e));
      }
    });
  }

  render(cx) {
    this.syncOpen(cx);
    if (this.pendingFocus) {
      this.pendingFocus = false;
      this.handle.focus();
    }
    if (this.source === "agent" || this.source === "outline") this.refreshAgent(cx);
    const t = theme();
    const button = (id, text, action, active = false) => div().id("preview-" + id).px(10).py(6).rounded(6)
      .cursor_pointer().text_size(12).bg(active ? t.selected : t.raised).text_color(active ? t.accent : t.foreground)
      .hover(s => s.bg(t.hover)).on_click(action).child(text);
    const source = this.source === "agent";
    const isOutline = this.source === "outline";
    const reader = source ? this.agentReader : this.fileReader;
    const filename = this.fileReader.file.split(/[\\/]/).pop();
    let piBrief = null;
    let piOutline = null;
    if ((source || isOutline) && this.agent?.address) {
      const term = terminals().find((item) => item.address === this.agent.address);
      const rawBrief = term?.labels?.["pi.brief"];
      if (rawBrief) {
        try {
          const parsed = JSON.parse(rawBrief);
          if (parsed && typeof parsed === "object") piBrief = parsed;
        } catch {}
      }
      const rawOutline = term?.labels?.["pi.outline"];
      if (rawOutline) {
        try {
          const parsed = JSON.parse(rawOutline);
          if (parsed && typeof parsed === "object" && Array.isArray(parsed.turns)) piOutline = parsed;
        } catch {}
      }
    }
    const outlineTurns = Array.isArray(piOutline?.turns) ? piOutline.turns : [];
    const outlineCount = Number(piOutline?.count ?? outlineTurns.length);
    const maxOutlineDurMs = Math.max(
      1000,
      ...outlineTurns.map((turn) => Number(turn?.durMs ?? 0) || 0),
    );
    const nextOutlineKey = `${this.agent?.address ?? ""}|${outlineCount}|${outlineTurns[outlineTurns.length - 1]?.id ?? ""}`;
    if (isOutline && this.outlineScroll && outlineTurns.length > 0 && this.outlineFollow && nextOutlineKey !== this.outlineKey) {
      this.outlineKey = nextOutlineKey;
      this.outlineScroll.scroll_to_item(outlineTurns.length - 1);
    }
    const briefCompleted = Array.isArray(piBrief?.completed) ? piBrief.completed : [];
    const briefDone = Number(piBrief?.doneCount ?? briefCompleted.length);
    return v_flex().id("herdr-preview").size_full().min_w(0).min_h(0)
      .track_focus(this.handle)
      .on_mouse_down("left", () => this.handle.focus())
      .on_size_change((size, cx) => {
        if (this.fileReader.width === size.width && this.fileReader.height === size.height) return;
        for (const child of [this.fileReader, this.agentReader]) { child.width = size.width; child.height = size.height; }
        cx.notify();
      }).rounded(10).overflow_hidden()
      .bg(t.surface).text_color(t.foreground).border_1().border_color(this.handle.is_focused() ? t.accent : t.border)
      .on_drop((event, cx) => { if (event.paths?.length) this.openFile(event.paths[0], null, cx); })
      .child(h_flex().px(12).py(10).gap(6).items_center()
        .child(button("agent", "Agent", (_e, cx) => { this.source = "agent"; this.nextRead = 0; cx.notify(); }, source))
        .when(Boolean(piOutline), el => el.child(
          button("outline", `Outline (${outlineCount})`, (_e, cx) => {
            this.source = "outline";
            this.outlineFollow = true;
            this.outlineKey = "";
            cx.notify();
          }, isOutline),
        ))
        .child(button("file", "File", (_e, cx) => { this.source = "file"; this.generation++; this.loading = false; cx.notify(); }, !source && !isOutline))
        .when(isOutline && Boolean(piOutline?.timing), el => el.child(
          div().flex_1().min_w(0).truncate().text_right().text_size(10.5).text_color(t.muted).child(piOutline.timing),
        ))
        .when(!source && !isOutline, el => el.child(div().id("preview-filename").flex_1().min_w(0).ml(4).truncate()
          .text_size(12).text_color(t.muted)
          .tooltip(this.fileReader.machine ? this.fileReader.machine + ":" + this.fileReader.file : this.fileReader.file)
          .child(filename || "No file selected")))
        .when(!source && !isOutline && Boolean(this.fileReader.file) && !this.fileReader.machine, el => el.child(
          button("open", "Open", (_e, cx) => { cx.stop_propagation(); this.openExternal(cx); })
            .flex_none()
            .tooltip("Open in default application (xdg-open)")))
        .when(source && this.replies.length > 1, el => el.child(
          Slider.new(this.replySlider).flex_1().min_w(40).ml(4).mr(6)
            .accessibility_label("Agent reply history")
            .tooltip("Browse replies · drag to the right edge to follow latest")
            .child(SliderTrack.new(this.replySlider).flex().items_center().h(28).w_full().child(
              SliderIndicator.new(this.replySlider).relative().w_full().h(3).rounded(2).bg(t.border)
                .range_style(fill => fill.rounded(2).bg(t.accent))
                .child(SliderThumb.new(this.replySlider).size(10).ml(-5).mt(-5).rounded(5).bg(t.accent))))))
        .when(source && this.replies.length < 2, el => el.child(div().flex_1()))
        .when(source && this.replies.length > 0, el => el.child(div().text_size(10).flex_none()
          .text_color(this.follow ? t.accent : t.muted)
          .tooltip(this.follow ? "Following latest reply" : "Earlier reply · drag the slider right to follow latest")
          .child((this.reply + 1) + "/" + this.replies.length))))
      .when(source && Boolean(piBrief), el => el.child(
        v_flex().id("preview-brief").flex_none().min_w(0).mx(12).mb(6).px(10).py(7).gap(5)
          .rounded(6).bg(t.raised).cursor_pointer()
          .on_click((_event, cx) => { this.briefExpanded = !this.briefExpanded; cx.notify(); })
          .child(
            h_flex().gap(7).items_center().min_w(0)
              .child(div().flex_none().text_size(11).text_color(t.muted).child(this.briefExpanded ? "▾" : "▸"))
              .child(div().flex_none().max_w(200).truncate().text_size(11.5).font_semibold().text_color(t.foreground).child(piBrief.topic || "Session Brief"))
              .when(briefDone > 0, row => row.child(
                div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(t.surface).text_size(10).text_color(t.done ?? t.muted)
                  .child(`${briefDone} done`),
              ))
              .when(!this.briefExpanded && Boolean(piBrief.waitingOn || piBrief.now), row => row.child(
                div().flex_1().min_w(0).truncate().text_size(11).text_color(piBrief.waitingOn ? (t.blocked ?? t.muted) : t.muted)
                  .child(piBrief.waitingOn ? `Waiting: ${piBrief.waitingOn}` : piBrief.now),
              )),
          )
          .when(this.briefExpanded, box => box
            .when(Boolean(piBrief.goal), b => b.child(div().text_size(11).text_color(t.muted).child(`Goal: ${piBrief.goal}`)))
            .when(briefCompleted.length > 0, b => b.child(
              v_flex().gap(2).children(briefCompleted.map((item) =>
                div().text_size(11).text_color(t.foreground).child(`✓ ${item}`),
              )),
            ))
            .when(Boolean(piBrief.workPlan?.total), b => b.child(
              div().text_size(11).text_color(t.accent).child(
                `Plan (${piBrief.workPlan.done}/${piBrief.workPlan.total})${piBrief.workPlan.activeStep ? `: ${piBrief.workPlan.activeStep}` : ""}`,
              ),
            ))
            .when(Boolean(piBrief.waitingOn || piBrief.now), b => b.child(
              div().text_size(11).text_color(piBrief.waitingOn ? (t.blocked ?? t.muted) : t.dim)
                .child(piBrief.waitingOn ? `Waiting: ${piBrief.waitingOn}` : `Now: ${piBrief.now}`),
            )),
          ),
      ))
      .when(source && Boolean(this.question), el => el.child(
        h_flex().id("preview-question").flex_none().min_w(0).mx(12).mb(6).px(10).py(8).gap(8)
          .rounded(6).bg(t.raised).text_color(t.muted).cursor_pointer()
          .accessibility_label(this.questionExpanded ? "Collapse question" : "Expand question")
          .tooltip(this.questionExpanded ? "Click to collapse question" : "Click to expand question")
          .on_click((_event, cx) => this.toggleQuestion(cx))
          .child(div().flex_none().text_size(11).line_height("18px").child(this.questionExpanded ? "▾" : "▸"))
          .child(div().id("preview-question-text").flex_1().min_w(0).text_size(12).line_height("18px")
            .max_h(this.questionExpanded ? 180 : 36)
            .when(this.questionExpanded, text => text.overflow_scroll())
            .when(!this.questionExpanded, text => text.overflow_hidden())
            .child(this.questionExpanded ? this.question : this.question.replace(/\s+/g, " ")))))
      .when(source && Boolean(this.error), el => el.child(div().p(14).text_size(12).text_color(t.blocked).child(this.error)))
      .child(isOutline
        ? outlineTurns.length === 0
          ? v_flex().flex_1().p(24).gap(8)
            .child(div().text_size(14).font_semibold().child("No outline for this session yet"))
            .child(div().text_size(12).text_color(t.muted).child("Run /reload or send a prompt in a Pi session to populate its outline."))
          : v_flex().id("preview-outline-list").flex_1().min_w(0).min_h(0).overflow_y_scrollbar().px(12).pb(12).gap(8)
            .when(Boolean(this.outlineScroll), el => el.track_scroll(this.outlineScroll))
            .on_scroll_wheel((e) => {
              if ((e.delta?.y ?? 0) > 0) this.outlineFollow = false;
            })
          .children(outlineTurns.map((turn, idx) => {
            const durMs = Number(turn.durMs ?? 0) || 0;
            const ratio = durMs > 0 ? Math.max(0.05, Math.min(1, durMs / maxOutlineDurMs)) : 0;
            const fillGrow = Math.max(1, Math.round(ratio * 100));
            const restGrow = Math.max(0, 100 - fillGrow);
            return v_flex().id(`preview-outline-wrap-${idx}`).flex_none().min_w(0).gap(6)
              .when(Boolean(turn.gap), w => w.child(
                h_flex().gap(8).items_center().px(4)
                  .child(div().flex_1().h(1).bg(t.border))
                  .child(div().flex_none().text_size(9.5).text_color(t.dim).child(`${turn.gap} later`))
                  .child(div().flex_1().h(1).bg(t.border)),
              ))
              .child(
                v_flex().id(`preview-outline-card-${idx}`).flex_none().min_w(0).px(10).py(8).gap(4)
                  .rounded(8).bg(t.raised).border_1().border_color(turn.err ? (t.blocked ?? t.border) : t.border)
                  .cursor_pointer().hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    this.source = "agent";
                    const target = Number(turn.i) - 1;
                    if (Number.isFinite(target) && target >= 0 && target < this.replies.length) {
                      this.selectReply(target, cx);
                    } else {
                      cx.notify();
                    }
                  })
                  .child(h_flex().gap(7).items_center().min_w(0)
                    .child(div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(t.accent).text_size(10).font_semibold().text_color(t.surface).child(String(turn.i ?? idx + 1)))
                    .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.foreground).child(turn.topic || `Turn ${turn.i ?? idx + 1}`))
                    .when(Boolean(turn.tools), row => row.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.surface).text_size(9.5).text_color(t.muted).child(`${turn.tools}t`)))
                    .when(Boolean(turn.files), row => row.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.surface).text_size(9.5).text_color(t.muted).child(`${turn.files}f`)))
                    .when(Boolean(turn.dur), row => row.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.surface).text_size(9.5).text_color(t.accent).child(turn.dur)))
                    .when(Boolean(turn.cost || turn.tok), row => row.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.surface).text_size(9.5).text_color(t.done ?? t.muted).child(turn.cost ? (turn.tok ? `${turn.tok} · ${turn.cost}` : turn.cost) : turn.tok)))
                    .when(Boolean(turn.time), row => row.child(div().flex_none().text_size(9.5).text_color(t.dim).child(turn.time)))
                    .when(Boolean(turn.err), row => row.child(div().flex_none().px(4).h(15).flex().items_center().rounded(4).bg(t.surface).text_size(9.5).text_color(t.blocked ?? t.foreground).child("err"))))
                  .when(ratio > 0, card => card.child(
                    h_flex().w_full().h(3).rounded(2).bg(t.surface).overflow_hidden()
                      .child(div().h_full().rounded(2).bg(turn.err ? (t.blocked ?? t.accent) : t.accent).flex_grow(fillGrow))
                      .when(restGrow > 0, bar => bar.child(div().h_full().flex_grow(restGrow))),
                  ))
                  .when(Array.isArray(turn.bullets) && turn.bullets.length > 0, card => card.child(
                    v_flex().gap(2).pl(4).children(turn.bullets.map((b) =>
                      div().text_size(11).text_color(t.muted).child(`• ${b}`),
                    )),
                  )),
              );
          }))
        : source && reader.text === null
        ? v_flex().flex_1().p(24).gap(10)
          .child(div().text_size(16).font_semibold().child(this.agent ? "Waiting for assistant output" : "Select an agent"))
          .child(div().text_size(12).text_color(t.muted).child("Markdown and Mermaid from the selected agent appear here. Use the reply slider to browse earlier output."))
        : reader.render(cx).flex_1().min_w(0).min_h(0))
      .when(source && Boolean(this.session), el => el.child(div().px(12).py(6).text_size(10).text_color(t.dim)
        .child((this.agent?.address || "") + " · " + this.session + (this.truncated ? " · recent transcript window" : ""))));
  }
}
