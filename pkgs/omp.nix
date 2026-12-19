{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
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
    install -Dm755 "$src" "$out/bin/omp"
    ${lib.optionalString stdenv.hostPlatform.isLinux ''
      patchelf \
        --set-interpreter "${stdenv.cc.bintools.dynamicLinker}" \
        --force-rpath \
        --set-rpath "${runtimeLibPath}" \
        "$out/bin/omp"
    ''}
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/omp" --version | grep -Fx 'omp/${version}'
    ${lib.optionalString stdenv.hostPlatform.isLinux ''
      test "$(patchelf --print-rpath "$out/bin/omp")" = "${runtimeLibPath}"
    ''}
    runHook postInstallCheck
  '';
}
