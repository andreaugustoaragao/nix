import { View, div } from "gpui-kit";
import {
  spaces,
  panes,
  terminals,
  focused,
  home,
  readTextFile,
  exec,
  hc,
  run,
  notify,
  shared,
  setShared,
  nextCommand,
} from "herdr";
import { AutoNamerController } from "./controller.js";

const TICK_MS = 1500;

export default class AutoNamer extends View {
  init(_props, cx) {
    this.controller = new AutoNamerController({
      spaces,
      panes,
      terminals,
      focused,
      home,
      readTextFile,
      exec,
      hc,
      run,
      notify,
      storage: localStorage,
    });
    this.busy = false;
    this.lastRun = 0;

    cx.timer.every(TICK_MS, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === "toggle") {
          const paused = Boolean(shared("autoNamer.paused"));
          setShared("autoNamer.paused", !paused);
          if (paused) this.tick(cx, true);
        } else if (cmd === "recheck") {
          this.controller.gitCache.clear();
          this.tick(cx, true);
        } else if (cmd === "retitle") {
          await this.controller.retitleFocusedTab();
        }
      }
    });
    this.tick(cx, true);
  }

  tick(cx, force = false) {
    if (shared("autoNamer.paused")) return;
    const now = Date.now();
    if (!force && (this.busy || now - this.lastRun < 900)) return;
    this.busy = true;
    this.lastRun = now;
    cx.spawn(async (spawnCx) => {
      let llmCandidate = null;
      try {
        llmCandidate = await this.controller.reconcile(Date.now());
      } finally {
        this.busy = false;
      }
      if (llmCandidate && !this.controller.llmBusy) {
        this.controller.llmBusy = true;
        spawnCx.spawn(async () => {
          try {
            await this.controller.nameTabWithLlm(llmCandidate, { manual: false });
          } finally {
            this.controller.llmBusy = false;
          }
        });
      }
    });
  }

  render() {
    return div().size(0);
  }
}
