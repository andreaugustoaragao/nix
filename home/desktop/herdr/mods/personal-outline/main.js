import { View, div, image } from "gpui-kit";
import * as gpuiBase from "gpui-base";
import { h_flex, v_flex, TextView } from "gpui-base";
import { agents, terminals, panes, focused, appHome, readTextFile, theme, window } from "herdr";

function resolveFocusedAddress() {
  const focus = focused();
  const allPanes = panes();
  const allTerms = terminals();
  const allAgents = agents();

  if (focus?.pane) {
    const p = allPanes.find((item) => item.pane === focus.pane);
    if (p?.terminal) {
      const t = allTerms.find((item) => item.address === p.terminal || item.id === p.terminal);
      if (t?.address) return t.address;
    }
  }
  if (focus?.tab) {
    const tabPane = allPanes.find((item) => item.tab === focus.tab && item.terminal && item.program?.agent)
      ?? allPanes.find((item) => item.tab === focus.tab && item.terminal);
    if (tabPane?.terminal) {
      const t = allTerms.find((item) => item.address === tabPane.terminal || item.id === tabPane.terminal);
      if (t?.address) return t.address;
    }
    const tabAgent = allAgents.find((a) => a.tab === focus.tab);
    if (tabAgent?.address) return tabAgent.address;
  }
  const focusedTerm = allTerms.find((t) => t.labels?.["pi.outline"]);
  return focusedTerm?.address ?? null;
}

function parseOutline(term) {
  const raw = term?.labels?.["pi.outline"];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && Array.isArray(parsed.turns) ? parsed : null;
  } catch {
    return null;
  }
}

function basename(path) {
  return String(path ?? "").split(/[\\/]/).pop() || String(path ?? "");
}

export default class PersonalOutline extends View {
  init(_props, cx) {
    this.scroll = gpuiBase.ScrollHandle?.new?.() ?? null;
    this.follow = true;
    this.compact = false;
    this.viewMode = "turns";
    this.lastAddress = null;
    this.lastKey = "";
    this.selectedTurnId = null;
    this.selectedImage = null;
    this.fullData = null;
    this.fullDataKey = "";
    this.fullDataBusy = false;
    this.handle = cx.focus_handle();
    cx.timer.every(2000, (cx) => {
      if (!window()?.visible) return;
      const addr = resolveFocusedAddress();
      const term = addr ? terminals().find((t) => t.address === addr || t.id === addr) : null;
      const key = `${addr ?? ""}|${term?.labels?.["pi.outline"] ?? ""}`;
      if (key === this.lastKey) return;
      this.lastKey = key;
      cx.notify();
    });
  }

  ensureFullData(piOutline, cx) {
    const file = piOutline?.dataFile;
    if (!file || this.fullDataBusy) return;
    const key = `${file}|${piOutline.updatedAt ?? ""}`;
    if (key === this.fullDataKey) return;
    this.fullDataBusy = true;
    this.fullDataKey = key;
    const fullPath = file.startsWith("/") ? file : `${appHome()}/${file}`;
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(fullPath);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.turns)) this.fullData = parsed;
        }
      } catch {
        // Ignore missing/unreadable snapshot; card bullets still work.
      } finally {
        this.fullDataBusy = false;
        cx.notify();
      }
    });
  }

  renderErrorsView(t, button, piOutline) {
    const srcTurns = Array.isArray(this.fullData?.turns) ? this.fullData.turns : [];
    const errors = [];
    for (const turn of srcTurns) {
      const list = Array.isArray(turn?.toolErrors) ? turn.toolErrors : [];
      for (const err of list) {
        errors.push({ turn, err });
      }
    }
    return v_flex()
      .id("personal-outline-errors")
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.surface)
      .text_color(t.foreground)
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(9)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(button("errs-back", "← Outline", (_e, cx) => {
            this.viewMode = "turns";
            cx.notify();
          }))
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(t.blocked ?? t.accent).child(`Tool Errors (${errors.length})`)),
      )
      .child(
        errors.length === 0
          ? v_flex()
              .flex_1()
              .p(20)
              .gap(6)
              .child(div().text_size(12).text_color(t.muted).child("No tool errors recorded in this session."))
          : v_flex()
              .id("personal-outline-errors-body")
              .flex_1()
              .min_w(0)
              .min_h(0)
              .overflow_y_scrollbar()
              .p(10)
              .gap(8)
              .children(
                errors.map(({ turn, err }, idx) =>
                  v_flex()
                    .id(`outline-err-item-${idx}`)
                    .flex_none()
                    .min_w(0)
                    .p(8)
                    .gap(4)
                    .rounded(6)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.blocked ?? t.border)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      this.viewMode = "turns";
                      this.selectedTurnId = turn.id;
                      this.ensureFullData(piOutline, cx);
                      cx.notify();
                    })
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(div().flex_none().px(4).py(1).rounded(4).bg(t.surface).text_size(9.5).font_semibold().text_color(t.blocked ?? t.accent).child(`T${turn.i}`))
                        .child(div().flex_1().min_w(0).truncate().text_size(11).font_semibold().text_color(t.blocked ?? t.foreground).child(`✗ ${err.tool}${err.target ? ` · ${err.target}` : ""}`)),
                    )
                    .child(div().text_size(10.5).text_color(t.muted).child(err.output || err.snippet)),
                ),
              ),
      );
  }

  renderImageView(t, button) {
    const imgPath = this.selectedImage;
    const name = basename(imgPath);
    return v_flex()
      .id("personal-outline-image")
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.surface)
      .text_color(t.foreground)
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(9)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(button("img-back", "← Back", (_e, cx) => {
            this.selectedImage = null;
            cx.notify();
          }))
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().tooltip(imgPath).child(name)),
      )
      .child(
        v_flex()
          .id("personal-outline-image-body")
          .flex_1()
          .min_w(0)
          .min_h(0)
          .overflow_y_scrollbar()
          .p(12)
          .gap(8)
          .items_center()
          .child(image(imgPath).w(340).h(240))
          .child(div().text_size(10).text_color(t.dim).child(imgPath)),
      );
  }

  renderDetailView(t, button, summaryTurn, fullTurn) {
    const turn = fullTurn ?? summaryTurn;
    const imgs = Array.isArray(turn?.imgs) ? turn.imgs : [];
    const files = Array.isArray(fullTurn?.files) ? fullTurn.files : [];
    const bullets = Array.isArray(turn?.bullets) ? turn.bullets : [];
    const usageLabel = [turn?.tok, turn?.cache, turn?.cost].filter(Boolean).join(" · ");

    const toolErrors = Array.isArray(fullTurn?.toolErrors) ? fullTurn.toolErrors : [];
    return v_flex()
      .id("personal-outline-detail")
      .size_full()
      .min_w(0)
      .min_h(0)
      .bg(t.surface)
      .text_color(t.foreground)
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(9)
          .gap(8)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(button("detail-back", "← Outline", (_e, cx) => {
            this.selectedTurnId = null;
            cx.notify();
          }))
          .child(
            div()
              .flex_none()
              .px(5)
              .h(16)
              .flex()
              .items_center()
              .rounded(4)
              .bg(t.accent)
              .text_size(10)
              .font_semibold()
              .text_color(t.surface)
              .child(String(turn?.i ?? "")),
          )
          .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().child(turn?.topic || "Turn")),
      )
      .child(
        v_flex()
          .id("personal-outline-detail-body")
          .flex_1()
          .min_w(0)
          .min_h(0)
          .overflow_y_scrollbar()
          .px(12)
          .py(10)
          .gap(10)
          .when(Boolean(turn?.dur || usageLabel || turn?.time), (el) =>
            el.child(
              h_flex()
                .gap(6)
                .flex_wrap()
                .when(Boolean(turn?.dur), (r) => r.child(div().px(5).py(2).rounded(4).bg(t.raised).text_size(10).text_color(t.accent).child(turn.dur)))
                .when(Boolean(usageLabel), (r) => r.child(div().px(5).py(2).rounded(4).bg(t.raised).text_size(10).text_color(t.done ?? t.muted).child(usageLabel)))
                .when(Boolean(turn?.time), (r) => r.child(div().px(5).py(2).rounded(4).bg(t.raised).text_size(10).text_color(t.dim).child(turn.time))),
            ),
          )
          .when(bullets.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(3)
                .child(div().text_size(10).font_semibold().text_color(t.accent).child("SUMMARY"))
                .children(bullets.map((b) => div().text_size(11.5).text_color(t.muted).child(`• ${b}`))),
            ),
          )
          .when(Boolean(fullTurn?.prompt), (el) =>
            el.child(
              v_flex()
                .gap(4)
                .child(div().text_size(10).font_semibold().text_color(t.accent).child("PROMPT"))
                .child(div().p(8).rounded(6).bg(t.raised).border_1().border_color(t.border).text_size(11.5).text_color(t.foreground).child(fullTurn.prompt)),
            ),
          )
          .when(imgs.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(6)
                .child(div().text_size(10).font_semibold().text_color(t.accent).child("IMAGES"))
                .children(
                  imgs.map((imgPath, imgIdx) =>
                    v_flex()
                      .id(`detail-img-${imgIdx}`)
                      .p(6)
                      .gap(4)
                      .rounded(6)
                      .bg(t.raised)
                      .border_1()
                      .border_color(t.border)
                      .cursor_pointer()
                      .hover((s) => s.border_color(t.accent))
                      .tooltip(imgPath)
                      .on_click((_e, cx) => {
                        this.selectedImage = imgPath;
                        cx.notify();
                      })
                      .child(image(imgPath).w(310).h(180))
                      .child(div().text_size(10).text_color(t.muted).child(`🖼 ${basename(imgPath)}`)),
                  ),
                ),
            ),
          )
          .when(files.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(3)
                .child(div().text_size(10).font_semibold().text_color(t.accent).child("FILES"))
                .children(files.map((f) => div().text_size(10.5).text_color(t.muted).child(f))),
            ),
          )
          .when(toolErrors.length > 0, (el) =>
            el.child(
              v_flex()
                .gap(6)
                .child(div().text_size(10).font_semibold().text_color(t.blocked ?? t.accent).child(`TOOL ERRORS (${toolErrors.length})`))
                .children(
                  toolErrors.map((err, errIdx) =>
                    v_flex()
                      .id(`detail-err-${errIdx}`)
                      .p(8)
                      .gap(4)
                      .rounded(6)
                      .bg(t.raised)
                      .border_1()
                      .border_color(t.blocked ?? t.border)
                      .child(div().text_size(11).font_semibold().text_color(t.blocked ?? t.foreground).child(`✗ ${err.tool}${err.target ? ` · ${err.target}` : ""}`))
                      .child(div().text_size(10.5).text_color(t.muted).child(err.output || err.snippet)),
                  ),
                ),
            ),
          )
          .when(Boolean(fullTurn?.response), (el) =>
            el.child(
              v_flex()
                .gap(4)
                .child(div().text_size(10).font_semibold().text_color(t.accent).child("RESPONSE"))
                .child(
                  div()
                    .p(10)
                    .rounded(6)
                    .bg(t.raised)
                    .border_1()
                    .border_color(t.border)
                    .child(TextView.markdown(`outline-resp-${turn?.id ?? "turn"}`, fullTurn.response).selectable(true).scrollable(false)),
                ),
            ),
          )
          .when(!fullTurn?.prompt && !fullTurn?.response, (el) =>
            el.child(div().text_size(11).text_color(t.dim).child("Full turn transcript not loaded yet — send a prompt or /outline refresh.")),
          ),
      );
  }

  render(cx) {
    const t = theme();
    const address = resolveFocusedAddress();
    const term = address ? terminals().find((item) => item.address === address) : null;
    const piOutline = parseOutline(term);
    const turns = Array.isArray(piOutline?.turns) ? piOutline.turns : [];
    const count = Number(piOutline?.count ?? turns.length);
    const maxDurMs = Math.max(1000, ...turns.map((turn) => Number(turn?.durMs ?? 0) || 0));

    if (address !== this.lastAddress) {
      this.lastAddress = address;
      this.follow = true;
      this.lastKey = "";
      this.selectedTurnId = null;
      this.selectedImage = null;
      this.fullData = null;
      this.fullDataKey = "";
    }

    if (this.selectedTurnId) {
      this.ensureFullData(piOutline, cx);
    }

    const button = (id, label, onClick, active = false) =>
      div()
        .id(`outline-btn-${id}`)
        .flex_none()
        .px(7)
        .h(22)
        .flex()
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .text_size(10.5)
        .bg(active ? t.selected : t.raised)
        .text_color(active ? t.accent : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(onClick)
        .child(label);

    if (this.viewMode === "errors") {
      return this.renderErrorsView(t, button, piOutline);
    }

    if (this.selectedImage) {
      return this.renderImageView(t, button);
    }

    if (this.selectedTurnId) {
      const summaryTurn = turns.find((item) => item.id === this.selectedTurnId) ?? null;
      const fullTurn = Array.isArray(this.fullData?.turns)
        ? this.fullData.turns.find((item) => item.id === this.selectedTurnId) ?? null
        : null;
      return this.renderDetailView(t, button, summaryTurn, fullTurn);
    }

    const nextKey = `${address ?? ""}|${count}|${turns[turns.length - 1]?.id ?? ""}`;
    if (this.scroll && turns.length > 0 && this.follow && nextKey !== this.lastKey) {
      this.lastKey = nextKey;
      this.scroll.scroll_to_item(turns.length - 1);
    }

    return v_flex()
      .id("personal-outline")
      .size_full()
      .min_w(0)
      .min_h(0)
      .track_focus(this.handle)
      .on_mouse_down("left", () => this.handle.focus())
      .bg(t.surface)
      .text_color(t.foreground)
      .child(
        h_flex()
          .flex_none()
          .px(12)
          .py(9)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(div().flex_none().text_size(12.5).font_semibold().text_color(t.accent).child(`Outline (${count})`))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_right()
              .text_size(10)
              .text_color(t.muted)
              .child(piOutline?.timing || ""),
          )
          .when((piOutline?.toolErrorCount ?? 0) > 0, (hdr) =>
            hdr.child(
              button(
                "errors",
                `Errors (${piOutline.toolErrorCount})`,
                (_e, cx) => {
                  this.viewMode = "errors";
                  this.ensureFullData(piOutline, cx);
                  cx.notify();
                },
                this.viewMode === "errors",
              ),
            ),
          )
          .child(
            button(
              "compact",
              this.compact ? "Expand" : "Compact",
              (_e, cx) => {
                this.compact = !this.compact;
                cx.notify();
              },
              this.compact,
            ),
          )
          .child(
            button(
              "follow",
              "↓",
              (_e, cx) => {
                this.follow = true;
                this.lastKey = "";
                if (this.scroll && turns.length > 0) this.scroll.scroll_to_item(turns.length - 1);
                cx.notify();
              },
              this.follow,
            ),
          ),
      )
      .child(
        turns.length === 0
          ? v_flex()
              .flex_1()
              .p(20)
              .gap(6)
              .child(div().text_size(13).font_semibold().child("No outline for this session yet"))
              .child(
                div()
                  .text_size(11.5)
                  .text_color(t.muted)
                  .child("Focus a Pi session with the outline extension loaded (run /reload if it started before installation)."),
              )
          : v_flex()
              .id("personal-outline-list")
              .flex_1()
              .min_w(0)
              .min_h(0)
              .overflow_y_scrollbar()
              .px(10)
              .py(10)
              .gap(8)
              .when(Boolean(this.scroll), (el) => el.track_scroll(this.scroll))
              .on_scroll_wheel((e) => {
                if ((e.delta?.y ?? 0) > 0) this.follow = false;
              })
              .children(
                turns.map((turn, idx) => {
                  const durMs = Number(turn.durMs ?? 0) || 0;
                  const ratio = durMs > 0 ? Math.max(0.05, Math.min(1, durMs / maxDurMs)) : 0;
                  const fillGrow = Math.max(1, Math.round(ratio * 100));
                  const restGrow = Math.max(0, 100 - fillGrow);
                  const usageLabel = [turn.tok, turn.cache, turn.cost].filter(Boolean).join(" · ");
                  return v_flex()
                    .id(`personal-outline-wrap-${idx}`)
                    .flex_none()
                    .min_w(0)
                    .gap(6)
                    .when(Boolean(turn.gap), (w) =>
                      w.child(
                        h_flex()
                          .gap(8)
                          .items_center()
                          .px(4)
                          .child(div().flex_1().h(1).bg(t.border))
                          .child(div().flex_none().text_size(9.5).text_color(t.dim).child(`${turn.gap} later`))
                          .child(div().flex_1().h(1).bg(t.border)),
                      ),
                    )
                    .child(
                      v_flex()
                        .id(`personal-outline-card-${idx}`)
                        .flex_none()
                        .min_w(0)
                        .px(10)
                        .py(8)
                        .gap(5)
                        .rounded(8)
                        .bg(t.raised)
                        .border_1()
                        .border_color(turn.err ? (t.blocked ?? t.border) : t.border)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => {
                          this.selectedTurnId = turn.id;
                          this.ensureFullData(piOutline, cx);
                          cx.notify();
                        })
                        .child(
                          h_flex()
                            .gap(6)
                            .items_center()
                            .min_w(0)
                            .child(
                              div()
                                .flex_none()
                                .px(5)
                                .h(16)
                                .flex()
                                .items_center()
                                .rounded(4)
                                .bg(t.accent)
                                .text_size(10)
                                .font_semibold()
                                .text_color(t.surface)
                                .child(String(turn.i ?? idx + 1)),
                            )
                            .child(
                              div()
                                .flex_1()
                                .min_w(0)
                                .truncate()
                                .text_size(12)
                                .font_semibold()
                                .text_color(t.foreground)
                                .child(turn.topic || `Turn ${turn.i ?? idx + 1}`),
                            )
                            .when(Boolean(turn.tools), (row) =>
                              row.child(
                                div()
                                  .flex_none()
                                  .px(4)
                                  .h(15)
                                  .flex()
                                  .items_center()
                                  .rounded(4)
                                  .bg(t.surface)
                                  .text_size(9.5)
                                  .text_color(t.muted)
                                  .child(`${turn.tools}t`),
                              ),
                            )
                            .when(Boolean(turn.files), (row) =>
                              row.child(
                                div()
                                  .flex_none()
                                  .px(4)
                                  .h(15)
                                  .flex()
                                  .items_center()
                                  .rounded(4)
                                  .bg(t.surface)
                                  .text_size(9.5)
                                  .text_color(t.muted)
                                  .child(`${turn.files}f`),
                              ),
                            )
                            .when(Boolean(turn.dur), (row) =>
                              row.child(
                                div()
                                  .flex_none()
                                  .px(4)
                                  .h(15)
                                  .flex()
                                  .items_center()
                                  .rounded(4)
                                  .bg(t.surface)
                                  .text_size(9.5)
                                  .text_color(t.accent)
                                  .child(turn.dur),
                              ),
                            )
                            .when(Boolean(usageLabel), (row) =>
                              row.child(
                                div()
                                  .flex_none()
                                  .px(4)
                                  .h(15)
                                  .flex()
                                  .items_center()
                                  .rounded(4)
                                  .bg(t.surface)
                                  .text_size(9.5)
                                  .text_color(t.done ?? t.muted)
                                  .child(usageLabel),
                              ),
                            )
                            .when(Boolean(turn.time), (row) =>
                              row.child(div().flex_none().text_size(9.5).text_color(t.dim).child(turn.time)),
                            )
                            .when(Boolean(turn.err), (row) =>
                              row.child(
                                div()
                                  .flex_none()
                                  .px(4)
                                  .h(15)
                                  .flex()
                                  .items_center()
                                  .rounded(4)
                                  .bg(t.surface)
                                  .text_size(9.5)
                                  .text_color(t.blocked ?? t.foreground)
                                  .child(turn.toolErrs ? `✗${turn.toolErrs}` : "err"),
                              ),
                            ),
                        )
                        .when(ratio > 0, (card) =>
                          card.child(
                            h_flex()
                              .w_full()
                              .h(3)
                              .rounded(2)
                              .bg(t.surface)
                              .overflow_hidden()
                              .child(div().h_full().rounded(2).bg(turn.err ? (t.blocked ?? t.accent) : t.accent).flex_grow(fillGrow))
                              .when(restGrow > 0, (bar) => bar.child(div().h_full().flex_grow(restGrow))),
                          ),
                        )
                        .when(!this.compact && Array.isArray(turn.bullets) && turn.bullets.length > 0, (card) =>
                          card.child(
                            v_flex()
                              .gap(2)
                              .pl(4)
                              .children(turn.bullets.map((b) => div().text_size(11).text_color(t.muted).child(`• ${b}`))),
                          ),
                        )
                        .when(Array.isArray(turn.imgs) && turn.imgs.length > 0, (card) =>
                          card.child(
                            h_flex()
                              .gap(4)
                              .flex_wrap()
                              .children(
                                turn.imgs.map((imgPath, imgIdx) =>
                                  div()
                                    .id(`personal-outline-img-${idx}-${imgIdx}`)
                                    .flex_none()
                                    .px(6)
                                    .py(2)
                                    .rounded(4)
                                    .bg(t.surface)
                                    .border_1()
                                    .border_color(t.border)
                                    .text_size(10)
                                    .text_color(t.foreground)
                                    .cursor_pointer()
                                    .hover((s) => s.border_color(t.accent).text_color(t.accent))
                                    .tooltip(imgPath)
                                    .on_click((_e, cx) => {
                                      cx.stop_propagation();
                                      this.selectedImage = imgPath;
                                      cx.notify();
                                    })
                                    .child(`🖼 ${basename(imgPath)}`),
                                ),
                              ),
                          ),
                        ),
                    );
                }),
              ),
      );
  }
}
