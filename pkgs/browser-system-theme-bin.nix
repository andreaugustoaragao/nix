{ lib, buildGoModule }:

buildGoModule {
  pname = "browser-system-theme";
  version = "0.1.0";
  src = ./browser-system-theme;
  vendorHash = null;
  doCheck = true;

  meta = with lib; {
    description = "Apply Nix-owned GTK theme preferences before Chromium acquires its profile";
    mainProgram = "browser-system-theme";
  };
}
