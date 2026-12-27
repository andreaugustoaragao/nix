{
  config,
  lib,
  pkgs,
  appearance,
  ...
}:
let
  python = pkgs.python3.withPackages (ps: [
    ps.tomlkit
    ps.json5
  ]);
  cursorDataDir = "${config.home.homeDirectory}/Library/Application Support/Cursor";
  cursorManifest = import ../appearance/cursor-manifest.nix {
    inherit pkgs appearance cursorDataDir;
  };
  applyCursor = pkgs.writeShellApplication {
    name = "cursor-appearance";
    text = ''
      exec ${lib.getExe python} ${../appearance/configure.py} apply \
        --config ${lib.escapeShellArg config.xdg.configHome} \
        --state ${lib.escapeShellArg config.xdg.stateHome} \
        --manifest ${cursorManifest}
    '';
  };
in
{
  config = lib.mkIf appearance.isGruvbox {
    home.packages = [ applyCursor ];
    home.file.".cursor/extensions/jdinhlife.gruvbox".source =
      "${pkgs.vscode-extensions.jdinhlife.gruvbox}/share/vscode/extensions/jdinhlife.gruvbox";
    home.activation.gruvboxCursorDarwin = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run ${lib.getExe applyCursor}
    '';
    launchd.agents.gruvbox-cursor-appearance = {
      enable = true;
      config = {
        Label = "org.nix-home.gruvbox-cursor-appearance";
        ProgramArguments = [ (lib.getExe applyCursor) ];
        RunAtLoad = true;
        EnvironmentVariables = {
          PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
        };
        StandardOutPath = "${config.home.homeDirectory}/Library/Logs/gruvbox-cursor-appearance.log";
        StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/gruvbox-cursor-appearance.log";
      };
    };
  };
}
