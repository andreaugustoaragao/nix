{ lib, buildGoModule }:

buildGoModule {
  pname = "workstation-desktop";
  version = "0.1.0";
  src = ./workstation-desktop;
  vendorHash = null;
  doCheck = false;

  meta = with lib; {
    description = "Review the private worker desktop over an authenticated SSH tunnel";
    mainProgram = "workstation-desktop";
  };
}
