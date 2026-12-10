{
  config,
  fulcrumSourceInput,
  hostName,
  inputs,
  lib,
  pkgs,
  vaultSyncRole ? "none",
  ...
}:
let
  source = inputs.${fulcrumSourceInput};
  vaultV2 = pkgs.callPackage ../../pkgs/vault-v2.nix {
    src = source;
  };
  workIntake = pkgs.callPackage ../../pkgs/fulcrum-work-intake.nix {
    src = source;
  };
  fulcrumNodeModules = pkgs.callPackage ../../pkgs/fulcrum-node-modules.nix {
    src = source;
  };
  fulcrumV2WebNodeModules = pkgs.callPackage ../../pkgs/fulcrum-v2-web-node-modules.nix {
    src = source;
  };
  fulcrumApp = pkgs.callPackage ../../pkgs/fulcrum-app.nix {
    src = source;
    sourceRevision = source.rev;
    inherit fulcrumNodeModules fulcrumV2WebNodeModules;
  };
  modelRevision = "751bff37182d3f1213fa05d7196b954e230abad9";
  modelId = "Xenova/all-MiniLM-L6-v2";
  modelUrl = "https://huggingface.co/${modelId}/resolve/${modelRevision}";
  tokenizer = pkgs.fetchurl {
    name = "shared-vault-minilm-tokenizer.json";
    url = "${modelUrl}/tokenizer.json";
    hash = "sha256-2g55kzue1ReYo64niT08X6SiARJs73VYYpbfm00sYqA=";
  };
  onnxModel = pkgs.fetchurl {
    name = "shared-vault-minilm-model.onnx";
    url = "${modelUrl}/onnx/model.onnx";
    hash = "sha256-dZw80rf+fpOTOtI8TJGBtzlkQqLtdG7HwdRhksRpxG4=";
  };
  embeddingCache = pkgs.runCommand "shared-vault-embeddings" { } ''
    model="$out/${modelId}/${modelRevision}"
    mkdir -p "$model/onnx"
    ln -s "${tokenizer}" "$model/tokenizer.json"
    ln -s "${onnxModel}" "$model/onnx/model.onnx"
  '';
in
{
  my.vaultV2 = {
    enable = true;
    package = vaultV2;
    enableUnattendedWorkIntake = vaultSyncRole == "primary";
    workIntakePackage = workIntake;
    fulcrumRelease = fulcrumApp;
    embeddingCacheDir = lib.mkIf (hostName == "workstation") "${embeddingCache}";
    vaultId = "work-notes";
    notesDir = "${config.home.homeDirectory}/projects/work/notes";
    stateRoot = "${config.xdg.dataHome}/fulcrum-v2";
    runtimeDir = "/run/user/1000";
    codexExecutable = "${config.home.homeDirectory}/.local/bin/codex";
    piExecutable = "${config.home.homeDirectory}/.local/bin/pi";
    companionSkillSource = "${fulcrumApp}/share/vault-services/config/user-skills/skills/vault-companion";
  };
  my.vaultV2Clients = {
    enable = true;
    package = vaultV2;
    vaultSocket = "/run/user/1000/shared-vault-v2/api.sock";
    schedulerSocket = "/run/user/1000/ai-task-scheduler/api.sock";
    clients = [
      "codex"
      "cursor"
      "pi"
      "omp"
    ];
  };
}
