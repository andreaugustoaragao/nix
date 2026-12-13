{ lib, buildGoModule }:

buildGoModule {
  pname = "llm-stability";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  doCheck = true;
  postInstall = ''
    ln -s llm-stability "$out/bin/local-llm-launch"
  '';
  meta = {
    description = "Run isolated workstation llama-server stability trials with automatic restoration";
    mainProgram = "llm-stability";
    platforms = lib.platforms.linux;
  };
}
