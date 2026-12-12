{
  pkgs,
  catalogApps,
  workstationPersonalHome,
  workstationWorkHome,
  vmHome,
  darwinHome,
}:
let
  inherit (pkgs) lib;
  hasPackage = home: pname: builtins.any (pkg: (pkg.pname or "") == pname) home.home.packages;
  appModeWorkApps = builtins.filter (app: app.mode == "app" && app.profile == "Work") catalogApps;
  appModePersonalApps = builtins.filter (
    app: app.mode == "app" && app.profile == "Personal"
  ) catalogApps;
  defaultModeCatalogApps = builtins.filter (app: app.mode != "app") catalogApps;
  wsMuse = workstationPersonalHome.xdg.desktopEntries.web-muse or null;
  wsMuseIcon = if wsMuse == null then "" else toString (wsMuse.icon or "");
in
assert lib.assertMsg (
  wsMuse != null
) "workstation personal user must expose web-muse desktop entry.";
assert lib.assertMsg (lib.hasInfix "https://muse.ai" (
  wsMuse.exec or ""
)) "workstation personal web-muse entry must launch https://muse.ai.";
assert lib.assertMsg (
  (wsMuse.settings.StartupWMClass or "") == "tyler-muse"
) "workstation personal web-muse entry must set StartupWMClass=tyler-muse.";
assert lib.assertMsg (lib.hasSuffix "-muse.png" wsMuseIcon)
  "workstation personal web-muse entry must resolve assets/icons/muse.png.";
assert lib.assertMsg (hasPackage workstationPersonalHome "grok-bot")
  "workstation personal must install grok-bot.";
assert lib.assertMsg (hasPackage workstationPersonalHome "muse-code")
  "workstation personal must install muse-code.";
assert lib.assertMsg (
  !(workstationPersonalHome.xdg.desktopEntries ? web-chatgpt)
) "Linux workstation personal must omit web-chatgpt.";
assert lib.assertMsg (
  !(workstationPersonalHome.xdg.desktopEntries ? web-fulcrum)
) "workstation personal must not expose work web-fulcrum.";

assert lib.assertMsg (
  !(workstationWorkHome.xdg.desktopEntries ? web-muse)
) "workstation work user must not expose personal web-muse.";
assert lib.assertMsg (
  !(hasPackage workstationWorkHome "muse-code")
) "workstation work user must not install personal muse-code.";
assert lib.assertMsg (
  workstationWorkHome.xdg.desktopEntries ? web-fulcrum
) "workstation work user must expose web-fulcrum.";
assert lib.assertMsg (lib.all (
  app: !(workstationWorkHome.xdg.desktopEntries ? ${"web-${app.key}"})
) appModePersonalApps) "workstation work user must not expose personal web apps.";

assert lib.assertMsg (
  !(vmHome.xdg.desktopEntries ? web-muse)
) "prl-dev-vm must not expose workstation-only web-muse.";
assert lib.assertMsg (
  !(hasPackage vmHome "muse-code")
) "prl-dev-vm must not install workstation-only muse-code.";
assert lib.assertMsg (hasPackage vmHome "grok-bot") "prl-dev-vm must keep grok-bot installed.";
assert lib.assertMsg (
  !(vmHome.xdg.desktopEntries ? web-chatgpt)
) "prl-dev-vm must omit web-chatgpt.";
assert lib.assertMsg (
  vmHome.xdg.desktopEntries ? web-fulcrum
) "prl-dev-vm must expose web-fulcrum.";

assert lib.assertMsg (
  !(darwinHome.home.file ? "Applications/Web Apps/Muse.app")
) "mac-work must not generate a Web Apps/Muse.app bundle for workstation-only web-muse.";
assert lib.assertMsg (lib.all
  (app: darwinHome.home.file ? ${"Applications/Web Apps/${app.name}.app"})
  appModeWorkApps
) "mac-work must generate .app bundles for every Work app-mode web-apps-data entry.";
assert lib.assertMsg (lib.all (
  app: !(darwinHome.home.file ? ${"Applications/Web Apps/${app.name}.app"})
) appModePersonalApps) "mac-work must not generate .app bundles for Personal web apps.";
assert lib.assertMsg (lib.all
  (app: !(darwinHome.home.file ? ${"Applications/Web Apps/${app.name}.app"}))
  defaultModeCatalogApps
) "mac-work must not generate .app bundles for non-app-mode web-apps-data entries.";
pkgs.runCommand "check-web-apps-host-scope" { } ''
  touch "$out"
''
