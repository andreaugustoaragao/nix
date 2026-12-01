{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "hc-close-session";
  version = "0.1.0";

  src = builtins.path {
    name = "hc-close-session-src";
    path = ./hc-close-session;
  };

  vendorHash = null;

  subPackages = [
    "cmd/hc-close-session"
  ];

  doCheck = true;

  meta = {
    description = "Deterministic Herdr Desktop tab + herdr-core keep:true terminal closure CLI (Go)";
    license = lib.licenses.mit;
    mainProgram = "hc-close-session";
    platforms = lib.platforms.unix;
  };
}
