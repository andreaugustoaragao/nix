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
  # Model identity is unified across workstation (Strata HIP gfx1201,
  # Qwen4-35B-A3B-UD-IQ4_XS + PLE-Q8_0 + Q8_0 MTP + elastic GPU vision)
  # and mac-work / dev VMs (Strata Metal in darwin/services/local-llm.nix).
  model = {
    id = "qwen4-35b-a3b-local";
    name =
      if isWorkstation then
        "Qwen4 35B A3B Local (Vulkan UD-Q4_K_XL)"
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

  # ===== Workstation-only: llama-cpp-vulkan (R9700 + RX 7900 GRE) + systemd service =====

  llamaCpp = pkgs.stdenv.mkDerivation {
    pname = "llama-cpp-vulkan";
    version = "b13171";
    src = pkgs.fetchurl {
      url = "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-ubuntu-vulkan-x64.tar.gz";
      hash = "sha256-QCM+RZYkZUwtBcxOQ99Rwwcr5KwlXj2D5pOA/honCLA=";
    };
    nativeBuildInputs = [ pkgs.autoPatchelfHook ];
    buildInputs = [
      pkgs.stdenv.cc.cc.lib
      pkgs.vulkan-loader
      pkgs.curl
      pkgs.openssl
      pkgs.zlib
    ];
    dontConfigure = true;
    dontBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/bin" "$out/lib"
      if [ -d llama-b13171 ]; then
        cp -a llama-b13171/* "$out/bin/"
      else
        cp -a ./* "$out/bin/"
      fi
      runHook postInstall
    '';
    meta.mainProgram = "llama-server";
  };

  modelRoot = "${config.home.homeDirectory}/.local/share/llm/models";
  modelDir = "${modelRoot}/Qwen4-35B-A3B-UD-Q4_K_XL";
  stateDir = "${config.xdg.stateHome}/llama-cpp-qwen4";

  q4Shard1File = "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf";
  q4Shard2File = "Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf";
  mmprojFile = "mmproj-BF16.gguf";
  q4Shard1Path = "${modelDir}/${q4Shard1File}";
  q4Shard2Path = "${modelDir}/${q4Shard2File}";
  mmprojPath = "${modelDir}/${mmprojFile}";

  # Pinned Hugging Face artifacts matching darwin/services/local-llm.nix.
  udRepo = "unsloth/Qwen4-35B-A3B-GGUF";
  udRev = "85a51187d937d87d799be9a10fa30732ee31432c";
  q4Shard1Sha256 = "c70ce391c1a6bb464837e52c5c5648292cb48b7ab38fb01b2238ed0676b97cb8";
  q4Shard2Sha256 = "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4";
  mmprojSha256 = "db3ccef727493272bd338ca87a3e186caaf5fe442118de1c561f7e07ac15a70e";
  q4Shard1Url = "https://huggingface.co/${udRepo}/resolve/${udRev}/UD-Q4_K_XL/${q4Shard1File}?download=true";
  q4Shard2Url = "https://huggingface.co/${udRepo}/resolve/${udRev}/UD-Q4_K_XL/${q4Shard2File}?download=true";
  mmprojUrl = "https://huggingface.co/${udRepo}/resolve/${udRev}/${mmprojFile}?download=true";

  commonPath = lib.makeBinPath [
    pkgs.coreutils
    pkgs.curl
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

          fetch_verified ${lib.escapeShellArg q4Shard1Path} ${lib.escapeShellArg q4Shard1Url} ${lib.escapeShellArg q4Shard1Sha256} "Qwen4 UD-Q4_K_XL shard 1"
          fetch_verified ${lib.escapeShellArg q4Shard2Path} ${lib.escapeShellArg q4Shard2Url} ${lib.escapeShellArg q4Shard2Sha256} "Qwen4 UD-Q4_K_XL shard 2"
          fetch_verified ${lib.escapeShellArg mmprojPath} ${lib.escapeShellArg mmprojUrl} ${lib.escapeShellArg mmprojSha256} "Qwen4 vision projector"

          echo "Qwen4-35B-A3B UD-Q4_K_XL ready in ${modelDir}"
        '')
        (pkgs.writeShellScriptBin "local-llm-start" ''
          set -euo pipefail

          if [ ! -s ${lib.escapeShellArg q4Shard1Path} ] || [ ! -s ${lib.escapeShellArg q4Shard2Path} ] || [ ! -s ${lib.escapeShellArg mmprojPath} ]; then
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

    sessionVariables = lib.optionalAttrs isWorkstation {
      LOCAL_LLAMA_CPP = "${llamaCpp}";
    };
    # don't need it. The models.json contribution is unconditional
    # (every host with this module gets a llama-cpp entry pointing
    # either at 127.0.0.1 or mac-work.local).
    file = lib.optionalAttrs isWorkstation {
      ".local/share/llm/models/.keep".text = "";
    };
  };

  # Contribute the llama-cpp provider to the aggregator. The provider key
  # stays `llama-cpp` for cross-host compatibility across pi, pi-task,
  # herdr auto-namer, and pi-models activation checks.
  services.piModels.providers.llama-cpp = {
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
      in
      {
        ExecStartPre = "${ssh} maui rm -f ${socket}";
        ExecStart = "${ssh} -o ExitOnForwardFailure=yes -R ${socket}:127.0.0.1:8080 maui chmod 660 ${socket} && exec sleep infinity";
        Restart = "always";
        RestartSec = "30s";
      };
    Install.WantedBy = [ "default.target" ];
  };

  # Server-side systemd unit — only on workstation. On VM hosts the
  # equivalent role is filled by mac-work's launchd LaunchAgent (see
  systemd.user.services.local-llm = lib.mkIf isWorkstation {
    Unit = {
      Description = "Local llama-cpp-vulkan coding model server (Qwen4-35B-A3B UD-Q4_K_XL on R9700 + 7900 GRE)";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };

    Service = {
      Type = "exec";
      Environment = [
        "PATH=${commonPath}"
        "AMD_VULKAN_ICD=RADV"
      ];
      ExecStartPre = [
        "${pkgs.coreutils}/bin/mkdir -p ${lib.escapeShellArg stateDir}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg q4Shard1Path}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg q4Shard2Path}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg mmprojPath}"
      ];
      # Favor the R9700 while leaving room for the full context and vision.
      # Single-GPU decoding timed out on both RADV compute and graphics queues.
      # The GGUF includes an MTP head. The main model verifies its drafts.
      ExecStart = ''
        ${llamaCpp}/bin/llama-server \
          --model ${lib.escapeShellArg q4Shard1Path} \
          --mmproj ${lib.escapeShellArg mmprojPath} \
          --alias ${lib.escapeShellArg model.id} \
          --host 127.0.0.1 \
          --port 8080 \
          --device Vulkan1,Vulkan2 \
          --tensor-split 92,8 \
          --spec-type draft-mtp \
          --spec-draft-n-max 2 \
          --n-gpu-layers 99 \
          --ctx-size ${toString model.contextWindow} \
          -fa on \
          -ctk q8_0 \
          -ctv q8_0 \
          --jinja
      '';
      TimeoutStopSec = "30s";
      KillSignal = "SIGTERM";
      Restart = "on-failure";
      RestartSec = "5s";
    };

    Install.WantedBy = [ "default.target" ];
  };
}
