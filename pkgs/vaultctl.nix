{ lib, buildGoModule }:

buildGoModule {
  pname = "vaultctl";
  version = "0.1.0";

  src = builtins.path {
    name = "vaultctl-src";
    path = ./vaultctl;
  };

  vendorHash = "sha256-umBXapZMymA/Yy/e/TyEhWc5c/D0B/DXK51vU124q50=";
  subPackages = [ "." ];

  meta = {
    description = "Local broker for scoped Bitwarden login maintenance and authenticated SSH sessions";
    mainProgram = "vaultctl";
    platforms = lib.platforms.linux;
  };
}
