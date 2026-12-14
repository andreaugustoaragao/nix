{
  lib,
  rustPlatform,
  fetchurl,
  postgresql_16,
  cmake,
  perl,
  pkg-config,
  nasm,
  zstd,
  sqlite,
}:
# The upstream x86_64 Linux release uses AVX at startup. Maui's N4020
# requires a baseline build of both Rust and native dependencies.
rustPlatform.buildRustPackage rec {
  pname = "palpo";
  version = "0.6.0";
  src = fetchurl {
    url = "https://codeload.github.com/palpo-im/palpo/tar.gz/refs/tags/v${version}";
    name = "palpo-${version}.tar.gz";
    sha256 = "28b424110f245082e2ab965b44050efc22fe55999fc75d6ecd55314ee7cb1f93";
  };
  cargoLock = {
    lockFile = ./palpo-Cargo.lock;
    outputHashes."rav1e-0.8.1" = "0545ajrv16kwhgdyb6qdxrh6w7fi282ybka0rnr8mvwhy2ka980g";
  };
  nativeBuildInputs = [
    cmake
    perl
    pkg-config
    nasm
  ];
  buildInputs = [
    postgresql_16
    zstd
    sqlite
  ];
  # Some peers redirect requests with no User-Agent away from Matrix.
  # Identify both discovery and signed requests, leaving push gateways alone.
  postPatch = ''
    substituteInPlace crates/server/src/sending.rs \
      --replace-fail 'restricted_client_builder(crate::config::get(), 10)' \
        'restricted_client_builder(crate::config::get(), 10).map(|b| b.user_agent("Palpo/${version}"))' \
      --replace-fail 'restricted_client_builder(conf, 10)' \
        'restricted_client_builder(conf, 10).map(|b| b.user_agent("Palpo/${version}"))'
  '';
  preBuild = ''
    unset AWS_LC_SYS_USE_SYSTEM
  '';
  cargoBuildFlags = [
    "-p"
    "palpo"
    "--bin"
    "palpo"
  ];
  env = {
    CARGO_PROFILE_RELEASE_LTO = "false";
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS = "16";
    CARGO_PROFILE_RELEASE_OPT_LEVEL = "2";
  };
  # The upstream test suite requires live databases and network services.
  doCheck = false;
  doInstallCheck = true;
  installCheckPhase = ''
    "$out/bin/palpo" -V | grep -F "palpo ${version}"
  '';
  meta = {
    platforms = [ "x86_64-linux" ];
    license = lib.licenses.asl20;
  };
}
