{
  pkgs,
  lib,
  personalOnly,
  hostName ? "",
  useTyler ? false,
  ...
}:
# Web apps are exposed as ordinary XDG desktop entries so they show up
# in `wofi --show drun` (Mod+D) alongside native applications. The
# app catalog itself lives in ./web-apps-data.nix so the macOS
# .app-bundle generator can consume the exact same list.
let
  # The Linux desktop installs the native ChatGPT app separately.
  apps =
    builtins.filter (app: app.key != "chatgpt" && (!personalOnly || app.profile == "Personal")) (
      import ./web-apps-data.nix
    )
    ++ lib.optionals (hostName == "workstation") [
      {
        key = "muse";
        name = "Muse";
        icon = "muse";
        url = "https://muse.ai";
        mode = "app";
        profile = "Personal";
      }
    ];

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

  # Stable Wayland app_id for app-mode windows. Unique per app so the shell
  # and compositor dropdowns map each window back to this desktop entry (via
  # StartupWMClass) — using `tyler-<key>` on useTyler hosts (sharing the
  # profile's cookies/vault via `--app-id`) and `brave-<key>` elsewhere.
  appClass =
    app:
    if (app.browser or null) == "chrome" then
      "chrome-${app.key}"
    else if useTyler then
      "tyler-${app.key}"
    else
      "brave-${app.key}";

  mkEntry =
    app:
    let
      isChrome = (app.browser or null) == "chrome";
      dedicatedWmClass = app.mode == "app";
      cmd = if app.mode == "app" then "browser-app" else "browser-default";
      browserArg = lib.optionalString (app.mode == "app" && isChrome) ''"--browser=chrome" '';
      classArg = lib.optionalString (app.mode == "app") ''"--class=${appClass app}" '';
      profileArg =
        if isChrome then
          app.profile
        else if useTyler then
          (app.tylerProfile or (lib.toLower app.profile))
        else
          app.profile;
    in
    {
      inherit (app) name;
      # Per the freedesktop .desktop spec, Exec reserves characters
      # like `?`, `&`, `#`, `;` outside of quotes — quote the URL (and
      # profile, for symmetry) so URLs with query strings are valid.
      exec = ''${cmd} ${browserArg}${classArg}"${profileArg}" "${app.url}"'';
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
