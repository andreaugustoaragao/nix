{
  lib,
  stdenvNoCC,
  fetchurl,
}:

let
  version = "2.4.0";

  sources = {
    "aarch64-linux" = {
      url = "https://github.com/jdx/mr-boxington/releases/download/v${version}/mbx-aarch64-unknown-linux-musl.tar.gz";
      sha256 = "4bbe93b9b5692f461a262c4559d3b3a7458593b125e8f15521793983bb4849f6";
    };
    "x86_64-linux" = {
      url = "https://github.com/jdx/mr-boxington/releases/download/v${version}/mbx-x86_64-unknown-linux-musl.tar.gz";
      sha256 = "882ca1c8a2ffe9000ce98048bd4f38b08299a14b84130fb02b972e1b9abae1f5";
    };
    "aarch64-darwin" = {
      url = "https://github.com/jdx/mr-boxington/releases/download/v${version}/mbx-aarch64-apple-darwin.tar.gz";
      sha256 = "0e666dbad163e381c0be7e39170ed3bd8f132f284dfb064bcb0a68ecb6b975c8";
    };
  };

  system = stdenvNoCC.hostPlatform.system;
  source = sources.${system} or (throw "mr-boxington: unsupported system ${system}");
in
stdenvNoCC.mkDerivation {
  pname = "mr-boxington";
  inherit version;

  src = fetchurl {
    inherit (source) url sha256;
  };

  sourceRoot = ".";
  dontConfigure = true;
  dontBuild = true;
  dontFixup = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin"
    mbx_bin="$(find . -maxdepth 3 -type f -name mbx | head -n 1)"
    test -n "$mbx_bin"
    install -Dm755 "$mbx_bin" "$out/bin/mbx"
    runHook postInstall
  '';

  meta = {
    description = "Shared Rust/Cargo build cache across worktrees with automatic disk-budget GC";
    homepage = "https://mr-boxington.jdx.dev";
    license = lib.licenses.mit;
    mainProgram = "mbx";
    platforms = builtins.attrNames sources;
  };
}
