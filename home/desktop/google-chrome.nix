{
  pkgs,
  lib,
  unstable-pkgs,
  isVm ? false,
  ...
}:
let
  chromeFlags = [
    "--password-store=gnome-libsecret"
  ]
  ++ lib.optionals isVm [
    "--disable-features=Vulkan"
    "--ignore-gpu-blocklist"
  ];
  googleChrome = pkgs.google-chrome.override {
    commandLineArgs = lib.concatStringsSep " " chromeFlags;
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
