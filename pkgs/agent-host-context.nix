{ lib, buildGoModule }:

buildGoModule {
  pname = "agent-host-context";
  version = "0.1.0";
  src = ./agent-host-context;
  vendorHash = null;
  doCheck = true;

  meta = with lib; {
    description = "Report current terminal host evidence without contacting a host or reading secrets";
    mainProgram = "agent-host-context";
  };
}
