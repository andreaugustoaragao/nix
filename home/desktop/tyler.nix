{
  config,
  inputs,
  lib,
  pkgs,
  useTyler ? false,
  ...
}:
let
  cfg = config.my.tyler;
  siteRuleType = lib.types.submodule {
    options = {
      javascript = lib.mkOption {
        type = lib.types.nullOr lib.types.bool;
        default = null;
        description = "Whether JavaScript is allowed inside sandboxed HTML previews for this site.";
      };
      external_resources = lib.mkOption {
        type = lib.types.nullOr (
          lib.types.enum [
            "none"
            "https-assets"
            "https-all"
          ]
        );
        default = null;
        description = "External network access policy inside previews for this site.";
      };
      formats = lib.mkOption {
        type = lib.types.nullOr (
          lib.types.listOf (
            lib.types.enum [
              "html"
              "markdown"
            ]
          )
        );
        default = null;
        description = "Override previewable download formats for this site.";
      };
    };
  };
in
{
  options.my.tyler = {
    userscripts = {
      enabled = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Enable Tyler Greasemonkey-style userscripts on HTTP(S) pages.";
      };
      googleChatPreviewClick = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Install google-chat-preview-click.user.js to forward clicks on Google Chat .html/.md cards to their download action.";
      };
    };

    preview = {
      markdown = {
        enabled = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Enable Tyler's offline GitHub-Flavored Markdown & Mermaid viewer.";
        };
        local_files = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Render local file://*.md and *.markdown files in the Markdown viewer.";
        };
        raw_web_urls = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = "Automatically render HTTP(S) text/markdown responses in the Markdown viewer.";
        };
        remote_images = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = "Allow remote HTTPS images inside Markdown previews by default.";
        };
        mermaid = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Enable offline Mermaid diagram rendering inside Markdown previews.";
        };
        math = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Enable offline KaTeX math rendering inside Markdown previews.";
        };
        syntax_highlight = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Enable offline syntax highlighting for fenced code blocks in Markdown previews.";
        };
        toc = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Show the collapsible Table of Contents sidebar in Markdown previews.";
        };
        width = lib.mkOption {
          type = lib.types.enum [
            "readable"
            "wide"
          ];
          default = "readable";
          description = "Default reading width for Markdown previews.";
        };
      };

      downloads = {
        enabled = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Intercept downloaded .html/.md attachments from trusted sites into Tyler previews.";
        };
        max_size_mb = lib.mkOption {
          type = lib.types.ints.between 1 256;
          default = 20;
          description = "Maximum attachment size in MiB eligible for preview interception.";
        };
        target = lib.mkOption {
          type = lib.types.enum [
            "window"
            "tab"
          ];
          default = "window";
          description = "Where intercepted attachment previews open.";
        };
        window_app_id = lib.mkOption {
          type = lib.types.str;
          default = "tyler-preview";
          description = "Wayland app_id / WM class used when target = \"window\".";
        };
        formats = lib.mkOption {
          type = lib.types.listOf (
            lib.types.enum [
              "html"
              "markdown"
            ]
          );
          default = [
            "html"
            "markdown"
          ];
          description = "Attachment formats eligible for download preview interception.";
        };
        javascript = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = "Default JavaScript policy inside sandboxed HTML previews when not overridden per site.";
        };
        external_resources = lib.mkOption {
          type = lib.types.enum [
            "none"
            "https-assets"
            "https-all"
          ];
          default = "none";
          description = "Default external network policy inside previews when not overridden per site.";
        };
        sites = lib.mkOption {
          type = lib.types.attrsOf siteRuleType;
          default = {
            "https://chat.google.com/*" = {
              javascript = true;
              external_resources = "https-assets";
              formats = [
                "html"
                "markdown"
              ];
            };
            "https://mail.google.com/chat/*" = {
              javascript = true;
              external_resources = "https-assets";
              formats = [
                "html"
                "markdown"
              ];
            };
          };
          description = "Allowlisted origin/path patterns mapped to download preview policies.";
        };
      };
    };
  };

  config = lib.mkIf useTyler (
    let
      tylerPkg = inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.tyler;
      tomlFormat = pkgs.formats.toml { };
      cleanSites = lib.mapAttrs (
        _: rule:
        lib.filterAttrs (_: v: v != null) {
          inherit (rule)
            javascript
            external_resources
            formats
            ;
        }
      ) cfg.preview.downloads.sites;
      tylerConfig = {
        theme = "gruvbox-dark";

        chrome = {
          layout = "hud";
          visibility = "hidden";
          auto_peek = true;
        };

        vault = {
          server_url = "https://vw.faragao.net";
          email = "andre@faragao.net";
          auto_lock_minutes = 15;
        };

        tabs.tree = {
          enabled = true;
        };

        share = {
          auto_lock_vault = true;
          suppress_chrome_peek = true;
          max_width = 1920;
          max_height = 1080;
          max_fps = 30;
          self_browser_surface = "exclude";
        };

        userscripts = {
          inherit (cfg.userscripts) enabled;
        };

        preview = {
          markdown = {
            inherit (cfg.preview.markdown)
              enabled
              local_files
              raw_web_urls
              remote_images
              mermaid
              math
              syntax_highlight
              toc
              width
              ;
          };
          downloads = {
            inherit (cfg.preview.downloads)
              enabled
              max_size_mb
              target
              window_app_id
              formats
              javascript
              external_resources
              ;
            sites = cleanSites;
          };
        };
      };
    in
    {
      home.packages = [ tylerPkg ];

      xdg.configFile = {
        "tyler/config.toml".source = tomlFormat.generate "tyler-config.toml" tylerConfig;

        "tyler/userscripts/google-chat-preview-click.user.js" =
          lib.mkIf cfg.userscripts.googleChatPreviewClick
            {
              text = ''
                // ==UserScript==
                // @name        Google Chat Preview Card Click
                // @namespace   tyler-recipes
                // @version     1.4
                // @description Forward normal clicks on Google Chat .html/.md attachment cards to their download button
                // @match       https://chat.google.com/*
                // @match       https://mail.google.com/*
                // @run-at      document-idle
                // ==/UserScript==
                (() => {
                  "use strict";
                  if (window.__tylerGChatPreviewHooked) return;
                  window.__tylerGChatPreviewHooked = "1.4";

                  const PREVIEW_EXT_RE = /\.(?:html?|md|markdown)(?:$|\b)/i;
                  const NON_PREVIEW_ACTION_RE =
                    /\b(?:(?:add|save)\b.{0,120}\bto drive|organize|delete|remove|more|menu|options|share|reply|forward|copy|edit|react|emoji|close|dismiss)\b/i;
                  const DOWNLOAD_SEL =
                    "button[aria-label*='Download' i], [role='button'][aria-label*='Download' i], [data-tooltip*='Download' i], a[download], a[href*='get_attachment_url']";
                  const VIEWER_CLOSE_SEL =
                    ".ndfHFb-c4YZDc-TvD9Pc-LgbsSe, button[aria-label*='Close' i], [role='button'][aria-label*='Close' i], [data-tooltip*='Close' i]";

                  let activeWatchFinish = null;

                  function parentAcrossShadow(node) {
                    if (!node) return null;
                    if (node.parentElement) return node.parentElement;
                    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
                    return root && root.host ? root.host : null;
                  }

                  function isVisible(el) {
                    if (!el || el.nodeType !== 1 || el.hidden || el.getAttribute("aria-hidden") === "true") {
                      return false;
                    }
                    if (typeof window.getComputedStyle === "function") {
                      const style = window.getComputedStyle(el);
                      if (style && (style.display === "none" || style.visibility === "hidden")) {
                        return false;
                      }
                    }
                    if (typeof el.getBoundingClientRect !== "function") return false;
                    const rect = el.getBoundingClientRect();
                    return rect.width > 0 && rect.height > 0;
                  }

                  function queryAllDeep(root, selector) {
                    const out = [];
                    if (!root || !root.querySelectorAll) return out;
                    const direct = root.querySelectorAll(selector);
                    for (let i = 0; i < direct.length; i += 1) {
                      out.push(direct[i]);
                    }
                    const all = root.querySelectorAll("*");
                    for (let i = 0; i < all.length; i += 1) {
                      if (all[i].shadowRoot) {
                        const sub = queryAllDeep(all[i].shadowRoot, selector);
                        for (let j = 0; j < sub.length; j += 1) {
                          out.push(sub[j]);
                        }
                      }
                    }
                    return out;
                  }

                  function findVisibleMatch(root, selector) {
                    const matches = queryAllDeep(root, selector);
                    for (let i = 0; i < matches.length; i += 1) {
                      if (isVisible(matches[i])) return matches[i];
                    }
                    return matches[0] || null;
                  }

                  function activateControl(el) {
                    if (!el) return;
                    if (el.tagName === "A" || el.tagName === "BUTTON") {
                      el.click();
                      return;
                    }
                    const rect =
                      typeof el.getBoundingClientRect === "function"
                        ? el.getBoundingClientRect()
                        : { left: 0, top: 0, width: 0, height: 0 };
                    const cx = Math.round(rect.left + rect.width / 2);
                    const cy = Math.round(rect.top + rect.height / 2);
                    const base = {
                      bubbles: true,
                      cancelable: true,
                      view: window,
                      clientX: cx,
                      clientY: cy,
                    };
                    el.dispatchEvent(new MouseEvent("mousedown", Object.assign({}, base, { button: 0, buttons: 1 })));
                    el.dispatchEvent(new MouseEvent("mouseup", Object.assign({}, base, { button: 0, buttons: 0 })));
                    el.dispatchEvent(new MouseEvent("click", Object.assign({}, base, { button: 0, buttons: 0 })));
                  }

                  function isDownloadControl(el) {
                    if (!el || el.nodeType !== 1) return false;
                    if (el.hasAttribute("download")) return true;
                    const href = el.getAttribute("href") || "";
                    if (/get_attachment_url/i.test(href)) return true;
                    const label = [
                      el.getAttribute("aria-label") || "",
                      el.getAttribute("data-tooltip") || "",
                      el.getAttribute("title") || "",
                    ].join(" ");
                    return /\bdownload\b/i.test(label);
                  }

                  function isNonPreviewAction(el) {
                    if (!el || el.nodeType !== 1) return false;
                    const label = [
                      el.getAttribute("aria-label") || "",
                      el.getAttribute("data-tooltip") || "",
                      el.getAttribute("title") || "",
                    ].join(" ");
                    return NON_PREVIEW_ACTION_RE.test(label);
                  }

                  function isExternalLink(el) {
                    if (!el || el.nodeType !== 1 || !el.matches || !el.matches("a[href]")) return false;
                    const rawHref = el.getAttribute("href") || "";
                    if (!rawHref || rawHref.startsWith("#")) return false;
                    try {
                      const u = new URL(rawHref, location.href);
                      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
                      if (u.origin === location.origin) return false;
                      if (/get_attachment_url/i.test(rawHref)) return false;
                      return !/(^|\.)(chat\.google\.com|mail\.google\.com|drive\.google\.com|googleusercontent\.com)$/i.test(
                        u.hostname
                      );
                    } catch (_) {
                      return false;
                    }
                  }

                  function findInteractiveControl(start) {
                    for (let cur = start; cur; cur = parentAcrossShadow(cur)) {
                      if (cur.nodeType === 1 && cur.matches && cur.matches("button, [role='button'], a[href]")) {
                        return cur;
                      }
                    }
                    return null;
                  }

                  function cardText(card) {
                    const parts = [
                      card.getAttribute("aria-label") || "",
                      card.getAttribute("title") || "",
                      card.getAttribute("data-tooltip") || "",
                    ];
                    let total = parts.join(" ").length;
                    if (document.createTreeWalker) {
                      const tw = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
                      let node;
                      let chunks = 0;
                      while (chunks < 120 && total < 4000 && (node = tw.nextNode())) {
                        const val = node.nodeValue ? node.nodeValue.trim() : "";
                        if (val) {
                          const snippet = val.length > 300 ? val.slice(0, 300) : val;
                          parts.push(snippet);
                          chunks += 1;
                          total += snippet.length + 1;
                        }
                      }
                    } else if (card.textContent) {
                      parts.push(card.textContent.slice(0, 4000));
                    }
                    return parts.join(" ");
                  }

                  function extractViewerFilename(dlg) {
                    const metaNodes = queryAllDeep(dlg, "div, span, script");
                    for (let i = 0; i < metaNodes.length; i += 1) {
                      const el = metaNodes[i];
                      if (el.children && el.children.length > 0) continue;
                      const raw = el.textContent ? el.textContent.trim() : "";
                      if (!raw || raw[0] !== "{" || raw.length > 8000 || raw.indexOf('"title"') === -1) continue;
                      try {
                        const parsed = JSON.parse(raw);
                        if (parsed && typeof parsed.title === "string" && parsed.title.trim()) {
                          return parsed.title.trim();
                        }
                      } catch (_) {
                        const m = /"title"\s*:\s*"([^"]+)"/.exec(raw);
                        if (m && m[1] && m[1].trim()) return m[1].trim();
                      }
                    }

                    const headerNodes = queryAllDeep(
                      dlg,
                      ".ndfHFb-c4YZDc-V1ur5d, [role='heading'], [data-tooltip], [aria-label]"
                    );
                    for (let i = 0; i < headerNodes.length; i += 1) {
                      const n = headerNodes[i];
                      const candidates = [
                        n.getAttribute("data-tooltip") || "",
                        n.getAttribute("aria-label") || "",
                        n.getAttribute("title") || "",
                      ];
                      const txt = n.textContent ? n.textContent.trim() : "";
                      if (txt && txt.length <= 200) candidates.push(txt);
                      for (let j = 0; j < candidates.length; j += 1) {
                        const val = candidates[j].trim();
                        if (val && PREVIEW_EXT_RE.test(val)) return val;
                      }
                    }

                    const topLeaves = queryAllDeep(dlg, "div, span, h1, h2, h3, a, p");
                    for (let i = 0; i < topLeaves.length; i += 1) {
                      const n = topLeaves[i];
                      if (n.children && n.children.length > 0) continue;
                      const txt = n.textContent ? n.textContent.trim() : "";
                      if (!txt || txt.length > 200 || !PREVIEW_EXT_RE.test(txt)) continue;
                      if (typeof n.getBoundingClientRect !== "function") continue;
                      const rect = n.getBoundingClientRect();
                      if (rect.top >= 0 && rect.top <= 100 && rect.width > 0 && rect.height > 0) {
                        return txt;
                      }
                    }

                    if (!dlg.matches || !dlg.matches(".ndfHFb-c4YZDc")) {
                      const fallback = cardText(dlg);
                      if (fallback.length <= 600) return fallback;
                    }
                    return "";
                  }

                  function isInsideViewer(node) {
                    for (let cur = node; cur; cur = parentAcrossShadow(cur)) {
                      if (
                        cur.nodeType === 1 &&
                        cur.matches &&
                        cur.matches(".ndfHFb-c4YZDc, [aria-label*='Showing viewer' i]")
                      ) {
                        return true;
                      }
                    }
                    return false;
                  }

                  function findAttachmentCard(start, ctrl) {
                    for (let cur = start; cur; cur = parentAcrossShadow(cur)) {
                      if (cur.nodeType !== 1 || !cur.matches) continue;
                      if (
                        cur.matches(
                          "[data-attachment-id], [data-download-url], [data-attachment-url], [data-drive-id]"
                        )
                      ) {
                        return cur;
                      }
                      if (
                        cur.matches(".XK7VZb, [role='dialog']") &&
                        !cur.matches(".ndfHFb-c4YZDc, [aria-label*='Showing viewer' i]") &&
                        cardText(cur).length <= 400
                      ) {
                        return cur;
                      }
                    }
                    if (ctrl && PREVIEW_EXT_RE.test(cardText(ctrl)) && cardText(ctrl).length <= 300) {
                      return ctrl;
                    }
                    for (let cur = start; cur; cur = parentAcrossShadow(cur)) {
                      if (
                        cur.nodeType === 1 &&
                        cur.matches &&
                        cur.matches("[role='link'], [tabindex='0']") &&
                        PREVIEW_EXT_RE.test(cardText(cur)) &&
                        cardText(cur).length <= 300
                      ) {
                        return cur;
                      }
                    }
                    let depth = 0;
                    for (let cur = start; cur && depth < 8; cur = parentAcrossShadow(cur), depth += 1) {
                      if (cur === document.body || cur === document.documentElement) break;
                      if (cur.nodeType !== 1 || !cur.matches) continue;
                      if (cur.matches(".ndfHFb-c4YZDc, [aria-label*='Showing viewer' i]")) break;
                      const txt = cardText(cur);
                      if (txt.length <= 300 && PREVIEW_EXT_RE.test(txt)) {
                        return cur;
                      }
                    }
                    if (!ctrl) {
                      for (let cur = start; cur; cur = parentAcrossShadow(cur)) {
                        if (cur.nodeType === 1 && cur.matches && cur.matches("[role='listitem']")) {
                          return cur;
                        }
                      }
                    }
                    return null;
                  }

                  function findVisibleDownloadControl(root) {
                    return findVisibleMatch(root, DOWNLOAD_SEL);
                  }

                  function findCloseControl(root) {
                    return findVisibleMatch(root, VIEWER_CLOSE_SEL);
                  }

                  function sendEscapeDismiss(dlg) {
                    const escInit = {
                      key: "Escape",
                      code: "Escape",
                      keyCode: 27,
                      which: 27,
                      bubbles: true,
                      cancelable: true,
                    };
                    const targets = [dlg, document.activeElement || document.body, document];
                    for (let i = 0; i < targets.length; i += 1) {
                      if (targets[i] && targets[i].dispatchEvent) {
                        targets[i].dispatchEvent(new KeyboardEvent("keydown", escInit));
                      }
                    }
                  }

                  function dismissDialog(dlg) {
                    const tryClose = () => {
                      const closeBtn = findCloseControl(dlg);
                      if (closeBtn && isVisible(closeBtn)) {
                        activateControl(closeBtn);
                        return true;
                      }
                      return false;
                    };
                    if (!tryClose()) {
                      sendEscapeDismiss(dlg);
                    }
                    setTimeout(() => {
                      if (!dlg || !dlg.isConnected || !isVisible(dlg)) return;
                      tryClose();
                      sendEscapeDismiss(dlg);
                    }, 350);
                  }

                  function watchDialogFallback(clickedCard) {
                    if (activeWatchFinish) {
                      activeWatchFinish();
                    }
                    let done = false;
                    let timer = null;
                    let poll = null;
                    const obs = new MutationObserver(() => inspect());
                    const finish = () => {
                      if (done) return;
                      done = true;
                      obs.disconnect();
                      if (timer !== null) clearTimeout(timer);
                      if (poll !== null) clearInterval(poll);
                      if (activeWatchFinish === finish) activeWatchFinish = null;
                    };
                    activeWatchFinish = finish;

                    function inspect() {
                      const seen = [];
                      const viewers = document.querySelectorAll(".ndfHFb-c4YZDc");
                      for (let i = 0; i < viewers.length; i += 1) {
                        seen.push(viewers[i]);
                      }
                      const dialogs = document.querySelectorAll("[role='dialog'], [aria-modal='true']");
                      for (let i = 0; i < dialogs.length; i += 1) {
                        if (seen.indexOf(dialogs[i]) === -1) seen.push(dialogs[i]);
                      }
                      for (let i = 0; i < seen.length; i += 1) {
                        const dlg = seen[i];
                        if (clickedCard && dlg === clickedCard) continue;
                        if (dlg.matches(".XK7VZb") || !isVisible(dlg)) continue;
                        const aria = dlg.getAttribute("aria-label") || "";
                        const isViewerDialog =
                          dlg.matches(".ndfHFb-c4YZDc") ||
                          dlg.getAttribute("aria-modal") === "true" ||
                          /viewer/i.test(aria) ||
                          !!findCloseControl(dlg);
                        if (!isViewerDialog) continue;
                        const dl = findVisibleDownloadControl(dlg);
                        if (dl && isVisible(dl) && PREVIEW_EXT_RE.test(extractViewerFilename(dlg))) {
                          finish();
                          activateControl(dl);
                          setTimeout(() => dismissDialog(dlg), 80);
                          return;
                        }
                      }
                    }

                    if (document.body) {
                      obs.observe(document.body, {
                        childList: true,
                        subtree: true,
                        attributes: true,
                        attributeFilter: ["style", "class", "aria-hidden", "hidden"],
                      });
                    }
                    timer = setTimeout(finish, 5000);
                    poll = setInterval(inspect, 100);
                    inspect();
                  }

                  function armViewerFallback(clickedCard) {
                    watchDialogFallback(clickedCard);
                    try {
                      if (window.top && window.top !== window) {
                        window.top.postMessage({ type: "__tyler_gchat_arm_viewer" }, "*");
                      }
                    } catch (_) {}
                  }

                  window.addEventListener("message", (ev) => {
                    if (!ev.data || ev.data.type !== "__tyler_gchat_arm_viewer") return;
                    if (
                      ev.origin !== location.origin &&
                      !/^https:\/\/(?:chat|mail)\.google\.com$/i.test(ev.origin)
                    ) {
                      return;
                    }
                    watchDialogFallback(null);
                  });

                  function installPersistentViewerWatcher() {
                    let viewerHandled = false;
                    let scanQueued = false;
                    let pollTimer = null;

                    function checkViewer() {
                      const dlg = document.querySelector(".ndfHFb-c4YZDc");
                      if (!dlg || !isVisible(dlg)) {
                        viewerHandled = false;
                        if (!dlg && pollTimer !== null) {
                          clearInterval(pollTimer);
                          pollTimer = null;
                        }
                        return;
                      }
                      if (pollTimer === null) {
                        pollTimer = setInterval(scheduleScan, 250);
                      }
                      if (viewerHandled) return;
                      const filename = extractViewerFilename(dlg);
                      if (!filename) return;
                      if (!PREVIEW_EXT_RE.test(filename)) {
                        viewerHandled = true;
                        return;
                      }
                      const dl = findVisibleDownloadControl(dlg);
                      if (!dl || !isVisible(dl)) return;
                      viewerHandled = true;
                      activateControl(dl);
                      setTimeout(() => dismissDialog(dlg), 80);
                    }

                    function scheduleScan() {
                      if (scanQueued) return;
                      scanQueued = true;
                      setTimeout(() => {
                        scanQueued = false;
                        checkViewer();
                      }, 100);
                    }

                    const obs = new MutationObserver(() => {
                      if (document.querySelector(".ndfHFb-c4YZDc")) {
                        scheduleScan();
                      } else {
                        viewerHandled = false;
                        if (pollTimer !== null) {
                          clearInterval(pollTimer);
                          pollTimer = null;
                        }
                      }
                    });
                    const root = document.body || document.documentElement;
                    if (root) {
                      obs.observe(root, {
                        childList: true,
                        subtree: true,
                        attributes: true,
                        attributeFilter: ["style", "class", "aria-hidden", "hidden"],
                      });
                    }
                    checkViewer();
                  }

                  installPersistentViewerWatcher();

                  document.addEventListener(
                    "click",
                    (ev) => {
                      if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
                      if (isInsideViewer(ev.target)) return;
                      const ctrl = findInteractiveControl(ev.target);
                      if (isDownloadControl(ctrl) || isNonPreviewAction(ctrl) || isExternalLink(ctrl)) return;
                      const card = findAttachmentCard(ev.target, ctrl);
                      if (!card || !PREVIEW_EXT_RE.test(cardText(card))) return;
                      if (ctrl && ctrl !== card) {
                        const ctrlText = cardText(ctrl).trim();
                        if (card.matches("[role='listitem']")) {
                          if (!PREVIEW_EXT_RE.test(ctrlText)) return;
                        } else if (
                          ctrlText !== "" &&
                          !PREVIEW_EXT_RE.test(ctrlText) &&
                          !/\b(preview|open|view|attachment)\b/i.test(ctrlText)
                        ) {
                          return;
                        }
                      }
                      const canInlineDl =
                        !card.matches("[role='listitem']") || card.querySelectorAll(DOWNLOAD_SEL).length === 1;
                      const dl = canInlineDl ? findVisibleDownloadControl(card) : null;
                      if (dl && dl !== ctrl) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        activateControl(dl);
                        return;
                      }
                      armViewerFallback(card);
                    },
                    true
                  );
                })();
              '';
            };

        "hypr/xdph.conf".text = ''
          # Tyler Wayland screen-share picker configuration for xdg-desktop-portal-hyprland
          screencopy {
              custom_picker_binary = /etc/profiles/per-user/${config.home.username}/bin/tyler-share-picker
              allow_token_by_default = true
          }
        '';
      };
    }
  );
}
