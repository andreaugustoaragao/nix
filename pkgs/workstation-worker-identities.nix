{ lib, buildGoModule }:

buildGoModule {
  pname = "workstation-worker-identities";
  version = "0.1.0";
  src = ./workstation-worker-identities;
  vendorHash = null;
  doCheck = false;

  meta = with lib; {
    description = "Read public worker identities through the host-owned QEMU channel";
    mainProgram = "workstation-worker-identities";
  };
}
