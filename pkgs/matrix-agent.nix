{
  lib,
  rustPlatform,
  sqlite,
  pkg-config,
}:

rustPlatform.buildRustPackage {
  pname = "matrix-agent";
  version = "2.0.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./agent-runtime/Cargo.toml
      ./agent-runtime/src
      ./matrix-agent/Cargo.toml
      ./matrix-agent/Cargo.lock
      ./matrix-agent/src
      ./matrix-agent/knowledge.md
    ];
  };
  sourceRoot = "source/matrix-agent";
  cargoLock.lockFile = ./matrix-agent/Cargo.lock;
  nativeBuildInputs = [ pkg-config ];
  buildInputs = [ sqlite ];
  meta.mainProgram = "matrix-agent";
}
