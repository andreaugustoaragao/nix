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
  nativeBuildInputs = lib.optionals stdenv.hostPlatform.isLinux [ patchelf ];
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
          # Patch only PT_INTERP (--set-interpreter) and supply runtimeLibPath via
          # LD_LIBRARY_PATH in the wrapper so process.execPath (/proc/self/exe) points
          # to libexec/omp (needed for BUN_BE_BUN=1 subreaper/!command/daemon) and
          # NoNewPrivs stays 0 (preserving setuid sudo for elevate).
          install -Dm755 "$src" "$out/libexec/omp"
          patchelf \
            --set-interpreter "${stdenv.cc.bintools.dynamicLinker}" \
            "$out/libexec/omp"
          mkdir -p "$out/bin"
          cat > "$out/bin/omp" <<'EOF'
          #!${runtimeShell}
          export LD_LIBRARY_PATH="@runtimeLibPath@''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
          exec -a "$0" "@out@/libexec/omp" "$@"
          EOF
          substituteInPlace "$out/bin/omp" \
            --replace-fail '@runtimeLibPath@' "${runtimeLibPath}" \
            --replace-fail '@out@' "$out"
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
      grep -Fq -- 'LD_LIBRARY_PATH="${runtimeLibPath}' "$out/bin/omp"
      exec_path="$(BUN_BE_BUN=1 "$out/bin/omp" -e 'console.log(process.execPath)')"
      test "$exec_path" = "$out/libexec/omp"
    ''}
    runHook postInstallCheck
  '';
}
