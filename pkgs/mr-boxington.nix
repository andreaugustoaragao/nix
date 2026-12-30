{
  lib,
  stdenvNoCC,
  fetchurl,
}:

let
  version = "2.7.1";
  sources = {
    x86_64-linux = {
      target = "x86_64-unknown-linux-musl";
      sha256 = "c92c574c788a48c0d7322b94f1e2379d1d8ea47b58b5dfc6eab4a92b24cd0521";
    };
    aarch64-linux = {
      target = "aarch64-unknown-linux-musl";
      sha256 = "5edbd0d0b2371023d10d4ae76775eb5a39b71433a79822a18bf94dbc89ff7a40";
    };
    aarch64-darwin = {
      target = "aarch64-apple-darwin";
      sha256 = "417a77cbc04ad9f10eb24821d1a8f0dce092b093880c4b792d82a4248575b460";
    };
  };
  source = sources.${stdenvNoCC.hostPlatform.system};
in
stdenvNoCC.mkDerivation {
  pname = "mr-boxington";
  inherit version;

  src = fetchurl {
    url = "https://github.com/jdx/mr-boxington/releases/download/v${version}/mbx-${source.target}.tar.gz";
    inherit (source) sha256;
  };

  sourceRoot = ".";
  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 mbx "$out/bin/mbx"
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    version_line="$("$out/bin/mbx" --version | head -n 1)"
    case "$version_line" in
      *"${version}"*) ;;
      *) echo "unexpected mbx version output: $version_line" >&2; exit 1 ;;
    esac
  '';

  meta = {
    description = "Content-addressed Rust build cache and Cargo wrapper across worktrees and CI";
    homepage = "https://mr-boxington.jdx.dev";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = builtins.attrNames sources;
    mainProgram = "mbx";
  };
}
