{ lib, buildGoModule }:

buildGoModule {
  pname = "llm-stability";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  doCheck = true;
  meta = {
    description = "Run isolated workstation llama-server stability trials with automatic restoration";
    mainProgram = "llm-stability";
    platforms = lib.platforms.linux;
  };
}
