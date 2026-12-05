{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "herdr-mod-sync";
  version = "0.1.0";

  src = builtins.path {
    name = "herdr-mod-sync-src";
    path = ./herdr-mod-sync;
  };

  vendorHash = null;

  subPackages = [
    "cmd/herdr-mod-sync"
  ];

  doCheck = true;

  meta = {
    description = "Fast dev status and sync helper for Herdr Desktop custom mods and keys.json (Go)";
    license = lib.licenses.mit;
    mainProgram = "herdr-mod-sync";
    platforms = lib.platforms.unix;
  };
}
