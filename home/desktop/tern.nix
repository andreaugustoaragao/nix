{
  config,
  lib,
  pkgs,
  appearance,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) isDarwin;
  ternPkg = pkgs.callPackage ../../pkgs/tern.nix { };
  homeDir = config.home.homeDirectory;
  srcApp = "${ternPkg}/Applications/Tern.app";
  destApp = "${homeDir}/Applications/Tern.app";
  stampFile = "${homeDir}/Applications/.tern-store-path";
  ternLauncher = pkgs.writeShellApplication {
    name = "tern";
    text = ''
      exec "${destApp}/Contents/MacOS/tern" "$@"
    '';
  };
  jsonFormat = pkgs.formats.json { };
  # Tern reads `<config>/settings.json` (`~/.config/tern` on Linux,
  # `~/Library/Application Support/Tern` on macOS) and keeps device-local
  # view state separately in `state.json`.
  ternSettings = {
    font_size = 22;
    font_family = appearance.fonts.mono;
    code_font = appearance.fonts.mono;
    ui_font = appearance.fonts.sans;
    opacity = 90;
    start_folder = "~/projects";
    new_tabs = "Home";
  };
  ternSettingsFile = jsonFormat.generate "tern-settings.json" ternSettings;
  outlinePlugin = {
    source = ./tern/plugins/outline;
    recursive = true;
  };
in
{
  home.packages = if isDarwin then [ ternLauncher ] else [ ternPkg ];

  # Sync Tern.app to a stable real bundle under ~/Applications on macOS so
  # LaunchServices, Spotlight, and macOS permissions attach to one path across
  # Nix rebuilds (mirrors home/cli/gridshot-macos.nix).
  home.activation.installTernApp = lib.mkIf isDarwin (
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run mkdir -p "${homeDir}/Applications"
      desired_stamp="${ternPkg}"
      if [ ! -d "${destApp}" ] || [ ! -f "${stampFile}" ] || [ "$(cat "${stampFile}")" != "$desired_stamp" ]; then
        run rm -rf "${destApp}"
        run /usr/bin/ditto "${srcApp}" "${destApp}"
        if [ -z "''${DRY_RUN:-}" ]; then
          printf '%s\n' "$desired_stamp" > "${stampFile}"
        fi
      fi
    ''
  );

  xdg.configFile = lib.mkIf (!isDarwin) {
    "tern/settings.json".source = ternSettingsFile;
    "tern/plugins/outline" = outlinePlugin;
  };

  home.file = lib.mkIf isDarwin {
    "Library/Application Support/Tern/settings.json".source = ternSettingsFile;
    "Library/Application Support/Tern/plugins/outline" = outlinePlugin;
  };
}
