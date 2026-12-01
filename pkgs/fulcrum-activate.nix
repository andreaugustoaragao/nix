{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "fulcrum-activate";
  version = "0.1.0";

  src = builtins.path {
    name = "fulcrum-activate-src";
    path = ./fulcrum-activate;
  };

  vendorHash = null;

  subPackages = [
    "cmd/fulcrum-activate"
  ];

  doCheck = true;

  meta = {
    description = "GC-rooted user-service activation and atomic rollback CLI for Fulcrum v2 releases (Go)";
    license = lib.licenses.mit;
    mainProgram = "fulcrum-activate";
    platforms = lib.platforms.linux;
  };
}
