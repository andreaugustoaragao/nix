{
  config,
  lib,
  pkgs,
  isDarwinHost ? false,
  ...
}:

let
  layoutSource = pkgs.fetchFromGitHub {
    owner = "herdrdev";
    repo = "herdr-layout-examples";
    rev = "0ec967640bf854ffb839e9af06c1e0c328bc9815";
    hash = "sha256-vrA4BkUrIVQZrOFhfzCSTjQFygjldQx9pB80tOcudzI=";
  };
  layouts = pkgs.applyPatches {
    name = "herdr-layouts";
    src = layoutSource;
    patches = [ ./herdr-board-theme.patch ];
  };
  customRoot = builtins.path {
    name = "herdr-custom";
    path = ./herdr;
  };
  symlinkMods = [
    "personal-agents"
    "personal-chrome"
    "personal-pane"
    "personal-spaces"
    "personal-status"
    "preview-files"
    "preview-tabs"
  ];
  # Multi-file mods import sibling modules (e.g. ./rules.js, ./reader.js); herdr-app
  # requires resolved module paths to remain inside ~/.config/herdr-app/mods/<name>.
  syncedMods = [
    "auto-namer"
    "personal-browser"
    "personal-costs"
    "personal-outline"
    "preview"
  ];
  customLayouts = [
    "main-flat"
    "main-floating"
    "main-preview"
  ];
in
{
  home.packages = [
    (pkgs.callPackage ../../pkgs/herdr-mod-sync.nix { })
  ];

  xdg.configFile = {
    "herdr-app/layouts/board.json".source = "${layouts}/board/layouts/board.json";
    "herdr-app/layouts/mission.json".source = "${layouts}/mission/layouts/mission.json";
    "herdr-app/mods/board" = {
      source = "${layouts}/board/mods/board";
      recursive = true;
    };
    "herdr-app/mods/mission" = {
      source = "${layouts}/mission/mods/mission";
      recursive = true;
    };
  }
  // builtins.listToAttrs (
    map (name: {
      name = "herdr-app/layouts/${name}.json";
      value = {
        source = "${customRoot}/layouts/${name}.json";
        force = true;
      };
    }) customLayouts
  )
  // builtins.listToAttrs (
    map (name: {
      name = "herdr-app/mods/${name}";
      value = {
        source = "${customRoot}/mods/${name}";
        recursive = true;
        force = true;
      };
    }) symlinkMods
  );

  home.activation.herdrDefaultLayout =
    lib.hm.dag.entryAfter
      [
        "linkGeneration"
        "herdrSyncedMods"
      ]
      ''
        run ${lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { })} \
          --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/herdr-layout.sha256"} \
          --require-unset WAYLAND_DISPLAY \
          --store main-floating \
          --store ${lib.escapeShellArg "${customRoot}/programs.json"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/herdr-app/programs.json"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/herdr-app/shared.json"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/herdr-app/layouts/main-floating.json"} \
          -- ${lib.getExe pkgs.python3} ${./herdr-configure.py} \
          --root ${lib.escapeShellArg "${config.xdg.configHome}/herdr-app"} \
          --layout main-floating \
          --programs ${lib.escapeShellArg "${customRoot}/programs.json"} \
          --app ${
            if isDarwinHost then "herdr-app" else lib.getExe (pkgs.callPackage ../../pkgs/herdr-app.nix { })
          }
      '';

  home.activation.herdrSyncedMods = lib.hm.dag.entryAfter [ "writeBoundary" ] (
    ''
      keys_src=${lib.escapeShellArg "${customRoot}/keys.json"}
      keys_dst=${lib.escapeShellArg "${config.xdg.configHome}/herdr-app/keys.json"}
      mkdir -p "$(dirname "$keys_dst")"
      if [ -L "$keys_dst" ] || ! cmp -s "$keys_src" "$keys_dst"; then
        rm -f "$keys_dst" "${config.xdg.configHome}/herdr-app/keys.json.hm-backup"
        cp -f --no-preserve=mode "$keys_src" "$keys_dst"
      fi
    ''
    + lib.concatMapStringsSep "\n" (name: ''
      src=${lib.escapeShellArg "${customRoot}/mods/${name}"}
      dst=${lib.escapeShellArg "${config.xdg.configHome}/herdr-app/mods/${name}"}
      if [ -L "$dst" ]; then
        rm -- "$dst"
      fi
      mkdir -p "$dst"
      # Replace any old store symlinks or backups with writable copies from Nix.
      find "$dst" -maxdepth 4 \( -name '*.hm-backup' -o -type l ! -name 'node_modules' \) -delete
      cp -rf --no-preserve=mode "$src"/. "$dst"/
    '') syncedMods
    + ''
      retiredWorkIntakeModDir=${lib.escapeShellArg "${config.xdg.configHome}/herdr-app/mods/work-intake"}
      if [ -e "$retiredWorkIntakeModDir" ] || [ -L "$retiredWorkIntakeModDir" ]; then
        run ${pkgs.coreutils}/bin/rm -rf -- "$retiredWorkIntakeModDir"
      fi
      opencodePreviewDir=${lib.escapeShellArg "${config.xdg.configHome}/herdr-app/mods/preview/integrations/opencode"}
      if [ -e "$opencodePreviewDir/tui.js" ] || [ -L "$opencodePreviewDir/tui.js" ]; then
        run ${pkgs.coreutils}/bin/rm -f -- "$opencodePreviewDir/tui.js"
      fi
      if [ -d "$opencodePreviewDir" ]; then
        run ${pkgs.coreutils}/bin/rmdir --ignore-fail-on-non-empty -- "$opencodePreviewDir"
      fi
    ''
  );
}
