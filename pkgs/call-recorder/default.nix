{
  lib,
  rustPlatform,
  pkg-config,
  makeWrapper,
  stdenv,
  fetchurl,
  pipewire,
  pulseaudio,
  libnotify,
  coreutils,
  onnxruntime,
}:
let
  sileroVadModel = fetchurl {
    url = "https://raw.githubusercontent.com/snakers4/silero-vad/v5.1.2/src/silero_vad/data/silero_vad.onnx";
    hash = "sha256-JiOilT9v89LB5hdAxs23FoEzR5smff7xFKSjzFvdeI8=";
  };
  ortDylib = "${onnxruntime}/lib/libonnxruntime${stdenv.hostPlatform.extensions.sharedLibrary}";
  runtimeBins = lib.optionals stdenv.hostPlatform.isLinux [
    pipewire
    pulseaudio
    libnotify
    coreutils
  ];
in
rustPlatform.buildRustPackage {
  pname = "call-recorder";
  version = "0.1.0";

  src = builtins.path {
    name = "call-recorder-src";
    path = ./.;
    filter = path: _type: baseNameOf path != "default.nix";
  };

  cargoLock.lockFile = ./Cargo.lock;

  nativeBuildInputs = [
    pkg-config
    makeWrapper
  ]
  ++ lib.optionals stdenv.hostPlatform.isLinux [
    rustPlatform.bindgenHook
  ];

  buildInputs = lib.optionals stdenv.hostPlatform.isLinux [
    pipewire
  ];

  buildFeatures = lib.optionals stdenv.hostPlatform.isLinux [
    "native-pipewire"
  ];

  # Verify real Silero VAD v5.1.2 ONNX inference inside the Nix check sandbox.
  preCheck = ''
    export ORT_DYLIB_PATH="${ortDylib}"
    export RECORD_CALL_SILERO_VAD_MODEL="${sileroVadModel}"
  '';

  postInstall = ''
    wrapProgram "$out/bin/call-recorder" \
      --set-default ORT_DYLIB_PATH "${ortDylib}" \
      --set-default RECORD_CALL_SILERO_VAD_MODEL "${sileroVadModel}" \
      ${lib.optionalString stdenv.hostPlatform.isLinux ''
        --set-default RECORD_CALL_CAPTURE_BACKEND "native" \
        --suffix PATH : "${lib.makeBinPath runtimeBins}"
      ''}
  '';

  doCheck = true;

  meta = {
    description = "Rust V2 call capture, Silero VAD v5 ONNX, native PipeWire, speaker alignment, and inference server";
    license = lib.licenses.mit;
    mainProgram = "call-recorder";
    platforms = lib.platforms.unix;
  };
}
