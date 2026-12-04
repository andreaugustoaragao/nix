{
  pkgs,
  lib,
  personalOnly,
  useTyler ? false,
  ...
}:
# Web apps are exposed as ordinary XDG desktop entries so they show up
# in `wofi --show drun` (Mod+D) alongside native applications. The
# app catalog itself lives in ./web-apps-data.nix so the macOS
# .app-bundle generator can consume the exact same list.
let
  # The Linux desktop installs the native ChatGPT app separately.
  apps = builtins.filter (app: app.key != "chatgpt" && (!personalOnly || app.profile == "Personal")) (
    import ./web-apps-data.nix
  );

  iconsRoot = ./../../assets/icons;

  # Icons in the catalog are either:
  #   • a basename of a PNG in assets/icons/ (e.g. "teams" → teams.png),
  #     copied into the nix store and referenced by absolute path; or
  #   • a freedesktop icon-theme name (e.g. "applications-office"), used
  #     as-is — the GTK/Qt icon themes resolve it at runtime.
  resolveIcon =
    icon:
    if icon == null then
      null
    else if builtins.pathExists (iconsRoot + "/${icon}.png") then
      "${pkgs.copyPathToStore (iconsRoot + "/${icon}.png")}"
    else
      icon;

  # Stable Wayland app_id for PWA-style windows. Kept under the `brave-`
  # prefix so niri's `^brave` window-rules still match, while being unique
  # per app so the shell maps the window back to this very desktop entry
  # (via StartupWMClass) — turning the bar label from the auto-generated
  # `brave-meet.google.com__-Default` into the friendly `name` below.
  usesTyler = app: useTyler && app ? tylerProfile;

  appClass = app: if usesTyler app then "tyler-${app.tylerProfile}" else "brave-${app.key}";

  mkEntry =
    app:
    let
      dedicatedWmClass =
        if usesTyler app then
          !(builtins.elem app.tylerProfile [
            "personal"
            "work"
          ])
        else
          app.mode == "app";
    in
    {
      inherit (app) name;
      # Per the freedesktop .desktop spec, Exec reserves characters
      # like `?`, `&`, `#`, `;` outside of quotes — quote the URL (and
      # profile, for symmetry) so URLs with query strings are valid.
      exec =
        if usesTyler app then
          if app.tylerNewWindow or false then
            toString (
              pkgs.writeShellScript "tyler-window-${app.key}" ''
                if tylerctl --profile ${lib.escapeShellArg app.tylerProfile} new-window ${lib.escapeShellArg app.url} >/dev/null 2>&1; then
                  exit 0
                fi
                exec tyler --profile=${lib.escapeShellArg app.tylerProfile} ${lib.escapeShellArg app.url}
              ''
            )
          else
            ''tyler "--profile=${app.tylerProfile}" "${app.url}"''
        else
          let
            cmd = if app.mode == "app" then "browser-app" else "browser-default";
            classArg = lib.optionalString (app.mode == "app") ''"--class=${appClass app}" '';
          in
          ''${cmd} ${classArg}"${app.profile}" "${app.url}"'';
      type = "Application";
      terminal = false;
      categories = [ "Network" ];
    }
    // lib.optionalAttrs (resolveIcon app.icon != null) {
      icon = resolveIcon app.icon;
    }
    // lib.optionalAttrs dedicatedWmClass {
      # Match the window's --class / app_id so the shell resolves it to this
      # entry's name/icon instead of the raw browser app_id.
      settings.StartupWMClass = appClass app;
    };
in
{
  xdg.desktopEntries = lib.listToAttrs (
    map (app: {
      name = "web-${app.key}";
      value = mkEntry app;
    }) apps
  );
}
