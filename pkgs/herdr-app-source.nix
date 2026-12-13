{
  lib,
  stdenv,
  callPackage,
  cacert,
  fetchFromGitHub,
  fetchgit,
  fetchurl,
  makeRustPlatform,
  runCommand,
  symlinkJoin,
  zig_0_16,
  clang,
  pkg-config,
  makeWrapper,
  makeDesktopItem,
  copyDesktopItems,
  fontconfig,
  freetype,
  libxcb,
  libxkbcommon,
  libGL,
  vulkan-loader,
  wayland,
  xdg-utils,
  zstd,
  herdr-core,
  compatibilityRenderer ? stdenv.hostPlatform.isAarch64,
}:
let
  version = "0.1.21";
  rustToolchain = callPackage ./rust-toolchain.nix { };
  rustPlatform = makeRustPlatform {
    cargo = rustToolchain;
    rustc = rustToolchain;
  };
  # Build-time FOD CA bundle so Cargo/Git fetches succeed behind the
  # corporate Netskope TLS proxy without modifying the global pkgs.cacert
  # or entering the runtime closure.
  fetchCacert = cacert.override {
    extraCertificateFiles = [
      ../certs/netskope-root.pem
      ../certs/proxy-root.pem
    ];
  };
  corpFetchgit = fetchgit.override { cacert = fetchCacert; };
  corpFetchurl = fetchurl.override { cacert = fetchCacert; };
  corpFetchFromGitHub = fetchFromGitHub.override { fetchgit = corpFetchgit; };
  # Use importCargoLockStatic (curl/git with OpenSSL) rather than
  # fetchCargoVendor (Python 3.13 urllib), which rejects Netskope's root CA
  # for lacking an X509v3 Key Usage extension.
  importCargoLockStatic = callPackage ../overlays/import-cargo-lock.nix {
    cargo = rustToolchain;
    fetchurl = corpFetchurl;
    fetchgit = corpFetchgit;
  };
  src = corpFetchFromGitHub {
    owner = "herdrdev";
    repo = "herdr-app";
    rev = "4e6c8b3b3a146925aeae9069d4c06d328c2c44a1";
    fetchSubmodules = true;
    hash = "sha256-u9E+FTT43D1nOgHU1htZbwM8xqe7VrI2iyqVLNSBNlc=";
  };
  zigDeps =
    runCommand "herdr-app-${version}-zig-deps"
      {
        inherit src;
        nativeBuildInputs = [ zig_0_16 ];
        outputHashMode = "recursive";
        outputHashAlgo = "sha256";
        outputHash = "sha256-G9xbZ/pyQTDIfzG0h++i70a45zpwyYpZMBZfAnoOQw0=";
      }
      ''
        unpackPhase
        cd "$sourceRoot/vendor/ghostty"
        export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-cache"
        zig build -Demit-lib-vt -Doptimize=ReleaseFast --fetch=all
        mv "$ZIG_GLOBAL_CACHE_DIR/p" "$out"
      '';
  runtimeLibs = [
    libGL
    vulkan-loader
    wayland
  ];
  # Keep herdr-core out of the Rust/Zig compilation derivation so herdr-core
  # bumps only re-wrap the binary instead of triggering a full rebuild.
  unwrapped = rustPlatform.buildRustPackage {
    pname = "herdr-app-unwrapped";
    inherit version src;
    patches =
      lib.optionals compatibilityRenderer [
        ./patches/herdr-app-virgl.patch
      ]
      ++ [
        ./patches/herdr-app-markdown-links.patch
        ./patches/herdr-app-local-paste-image.patch
      ];
    postPatch = ''
      cmp -s Cargo.lock ${./herdr-app-source-Cargo.lock} || {
        echo "pkgs/herdr-app-source-Cargo.lock does not match upstream herdr-app source Cargo.lock" >&2
        exit 1
      }
    '';
    cargoDeps = importCargoLockStatic {
      lockFile = ./herdr-app-source-Cargo.lock;
      outputHashes = {
        "llrt_abort-0.9.0-beta" = "sha256-Iu7AAEeCmfPSYPgkR3JXVUi7BYubaAhU5YDApo7LaMQ=";
        "quickjs-jit-stdlib-0.12.7" = "sha256-eJuDUwZvmnrlNsGD15ZwhOzz6O4wi9dtc/yUH0nIf0A=";
        "quickjs-jit-0.12.11" = "sha256-4izRB3HxCd9r1ZV/Na6dVmVwEPtX3vFMM1JRp9zu8Go=";
      };
    };
    env.ZIG = lib.getExe zig_0_16;

    nativeBuildInputs = [
      clang
      pkg-config
      rustPlatform.bindgenHook
      copyDesktopItems
    ];
    buildInputs = [
      fontconfig
      freetype
      libxcb
      libxkbcommon
      zstd
    ]
    ++ runtimeLibs;
    preBuild = ''
      export ZIG_GLOBAL_CACHE_DIR="$TMPDIR/zig-cache"
      mkdir -p "$ZIG_GLOBAL_CACHE_DIR"
      ln -s ${zigDeps} "$ZIG_GLOBAL_CACHE_DIR/p"
    '';
    # Native graphics and the full suite are verified on the target GPU;
    # the upstream suite also assumes conventional /bin and /usr/bin paths.
    doCheck = false;
    desktopItems = [
      (makeDesktopItem {
        name = "herdr-app";
        desktopName = "Herdr";
        comment = "Terminals and coding agents that keep running";
        exec = "herdr-app";
        icon = "herdr-app";
        categories = [ "Development" ];
        startupWMClass = "herdr-app";
      })
    ];
    postInstall = ''
      install -Dm644 assets/icons/herdr-ui-icon-clean.svg "$out/share/icons/hicolor/scalable/apps/herdr-app.svg"
      install -Dm644 LICENSE "$out/share/licenses/herdr-app/LICENSE"
      install -Dm644 THIRD-PARTY-NOTICES "$out/share/licenses/herdr-app/THIRD-PARTY-NOTICES"
    '';
    meta = {
      description = "Herdr desktop with OpenGL 4.0 / ES 3.0 compatibility rendering";
      homepage = "https://github.com/herdrdev/herdr-app";
      license = lib.licenses.asl20;
      platforms = [
        "aarch64-linux"
        "x86_64-linux"
      ];
      mainProgram = "herdr-app";
    };
  };
in
symlinkJoin {
  name = "herdr-app-${version}";
  paths = [ unwrapped ];
  nativeBuildInputs = [ makeWrapper ];
  postBuild = ''
    rm "$out/bin/herdr-app"
    makeWrapper "${unwrapped}/bin/herdr-app" "$out/bin/herdr-app" \
      --prefix PATH : ${lib.makeBinPath [ herdr-core ]} \
      --suffix PATH : ${lib.makeBinPath [ xdg-utils ]} \
      --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath runtimeLibs}${lib.optionalString compatibilityRenderer ''
        \
             --set WGPU_BACKEND gl \
             --set VK_DRIVER_FILES /dev/null \
             --unset LIBGL_ALWAYS_SOFTWARE''}
    "$out/bin/herdr-app" --version
  '';
  passthru = {
    inherit unwrapped zigDeps;
    compatibilityRenderer = true;
  };
  inherit (unwrapped) meta;
}
