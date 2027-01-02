{
  config,
  inputs,
  lib,
  pkgs,
  useTyler ? false,
  isWorkstation ? false,
  hostName ? "",
  ...
}:
let
  cfg = config.my.tyler;
  # Workstation serves Strata on loopback. prl-dev-vm reaches mac-work
  # through local-llm-forward, because Tyler rejects non-loopback HTTP.
  localLlmAgent = isWorkstation || hostName == "prl-dev-vm";
  agentProviderType = lib.types.submodule {
    options = {
      kind = lib.mkOption {
        type = lib.types.enum [
          "openai"
          "gemini"
          "openai_compat"
        ];
        description = "LLM provider protocol family.";
      };
      model = lib.mkOption {
        type = lib.types.str;
        description = "Model identifier passed to the provider API.";
      };
      base_url = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional API base URL (https:// or loopback http:// for local inference servers).";
      };
      api_key_file = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional runtime file path containing the provider API key (e.g. /run/secrets/...).";
      };
      api_key_command = lib.mkOption {
        type = lib.types.nullOr (lib.types.listOf lib.types.str);
        default = null;
        description = "Optional direct argv command returning the API key on stdout.";
      };
      api_key_env = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Optional environment variable name holding the provider API key.";
      };
      vision = lib.mkOption {
        type = lib.types.nullOr lib.types.bool;
        default = null;
        description = "Whether the model accepts multimodal PNG screenshots (omit or false for text-only local models).";
      };
      max_tokens = lib.mkOption {
        type = lib.types.nullOr (lib.types.ints.between 1 262144);
        default = null;
        description = "Optional maximum completion tokens per turn.";
      };
      context_window = lib.mkOption {
        type = lib.types.nullOr (lib.types.ints.between 256 10000000);
        default = null;
        description = "Optional model context window size in tokens for :agent context-usage telemetry.";
      };
    };
  };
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
              "pdf"
              "image"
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
    command = {
      editing_mode = lib.mkOption {
        type = lib.types.enum [
          "vim"
          "standard"
        ];
        default = "vim";
        description = "Editing mode for Tyler's Command Bar and interactive pickers (secret and confirmation prompts always use standard).";
      };
    };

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
          description = "Intercept downloaded .html/.md/.pdf/image attachments from trusted sites into Tyler previews.";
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
              "pdf"
              "image"
            ]
          );
          default = [
            "html"
            "markdown"
            "pdf"
            "image"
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
                "pdf"
                "image"
              ];
            };
            "https://mail.google.com/chat/*" = {
              javascript = true;
              external_resources = "https-assets";
              formats = [
                "html"
                "markdown"
                "pdf"
                "image"
              ];
            };
          };
          description = "Allowlisted origin/path patterns mapped to download preview policies.";
        };
      };
    };

    agent = {
      enabled = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Enable Tyler's built-in :agent browser-driver drawer.";
      };
      default_provider = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = if localLlmAgent then "local" else null;
        description = "Default provider key under my.tyler.agent.providers.";
      };
      trust_level = lib.mkOption {
        type = lib.types.enum [
          "readonly"
          "assisted"
          "autonomous"
        ];
        default = "assisted";
        description = "Policy tier enforced in Rust. Everyday persistent MCP tabs clamp autonomous back to assisted.";
      };
      eval_js = lib.mkOption {
        type = lib.types.enum [
          "disabled"
          "ephemeral_and_loopback"
          "confirm"
          "always"
        ];
        default = "ephemeral_and_loopback";
        description = "Scoped native-V8 evaluate_js policy enforced in Rust.";
      };
      blind_vault_login = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Allow interactive-approval Blind Vault Login without exposing credentials.";
      };
      max_steps = lib.mkOption {
        type = lib.types.ints.between 1 500;
        default = 50;
        description = "Maximum tool-calling turns per prompt.";
      };
      max_generation_attempts = lib.mkOption {
        type = lib.types.ints.between 0 4294967295;
        default = 0;
        description = "Generation attempts per built-in prompt, including retries and Continue (0 disables).";
      };
      max_elapsed_secs = lib.mkOption {
        type = lib.types.ints.between 0 4294967295;
        default = 0;
        description = "Local wall-clock budget in seconds per built-in prompt, including waits (0 disables).";
      };
      request_timeout_secs = lib.mkOption {
        type = lib.types.ints.between 5 600;
        default = 90;
        description = "HTTP request timeout per provider turn in seconds.";
      };
      include_screenshots = lib.mkOption {
        type = lib.types.enum [
          "never"
          "on_demand"
        ];
        default = "on_demand";
        description = "Whether vision-capable models may invoke capture_screenshot.";
      };
      persist_history = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Persist non-private agent drawer transcripts to SQLite (cleared by :sanitize).";
      };
      drawer_width_px = lib.mkOption {
        type = lib.types.ints.between 280 900;
        default = 420;
        description = "Docked right-hand agent drawer width in pixels.";
      };
      show_context_usage = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Show optional context-window token usage telemetry in the :agent drawer footer.";
      };
      show_usage_limits = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Show optional provider usage-left / rate-limit telemetry in the :agent drawer footer.";
      };
      semantic_coloring = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Apply semantic color styling to Markdown headings, bold/italic, code, blockquotes, and links in :agent assistant responses.";
      };
      mcp_enabled = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Opt into binding $XDG_RUNTIME_DIR/tyler/<profile>/agent.sock for external tyler-mcp clients.";
      };
      mcp_allow_ephemeral_tabs = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Allow external tyler-mcp clients to open isolated ephemeral container tabs.";
      };
      ephemeral_password_fill = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Allow agent tools to fill/click non-Vault password inputs strictly inside isolated ephemeral container tabs.";
      };
      mcp_allow_authoring = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Keep userscript and config proposal tools disabled for external MCP clients by default.";
      };
      ephemeral_tab_idle_ttl_secs = lib.mkOption {
        type = lib.types.ints.between 0 86400;
        default = 120;
        description = "Idle TTL in seconds before leaked ephemeral MCP tabs are automatically reaped.";
      };
      idle_shutdown_secs = lib.mkOption {
        type = lib.types.ints.between 0 86400;
        default = 300;
        description = "Idle timeout in seconds before on-demand automation/background/headless Tyler processes gracefully exit (interactive windows are unaffected).";
      };
      dev_inspect_origins = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "Additional HTTP(S) origins permitted for scrubbed 4xx/5xx error body inspection in get_network_requests.";
      };
      providers = lib.mkOption {
        type = lib.types.attrsOf agentProviderType;
        default = lib.optionalAttrs localLlmAgent {
          local = {
            kind = "openai_compat";
            base_url = "http://127.0.0.1:8080/v1";
            model = "local-default";
            vision = true;
            max_tokens = 32768;
            context_window = if isWorkstation then 131072 else 262144;
          };
        };
        description = "Declarative secret-free LLM provider entries for Tyler's [agent.providers.<name>].";
      };
    };
  };

  config = lib.mkIf useTyler (
    let
      tylerPkg = inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.tyler;
      tylerUserscripts = inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.userscripts;
      tomlFormat = pkgs.formats.toml { };
      cleanAgentProviders = lib.mapAttrs (
        _: p:
        lib.filterAttrs (_: v: v != null) {
          inherit (p)
            kind
            model
            base_url
            api_key_file
            api_key_command
            api_key_env
            vision
            max_tokens
            context_window
            ;
        }
      ) cfg.agent.providers;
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
        theme = "system";

        web_theme = {
          enabled = true;
          mode = "harmonize";
          follow_chrome = true;
        };

        chrome = {
          layout = "hairline";
          visibility = "visible";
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

        command = {
          inherit (cfg.command) editing_mode;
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

        profiles = lib.genAttrs [ "automation-work" "automation-personal" ] (_: {
          # Clear the inherited Bitwarden configuration. A missing or locked
          # Agent Vault item must not open the everyday Vault for promotion.
          vault = {
            server_url = "";
            email = "";
          };
          web_theme = {
            enabled = false;
          };
          agent = {
            mcp_enabled = true;
            trust_level = "autonomous";
            eval_js = "ephemeral_and_loopback";
            mcp_allow_ephemeral_tabs = true;
            idle_shutdown_secs = 0;
          };
        });

        agent = {
          inherit (cfg.agent)
            enabled
            trust_level
            eval_js
            blind_vault_login
            max_steps
            max_generation_attempts
            max_elapsed_secs
            request_timeout_secs
            include_screenshots
            persist_history
            drawer_width_px
            show_context_usage
            show_usage_limits
            semantic_coloring
            mcp_enabled
            mcp_allow_ephemeral_tabs
            mcp_allow_authoring
            ephemeral_password_fill
            ephemeral_tab_idle_ttl_secs
            idle_shutdown_secs
            ;
        }
        // lib.optionalAttrs (cfg.agent.default_provider != null) {
          inherit (cfg.agent) default_provider;
        }
        // lib.optionalAttrs (cleanAgentProviders != { }) {
          providers = cleanAgentProviders;
        }
        // lib.optionalAttrs (cfg.agent.dev_inspect_origins != [ ]) {
          inherit (cfg.agent) dev_inspect_origins;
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

      # Override upstream tyler.desktop so xdg-open / terminal Ctrl+Click opens
      # a new window on the current workspace instead of adding a tab to an
      # existing tyler-personal window on another workspace.
      xdg.desktopEntries.tyler = {
        name = "Tyler";
        genericName = "Web Browser";
        comment = "Keyboard-first, tiling-WM-friendly browser";
        exec = "tyler --new-window %u";
        icon = "tyler";
        terminal = false;
        type = "Application";
        categories = [
          "Network"
          "WebBrowser"
        ];
        startupNotify = false;
        mimeType = [
          "text/html"
          "text/markdown"
          "text/xml"
          "application/xhtml+xml"
          "application/pdf"
          "image/avif"
          "image/gif"
          "image/jpeg"
          "image/png"
          "image/svg+xml"
          "image/webp"
          "x-scheme-handler/http"
          "x-scheme-handler/https"
          "x-scheme-handler/about"
          "x-scheme-handler/unknown"
        ];
        settings = {
          StartupWMClass = "tyler-personal";
          TryExec = "tyler";
        };
        actions.new-private-window = {
          name = "New Private Window";
          exec = "tyler --private %u";
        };
      };
    }
  );
}
