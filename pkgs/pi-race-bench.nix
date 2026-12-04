{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "pi-race-bench";
  version = "0.1.0";

  src = builtins.path {
    name = "pi-race-bench-src";
    path = ../benchmarks/pi-race;
  };

  vendorHash = null;
  doCheck = true;

  meta = {
    description = "Head-to-head A/B benchmark harness for Pi RACE context masking mode (Go)";
    license = lib.licenses.mit;
    mainProgram = "pi-race-bench";
    platforms = lib.platforms.unix;
  };
}
