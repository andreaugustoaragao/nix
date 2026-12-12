{
  stdenv,
  fetchurl,
  cmake,
  ninja,
}:

# Only replace libllama for trials. Use the running server's matching b13171
# ggml, Vulkan shaders and server so the comparison changes only routing.
stdenv.mkDerivation {
  pname = "llama-token-alpha";
  version = "b13171";
  src = fetchurl {
    url = "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/tags/b13171";
    name = "llama-b13171.tar.gz";
    hash = "sha256-h0NvuNXAietJSctsxTdBCN+zBhe59Xz0+IYpXMQTNJk=";
  };
  patches = [ ./llama-token-alpha.patch ];
  nativeBuildInputs = [
    cmake
    ninja
  ];
  cmakeFlags = [
    "-DGGML_NATIVE=OFF"
    "-DGGML_BACKEND_DL=ON"
    "-DLLAMA_BUILD_COMMON=OFF"
    "-DLLAMA_BUILD_MTMD=OFF"
    "-DLLAMA_BUILD_TOOLS=OFF"
    "-DBUILD_SHARED_LIBS=ON"
  ];
  buildPhase = ''
    cmake --build . --target llama -j "$NIX_BUILD_CORES"
  '';
  installPhase = ''
    mkdir -p "$out/lib"
    cp -L bin/libllama.so.1 "$out/lib/libllama.so.1"
    patchelf --remove-rpath "$out/lib/libllama.so.1"
  '';
}
