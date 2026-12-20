{ lib, buildGoModule }:

buildGoModule {
  pname = "qemu-powerdown";
  version = "0.1.0";
  src = ./qemu-powerdown;
  vendorHash = null;
  doCheck = true;

  meta = with lib; {
    description = "Power down a QEMU guest via QMP and wait until it disconnects";
    mainProgram = "qemu-powerdown";
  };
}
