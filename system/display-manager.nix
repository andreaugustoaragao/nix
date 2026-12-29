{
  config,
  pkgs,
  lib,
  unstable-pkgs,
  appearance,
  owner,
  hostName,
  autoLogin,
  displays ? {
    dp1 = "DP-3";
    dp2 = "DP-5";
    dp3 = "DP-4";
  },
  ...
}:

let
  useGraphicalGreeter = hostName == "workstation";
  c = appearance.dark;
  toolkit = import ../home/appearance/toolkit.nix { inherit lib appearance; };
  landscapeWallpaper = ../assets/wallpapers/chiryu-horse-fair.jpg;
  portraitWallpaper = ../assets/wallpapers/atake-sudden-shower.jpg;
  cursorThemeName = "Bibata-Modern-Classic";
  cursorSize = "24";
  greeterDataDirs = lib.concatStringsSep ":" [
    "${loginSessions}/share"
    "${pkgs.bibata-cursors}/share"
    "${pkgs.adwaita-icon-theme}/share"
  ];
  niriSession = pkgs.writeShellScriptBin "niri-session" ''
    NIRI_BIN=${lib.getExe unstable-pkgs.niri}
    SYSTEMCTL_BIN=${lib.getExe' pkgs.systemd "systemctl"}
    ${builtins.readFile ./niri-session.sh}
  '';
  hyprlandSession = pkgs.writeShellScript "hyprland-session" ''
    set -e
    ${pkgs.systemd}/bin/systemctl --user start --job-mode=replace-irreversibly niri-shutdown.target
    exec ${lib.getExe pkgs.uwsm} start -e -D Hyprland ${config.programs.hyprland.package}/bin/start-hyprland
  '';
  # Give the greeter one entry per compositor rather than scanning overlapping profiles.
  # Prefix with 01-/02- so Hyprland sorts first by default.
  loginSessions = pkgs.runCommand "greetd-sessions" { } ''
    mkdir -p "$out/share/wayland-sessions" "$out/share/xsessions"
    cat > "$out/share/wayland-sessions/01-hyprland.desktop" <<EOF
    [Desktop Entry]
    Name=Hyprland
    Exec=${hyprlandSession}
    Type=Application
    DesktopNames=Hyprland
    EOF
    cat > "$out/share/wayland-sessions/02-niri.desktop" <<EOF
    [Desktop Entry]
    Name=Niri
    Exec=${lib.getExe niriSession}
    Type=Application
    DesktopNames=niri
    EOF
  '';
  regreetRunner = pkgs.writeShellApplication {
    name = "workstation-regreet-run";
    runtimeInputs = [
      config.services.displayManager.regreet.package
      config.programs.hyprland.package
      pkgs.swaybg
    ];
    text = ''
      export XDG_DATA_DIRS="${greeterDataDirs}"
      export XCURSOR_THEME="${cursorThemeName}"
      export XCURSOR_SIZE="${cursorSize}"
      export HYPRCURSOR_THEME="${cursorThemeName}"
      export HYPRCURSOR_SIZE="${cursorSize}"
      export GTK_USE_PORTAL=0

      # Paint each monitor with its expected desktop wallpaper while greetd is active.
      swaybg \
        -o "${displays.dp1}" -i "${landscapeWallpaper}" -m fill \
        -o "${displays.dp2}" -i "${portraitWallpaper}" -m fill \
        -o "${displays.dp3}" -i "${portraitWallpaper}" -m fill &
      swaybg_pid=$!
      trap 'kill "$swaybg_pid" 2>/dev/null || true' EXIT

      regreet -c /etc/greetd/regreet.toml -s /etc/greetd/regreet.css || true
      exec hyprctl dispatch 'hl.dsp.exit()'
    '';
  };
  greeterHyprlandConfig = pkgs.writeText "workstation-greeter-hyprland.lua" ''
    hl.monitor({
      ["output"] = "${displays.dp1}",
      ["mode"] = "3840x2160@144",
      ["position"] = "1440x0",
      ["scale"] = 1.25,
      ["transform"] = 0
    })
    hl.monitor({
      ["output"] = "${displays.dp2}",
      ["mode"] = "3840x2160@120",
      ["position"] = "0x0",
      ["scale"] = 1.5,
      ["transform"] = 3
    })
    hl.monitor({
      ["output"] = "${displays.dp3}",
      ["mode"] = "3840x2160@120",
      ["position"] = "4512x0",
      ["scale"] = 1.5,
      ["transform"] = 3
    })
    hl.monitor({
      ["output"] = "",
      ["mode"] = "preferred",
      ["position"] = "auto",
      ["scale"] = "auto"
    })

    hl.env("XCURSOR_THEME", "${cursorThemeName}")
    hl.env("XCURSOR_SIZE", "${cursorSize}")
    hl.env("HYPRCURSOR_THEME", "${cursorThemeName}")
    hl.env("HYPRCURSOR_SIZE", "${cursorSize}")

    hl.config({
      ["animations"] = {
        ["enabled"] = false
      },
      ["debug"] = {
        ["vfr"] = true
      },
      ["decoration"] = {
        ["rounding"] = 0,
        ["shadow"] = {
          ["enabled"] = false
        }
      },
      ["general"] = {
        ["border_size"] = 0,
        ["gaps_in"] = 0,
        ["gaps_out"] = 0
      },
      ["input"] = {
        ["follow_mouse"] = 1,
        ["kb_layout"] = "us",
        ["kb_options"] = "compose:caps",
        ["kb_variant"] = "mac"
      },
      ["misc"] = {
        ["background_color"] = "rgb(${lib.removePrefix "#" c.base})",
        ["disable_autoreload"] = true,
        ["disable_hyprland_logo"] = true,
        ["disable_splash_rendering"] = true
      },
      ["render"] = {
        ["cm_auto_hdr"] = 0
      }
    })

    hl.window_rule({
      ["name"] = "regreet_main_display",
      ["match"] = {
        ["class"] = ".*"
      },
      ["monitor"] = "${displays.dp1}",
      ["fullscreen"] = true
    })

    hl.on("hyprland.start", function()
      hl.dispatch(hl.dsp.focus({ monitor = "${displays.dp1}" }))
      hl.exec_cmd("${lib.getExe regreetRunner}")
    end)
  '';
  regreetCss = ''
    ${toolkit.dark.gtk4}

    window,
    window.background {
      background-color: ${c.base};
      color: ${c.text};
      border: none;
      border-radius: 0;
      box-shadow: none;
    }

    frame,
    overlay > box.background {
      background-image: none;
      background-color: rgba(40, 40, 40, 0.92);
      color: ${c.text};
      border: 1px solid ${c.surface1};
      border-radius: 12px;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
    }

    frame > border {
      border: none;
    }

    label {
      color: ${c.text};
    }

    entry,
    passwordentry {
      background-image: none;
      background-color: ${c.surface0};
      color: ${c.text};
      caret-color: ${c.yellow};
      border: 1px solid ${c.surface2};
      border-radius: 8px;
      padding: 6px 12px;
      min-height: 36px;
    }

    entry:focus-within,
    passwordentry:focus-within {
      border-color: ${c.green};
      box-shadow: 0 0 0 1px ${c.green};
    }

    button,
    dropdown > button,
    combobox button {
      background-image: none;
      background-color: ${c.surface0};
      color: ${c.text};
      border: 1px solid ${c.surface2};
      border-radius: 8px;
      padding: 6px 14px;
    }

    button:hover,
    dropdown > button:hover,
    combobox button:hover {
      background-image: none;
      background-color: ${c.surface1};
      border-color: ${c.overlay0};
    }

    button.suggested-action {
      background-image: none;
      background-color: ${c.green};
      color: ${c.base};
      border-color: ${c.green};
      font-weight: 700;
    }

    button.suggested-action:hover {
      background-image: none;
      background-color: ${c.yellow};
      color: ${c.base};
      border-color: ${c.yellow};
    }

    button.destructive-action {
      background-image: none;
      background-color: rgba(40, 40, 40, 0.90);
      color: ${c.red};
      border-color: ${c.surface2};
    }

    button.destructive-action:hover {
      background-image: none;
      background-color: ${c.red};
      color: ${c.base};
      border-color: ${c.red};
    }

    popover > contents {
      background-image: none;
      background-color: ${c.surface0};
      color: ${c.text};
      border: 1px solid ${c.surface2};
      border-radius: 10px;
    }
  '';
  desktopGreeter = pkgs.writeShellScriptBin "desktop-greeter" (
    if useGraphicalGreeter then
      ''
        set -eu
        export HOME="''${XDG_RUNTIME_DIR:-/tmp}/greeter-home"
        export XDG_CONFIG_HOME="$HOME/.config"
        export XDG_CACHE_HOME="$HOME/.cache"
        export XDG_DATA_DIRS="${greeterDataDirs}"
        export XCURSOR_THEME="${cursorThemeName}"
        export XCURSOR_SIZE="${cursorSize}"
        export HYPRCURSOR_THEME="${cursorThemeName}"
        export HYPRCURSOR_SIZE="${cursorSize}"
        export GTK_USE_PORTAL=0
        mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
        exec ${pkgs.dbus}/bin/dbus-run-session ${config.programs.hyprland.package}/bin/start-hyprland -- --config ${greeterHyprlandConfig} >/var/log/regreet/hyprland-greeter.log 2>&1
      ''
    else
      ''
        exec ${pkgs.tuigreet}/bin/tuigreet --time \
          --sessions ${loginSessions}/share/wayland-sessions \
          --xsessions ${loginSessions}/share/xsessions \
          --cmd ${lib.escapeShellArg (lib.getExe niriSession)} "$@"
      ''
  );
in
{
  services.displayManager.regreet = lib.mkIf useGraphicalGreeter {
    enable = true;
    theme.name = "Adwaita-dark";
    cursorTheme = {
      package = pkgs.bibata-cursors;
      name = cursorThemeName;
    };
    font = {
      package = pkgs.geist-font;
      name = "Geist";
      size = 14;
    };
    extraCss = regreetCss;
    settings = {
      appearance = {
        greeting_msg = "FIORAGAO";
      };
      background = {
        path = landscapeWallpaper;
        fit = "Cover";
      };
      commands = {
        reboot = [
          "systemctl"
          "reboot"
        ];
        poweroff = [
          "systemctl"
          "poweroff"
        ];
      };
      GTK = {
        application_prefer_dark_theme = true;
      };
      widget.clock = {
        format = "%a %b %d  •  %H:%M";
        locale = "en_US";
        resolution = "1s";
        label_width = 240;
      };
    };
  };

  # Grant the greeter user access to /dev/dri/renderD* so Hyprland + ReGreet
  # can initialize Mesa EGL/GBM under SessionClass::Greeter.
  users.users.greeter.extraGroups = lib.mkIf useGraphicalGreeter [
    "video"
    "render"
  ];

  # Ensure ReGreet always defaults to the primary user + Hyprland on boot.
  systemd.tmpfiles.settings."11-regreet-default-session" = lib.mkIf useGraphicalGreeter {
    "/var/lib/regreet/state.toml"."f+" = {
      user = "greeter";
      group = "greeter";
      mode = "0644";
      argument = ''
        last_user = "${owner.name}"

        [user_to_last_sess]
        ${owner.name} = "Hyprland"
      '';
    };
  };

  services.greetd = {
    enable = true;
    # greetd 0.10.3 starts default_session as SessionClass::Greeter and
    # starts initial_session as SessionClass::User only when /run/greetd.run
    # is absent. Keep the greeter as default_session so a user-session exit
    # while this greetd process is still running starts that login. An exit
    # of the greetd process itself does not. The NixOS module leaves
    # services.greetd.restart false when initial_session is present, and
    # restartIfChanged is false, so activation does not replace the greetd
    # process that is already running and a later daemon exit stays stopped.
    # A greeter after that stop needs an explicitly started greetd. The
    # existing runfile makes that start default_session, not initial_session.
    settings = {
      default_session = {
        user = "greeter";
        # greetd keeps its command for its lifetime. Resolve the launcher
        # through the active system so future rebuilds update the next login.
        command = "/run/current-system/sw/bin/desktop-greeter";
      };
    }
    // lib.optionalAttrs autoLogin {
      initial_session = {
        command = lib.getExe niriSession;
        user = owner.name;
      };
    };
  };

  # Avoid systemd's 5s Type=idle deferral when async boot units (e.g.
  # bt-mt7925-rebind) are still active after graphical dependencies settle.
  systemd.services.greetd.serviceConfig = lib.mkIf (hostName == "workstation") {
    Type = lib.mkForce "exec";
  };

  services.gnome.gnome-keyring.enable = true;

  # Backport the OpenSession race fix until it ships in GNOME Keyring.
  # https://gitlab.gnome.org/GNOME/gnome-keyring/-/merge_requests/112
  nixpkgs.overlays = [
    (final: prev: {
      gnome-keyring = prev.gnome-keyring.overrideAttrs (old: {
        patches = (old.patches or [ ]) ++ [
          (prev.fetchurl {
            name = "gnome-keyring-opensession-error.patch";
            url = "https://gitlab.gnome.org/GNOME/gnome-keyring/-/commit/c06dd839a40517c5c0470fd492d2b07ce1356d2e.patch";
            hash = "sha256-Ejqu51qnxuXWfIzx88iaFklvFTWQSZowEmUez1QT2Rs=";
          })
          (prev.fetchurl {
            name = "gnome-keyring-opensession-client.patch";
            url = "https://gitlab.gnome.org/GNOME/gnome-keyring/-/commit/8fcdeffe67ae8c1600eae9637816acbf73f66b81.patch";
            hash = "sha256-vDLeiHFatIQ/Df8HB7wTPwQtsxzVYXwdwL6Uo99j42M=";
          })
        ];
      });
      # Replace upstream 0.2.0's untrusted XDG_SESSION_ID / GetUser(getuid())
      # lookup with ADR 0005's fail-closed logind D-Bus resolver.
      hyprpolkitagent = prev.hyprpolkitagent.overrideAttrs (
        old:
        let
          patches = (old.patches or [ ]) ++ [
            ../pkgs/hyprpolkitagent-registration.patch
            ../pkgs/hyprpolkitagent-reregister.patch
          ];
        in
        {
          inherit patches;
          passthru = lib.recursiveUpdate (old.passthru or { }) {
            tests.logind-session = final.callPackage ../pkgs/hyprpolkitagent-logind-session-test.nix {
              inherit (old) src;
              inherit patches;
            };
          };
        }
      );
    })
  ];

  security.polkit.enable = true;

  # Update PAM services for greetd
  security.pam.services.greetd.enableGnomeKeyring = true;
  security.pam.services.noctalia = { };

  environment = {
    # Keep Niri in the logind scope for Polkit, with graphical-service cleanup
    # on logout. The greeter, autologin, and desktop entry use this same wrapper.
    systemPackages = [
      (lib.hiPrio niriSession)
      desktopGreeter
    ];

    # Add the home-manager per-user profile zsh path to /etc/shells so
    # pkexec doesn't reject $SHELL (which gets set to that path during
    # login). NixOS's programs.zsh.enable already adds the system path
    # /run/current-system/sw/bin/zsh; this just covers the per-user
    # variant.
    shells = [
      "/etc/profiles/per-user/${owner.name}/bin/zsh"
    ];
  };
}
