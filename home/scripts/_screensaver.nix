{
  pkgs,
  isWorkMachine ? false,
  appearance ? null,
  weatherLocation ? null,
  ...
}:

let
  inherit (pkgs) lib;
  brand = if isWorkMachine then "avaya" else "fioragao";
  plymouthTheme = pkgs.callPackage ../../pkgs/fioragao-plymouth.nix { inherit brand; };
  waylandScreensaver = pkgs.callPackage ../../pkgs/wayland-screensaver.nix { };
  font = if appearance != null && appearance ? fonts then appearance.fonts.sans else "Inter";
  locationLabel =
    if weatherLocation != null then (weatherLocation.name or (weatherLocation.address or "")) else "";
  locationArg = lib.optionalString (
    locationLabel != ""
  ) "--location ${lib.escapeShellArg locationLabel} ";

  screensaver = pkgs.writeShellApplication {
    name = "screensaver";
    text = ''
      cache_dir="''${XDG_CACHE_HOME:-$HOME/.cache}"
      exec ${lib.getExe waylandScreensaver} \
        --frames-dir ${lib.escapeShellArg "${plymouthTheme}/share/plymouth/themes/${brand}"} \
        --font ${lib.escapeShellArg font} \
        --bg '#282828' \
        --clock \
        --clock-format 12h \
        --weather-file "$cache_dir/noctalia/weather.json" \
        --weather-unit both \
        ${locationArg}"$@"
    '';
  };

  screensaverBg = pkgs.writeShellApplication {
    name = "screensaver-bg";
    runtimeInputs = [ pkgs.util-linux ];
    text = ''
      setsid -f ${lib.getExe screensaver} "$@" >/dev/null 2>&1
    '';
  };

  screensaverStop = pkgs.writeShellApplication {
    name = "screensaver-stop";
    text = ''
      exec ${lib.getExe waylandScreensaver} --stop
    '';
  };

  screensaverStream = pkgs.writeShellApplication {
    name = "screensaver-stream";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      cache_dir="''${XDG_CACHE_HOME:-$HOME/.cache}"
      runtime_dir="''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
      exec ${lib.getExe waylandScreensaver} \
        --frames-dir ${lib.escapeShellArg "${plymouthTheme}/share/plymouth/themes/${brand}"} \
        --font ${lib.escapeShellArg font} \
        --bg '#282828' \
        --clock \
        --clock-format 12h \
        --weather-file "$cache_dir/noctalia/weather.json" \
        --weather-unit both \
        --fps 30 \
        ${locationArg}--stream-socket "$runtime_dir/noctalia-screensaver/landscape.sock:1920x1080" \
        --stream-socket "$runtime_dir/noctalia-screensaver/portrait.sock:1080x1920" \
        "$@"
    '';
  };
in
{
  inherit
    screensaver
    screensaverBg
    screensaverStop
    screensaverStream
    waylandScreensaver
    ;
}
