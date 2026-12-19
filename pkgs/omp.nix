{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  runtimeShell,
  patchelf ? null,
  alsa-lib ? null,
  libpulseaudio ? null,
  zlib ? null,
}:
let
  version = "19.6.1";
  sources = {
    aarch64-linux = {
      target = "linux-arm64";
      hash = "sha256-wMXEwku/uRNOYA9FFOUu2RvV6G0vRcsiWurFJy3FRKc=";
    };
    x86_64-linux = {
      target = "linux-x64";
      hash = "sha256-zhhM7VrzhILSC+euXavoCA7xdeMMG+/nzWZniHvSVaM=";
    };
    aarch64-darwin = {
      target = "darwin-arm64";
      hash = "sha256-PCmFellP1eu8VlIMqV5tPubyJlczs9VXcG5/GeBHoZA=";
    };
    x86_64-darwin = {
      target = "darwin-x64";
      hash = "sha256-IIpqvhli6GFXr68TbEAFauQFO76LcjHDFu7hVSw8bz4=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
  runtimeLibPath = lib.optionalString stdenv.hostPlatform.isLinux (
    lib.makeLibraryPath [
      stdenv.cc.cc.lib
      alsa-lib
      libpulseaudio
      zlib
    ]
  );
  isAarch64Linux = stdenv.hostPlatform.system == "aarch64-linux";
  isX86_64Linux = stdenv.hostPlatform.system == "x86_64-linux";
  meta = {
    description = "Oh My Pi terminal coding agent";
    homepage = "https://omp.sh";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = builtins.attrNames sources;
    mainProgram = "omp";
  };
in
stdenvNoCC.mkDerivation {
  pname = "omp";
  inherit version meta;
  src = fetchurl {
    url = "https://github.com/can1357/oh-my-pi/releases/download/v${version}/omp-${source.target}";
    inherit (source) hash;
  };
  nativeBuildInputs = lib.optionals isX86_64Linux [ patchelf ];
  dontUnpack = true;
  dontBuild = true;
  dontStrip = true;
  dontPatchELF = true;
  installPhase = ''
    runHook preInstall
    ${
      if isAarch64Linux then
        ''
          # omp-linux-arm64 is a non-PIE ET_EXEC Bun binary whose dynamic relocations
          # SIGSEGV inside ld-linux if patchelf --set-rpath relocates .dynamic/.dynstr.
          # Launching through glibc's dynamic linker with --library-path keeps the ELF
          # intact, preserves NoNewPrivs=0 (so setuid sudo works), and avoids leaking
          # LD_LIBRARY_PATH to child processes.
          install -Dm755 "$src" "$out/libexec/omp"
          mkdir -p "$out/bin"
          cat > "$out/bin/omp" <<'EOF'
          #!${runtimeShell}
          exec "${stdenv.cc.bintools.dynamicLinker}" \
            --library-path "${runtimeLibPath}" \
            --argv0 "$0" \
            "@out@/libexec/omp" "$@"
          EOF
          substituteInPlace "$out/bin/omp" --replace-fail '@out@' "$out"
          chmod 755 "$out/bin/omp"
        ''
      else
        ''
          install -Dm755 "$src" "$out/bin/omp"
          ${lib.optionalString isX86_64Linux ''
            patchelf \
              --set-interpreter "${stdenv.cc.bintools.dynamicLinker}" \
              --force-rpath \
              --set-rpath "${runtimeLibPath}" \
              "$out/bin/omp"
          ''}
        ''
    }
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/omp" --version | grep -Fx 'omp/${version}'
    ${lib.optionalString isX86_64Linux ''
      test "$(patchelf --print-rpath "$out/bin/omp")" = "${runtimeLibPath}"
    ''}
    ${lib.optionalString isAarch64Linux ''
      grep -Fq -- '--library-path "${runtimeLibPath}"' "$out/bin/omp"
    ''}
    runHook postInstallCheck
  '';
}
