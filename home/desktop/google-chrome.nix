{
  pkgs,
  lib,
  unstable-pkgs,
  isVm ? false,
  ...
}:
let
  enableFeaturesCommon = [
    "UseOzonePlatform"
    "AcceleratedVideoDecodeLinuxGL"
    "AcceleratedVideoEncoder"
    "WaylandWindowDecorations"
    "VerticalTabs"
    "VerticalTabsLaunch"
  ];
  enableFeaturesBareMetal = [
    "VaapiVideoDecoder"
    "VaapiVideoEncoder"
  ];
  disableFeaturesVm = [
    "Vulkan"
  ];

  enableFeatures = enableFeaturesCommon ++ lib.optionals (!isVm) enableFeaturesBareMetal;
  disableFeatures = lib.optionals isVm disableFeaturesVm;
  commaJoin = builtins.concatStringsSep ",";

  chromeFlags = [
    "--enable-features=${commaJoin enableFeatures}"
  ]
  ++ lib.optionals (disableFeatures != [ ]) [
    "--disable-features=${commaJoin disableFeatures}"
  ]
  ++ [
    "--ozone-platform=wayland"
    "--enable-wayland-ime=true"
    "--disable-background-mode"
    "--password-store=gnome-libsecret"
    "--enable-oop-rasterization"
    "--enable-zero-copy"
  ]
  ++ lib.optionals isVm [
    "--ignore-gpu-blocklist"
  ];

  googleChromeBase = pkgs.google-chrome.override {
    commandLineArgs = builtins.concatStringsSep " " chromeFlags;
  };
  googleChrome = (pkgs.callPackage ../../pkgs/browser-system-theme.nix { }) {
    browser = googleChromeBase;
    name = "google-chrome-stable";
    directory = "google-chrome";
    binAliases = [ "google-chrome" ];
    extraPreferences = {
      browser.custom_chrome_frame = false;
      vertical_tabs = {
        enabled = true;
        collapsed_state = true;
        expand_on_hover = true;
      };
    };
  };
in
{
  home.packages = [ googleChrome ];

  programs.chromium = {
    enable = true;
    package = (pkgs.callPackage ../../pkgs/browser-system-theme.nix { }) {
      browser = unstable-pkgs.chromium;
      name = "chromium";
    };
    commandLineArgs = [
      "--enable-features=UseOzonePlatform"
      "--ozone-platform=wayland"
      "--password-store=gnome-libsecret"
    ];
    extensions = [
      # Bitwarden Password Manager
      { id = "nngceckbapebfimnlniiiahkandclblb"; }
      # Vimium
      { id = "dbepggeogbaibhgnhhndojpepiihcmeb"; }
      # Markdown Viewer
      { id = "ckkdlimhmcjmikdlpkmbgfkaikojcbjk"; }
    ];
  };
}
