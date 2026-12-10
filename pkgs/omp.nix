{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  buildFHSEnv ? null,
}:
let
  version = "19.4.10";
  sources = {
    aarch64-linux = {
      target = "linux-arm64";
      hash = "sha256-h/rLAK/6Emt+NXJyIjrQgMg1F49+zc1b3ZkrN50RW/I=";
    };
    x86_64-linux = {
      target = "linux-x64";
      hash = "sha256-HJbp5UKojkqnGvS0wsdAZpVrlrNIqVEZm7tDf5TEHBg=";
    };
    aarch64-darwin = {
      target = "darwin-arm64";
      hash = "sha256-2Vi7P6hxneKjL1imLrVAOsWgX9d/kOudwUy20Xv9NTk=";
    };
    x86_64-darwin = {
      target = "darwin-x64";
      hash = "sha256-HykOPh6Bk6D/Kr1PZnIqim7V/xHJ6FJqmztZaAyq4X4=";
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
    doInstallCheck = true;
    installCheckPhase = ''
      runHook preInstallCheck
      ${
        if stdenv.hostPlatform.isLinux then
          ''"${stdenv.cc.bintools.dynamicLinker}" "$out/bin/omp" --version | grep -Fx 'omp/${version}' ''
        else
          ''"$out/bin/omp" --version | grep -Fx 'omp/${version}' ''
      }
      runHook postInstallCheck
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
