{
  pkgs,
  config,
  inputs,
  isWorkstation,
  isDarwinHost ? false,
  ...
}:

let
  # Enable Vulkan on the workstation (AMD RX 7900 XT via Mesa RADV) for
  # local whisper-cli transcription when WHISPER_SERVER_URL is empty.
  whisperPkg =
    if isWorkstation then pkgs.whisper-cpp.override { vulkanSupport = true; } else pkgs.whisper-cpp;

  # Non-workstation hosts delegate transcription to mac-work's LaunchAgent
  # (darwin/services/whisper-server.nix); workstation runs local Vulkan whisper-cli.
  defaultWhisperServerUrl =
    if isWorkstation then "" else "http://mac-work.local:8081/v1/audio/transcriptions";

  # Run speaker inference locally on workstation, on loopback on Darwin, or via
  # mac-work's Parallels bridge on VMs.
  defaultDiarizationServerUrl =
    if isWorkstation then
      "local"
    else if isDarwinHost then
      "http://127.0.0.1:12018/v1/audio/diarizations"
    else
      "http://mac-work.local:8083/v1/audio/diarizations";

  speakerSegmentation = pkgs.fetchzip {
    url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2";
    hash = "sha256-hqaCTZJKZp6IHxYzgVBd9Bss6wC1qg+edB/v10BT1tA=";
  };
  speakerEmbedding = pkgs.fetchurl {
    url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx";
    hash = "sha256-rUoYAkhdizTHItKp0EJJZi8uzl0op6A5BjyiL1FaeJ4=";
  };

  callRecorder = inputs.call-recorder.packages.${pkgs.stdenv.hostPlatform.system}.default;
in
{
  home.packages = [
    callRecorder
    (pkgs.writeShellApplication {
      name = "record-call";
      runtimeInputs = pkgs.lib.optionals isWorkstation [ whisperPkg ];
      text = ''
        export WHISPER_SERVER_URL="''${WHISPER_SERVER_URL-${defaultWhisperServerUrl}}"
        export DIARIZATION_SERVER_URL="''${DIARIZATION_SERVER_URL-${defaultDiarizationServerUrl}}"
        export DIARIZATION_MODEL="''${DIARIZATION_MODEL-nemotron-speech-streaming-en-0.6b}"
        ${pkgs.lib.optionalString isWorkstation ''
          export RECORD_CALL_SHERPA_BIN="''${RECORD_CALL_SHERPA_BIN-${pkgs.lib.getExe' pkgs.sherpa-onnx "sherpa-onnx-offline-speaker-diarization"}}"
          export RECORD_CALL_SHERPA_SEGMENTATION="''${RECORD_CALL_SHERPA_SEGMENTATION-${speakerSegmentation}/model.onnx}"
          export RECORD_CALL_SHERPA_EMBEDDING="''${RECORD_CALL_SHERPA_EMBEDDING-${speakerEmbedding}}"
        ''}
        export FULCRUM_VAULT_DIR="''${FULCRUM_VAULT_DIR:-''${WORK_INTAKE_VAULT_DIR:-${config.home.homeDirectory}/projects/work/notes}}"
        export WORK_INTAKE_VAULT_DIR="''${WORK_INTAKE_VAULT_DIR:-$FULCRUM_VAULT_DIR}"
        export FULCRUM_WORK_INTAKE_STATE_DIR="''${FULCRUM_WORK_INTAKE_STATE_DIR:-''${WORK_INTAKE_STATE_DIR:-${config.xdg.dataHome}/fulcrum-v2/work-intake}}"
        export WORK_INTAKE_STATE_DIR="''${WORK_INTAKE_STATE_DIR:-$FULCRUM_WORK_INTAKE_STATE_DIR}"
        exec "${callRecorder}/bin/call-recorder" "$@"
      '';
    })
  ];
}
