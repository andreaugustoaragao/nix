{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "nix-hygiene";
  version = "0.1.0";

  src = builtins.path {
    name = "nix-hygiene-src";
    path = ./nix-hygiene;
  };

  vendorHash = null;

  subPackages = [
    "cmd/nix-hygiene"
  ];

  doCheck = true;

  meta = {
    description = "Zero-dependency repository hygiene linter for this NixOS + nix-darwin flake (Go)";
    license = lib.licenses.mit;
    mainProgram = "nix-hygiene";
    platforms = lib.platforms.unix;
  };
}
