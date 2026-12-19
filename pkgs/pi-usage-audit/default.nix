{ lib, buildGoModule }:

buildGoModule {
  pname = "pi-usage-audit";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  doCheck = true;
  meta = {
    description = "Fast telemetry and pi-rs rewrite coverage auditor for Pi session JSONL logs";
    mainProgram = "pi-usage-audit";
    platforms = lib.platforms.unix;
  };
}
