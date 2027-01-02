{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  zlib,
  bzip2,
  xz,
  zstd,
  libffi,
  openssl,
  sqlite,
  expat,
  ncurses,
  readline,
  gdbm,
}:

let
  # Held at v0.2.46 (0.1.98): v0.2.49 (0.1.101) drops strata-q4-lite and its
  # Linux strata binary segfaults (exit 139) on --version/--features in installCheckPhase.
  releaseTag = "v0.2.46";
  controlVersion = "0.1.98";
  engineVersion = "0.1.98";

  controlSrc = fetchurl {
    url = "https://github.com/Niko1221/Strata/releases/download/${releaseTag}/strata-control-${controlVersion}-linux-x86_64.tar.gz";
    sha256 = "30abf11c5e81b180e527f59200f690856aded0c34424aad38ad275dfe5c04f3e";
  };

  engineSrc = fetchurl {
    url = "https://github.com/Niko1221/Strata/releases/download/${releaseTag}/strata-q4-lite-${engineVersion}-linux-x86_64-hip-rx9070.tar.gz";
    sha256 = "1be4ae92593f74edd3f71ca4a8aae43520ab37235c7ec5af99eb01b088902489";
  };
in
stdenv.mkDerivation {
  pname = "strata-q4-lite-hip-rx9070";
  version = "${releaseTag}-${engineVersion}";

  dontUnpack = true;
  dontConfigure = true;
  dontBuild = true;
  # Never strip bundled ROCm/HIP code objects or fat binaries.
  dontStrip = true;

  nativeBuildInputs = [
    autoPatchelfHook
    makeWrapper
  ];

  # Bundled ROCm libraries (notably libamd_comgr.so.3 via amd_comgr_stub_dlopen)
  # are loaded dynamically at runtime from the engine directory.
  appendRunpaths = [
    "${placeholder "out"}/libexec/strata/engine"
  ];

  buildInputs = [
    stdenv.cc.cc.lib
    zlib
    bzip2
    xz
    zstd
    libffi
    openssl
    sqlite
    expat
    ncurses
    readline
    gdbm
  ];

  # Bundled standalone Python ships optional stdlib modules (e.g. tkinter) whose
  # GUI libs are unused by the headless server.
  autoPatchelfIgnoreMissingDeps = [
    "libtk*.so*"
    "libtcl*.so*"
    "libX11.so*"
    "libcrypt.so.1"
    "libnsl.so.1"
  ];

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/libexec/strata/control" "$out/libexec/strata/engine" "$out/libexec/strata/components/shapes/q4_lite/engine" "$out/bin"
    tar -xzf "${controlSrc}" -C "$out/libexec/strata/control"
    tar -xzf "${engineSrc}" -C "$out/libexec/strata/engine"
    ln -s "$out/libexec/strata/engine" "$out/libexec/strata/components/shapes/q4_lite/engine/${engineVersion}-linux-x86_64-hip"

    # Keep the bundled Python wrapper scripts pointing at /bin/sh cleanly.
    chmod -R u+w "$out/libexec/strata"

    makeWrapper "$out/libexec/strata/control/python/bin/python3.12" "$out/bin/strata-server" \
      --add-flags "-Bs" \
      --add-flags "$out/libexec/strata/control/serve/server.py" \
      --set PYTHONPATH "$out/libexec/strata/control" \
      --set PYTHONNOUSERSITE "1" \
      --set-default STRATA_COMPONENTS_DIR "$out/libexec/strata/components" \
      --unset PYTHONHOME \
      --unset LD_PRELOAD \
      --unset LD_LIBRARY_PATH

    makeWrapper "$out/libexec/strata/control/python/bin/python3.12" "$out/bin/strata" \
      --add-flags "-Bs" \
      --add-flags "$out/libexec/strata/control/strata.py" \
      --set PYTHONPATH "$out/libexec/strata/control" \
      --set PYTHONNOUSERSITE "1" \
      --set-default STRATA_COMPONENTS_DIR "$out/libexec/strata/components" \
      --unset PYTHONHOME \
      --unset LD_PRELOAD \
      --unset LD_LIBRARY_PATH

    ln -s "$out/libexec/strata/engine/strata" "$out/bin/strata-engine"
    ln -s "$out/libexec/strata/engine/strata-q4-lite" "$out/bin/strata-q4-lite"
    ln -s "$out/libexec/strata/engine/strata-vision-hip" "$out/bin/strata-vision-hip"

    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/strata-engine" --version | grep -q "${engineVersion}"
    "$out/bin/strata-q4-lite" --features | grep -q "serve=1"
    "$out/bin/strata-server" --help >/dev/null
    runHook postInstallCheck
  '';

  meta = {
    description = "Strata Qwen4-35B-A3B inference engine (AMD HIP gfx1201/R9700) and OpenAI/Anthropic server";
    homepage = "https://github.com/Niko1221/Strata";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [ "x86_64-linux" ];
    mainProgram = "strata-server";
  };
}
