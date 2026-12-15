{
  lib,
  rustPlatform,
  perl,
  cmake,
  pkg-config,
  openssl,
}:
rustPlatform.buildRustPackage {
  pname = "pua";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../agent-runtime/Cargo.toml
      ../agent-runtime/src
      ./Cargo.toml
      ./Cargo.lock
      ./src
    ];
  };
  sourceRoot = "source/pua";
  cargoLock.lockFile = ./Cargo.lock;
  nativeBuildInputs = [
    perl
    cmake
    pkg-config
  ];
  buildInputs = [ openssl ];
  # Keep Cargo's prefixed AWS-LC symbols separate from SQLCipher's OpenSSL
  # and prevent the generic Rust setup hook from substituting plain SQLite.
  preBuild = ''
    unset AWS_LC_SYS_USE_SYSTEM LIBSQLITE3_SYS_USE_PKG_CONFIG
  '';
  OPENSSL_NO_VENDOR = "1";
  meta.mainProgram = "pua";
}
