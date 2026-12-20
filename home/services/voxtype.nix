{
  config,
  pkgs,
  lib,
  hostName,
  ...
}:

# Wayland voice dictation via voxtype.
#
# Both workstation and prl-dev-vm receive virtual Wayland input via Niri or
# Hyprland (workstation receives virtual input from prl-dev-vm over
# cursor-bridge), so evdev hotkeys are disabled (`hotkey.enabled = false`) and
# the compositor toggles recording with `F9` (`voxtype record toggle`).
#
# Output uses `wtype` with `fallback_to_clipboard = false` and an explicit
# `driver_order = ["wtype"]` so dictation never clobbers the clipboard synced
# by cursor-bridge.
let
  enabled = hostName == "workstation" || hostName == "prl-dev-vm";
  isWorkstation = hostName == "workstation";
  voxtypePkg = if isWorkstation then pkgs.voxtype-vulkan else pkgs.voxtype;
  scannerSoundConfig = config.my.voxtype.scannerSound;

  modelDir = "${config.home.homeDirectory}/.cache/whisper-cpp";
  modelName = "ggml-large-v3-turbo.bin";
  modelPath = "${modelDir}/${modelName}";
  modelUrl = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${modelName}";

  ensureModel = pkgs.writeShellScript "voxtype-ensure-model" ''
    set -euo pipefail
    ${pkgs.coreutils}/bin/mkdir -p ${lib.escapeShellArg modelDir}
    if [ ! -s ${lib.escapeShellArg modelPath} ]; then
      echo "Downloading Whisper model (~1.6GB) -> ${modelPath}"
      ${pkgs.curl}/bin/curl \
        --location --fail --continue-at - \
        --output ${lib.escapeShellArg "${modelPath}.tmp"} \
        ${lib.escapeShellArg modelUrl}
      ${pkgs.coreutils}/bin/mv ${lib.escapeShellArg "${modelPath}.tmp"} ${lib.escapeShellArg modelPath}
    fi
  '';

  voxtypeAutoStop = pkgs.writeShellApplication {
    name = "voxtype-auto-stop";
    runtimeInputs = [ pkgs.python3 ];
    text = ''
      exec python3 ${./voxtype-auto-stop.py} --voxtype-bin ${lib.getExe voxtypePkg} "$@"
    '';
  };

  voxtypeCancelBind = pkgs.writeShellApplication {
    name = "voxtype-cancel-bind";
    runtimeInputs = [ pkgs.python3 ];
    text = ''
      exec python3 ${./voxtype-cancel-bind.py} \
        --self-bin "$0" \
        --voxtype-bin ${lib.getExe voxtypePkg} \
        --hyprctl-bin ${pkgs.hyprland}/bin/hyprctl \
        --niri-include ${lib.escapeShellArg "${config.xdg.configHome}/niri/voxtype-cancel.kdl"} \
        "$@"
    '';
  };

  recordingIndicator = pkgs.stdenv.mkDerivation {
    pname = "voxtype-recording-indicator";
    version = "1.0";
    src = ./voxtype-recording-indicator.c;
    dontUnpack = true;
    nativeBuildInputs = [
      pkgs.pkg-config
      pkgs.wrapGAppsHook3
    ];
    buildInputs = [
      pkgs.gtk3
      pkgs.gtk-layer-shell
    ];
    buildPhase = ''
      runHook preBuild
      $CC -std=gnu11 -Wall -Wextra -Wno-unused-parameter \
        $(pkg-config --cflags gtk+-3.0 gtk-layer-shell-0) "$src" \
        $(pkg-config --libs gtk+-3.0 gtk-layer-shell-0) -lm -o voxtype-recording-indicator
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      install -Dm755 voxtype-recording-indicator "$out/bin/voxtype-recording-indicator"
      runHook postInstall
    '';
    meta.mainProgram = "voxtype-recording-indicator";
  };

  scannerSound =
    pkgs.runCommand "voxtype-scanner-sound" { nativeBuildInputs = [ pkgs.nodejs_26 ]; }
      ''
        mkdir -p "$out"
        node --input-type=module - "$out/start.wav" <<'JS'
        import fs from "node:fs";

        const outPath = process.argv[2];
        const sampleRate = 44100;
        const duration = 0.76;
        const sampleCount = Math.round(duration * sampleRate);
        const dataSize = sampleCount * 2;
        const buf = Buffer.alloc(44 + dataSize);

        buf.write("RIFF", 0);
        buf.writeUInt32LE(36 + dataSize, 4);
        buf.write("WAVE", 8);
        buf.write("fmt ", 12);
        buf.writeUInt32LE(16, 16);
        buf.writeUInt16LE(1, 20);
        buf.writeUInt16LE(1, 22);
        buf.writeUInt32LE(sampleRate, 24);
        buf.writeUInt32LE(sampleRate * 2, 28);
        buf.writeUInt16LE(2, 32);
        buf.writeUInt16LE(16, 34);
        buf.write("data", 36);
        buf.writeUInt32LE(dataSize, 40);

        for (let index = 0; index < sampleCount; index++) {
          const time = index / sampleRate;
          const angle = 2 * Math.PI * time;
          const outward = Math.exp(-((time - 0.19) / 0.10) ** 2);
          const returning = Math.exp(-((time - 0.53) / 0.13) ** 2);
          const fade = Math.min(1, time / 0.025, (sampleCount - 1 - index) / (0.045 * sampleRate));
          const flutter = 0.87 + 0.13 * Math.sin(27 * angle);
          const wobble = Math.sin(3 * angle);
          const motor = 0.15 * Math.sin(96 * angle) + 0.07 * Math.sin(192 * angle);
          const scanner =
            0.42 * Math.sin(400 * angle + 0.5 * wobble) +
            0.25 * Math.sin(472 * angle - 0.7 * wobble) +
            0.08 * Math.sin(426 * angle) +
            0.05 * Math.sin(800 * angle + wobble);
          const envelope = fade * (0.94 * outward + 0.80 * returning);
          const sample = Math.max(-32768, Math.min(32767, Math.round(32767 * envelope * (motor + flutter * scanner))));
          buf.writeInt16LE(sample, 44 + index * 2);
        }

        fs.writeFileSync(outPath, buf);
        JS
      '';

  tomlFormat = pkgs.formats.toml { };
  configFile = tomlFormat.generate "voxtype-config.toml" {
    state_file = "auto";

    osd = {
      enabled = false;
    };

    hotkey = {
      enabled = false;
    };

    audio = {
      device = "default";
      sample_rate = 16000;
      max_duration_secs = 120;
    }
    // lib.optionalAttrs scannerSoundConfig.enable {
      feedback = {
        enabled = true;
        theme = "${scannerSound}";
        volume = scannerSoundConfig.volume * 1.0;
      };
    };

    whisper =
      if isWorkstation then
        {
          mode = "local";
          model = modelPath;
          language = "en";
          on_demand_loading = false;
        }
      else
        {
          mode = "remote";
          remote_endpoint = "http://mac-work.local:8081";
          remote_model = "whisper-1";
          remote_timeout_secs = 30;
          language = "en";
        };

    text = {
      smart_auto_submit = true;
      filter_filler_words = true;
    };

    output = {
      mode = "type";
      driver_order = [ "wtype" ];
      fallback_to_clipboard = false;
      append_text = " ";
      type_delay_ms = 0;
      pre_type_delay_ms = 50;
      notification = {
        on_recording_start = false;
        on_recording_stop = false;
        on_transcription = false;
      };
    };
  };
in
{
  options.my.voxtype.scannerStyle = lib.mkOption {
    type = lib.types.enum [
      "cylon"
      "kitt"
    ];
    default = "kitt";
    description = "Visual style for the Voxtype recording indicator.";
  };

  options.my.voxtype.scannerSound = {
    enable = lib.mkEnableOption "the scanner sound when dictation starts";

    volume = lib.mkOption {
      type = lib.types.numbers.between 0 1;
      default = 0.3;
      description = "Scanner sound playback volume, from 0 (silent) to 1 (full volume).";
    };
  };

  config = lib.mkIf enabled {
    home.packages = [
      voxtypePkg
      pkgs.wtype
    ];

    xdg.configFile."voxtype/config.toml".source = configFile;

    systemd.user.services.voxtype = {
      Unit = {
        Description = "Voxtype voice-to-text dictation daemon";
        After = [
          "graphical-session.target"
          "pipewire-pulse.service"
        ];
        PartOf = [ "graphical-session.target" ];
        ConditionEnvironment = "WAYLAND_DISPLAY";
        X-Restart-Triggers = [ configFile ];
      };
      Service = {
        ExecStart = "${lib.getExe voxtypePkg} daemon";
        Restart = "on-failure";
        RestartSec = 2;
      }
      // lib.optionalAttrs isWorkstation {
        ExecStartPre = "${ensureModel}";
      };
      Install.WantedBy = [ "graphical-session.target" ];
    };

    systemd.user.services.voxtype-auto-stop = {
      Unit = {
        Description = "Voxtype automatic end-of-utterance stop watcher";
        After = [
          "graphical-session.target"
          "voxtype.service"
        ];
        BindsTo = [ "voxtype.service" ];
        PartOf = [ "voxtype.service" ];
        ConditionEnvironment = "WAYLAND_DISPLAY";
      };
      Service = {
        ExecStart = lib.getExe voxtypeAutoStop;
        Restart = "on-failure";
        RestartSec = 2;
      };
      Install.WantedBy = [ "voxtype.service" ];
    };

    systemd.user.services.voxtype-recording-indicator = {
      Unit = {
        Description = "Voxtype recording indicator";
        After = [
          "graphical-session.target"
          "voxtype.service"
        ];
        BindsTo = [ "voxtype.service" ];
        PartOf = [ "voxtype.service" ];
        ConditionEnvironment = "WAYLAND_DISPLAY";
      };
      Service = {
        Environment = "GDK_BACKEND=wayland";
        ExecStart = "${lib.getExe recordingIndicator} %t/voxtype/state ${config.my.voxtype.scannerStyle}";
        Restart = "on-failure";
        RestartSec = 2;
      };
      Install.WantedBy = [ "voxtype.service" ];
    };

    systemd.user.services.voxtype-cancel-bind = {
      Unit = {
        Description = "Voxtype conditional Escape cancel keybind watcher";
        After = [
          "graphical-session.target"
          "voxtype.service"
        ];
        BindsTo = [ "voxtype.service" ];
        PartOf = [ "voxtype.service" ];
        ConditionEnvironment = "WAYLAND_DISPLAY";
      };
      Service = {
        ExecStartPre = "${lib.getExe voxtypeCancelBind} cleanup";
        ExecStart = "${lib.getExe voxtypeCancelBind} watch";
        ExecStopPost = "${lib.getExe voxtypeCancelBind} cleanup";
        Restart = "on-failure";
        RestartSec = 2;
      };
      Install.WantedBy = [ "voxtype.service" ];
    };
  };
}
