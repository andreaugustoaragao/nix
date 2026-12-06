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
      tylerUserscripts = inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.userscripts;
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
              source = "${tylerUserscripts}/share/tyler/userscripts/google-chat-preview-click.user.js";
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
