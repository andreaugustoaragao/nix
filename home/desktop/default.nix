{
  config,
  pkgs,
  lib,
  unstable-pkgs,
  hostName,
  personalOnly,
  ...
}:
let
  baseEditor =
    if config.my.agentHarness.grokBuild.enable or false then
      unstable-pkgs.callPackage ../../pkgs/grok-build-desktop.nix { }
    else
      unstable-pkgs.code-cursor;
  editor =
    (pkgs.symlinkJoin {
      name = "${baseEditor.pname}-${baseEditor.version}";
      paths = [ baseEditor ];
      nativeBuildInputs = [ pkgs.makeWrapper ];
      postBuild = ''
        for bin in cursor grok-build; do
          if [ -e "$out/bin/$bin" ]; then
            rm "$out/bin/$bin"
            makeWrapper "${baseEditor}/bin/$bin" "$out/bin/$bin" \
              --run '
                if command -v desktop-colors >/dev/null 2>&1; then
                  desktop-colors cursor >/dev/null 2>&1 || true
                elif [ -x "/etc/profiles/per-user/${config.home.username}/bin/desktop-colors" ]; then
                  "/etc/profiles/per-user/${config.home.username}/bin/desktop-colors" cursor >/dev/null 2>&1 || true
                fi
              '
          fi
        done
      '';
    }).overrideAttrs
      {
        inherit (baseEditor) pname version meta;
      };
in
{
  imports = [
    # Typed my.displays.* options — single entry point for the
    # dp1/dp2 slot metadata resolved in flake.nix. Import first so
    # consumers below can read config.my.displays.
    ./display-options.nix
    ./hyprland.nix
    ./niri.nix
    ./portal.nix
    ./wayland-services.nix
    ./fuzzel.nix
    ./wlogout.nix
    ./lockscreen.nix
    ./mako.nix
    ./gtk.nix
    ./qt.nix
    ./kitty.nix
    ./hyprpaper.nix
    ./uwsm.nix
    ./screenshot.nix
    ./brave.nix
    ./agent-browsers.nix
    # Pin Brave's Personal/ and Work/ profile dirs so display names
    # stay in lockstep with --profile-directory used by the web-app
    # launchers. Ships a `brave-profiles-reset` script. See module
    # header for the workflow.
    ./brave-profiles.nix
    ./google-chrome.nix
    ./tyler.nix
    ./zed.nix
    ./folio.nix
    ./waybar.nix
    ./wallpapers.nix
    ./thunar.nix
    ./vereda.nix
    ./xresources.nix
    ./cursors.nix
    ./mimeapps.nix
    ./window-switcher.nix
    ./web-apps-launcher.nix
    ./do-not-disturb.nix
    ./noctalia.nix
    ./t3code.nix
    ./tern.nix
  ]
  ++ lib.optionals (hostName != "prl-dev-vm" && hostName != "workstation") [
    ./vscode.nix
    ./swayosd.nix
    ./fcitx.nix
    ./wofi.nix
    ./eww.nix
    ./foot.nix
    ./alacritty.nix
  ]
  ++ lib.optionals (!personalOnly) [
    ./fulcrum.nix
    ./notes.nix
  ]
  ++ lib.optionals (hostName != "prl-dev-vm") [ ./ghostty.nix ]
  ++ lib.optionals (hostName == "prl-dev-vm") [
    ./parallels-displays.nix
  ];

  # The desktop update retains the vendor's existing extension directory.
  home.activation.installCursorExtensions = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    ext_dir="${config.home.homeDirectory}/.cursor/extensions"
    has_ext() {
      for d in "$ext_dir/$1"-*; do
        [ -e "$d" ] && return 0
      done
      return 1
    }
    if ! has_ext qwtel.sqlite-viewer; then
      ${lib.getExe editor} --install-extension qwtel.sqlite-viewer 2>/dev/null || true
    fi
    if ! has_ext zaaack.markdown-editor; then
      ${lib.getExe editor} --install-extension zaaack.markdown-editor 2>/dev/null || true
    fi
  '';

  # Cursor's icon ships in share/pixmaps/ which fuzzel doesn't search.
  # Surfacing it under the hicolor theme so .desktop's Icon=cursor
  # resolves in launchers.
  xdg.dataFile."icons/hicolor/512x512/apps/cursor.png".source = "${editor}/share/pixmaps/cursor.png";

  home.packages =
    with pkgs;
    [
      (pkgs.callPackage ../../pkgs/workstation-jobs.nix { }).desktop
      pavucontrol
      unstable-pkgs.telegram-desktop
      (
        if (hostName == "prl-dev-vm" || hostName == "workstation") then
          unstable-pkgs.bitwarden-desktop
        else
          bitwarden-desktop
      )
      editor
      sniffnet
      qt6.qttools
      (pkgs.callPackage ../../pkgs/pdfcraft.nix { })

      # Video-related packages
      snapshot
      mpv
      obs-studio
      obs-studio-plugins.advanced-scene-switcher
      kdePackages.kdenlive
    ]
    ++ lib.optionals (hostName != "prl-dev-vm" && hostName != "workstation") [
      easyeffects
      freelens-bin
      neovide
      obsidian
      swayimg
    ]
    ++ lib.optionals (!personalOnly && (hostName != "prl-dev-vm" && hostName != "workstation")) [
      teams-for-linux
    ]
    ++ lib.optionals (pkgs.stdenv.hostPlatform.system == "x86_64-linux" && hostName != "workstation") [
      zoom-us
      aptakube
    ]
    ++ lib.optionals (hostName == "prl-dev-vm" || hostName == "workstation") [
      playerctl
      prometheus.cli
      simple-scan
      seahorse
      (pkgs.callPackage ../../pkgs/herdr-app.nix { })
      (pkgs.callPackage ../../pkgs/herdr-core.nix { })
      (pkgs.callPackage ../../pkgs/vitals.nix { })
      (pkgs.callPackage ../../pkgs/grok-bot.nix { })
      (pkgs.callPackage ../../pkgs/terminal-browser.nix { })
    ]
    ++ lib.optionals (hostName == "prl-dev-vm") [
      swayimg
      file-roller
    ]
    ++ lib.optionals (hostName == "workstation") [
      (unstable-pkgs.antigravity-ide.override {
        commandLineArgs = "--password-store=gnome-libsecret";
      }).fhs
      (pkgs.symlinkJoin {
        name = "antigravity-hub-${unstable-pkgs.antigravity-hub.version}";
        paths = [ unstable-pkgs.antigravity-hub ];
        nativeBuildInputs = [ pkgs.makeWrapper ];
        postBuild = ''
          rm "$out/bin/antigravity"
          makeWrapper "${unstable-pkgs.antigravity-hub}/bin/antigravity" "$out/bin/antigravity" \
            --add-flags "--password-store=gnome-libsecret"
        '';
      })
    ];

  programs.element-desktop = lib.mkIf (hostName == "workstation") {
    enable = true;
    package = pkgs.symlinkJoin {
      name = "element-desktop-${unstable-pkgs.element-desktop.version}";
      paths = [ unstable-pkgs.element-desktop ];
      nativeBuildInputs = [ pkgs.makeWrapper ];
      postBuild = ''
        rm "$out/bin/element-desktop"
        makeWrapper "${unstable-pkgs.element-desktop}/bin/element-desktop" "$out/bin/element-desktop" \
          --add-flags "--password-store=gnome-libsecret"
      '';
    };
    settings = {
      default_server_config = {
        "m.homeserver" = {
          base_url = "https://matrix.faragao.net";
          server_name = "matrix.faragao.net";
        };
      };
      disable_custom_urls = false;
      disable_guests = true;
      disable_login_language_selector = false;
      disable_3pid_login = true;
      force_verification = true;
      brand = "Element";
      default_theme = "dark";
      show_labs_settings = false;
      default_federate = false;
      room_directory.servers = [ "matrix.faragao.net" ];
      enable_presence_by_hs_url."https://matrix.faragao.net" = false;
      setting_defaults.breadcrumbs = true;
    };
  };
}
