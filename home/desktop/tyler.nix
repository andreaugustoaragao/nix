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
                // @version     1.1
                // @description Forward normal clicks on Google Chat .html/.md attachment cards to their download button
                // @match       https://chat.google.com/*
                // @match       https://mail.google.com/*
                // @run-at      document-idle
                // ==/UserScript==
                (() => {
                  "use strict";
                  if (window.__tylerGChatPreviewHooked) return;
                  window.__tylerGChatPreviewHooked = true;

                  const PREVIEW_EXT_RE = /\.(?:html?|md|markdown)(?:$|\b)/i;
                  const NON_PREVIEW_ACTION_RE =
                    /\b(?:(?:add|save)\b.{0,120}\bto drive|organize|delete|remove|more|menu|options|share|reply|forward|copy|edit|react|emoji|close|dismiss)\b/i;
                  const DOWNLOAD_SEL =
                    "button[aria-label*='Download' i], [role='button'][aria-label*='Download' i], [data-tooltip*='Download' i], a[download], a[href*='get_attachment_url']";

                  function parentAcrossShadow(node) {
                    if (!node) return null;
                    if (node.parentElement) return node.parentElement;
                    const root = typeof node.getRootNode === "function" ? node.getRootNode() : null;
                    return root && root.host ? root.host : null;
                  }

                  function queryDeep(root, selector) {
                    if (!root || !root.querySelector) return null;
                    const direct = root.querySelector(selector);
                    if (direct) return direct;
                    const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
                    for (let i = 0; i < all.length; i += 1) {
                      if (all[i].shadowRoot) {
                        const hit = queryDeep(all[i].shadowRoot, selector);
                        if (hit) return hit;
                      }
                    }
                    return null;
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
                    if (document.createTreeWalker) {
                      const tw = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
                      let node;
                      while ((node = tw.nextNode())) {
                        if (node.nodeValue && node.nodeValue.trim()) {
                          parts.push(node.nodeValue.trim());
                        }
                      }
                    } else if (card.textContent) {
                      parts.push(card.textContent);
                    }
                    return parts.join(" ");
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
                    }
                    if (ctrl && PREVIEW_EXT_RE.test(cardText(ctrl)) && cardText(ctrl).length <= 300) {
                      return ctrl;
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

                  function findDownloadControl(root) {
                    return queryDeep(root, DOWNLOAD_SEL);
                  }

                  function dismissDialog(dlg) {
                    const closeBtn = queryDeep(
                      dlg,
                      "button[aria-label*='Close' i], [role='button'][aria-label*='Close' i], [data-tooltip*='Close' i]"
                    );
                    if (closeBtn) {
                      closeBtn.click();
                      return;
                    }
                    document.dispatchEvent(
                      new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true })
                    );
                  }

                  function watchDialogFallback() {
                    let done = false;
                    const finish = () => {
                      if (done) return;
                      done = true;
                      obs.disconnect();
                    };
                    const inspect = () => {
                      const dialogs = document.querySelectorAll("[role='dialog'], [aria-modal='true']");
                      for (let i = 0; i < dialogs.length; i += 1) {
                        const dlg = dialogs[i];
                        const dl = findDownloadControl(dlg);
                        if (dl && PREVIEW_EXT_RE.test(cardText(dlg))) {
                          finish();
                          dl.click();
                          setTimeout(() => dismissDialog(dlg), 50);
                          return;
                        }
                      }
                    };
                    const obs = new MutationObserver(inspect);
                    if (document.body) {
                      obs.observe(document.body, { childList: true, subtree: true });
                    }
                    setTimeout(finish, 1500);
                  }

                  document.addEventListener(
                    "click",
                    (ev) => {
                      if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
                      const ctrl = findInteractiveControl(ev.target);
                      if (isDownloadControl(ctrl) || isNonPreviewAction(ctrl) || isExternalLink(ctrl)) return;
                      const card = findAttachmentCard(ev.target, ctrl);
                      if (!card || !PREVIEW_EXT_RE.test(cardText(card))) return;
                      if (ctrl && ctrl !== card && !PREVIEW_EXT_RE.test(cardText(ctrl))) return;
                      const canInlineDl =
                        !card.matches("[role='listitem']") || card.querySelectorAll(DOWNLOAD_SEL).length === 1;
                      const dl = canInlineDl ? findDownloadControl(card) : null;
                      if (dl && dl !== ctrl) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        dl.click();
                        return;
                      }
                      watchDialogFallback();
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
