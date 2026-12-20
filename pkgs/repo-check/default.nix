{ lib, buildGoModule }:

buildGoModule {
  pname = "repo-check";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  doCheck = true;
  meta = {
    description = "Deterministic repository check runner for fast checks, pi-extensions, and Nix builds";
    mainProgram = "repo-check";
    platforms = lib.platforms.unix;
  };
}
