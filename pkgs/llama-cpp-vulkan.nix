{
  lib,
  stdenv,
  fetchurl,
  runCommand,
  cmake,
  ninja,
  pkg-config,
  python3,
  shaderc,
  vulkan-headers,
  vulkan-loader,
  curl,
  openssl,
  zlib,
}:

let
  # Pinned to ggml/src/ggml-vulkan/cmake/shaderc/sources.json in llama.cpp b13710.
  shadercArchives = {
    shaderc = fetchurl {
      url = "https://codeload.github.com/google/shaderc/tar.gz/b64fd42c4a2a9d501c47aca5d3571f7673a5e9cc";
      sha256 = "b0f73c2f50df5f24e78fae6d04f1e95131c65ea3ea13fd8998a317a5d632a51f";
    };
    glslang = fetchurl {
      url = "https://codeload.github.com/KhronosGroup/glslang/tar.gz/e1b562a8bed273a02f30b59b66a5d499793cede5";
      sha256 = "907174a24713c6202c146f164bf81783f1fbc79c8cb821a30f18f159eb980312";
    };
    spirv-tools = fetchurl {
      url = "https://codeload.github.com/KhronosGroup/SPIRV-Tools/tar.gz/ef96ed763b43b59b33b31b362f09a02b729fa1c9";
      sha256 = "82c62146083fd558735a3171cf97cfc47903ca7d368482e87f94bd44883c0f00";
    };
    spirv-headers = fetchurl {
      url = "https://codeload.github.com/KhronosGroup/SPIRV-Headers/tar.gz/04fd3caa1e8267e4d95c806cad901181728e1006";
      sha256 = "392f4801409aad9c4f1b77745f179952fd6264e4c8bd0fc1bc45dfa6807bf6d0";
    };
  };

  shadercSources = runCommand "ggml-vulkan-shaderc-sources" { } ''
    unpack() {
      mkdir -p "$2"
      tar -xzf "$1" --strip-components=1 -C "$2"
    }
    unpack ${shadercArchives.shaderc} "$out"
    unpack ${shadercArchives.glslang} "$out/third_party/glslang"
    unpack ${shadercArchives.spirv-tools} "$out/third_party/spirv-tools"
    unpack ${shadercArchives.spirv-headers} "$out/third_party/spirv-headers"
  '';
in
stdenv.mkDerivation {
  pname = "llama-cpp-vulkan";
  version = "b13710";

  src = fetchurl {
    url = "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/tags/b13710";
    name = "llama-b13710.tar.gz";
    hash = "sha256-4tmSFK6MWMtf9fEDJaV4fUuzFLx6Kf+g6ronivg4OI4=";
  };

  nativeBuildInputs = [
    cmake
    ninja
    pkg-config
    python3
    shaderc
  ];

  buildInputs = [
    vulkan-headers
    vulkan-loader
    curl
    openssl
    zlib
  ];

  cmakeFlags = [
    "-DGGML_VULKAN=ON"
    "-DGGML_VULKAN_SHADERC_SOURCE_DIR=${shadercSources}"
    "-DVulkan_GLSLC_EXECUTABLE=${shaderc.bin}/bin/glslc"
    "-DGGML_NATIVE=OFF"
    "-DLLAMA_BUILD_TESTS=OFF"
    "-DLLAMA_BUILD_EXAMPLES=OFF"
    "-DLLAMA_BUILD_SERVER=ON"
    "-DLLAMA_USE_PREBUILT_UI=OFF"
    "-DBUILD_SHARED_LIBS=ON"
    "-DCMAKE_INSTALL_RPATH_USE_LINK_PATH=ON"
    "-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON"
    "-DCMAKE_INSTALL_RPATH=$ORIGIN"
  ];

  buildPhase = ''
    runHook preBuild
    cmake --build . --target llama-server -j "$NIX_BUILD_CORES"
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin"
    cp -a bin/* "$out/bin/"
    runHook postInstall
  '';

  meta = {
    description = "llama.cpp server (Vulkan build for RX 7900 GRE)";
    homepage = "https://github.com/ggml-org/llama.cpp";
    license = lib.licenses.mit;
    mainProgram = "llama-server";
    platforms = [ "x86_64-linux" ];
  };
}
