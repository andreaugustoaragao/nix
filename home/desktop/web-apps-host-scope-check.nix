{
  pkgs,
  catalogApps,
  workstationHome,
  vmHome,
  laptopHome,
  darwinHome,
}:
let
  inherit (pkgs) lib;
  hasPackage = home: pname: builtins.any (pkg: (pkg.pname or "") == pname) home.home.packages;
  appModeCatalogApps = builtins.filter (app: app.mode == "app") catalogApps;
  defaultModeCatalogApps = builtins.filter (app: app.mode != "app") catalogApps;
  wsMuse = workstationHome.xdg.desktopEntries.web-muse or null;
  wsMuseIcon = if wsMuse == null then "" else toString (wsMuse.icon or "");
in
assert lib.assertMsg (wsMuse != null) "workstation must expose web-muse desktop entry.";
assert lib.assertMsg (lib.hasInfix "https://muse.ai" (
  wsMuse.exec or ""
)) "workstation web-muse entry must launch https://muse.ai.";
assert lib.assertMsg (
  (wsMuse.settings.StartupWMClass or "") == "tyler-muse"
) "workstation web-muse entry must set StartupWMClass=tyler-muse.";
assert lib.assertMsg (lib.hasSuffix "-muse.png" wsMuseIcon)
  "workstation web-muse entry must resolve assets/icons/muse.png.";
assert lib.assertMsg (hasPackage workstationHome "grok-bot") "workstation must install grok-bot.";
assert lib.assertMsg (hasPackage workstationHome "muse-code") "workstation must install muse-code.";
assert lib.assertMsg (
  !(workstationHome.xdg.desktopEntries ? web-chatgpt)
) "Linux workstation must omit web-chatgpt (native ChatGPT is separate).";
assert lib.assertMsg (
  workstationHome.xdg.desktopEntries ? web-fulcrum
) "workstation must expose web-fulcrum.";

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
  !(laptopHome.xdg.desktopEntries ? web-muse)
) "hp-laptop must not expose workstation-only web-muse.";
assert lib.assertMsg (
  !(hasPackage laptopHome "muse-code")
) "hp-laptop must not install workstation-only muse-code.";
assert lib.assertMsg (!(hasPackage laptopHome "grok-bot")) "hp-laptop must not install grok-bot.";
assert lib.assertMsg (
  !(laptopHome.xdg.desktopEntries ? web-chatgpt)
) "hp-laptop must omit web-chatgpt.";

assert lib.assertMsg (
  !(darwinHome.home.file ? "Applications/Web Apps/Muse.app")
) "mac-work must not generate a Web Apps/Muse.app bundle for workstation-only web-muse.";
assert lib.assertMsg (lib.all (
  app: darwinHome.home.file ? ${"Applications/Web Apps/${app.name}.app"}
) appModeCatalogApps) "mac-work must generate .app bundles for every app-mode web-apps-data entry.";
assert lib.assertMsg (lib.all
  (app: !(darwinHome.home.file ? ${"Applications/Web Apps/${app.name}.app"}))
  defaultModeCatalogApps
) "mac-work must not generate .app bundles for non-app-mode web-apps-data entries.";

pkgs.runCommand "check-web-apps-host-scope" { } ''
  touch "$out"
''
