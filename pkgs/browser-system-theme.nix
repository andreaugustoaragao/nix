{
  lib,
  symlinkJoin,
  makeWrapper,
  callPackage,
  writeText,
}:
{
  browser,
  name,
  directory ? (
    if name == "brave" then
      "BraveSoftware/Brave-Browser"
    else if name == "google-chrome-stable" || name == "google-chrome" then
      "google-chrome"
    else
      "chromium"
  ),
  extraPreferences ? { },
  binAliases ? [ ],
}:

let
  browserSystemThemeBin = callPackage ./browser-system-theme-bin.nix { };
  basePreferences =
    lib.recursiveUpdate
      {
        extensions.theme = {
          id = "";
          pack = "";
          system_theme = 1; # ui::SystemTheme::kGtk
        };
        browser.theme.color_scheme2 = 0; # ThemeService::BrowserColorScheme::kSystem
      }
      (
        lib.optionalAttrs (name == "brave") {
          brave = {
            darker_mode = false;
            dark_mode_migrated = true;
          };
        }
      );
  policy = writeText "${name}-system-theme.json" (
    builtins.toJSON {
      inherit directory;
      preferences = lib.recursiveUpdate basePreferences extraPreferences;
    }
  );
in
# Home Manager supplies commandLineArgs through package.override.
lib.makeOverridable (
  {
    commandLineArgs ? [ ],
  }:
  let
    package = if commandLineArgs == [ ] then browser else browser.override { inherit commandLineArgs; };
  in
  symlinkJoin {
    name = "${name}-system-theme-${browser.version}";
    paths = [ package ];
    nativeBuildInputs = [ makeWrapper ];
    postBuild = ''
      wrapProgram "$out/bin/${name}" \
        --run '${lib.getExe browserSystemThemeBin} ${policy} "$@"' \
        --add-flags '--gtk-version=3'
      ${lib.concatMapStringsSep "\n" (alias: ''ln -sfn "${name}" "$out/bin/${alias}"'') binAliases}
      # Brave's and Chrome's desktop files use an absolute executable path.
      for desktop in "$out"/share/applications/*.desktop; do
        if [ -L "$desktop" ]; then
          target=$(readlink -f "$desktop")
          rm "$desktop"
          sed "s|${package}/bin/${name}|$out/bin/${name}|g" "$target" > "$desktop"
        fi
      done
    '';
    inherit (browser) meta;
    passthru = { inherit (browser) version; };
  }
) { }
