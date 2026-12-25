{
  lib,
  makeRustPlatform,
  callPackage,
}:
let
  rustToolchain = callPackage ../rust-toolchain.nix { };
  rustPlatform = makeRustPlatform {
    cargo = rustToolchain;
    rustc = rustToolchain;
  };
  importCargoLockStatic = callPackage ../../overlays/import-cargo-lock.nix {
    cargo = rustToolchain;
  };
in
rustPlatform.buildRustPackage {
  pname = "pi-outline-tsp";
  version = "0.1.0";

  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./Cargo.toml
      ./Cargo.lock
      ./src
    ];
  };

  cargoDeps = importCargoLockStatic {
    lockFile = ./Cargo.lock;
  };

  meta = {
    description = "Live conversation outline viewer for Pi sessions speaking the Tern Surface Protocol (TSP)";
    mainProgram = "pi-outline-tsp";
  };
}
