{
  lib,
  stdenvNoCC,
  fetchurl,
}:

let
  version = "2.4.0";
  sources = {
    x86_64-linux = {
      target = "x86_64-unknown-linux-musl";
      sha256 = "882ca1c8a2ffe9000ce98048bd4f38b08299a14b84130fb02b972e1b9abae1f5";
    };
    aarch64-linux = {
      target = "aarch64-unknown-linux-musl";
      sha256 = "4bbe93b9b5692f461a262c4559d3b3a7458593b125e8f15521793983bb4849f6";
    };
    aarch64-darwin = {
      target = "aarch64-apple-darwin";
      sha256 = "0e666dbad163e381c0be7e39170ed3bd8f132f284dfb064bcb0a68ecb6b975c8";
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
