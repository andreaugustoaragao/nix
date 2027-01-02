{
  lib,
  stdenvNoCC,
  fetchurl,
}:

let
  version = "2.7.2";
  sources = {
    x86_64-linux = {
      target = "x86_64-unknown-linux-musl";
      hash = "sha256-OH//tkEtIt6rCE0N2IY71rg3Co7deZl7LOTzVOVUR7c=";
    };
    aarch64-linux = {
      target = "aarch64-unknown-linux-musl";
      hash = "sha256-FBVM2Rkjfav67Zpz6yOZ0xUhBuH6NTpXbXU8QDuvT8Q=";
    };
    aarch64-darwin = {
      target = "aarch64-apple-darwin";
      hash = "sha256-YHtNHUDIwdy+TwjlPW/9gX/Rk7ZX2R/lAWYqdpCXhag=";
    };
  };
  source = sources.${stdenvNoCC.hostPlatform.system};
in
stdenvNoCC.mkDerivation {
  pname = "mr-boxington";
  inherit version;

  src = fetchurl {
    url = "https://github.com/jdx/mr-boxington/releases/download/v${version}/mbx-${source.target}.tar.gz";
    inherit (source) hash;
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
