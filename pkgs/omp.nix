{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  buildFHSEnv ? null,
}:
let
  version = "19.4.1";
  sources = {
    aarch64-linux = {
      target = "linux-arm64";
      hash = "sha256-a+36JYYVbnr96liFyZS09G6bYDacsETGfXvcqONq8yA=";
    };
    x86_64-linux = {
      target = "linux-x64";
      hash = "sha256-R1UGkSxZc5WM6vuMz7GlLvAgikbrN9r3S3Jtf6rQqcw=";
    };
    aarch64-darwin = {
      target = "darwin-arm64";
      hash = "sha256-yFOZeNPn2CiJJSsXDxYFsq0QAzFWkKjDVo0TN5WKFBM=";
    };
    x86_64-darwin = {
      target = "darwin-x64";
      hash = "sha256-tlxoOmRgiLNpeQX9ZevAF1tOxmK241uIUYpFv+IXfpI=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
  meta = {
    description = "Oh My Pi terminal coding agent";
    homepage = "https://omp.sh";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = builtins.attrNames sources;
    mainProgram = "omp";
  };
  binary = stdenvNoCC.mkDerivation {
    pname = "omp-unwrapped";
    inherit version meta;
    src = fetchurl {
      url = "https://github.com/can1357/oh-my-pi/releases/download/v${version}/omp-${source.target}";
      inherit (source) hash;
    };
    dontUnpack = true;
    dontBuild = true;
    dontStrip = true;
    installPhase = ''
      runHook preInstall
      install -Dm755 "$src" "$out/bin/omp"
      runHook postInstall
    '';
  };
in
if stdenv.hostPlatform.isLinux then
  buildFHSEnv {
    pname = "omp";
    inherit version meta;
    targetPkgs = pkgs: [
      binary
      pkgs.stdenv.cc.cc.lib
      pkgs.alsa-lib
      pkgs.libpulseaudio
      pkgs.zlib
    ];
    runScript = "${binary}/bin/omp";
    passthru = { inherit binary; };
  }
else
  binary
