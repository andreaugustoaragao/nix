{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "matrix-ops";
  version = "0.1.0";

  src = builtins.path {
    name = "matrix-ops-src";
    path = ./matrix-ops;
  };

  vendorHash = null;

  subPackages = [
    "cmd/matrix-ops"
  ];

  doCheck = true;

  meta = {
    description = "Zero-dependency Matrix Ops webhooks, briefing engine, Loki change watcher, and ChatOps bot (Go)";
    license = lib.licenses.mit;
    mainProgram = "matrix-ops";
    platforms = lib.platforms.unix;
  };
}
