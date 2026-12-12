{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  buildFHSEnv ? null,
}:
let
  version = "19.5.1";
  sources = {
    aarch64-linux = {
      target = "linux-arm64";
      hash = "sha256-DvLdZPPkUL6L2K+uxXR3kpbXw4q/8stDw5PUNNYzLdo=";
    };
    x86_64-linux = {
      target = "linux-x64";
      hash = "sha256-yH1FUgjiuweH9e3ik4QnKv8LG+gz/jA8xTwNSUqJMUg=";
    };
    aarch64-darwin = {
      target = "darwin-arm64";
      hash = "sha256-Gu2Xj7/4/o5zXwvllXS+FO2XMQN9/OCcFslHDKl0QB8=";
    };
    x86_64-darwin = {
      target = "darwin-x64";
      hash = "sha256-jhhn2tr4bCJJ7xz0JFVyb1BdkgjKBROW2hdBgBOsQpg=";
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
