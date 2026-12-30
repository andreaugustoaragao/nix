{
  lib,
  stdenv,
  fetchurl,
  cmake,
  ninja,
  pkg-config,
  rocmPackages,
  curl,
  openssl,
  zlib,
}:

stdenv.mkDerivation {
  pname = "voxcpm2-rocm";
  version = "0-unstable-2026-12-29";

  src = fetchurl {
    url = "https://codeload.github.com/tc-mb/llama.cpp-omni/tar.gz/0f7114f0cbe46ae487f6befe2ccd38afaff20ff2";
    name = "llama-cpp-omni-0f7114f0.tar.gz";
    hash = "sha256-/CaNJbDQLikE2hxcVwmkFWhTs+e7vxiy/63xbEsMxCU=";
  };

  postPatch = ''
    substituteInPlace src/llama-quant.cpp \
      --replace-fail 'static const char * requires[] = { "moe.expert_major_packed_v1" };' \
                     'static const char * les_requires[] = { "moe.expert_major_packed_v1" };' \
      --replace-fail 'gguf_set_arr_str(ctx_outs[0].get(), "les.moe.requires", requires, 1);' \
                     'gguf_set_arr_str(ctx_outs[0].get(), "les.moe.requires", les_requires, 1);'
  '';

  nativeBuildInputs = [
    cmake
    ninja
    pkg-config
    rocmPackages.clr
  ];

  buildInputs = [
    rocmPackages.clr
    rocmPackages.hipblas
    rocmPackages.rocblas
    rocmPackages.rocwmma
    curl
    openssl
    zlib
  ];

  cmakeFlags = [
    "-DGGML_HIP=ON"
    "-DGGML_HIP_ROCWMMA_FATTN=ON"
    "-DCMAKE_HIP_FLAGS=-I${rocmPackages.rocwmma}/include"
    "-DCMAKE_CXX_STANDARD=17"
    "-DCMAKE_CXX_STANDARD_REQUIRED=ON"
    "-DAMDGPU_TARGETS=gfx1100"
    "-DGPU_TARGETS=gfx1100"
    "-DGGML_NATIVE=OFF"
    "-DLLAMA_BUILD_TESTS=OFF"
    "-DLLAMA_BUILD_EXAMPLES=OFF"
    "-DLLAMA_BUILD_SERVER=ON"
    "-DLLAMA_BUILD_UI=OFF"
    "-DLLAMA_USE_PREBUILT_UI=OFF"
    "-DBUILD_SHARED_LIBS=ON"
    "-DCMAKE_INSTALL_RPATH_USE_LINK_PATH=ON"
    "-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON"
    "-DCMAKE_INSTALL_RPATH=$ORIGIN"
  ];

  preConfigure = ''
    export HIPCXX="${rocmPackages.llvm.clang}/bin/clang++"
    export HIP_PATH="${rocmPackages.clr}"
  '';

  buildPhase = ''
    runHook preBuild
    cmake --build . --target voxcpm2-cli llama-tts-server -j "$NIX_BUILD_CORES"
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/libexec/voxcpm2" "$out/bin"
    cp -a bin/* "$out/libexec/voxcpm2/"
    ln -s "$out/libexec/voxcpm2/voxcpm2-cli" "$out/bin/voxcpm2-cli"
    ln -s "$out/libexec/voxcpm2/llama-tts-server" "$out/bin/llama-tts-server"
    runHook postInstall
  '';

  meta = {
    description = "VoxCPM2 TTS CLI and OpenAI-compatible HTTP server (llama.cpp-omni ROCm gfx1100 build)";
    homepage = "https://github.com/tc-mb/llama.cpp-omni";
    license = lib.licenses.mit;
    mainProgram = "voxcpm2-cli";
    platforms = [ "x86_64-linux" ];
  };
}
