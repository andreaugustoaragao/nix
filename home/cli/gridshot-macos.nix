{
  config,
  inputs,
  lib,
  pkgs,
  ...
}:

# Native macOS Gridshot menu-bar screenshot & annotation app.
#
# Default global shortcuts mirror the Linux dev VM (niri/hyprland) with
# Super/Cmd replaced by Option so app Cmd shortcuts stay untouched:
#   - Option+Shift+S   : Capture & annotate (mirrors Mod+Shift+S → gridshot --edit)
#   - Control+Option+S : Quick capture      (mirrors Mod+Alt+S   → gridshot)
#
# Symbolic hotkey #29 (macOS built-in Option+Shift+S selection capture) is
# disabled in darwin/macos-defaults.nix so Gridshot owns Option+Shift+S
# cleanly without racing WindowServer.

let
  homeDir = config.home.homeDirectory;
  gridshotPkg = inputs.gridshot.packages.${pkgs.stdenv.hostPlatform.system}.default;
  srcApp = "${gridshotPkg}/Applications/Gridshot.app";
  destApp = "${homeDir}/Applications/Gridshot.app";
  stampFile = "${homeDir}/Applications/.gridshot-store-path";
in
{
  home.packages = [ gridshotPkg ];

  # Sync Gridshot.app to a stable real bundle under ~/Applications so
  # LaunchServices, Spotlight, and macOS Screen Recording TCC permissions
  # stay attached to a single path across Nix rebuilds. Re-sign with Apple's
  # /usr/bin/codesign so the full bundle (Info.plist + AppIcon.icns + binary)
  # carries a valid ad-hoc signature.
  home.activation.installGridshotApp = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run mkdir -p "${homeDir}/Applications"
    if [ ! -d "${destApp}" ] || [ ! -f "${stampFile}" ] || [ "$(cat "${stampFile}")" != "${gridshotPkg}" ]; then
      run rm -rf "${destApp}"
      run cp -R "${srcApp}" "${destApp}"
      run chmod -R u+w "${destApp}"
      run /usr/bin/codesign --force --deep --sign - "${destApp}"
      if [ -z "''${DRY_RUN:-}" ]; then
        printf '%s\n' "${gridshotPkg}" > "${stampFile}"
        /bin/launchctl kickstart -k "gui/$(id -u)/org.nix-home.gridshot" >/dev/null 2>&1 || true
      fi
    fi
  '';

  launchd.agents.gridshot = {
    enable = true;
    config = {
      Label = "org.nix-home.gridshot";
      ProgramArguments = [ "${destApp}/Contents/MacOS/Gridshot" ];
      RunAtLoad = true;
      KeepAlive = true;
      ProcessType = "Interactive";
      LimitLoadToSessionType = "Aqua";
      StandardOutPath = "${homeDir}/Library/Logs/gridshot.log";
      StandardErrorPath = "${homeDir}/Library/Logs/gridshot.log";
    };
  };
}
