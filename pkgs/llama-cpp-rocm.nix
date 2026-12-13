{
  stdenv,
  fetchurl,
  autoPatchelfHook,
  rocmPackages,
  openssl,
  curl,
  zlib,
}:

# Match the Vulkan server in home/services/local-llm.nix for backend comparisons.
stdenv.mkDerivation {
  pname = "llama-cpp-rocm";
  version = "b13171";
  src = fetchurl {
    url = "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-ubuntu-rocm-10.0-x64.tar.gz";
    hash = "sha256-tNBzuwSc6MEFpiz4jGLk9L7E39CvNqyaegABCjGiprU=";
  };
  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [
    stdenv.cc.cc.lib
    rocmPackages.clr
    rocmPackages.hipblas
    rocmPackages.rocblas
    openssl
    curl
    zlib
  ];
  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin"
    cp -a llama-server lib*.so* "$out/bin/"
    runHook postInstall
  '';
  meta.mainProgram = "llama-server";
}
