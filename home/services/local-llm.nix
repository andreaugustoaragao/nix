{
  config,
  pkgs,
  lib,
  hostName ? "",
  isWorkstation,
  isDarwinHost ? false,
  ...
}:

let
  # Keep one API alias across the workstation, mac-work and dev VMs.
  model = {
    id = "qwen4-35b-a3b-local";
    name =
      if isWorkstation then
        "Muse Glimmer 1.5 30B Local (ROCm R9700 UD-Q4_K_XL + DFlash-2)"
      else
        "Qwen4 35B A3B Local (UD-Q4_K_XL + MTP)";
    input = [
      "text"
      "image"
    ];
    contextWindow = 262144;
    maxTokens = 32768;
  };

  # Where the OpenAI-compat API lives from this host's POV. mac-work's
  # LaunchAgent intentionally binds only the Parallels bridge address:
  # VMs reach it through mDNS, while mac-work itself reaches that same
  # local interface directly. Strata allows the bridge IP and rejects
  # other Host names, so the managed profile lists mac-work.local in
  # allowed_hosts. Without that, the VM client gets 403 before any
  # image is read.
  # prl-dev-vm also publishes this upstream on 127.0.0.1:8080. Tyler
  # rejects plain HTTP except on loopback, so its provider uses that
  # socket while Pi keeps the direct URL below.
  remoteLlm = "mac-work.local:8080";
  baseUrl =
    if isWorkstation then
      "http://127.0.0.1:8080/v1"
    else if isDarwinHost then
      "http://10.211.55.2:8080/v1"
    else
      "http://${remoteLlm}/v1";

  # ===== Workstation-only: llama-cpp-rocm b13665 (R9700 gfx1201) + Muse Glimmer 1.5 =====

  llamaCpp = pkgs.stdenv.mkDerivation {
    pname = "llama-cpp-rocm";
    version = "b13665";
    src = pkgs.fetchurl {
      url = "https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/tags/b13665";
      name = "llama-b13665.tar.gz";
      hash = "sha256-kCcSIlKtJ3bK4WkiMTsftTjl8a02Shc6FQjg7SChglQ=";
    };
    nativeBuildInputs = [
      pkgs.cmake
      pkgs.ninja
      pkgs.pkg-config
      pkgs.rocmPackages.clr
    ];
    buildInputs = [
      pkgs.rocmPackages.clr
      pkgs.rocmPackages.hipblas
      pkgs.rocmPackages.rocblas
      pkgs.rocmPackages.rocwmma
      pkgs.curl
      pkgs.openssl
      pkgs.zlib
    ];
    cmakeFlags = [
      "-DGGML_HIP=ON"
      "-DGGML_HIP_ROCWMMA_FATTN=ON"
      "-DAMDGPU_TARGETS=gfx1201"
      "-DGPU_TARGETS=gfx1201"
      "-DGGML_NATIVE=OFF"
      "-DLLAMA_BUILD_TESTS=OFF"
      "-DLLAMA_BUILD_EXAMPLES=OFF"
      "-DLLAMA_BUILD_SERVER=ON"
      "-DLLAMA_CURL=ON"
      "-DBUILD_SHARED_LIBS=ON"
      "-DCMAKE_INSTALL_RPATH_USE_LINK_PATH=ON"
      "-DCMAKE_BUILD_WITH_INSTALL_RPATH=ON"
      "-DCMAKE_INSTALL_RPATH=$ORIGIN"
    ];
    preConfigure = ''
      export HIPCXX="${pkgs.rocmPackages.llvm.clang}/bin/clang++"
      export HIP_PATH="${pkgs.rocmPackages.clr}"
    '';
    buildPhase = ''
      runHook preBuild
      cmake --build . --target llama-server -j "$NIX_BUILD_CORES"
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/bin" "$out/lib"
      cp -a bin/* "$out/bin/"
      runHook postInstall
    '';
    meta.mainProgram = "llama-server";
  };

  variant = "Muse-Glimmer-1.5-30B-UD-Q4_K_XL";
  modelRoot = "${config.home.homeDirectory}/.local/share/llm/models";
  modelDir = "${modelRoot}/${variant}";
  stateDir = "${config.xdg.stateHome}/llama-cpp-muse";

  hfRev = "3fd47b689ebdc2e160b537717cae869a85e1811a";
  release = "unsloth/Muse-Glimmer-1.5-30B-GGUF/resolve/${hfRev}";

  modelFile = "${variant}.gguf";
  mmprojFile = "mmproj-Muse-Glimmer-1.5-30B-BF16.gguf";
  dflashFile = "dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf";

  modelPath = "${modelDir}/${modelFile}";
  mmprojPath = "${modelDir}/${mmprojFile}";
  dflashPath = "${modelDir}/${dflashFile}";

  modelSha256 = "638bff03d01a73b9a6efb869f8044e629f42664e947d1fc41956cdc192d584fa";
  mmprojSha256 = "96ae317bb6741636efe642451abe709c223b6d435977b0ba3134e0483ad2f057";
  dflashSha256 = "06617fd223cfaaa9ced6eb06d926a63e28b91f3ddfe9601de39933203f0e4be9";

  modelUrl = "https://huggingface.co/${release}/${modelFile}?download=true";
  mmprojUrl = "https://huggingface.co/${release}/${mmprojFile}?download=true";
  dflashUrl = "https://huggingface.co/${release}/${dflashFile}?download=true";

  commonPath = lib.makeBinPath [
    pkgs.coreutils
    pkgs.curl
    pkgs.ffmpeg
    pkgs.gnugrep
    pkgs.openssl
    pkgs.procps
    pkgs.systemd
    llamaCpp
  ];

  # Probe / start helper used by `local-pi`.
  # On workstation this kicks the local systemd user service and polls
  # 127.0.0.1. mac-work and VM hosts probe its LaunchAgent; VM failures
  # include remote diagnostics because the server runs on mac-work.
  ensureLocalLlm =
    if isWorkstation then
      ''
        set -euo pipefail

        local-llm-start

        ready=0
        for _ in $(seq 1 120); do
          if ${pkgs.curl}/bin/curl -fsS ${baseUrl}/models >/dev/null 2>&1; then
            ready=1
            break
          fi
          sleep 1
        done

        if [ "$ready" = 1 ]; then
          true
        else
          echo "local-llm.service did not become ready within 120s" >&2
          echo "Run: local-llm-logs" >&2
          exit 1
        fi
      ''
    else
      ''
        set -euo pipefail

        if ! ${pkgs.curl}/bin/curl -fsS --max-time 3 ${baseUrl}/models >/dev/null 2>&1; then
          echo "Local LLM at ${baseUrl} is unreachable." >&2
          ${
            if isDarwinHost then
              ''
                echo "Check: local-llm-logs" >&2
              ''
            else
              ''
                echo "Check mac-work's LaunchAgent:" >&2
                echo "  ssh mac-work.local 'launchctl print gui/\$(id -u)/net.faragao.local-llm'" >&2
                echo "  ssh mac-work.local 'tail -n 50 /tmp/local-llm.err'" >&2
              ''
          }
          exit 1
        fi
      '';
in
{
  home = {
    packages =
      # Server-side wrappers only ship where the server actually runs.
      # On VM hosts these are no-ops at best and misleading at worst
      # (`local-llm-logs` would tail a non-existent journal unit).
      lib.optionals isWorkstation [
        llamaCpp
        (pkgs.writeShellScriptBin "local-llm-download" ''
          set -euo pipefail

          mkdir -p ${lib.escapeShellArg modelDir}

          verify_sha256() {
            local path="$1" expected="$2" label="$3"
            local actual
            actual="$(${pkgs.openssl}/bin/openssl dgst -sha256 -r "$path" | ${pkgs.coreutils}/bin/cut -d' ' -f1)"
            if [ "$actual" != "$expected" ]; then
              echo "SHA-256 mismatch for $label ($path): got $actual expected $expected" >&2
              return 1
            fi
          }

          fetch_verified() {
            local dest="$1" url="$2" expected="$3" label="$4"
            if [ -s "$dest" ]; then
              verify_sha256 "$dest" "$expected" "$label"
              return 0
            fi
            local dir base
            dir="$(${pkgs.coreutils}/bin/dirname "$dest")"
            base="$(${pkgs.coreutils}/bin/basename "$dest")"
            echo "Downloading $label -> $dest"
            ${pkgs.aria2}/bin/aria2c \
              --max-connection-per-server=16 \
              --split=16 \
              --min-split-size=8M \
              --file-allocation=none \
              --continue=true \
              --dir="$dir" \
              --out="$base.tmp" \
              "$url"
            if ! verify_sha256 "$dest.tmp" "$expected" "$label"; then
              rm -f "$dest.tmp" "$dest.tmp.aria2"
              exit 1
            fi
            rm -f "$dest.tmp.aria2"
            mv "$dest.tmp" "$dest"
          }

          fetch_verified ${lib.escapeShellArg modelPath} ${lib.escapeShellArg modelUrl} ${lib.escapeShellArg modelSha256} "${variant}"
          fetch_verified ${lib.escapeShellArg mmprojPath} ${lib.escapeShellArg mmprojUrl} ${lib.escapeShellArg mmprojSha256} "Muse Glimmer 1.5 BF16 vision projector"
          fetch_verified ${lib.escapeShellArg dflashPath} ${lib.escapeShellArg dflashUrl} ${lib.escapeShellArg dflashSha256} "Muse Glimmer 1.5 DFlash-2 Q4_K_M drafter"

          echo "${variant} ready in ${modelDir}"
        '')
        (pkgs.writeShellScriptBin "local-llm-start" ''
          set -euo pipefail

          if [ ! -s ${lib.escapeShellArg modelPath} ] || [ ! -s ${lib.escapeShellArg mmprojPath} ] || [ ! -s ${lib.escapeShellArg dflashPath} ]; then
            local-llm-download
          fi

          exec ${pkgs.systemd}/bin/systemctl --user start local-llm.service
        '')
        (pkgs.writeShellScriptBin "local-llm-logs" ''
          exec ${pkgs.systemd}/bin/journalctl --user -u local-llm.service -f
        '')
      ]
      # workstation, mac-work, and dev VMs.
      ++ [
        (pkgs.callPackage ../../pkgs/yt-summarize { })
        # Health-check the local Strata / llama.cpp server (or mac-work LaunchAgent),
        # then explicitly select this host's local model with basic coding
        # tools enabled (overriding pi-task's --no-tools default while keeping
        # its lean isolated startup). Launching bare pi can fall back to the
        # last cloud model when its persisted scope is stale.
        (pkgs.writeShellScriptBin "local-pi" ''
          ${ensureLocalLlm}
          exec pi-task --model ${lib.escapeShellArg "llama-cpp/${model.id}"} --tools read,bash,edit,write "$@"
        '')
      ];

    sessionVariables = {
      YT_SUMMARIZE_ENDPOINT = "${baseUrl}/chat/completions";
    }
    // lib.optionalAttrs isWorkstation {
      LOCAL_LLAMA_CPP = "${llamaCpp}";
    };
    # don't need it. The models.json contribution is unconditional
    # (every host with this module gets a llama-cpp entry pointing
    # either at 127.0.0.1 or mac-work.local).
    file = {
      ".agents/skills/yt-summarize/SKILL.md".source = ../../pkgs/yt-summarize/SKILL.md;
      ".cursor/skills/yt-summarize/SKILL.md".source = ../../pkgs/yt-summarize/SKILL.md;
    }
    // lib.optionalAttrs isWorkstation {
      ".local/share/llm/models/.keep".text = "";
    };
  };

  # Contribute the llama-cpp provider to the aggregator. The provider key
  # stays `llama-cpp` for cross-host compatibility across pi, pi-task,
  # herdr auto-namer, and pi-models activation checks.
  services.piModels = {
    modelThinkingLevels = lib.mkIf isWorkstation { "llama-cpp/${model.id}" = "low"; };
    providers.llama-cpp = {
      inherit baseUrl;
      api = "openai-completions";
      apiKey = "local";
      compat = {
        supportsDeveloperRole = false;
        supportsReasoningEffort = true;
        # Request usage in the final stream chunk so the throughput.ts
        # footer metric can compute the exact output tok/s rate.
        supportsUsageInStreaming = true;
      };
      models = [
        {
          inherit (model)
            id
            name
            input
            contextWindow
            maxTokens
            ;
          reasoning = true;
          cost = {
            input = 0;
            output = 0;
            cacheRead = 0;
            cacheWrite = 0;
          };
        }
      ];
    };
  };

  # Tyler on prl-dev-vm can only call loopback HTTP. This activated
  # socket is the workstation's 127.0.0.1:8080 address, forwarded to
  # mac-work's LaunchAgent. Pi continues to use `baseUrl` directly.
  systemd.user.sockets.local-llm-forward = lib.mkIf (hostName == "prl-dev-vm") {
    Unit.Description = "Loopback endpoint for the mac-work local LLM";
    Socket.ListenStream = [ "127.0.0.1:8080" ];
    Install.WantedBy = [ "sockets.target" ];
  };
  systemd.user.services.local-llm-forward = lib.mkIf (hostName == "prl-dev-vm") {
    Unit.Description = "Forward loopback :8080 to the mac-work local LLM";
    Service = {
      ExecStart = "${pkgs.systemd}/lib/systemd/systemd-socket-proxyd ${remoteLlm}";
      NoNewPrivileges = true;
      Restart = "on-failure";
    };
  };

  systemd.user.services.matrix-voice = lib.mkIf isWorkstation {
    Unit.Description = "Local Matrix voice transcription";
    Service = {
      Environment = "PATH=${
        lib.makeBinPath [
          pkgs.ffmpeg-headless
          pkgs.whisper-cpp
        ]
      }";
      ExecStart = "${pkgs.callPackage ../../pkgs/pua-inference { }}/bin/pua-inference voice";
      RuntimeDirectory = "matrix-voice";
      RuntimeDirectoryMode = "0700";
      Restart = "on-failure";
      RestartSec = "10s";
      NoNewPrivileges = true;
      LimitCORE = 0;
      MemoryMax = "4G";
    };
    Install.WantedBy = [ "default.target" ];
  };

  # Reverse Unix socket keeps inference off the LAN. Only the monitoring group can connect.
  systemd.user.services.matrix-model-forward = lib.mkIf isWorkstation {
    Unit = {
      Description = "Forward local inference to Matrix Ops on maui";
      After = [
        "network-online.target"
        "local-llm.service"
      ];
    };
    Service =
      let
        ssh = "${pkgs.openssh}/bin/ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=no -o ControlPath=none -o ServerAliveInterval=20 -o ServerAliveCountMax=3";
        socket = "/run/matrix-model/model.sock";
        voice = "/run/matrix-model/voice.sock";
      in
      {
        ExecStartPre = "${ssh} maui rm -f ${socket} ${voice}";
        ExecStart = "${ssh} -o ExitOnForwardFailure=yes -R ${socket}:127.0.0.1:8080 -R ${voice}:%t/matrix-voice/voice.sock maui chmod 660 ${socket} ${voice} && exec sleep infinity";
        Restart = "always";
        RestartSec = "30s";
      };
    Install.WantedBy = [ "default.target" ];
  };

  # Optional, bounded CPU search. Missing weights leave keyword search intact.
  systemd.user.services.pua-embedding = lib.mkIf isWorkstation {
    Unit = {
      Description = "Pua multilingual archive embeddings on CPU";
      ConditionPathExists = "%h/.cache/pua/qwen3-q8.gguf";
    };
    Service = {
      ExecStart = lib.concatStringsSep " " [
        "${llamaCpp}/bin/llama-server"
        "--model %h/.cache/pua/qwen3-q8.gguf"
        "--embedding --pooling last --device none --gpu-layers 0"
        "--threads 3 --ctx-size 1024 --parallel 1"
        "--sleep-idle-seconds 120 --host 127.0.0.1 --port 18972"
        "--no-webui --log-disable"
      ];
      Nice = 15;
      CPUQuota = "300%";
      MemoryMax = "1400M";
      NoNewPrivileges = true;
      StandardOutput = "null";
      StandardError = "null";
      LimitCORE = 0;
      Restart = "on-failure";
      RestartSec = "30s";
    };
    Install.WantedBy = [ "default.target" ];
  };

  # Tala disables SSH forwarding. Only typed inference requests travel here.
  systemd.user.services.pua-inference = lib.mkIf isWorkstation {
    Unit = {
      Description = "Local Qwen inference for Pua";
      After = [
        "network-online.target"
        "local-llm.service"
      ];
    };
    Service = {
      Environment = "PATH=${
        lib.makeBinPath [
          pkgs.openssh
          pkgs.ffmpeg-headless
          pkgs.whisper-cpp
        ]
      }";
      ExecStart = "${pkgs.callPackage ../../pkgs/pua-inference { }}/bin/pua-inference work";
      Restart = "on-failure";
      RestartSec = "30s";
      NoNewPrivileges = true;
      LimitCORE = 0;
    };
    Install.WantedBy = [ "default.target" ];
  };

  # Server-side systemd unit — only on workstation. On VM hosts the
  # equivalent role is filled by mac-work's launchd LaunchAgent.
  systemd.user.services.local-llm = lib.mkIf isWorkstation {
    Unit = {
      Description = "Local ${model.name} on R9700";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };

    Service = {
      Type = "exec";
      Environment = [
        "PATH=${commonPath}"
        "ROCR_VISIBLE_DEVICES=0"
      ];
      UnsetEnvironment = [ "HSA_OVERRIDE_GFX_VERSION" ];
      ExecStartPre = [
        "${pkgs.coreutils}/bin/mkdir -p ${lib.escapeShellArg stateDir}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg modelPath}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg mmprojPath}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg dflashPath}"
      ];
      ExecStart = lib.escapeShellArgs [
        "${llamaCpp}/bin/llama-server"
        "--device"
        "ROCm0"
        "--model"
        modelPath
        "--mmproj"
        mmprojPath
        "--alias"
        model.id
        "--host"
        "127.0.0.1"
        "--port"
        "8080"
        "--parallel"
        "1"
        "--spec-type"
        "draft-dflash2,ngram-mod"
        "--spec-draft-n-max"
        "15"
        "--spec-draft-model"
        dflashPath
        "--n-gpu-layers"
        "99"
        "--ctx-size"
        (toString model.contextWindow)
        "-fa"
        "on"
        "-ctk"
        "q8_0"
        "-ctv"
        "q8_0"
        "--temp"
        "1.0"
        "--top-p"
        "0.95"
        "--top-k"
        "64"
        "--reasoning-effort"
        "low"
        "--jinja"
      ];
      TimeoutStopSec = "30s";
      KillSignal = "SIGTERM";
      Restart = "on-failure";
      RestartSec = "5s";
    };

    Install.WantedBy = [ "default.target" ];
  };
}
