{
  lib,
  buildGoModule,
  git,
}:

buildGoModule {
  pname = "pi-wt";
  version = "0.1.0";

  src = builtins.path {
    name = "pi-wt-src";
    path = ./pi-wt;
  };

  vendorHash = null;

  subPackages = [
    "cmd/pi-wt"
  ];

  nativeCheckInputs = [ git ];
  doCheck = true;

  meta = {
    description = "Deterministic git worktree launcher for Pi with cache hydration and Herdr tab support";
    license = lib.licenses.mit;
    mainProgram = "pi-wt";
    platforms = lib.platforms.unix;
  };
}
