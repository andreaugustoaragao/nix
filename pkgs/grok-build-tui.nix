{
  fetchurl,
  lib,
  makeWrapper,
  stdenvNoCC,
}:

let
  sources = {
    x86_64-linux = {
      arch = "x86_64";
      hash = "sha256-3E+QCVQZGmH5QF1wWjl68NKgZW2fiMxjlyTruAmeg9w=";
    };
    aarch64-linux = {
      arch = "aarch64";
      hash = "sha256-Cj+cjB0SmPj2MPLDXiUcZFyWnamg7lRh86qFJp+nXX4=";
    };
  };
  source = sources.${stdenvNoCC.hostPlatform.system};
in
stdenvNoCC.mkDerivation (finalAttrs: {
  pname = "grok-build-tui";
  version = "2.0.7";
  src = fetchurl {
    url = "https://x.ai/cli/unified/agent-host-${finalAttrs.version}-linux-${source.arch}";
    inherit (source) hash;
  };

  dontUnpack = true;
  dontStrip = true;
  nativeBuildInputs = [ makeWrapper ];
  installPhase = ''
    runHook preInstall
    install -Dm755 "$src" "$out/bin/grok"
    wrapProgram "$out/bin/grok" --set GROK_DISABLE_AUTOUPDATER 1
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    export GROK_HOME="$TMPDIR/grok-home"
    "$out/bin/grok" --version | grep -E '^grok ${lib.escapeRegex finalAttrs.version} .*\[unified\]$'
    runHook postInstallCheck
  '';

  meta = {
    description = "Grok Build unified terminal coding agent";
    homepage = "https://grok.com/product/build";
    license = lib.licenses.unfree;
    platforms = builtins.attrNames sources;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    mainProgram = "grok";
  };
})
