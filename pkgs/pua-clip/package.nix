{
  lib,
  rustPlatform,
  fetchurl,
  linkFarm,
  makeWrapper,
  onnxruntime,
  imagemagick,
}:
let
  asset =
    file: hash:
    fetchurl {
      url = "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/6b7c523703ae26e39be4b03774966f8571c7f523/${file}";
      inherit hash;
    };
  models = linkFarm "pua-clip-models" {
    "tokenizer.json" = asset "tokenizer.json" "sha256-9/O3rxF9RntYN0eXaRpkONPmuenO+ADf1dztf2l6kM0=";
    "text_model_quantized.onnx" =
      asset "onnx/text_model_quantized.onnx" "sha256-c7qrhV1AYZDan6pJjP7fZfFc8wn0zHOFt7Ay5tCOXDo=";
    "vision_model_quantized.onnx" =
      asset "onnx/vision_model_quantized.onnx" "sha256-WD/REQpRRmeBL+59aElSqvgqmblZdgyNfcp+CrmDkpk=";
  };
in
rustPlatform.buildRustPackage {
  pname = "pua-clip";
  version = "0.1.0";
  src = lib.fileset.toSource {
    root = ./.;
    fileset = lib.fileset.unions [
      ./Cargo.toml
      ./Cargo.lock
      ./src
    ];
  };
  cargoLock.lockFile = ./Cargo.lock;
  nativeBuildInputs = [ makeWrapper ];
  postInstall = ''
    wrapProgram "$out/bin/pua-clip" \
      --set ORT_DYLIB_PATH "${lib.getLib onnxruntime}/lib/libonnxruntime.so" \
      --set PUA_RASTER "${imagemagick}/bin/magick" \
      --set RAYON_NUM_THREADS 1 \
      --set PUA_CLIP_MODELS "${models}"
  '';
  meta.mainProgram = "pua-clip";
}
