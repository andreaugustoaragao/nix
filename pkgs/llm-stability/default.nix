{ lib, buildGoModule }:

buildGoModule {
  pname = "llm-stability";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  doCheck = true;
  postInstall = ''
    ln -s llm-stability "$out/bin/local-llm-launch"
    ln -s llm-stability "$out/bin/llm-trial"
    mkdir -p "$out/share/systemd/user"
    substitute nemochonk-agents.service "$out/share/systemd/user/nemochonk-agents.service" \
      --replace-fail '@trial@' "$out/bin/llm-trial"
  '';
  meta = {
    description = "Run isolated workstation llama-server stability trials with automatic restoration";
    mainProgram = "llm-stability";
    platforms = lib.platforms.linux;
  };
}
