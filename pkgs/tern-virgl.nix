{
  lib,
  stdenv,
  callPackage,
  cacert,
  fetchgit,
  fetchurl,
  fetchzip,
  rust-bin,
  makeRustPlatform,
  pkg-config,
  cmake,
  perl,
  jq,
  alsa-lib,
  fontconfig,
  libxkbcommon,
  oniguruma,
  sqlite,
  wayland,
  zstd,
  version,
}:
let
  rev = "e66a2e03e3953996fdecf3edcadeae647b37aa78";
  toolchain = rust-bin.nightly."2026-12-13".minimal;
  rustPlatform = makeRustPlatform {
    cargo = toolchain;
    rustc = toolchain;
  };
  fetchCacert = cacert.override {
    extraCertificateFiles = [
      ../certs/netskope-root.pem
      ../certs/proxy-root.pem
    ];
  };
  importCargoLock = callPackage ../overlays/import-cargo-lock.nix {
    cargo = toolchain;
    fetchurl = fetchurl.override { cacert = fetchCacert; };
    fetchgit = fetchgit.override { cacert = fetchCacert; };
  };
in
rustPlatform.buildRustPackage {
  pname = "tern-virgl";
  inherit version;
  src = fetchzip {
    url = "https://github.com/stencil-hq/tern/archive/${rev}.tar.gz";
    hash = "sha256-bOnss7Fe5kQeCx1NxWgHU40lQLiMsilbMRs5GoPbPmA=";
  };
  patches = [ ./patches/tern-virgl.patch ];
  cargoDeps = importCargoLock {
    lockFile = ./tern-virgl-Cargo.lock;
    outputHashes = {
      "etude-0.1.0" = "sha256-K669iQyQsvtsUBPRnwSOKy7oIhlGmrsjay2o++712So=";
      "omp-voice-19.8.15" = "sha256-7MeqUu1PbwJfJUlpciu4tEqqR6taqaR7cjH3KZslsIc=";
    };
  };
  nativeBuildInputs = [
    pkg-config
    cmake
    perl
    jq
    rustPlatform.bindgenHook
  ];
  buildInputs = [
    alsa-lib
    fontconfig
    libxkbcommon
    oniguruma
    sqlite
    wayland
    zstd
  ];
  dontUseCmakeConfigure = true;
  env = {
    TERN_VERSION = version;
    TERN_BUILD_COMMIT = rev;
    CARGO_INCREMENTAL = "0";
  };
  cargoBuildFlags = [
    "-p"
    "tern"
    "--bin"
    "tern"
  ];
  cargoBuildNoDefaultFeatures = true;
  cargoBuildFeatures = [
    "tern/luau-jit"
    "tern/devtools"
  ];

  # Run graphics readback on the target adapter, outside the Nix sandbox.
  outputs = [
    "out"
    "probe"
  ];
  doCheck = false;
  postBuild = ''
    testBin=$(cargo test --locked --offline --release --target ${stdenv.hostPlatform.rust.rustcTarget} \
      -p stencil-gfx --test it --no-run --message-format=json \
      | jq -er 'select(.target.name == "it" and .executable != null) | .executable')
    install -Dm755 "$testBin" "$probe/bin/tern-gfx-probe"
  '';
  postInstall = ''
    install -Dm644 -t "$out/share/licenses/tern" LICENSE THIRD-PARTY-NOTICES.txt
  '';
  meta = {
    mainProgram = "tern";
    platforms = [ "aarch64-linux" ];
    license = lib.licenses.mit;
  };
}
