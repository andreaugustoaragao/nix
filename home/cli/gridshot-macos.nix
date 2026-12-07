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
  loginKeychain = "${homeDir}/Library/Keychains/login.keychain-db";
  signingCert = "Gridshot Local Signing";

  # Expose `gridshot` on PATH without putting `${gridshotPkg}` directly in
  # `home.packages` — otherwise Home Manager also symlinks
  # `~/Applications/Home Manager Apps/Gridshot.app`, creating a duplicate
  # bundle that confuses Spotlight and macOS Screen Recording TCC.
  gridshotLauncher = pkgs.writeShellApplication {
    name = "gridshot";
    text = ''
      exec "${destApp}/Contents/MacOS/Gridshot" "$@"
    '';
  };
in
{
  home.packages = [ gridshotLauncher ];

  # Sync Gridshot.app to a stable real bundle under ~/Applications so
  # LaunchServices, Spotlight, and macOS Screen Recording TCC permissions
  # stay attached to a single path across Nix rebuilds. Sign with the
  # persistent local Code Signing certificate ("Gridshot Local Signing")
  # when present in the login keychain so the Designated Requirement stays
  # stable across rebuilds (preventing TCC from re-prompting on every update);
  # fall back to ad-hoc signing on fresh machines without the cert.
  home.activation.installGridshotApp = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run mkdir -p "${homeDir}/Applications"
    sign_id="-"
    sign_keychain_args=()
    if /usr/bin/security find-identity -v -p codesigning "${loginKeychain}" 2>/dev/null \
      | /usr/bin/grep -q '"${signingCert}"'; then
      sign_id="${signingCert}"
      sign_keychain_args=(--keychain "${loginKeychain}")
    fi
    desired_stamp="${gridshotPkg}:$sign_id"
    if [ ! -d "${destApp}" ] || [ ! -f "${stampFile}" ] || [ "$(cat "${stampFile}")" != "$desired_stamp" ]; then
      run rm -rf "${destApp}"
      run cp -R "${srcApp}" "${destApp}"
      run chmod -R u+w "${destApp}"
      run /usr/bin/codesign --force --deep "''${sign_keychain_args[@]}" --sign "$sign_id" "${destApp}"
      if [ -z "''${DRY_RUN:-}" ]; then
        printf '%s\n' "$desired_stamp" > "${stampFile}"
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
