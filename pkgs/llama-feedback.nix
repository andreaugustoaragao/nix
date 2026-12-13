# Use the exact b13171 source and toolchain of the Swift router. Only the
# isolated trial loads this libllama-common in front of the vendor library.
{ router }:
router.overrideAttrs (_: {
  pname = "llama-feedback";
  patches = [ ./llama-feedback.patch ];
  cmakeFlags = [
    "-DGGML_NATIVE=OFF"
    "-DGGML_BACKEND_DL=ON"
    "-DLLAMA_BUILD_COMMON=ON"
    "-DLLAMA_BUILD_MTMD=OFF"
    "-DLLAMA_BUILD_TOOLS=OFF"
    "-DBUILD_SHARED_LIBS=ON"
    "-DLLAMA_OPENSSL=OFF"
  ];
  buildPhase = "cmake --build . --target llama-common -j $NIX_BUILD_CORES";
  installPhase = ''
    mkdir -p "$out/lib"
    cp -L bin/libllama-common.so.1 "$out/lib/libllama-common.so.1"
    patchelf --remove-rpath "$out/lib/libllama-common.so.1"
  '';
})
