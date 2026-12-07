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
  # Model identity is unified across workstation (Strata HIP gfx1100,
  # Qwen4-35B-A3B-UD-IQ4_XS + PLE-Q8_0 + Q8_0 MTP + elastic GPU vision)
  # and mac-work / dev VMs (Strata Metal in darwin/services/local-llm.nix).
  model = {
    id = "qwen4-35b-a3b-local";
    name =
      if isWorkstation then
        "Qwen4 35B A3B Local (Strata UD-IQ4_XS + PLE-Q8_0 + MTP)"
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

  # ===== Workstation-only: Strata HIP gfx1100 engine + systemd service =====

  strata = pkgs.callPackage ../../pkgs/strata.nix { };

  modelRoot = "${config.home.homeDirectory}/.local/share/llm/models";
  modelDir = "${modelRoot}/Qwen4-35B-A3B-UD-IQ4_XS";
  pleDir = "${modelRoot}/Qwen4-35B-A3B-Strata";
  stateDir = "${config.xdg.stateHome}/strata-qwen4";
  cacheDir = "${config.xdg.cacheHome}/strata-qwen4";

  trunkPath = "${modelDir}/trunk40-UD-IQ4_XS.gguf";
  packDir = "${modelDir}/pack-UD-IQ4_XS";
  tokenizerDir = "${packDir}/tokenizer";
  profilePath = "${modelDir}/expert-profile-40x256.bin";
  mtpDir = "${modelDir}/mtp-rt";
  mmprojPath = "${modelDir}/mmproj-Qwen4-35B-A3B-Vision.gguf";
  plePath = "${pleDir}/Qwen4-35B-A3B-PLE-Q8_0.gguf";
  visionStrataPath = "${pleDir}/Qwen4-35B-A3B-Vision.strata";

  # Pinned Hugging Face artifacts verified by SHA-256 before promotion.
  udRepo = "unsloth/Qwen4-35B-A3B-GGUF";
  udRev = "85a51187d937d87d799be9a10fa30732ee31432c";
  udShard1File = "Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf";
  udShard1Sha256 = "513d029c8c267ee07c9d6742dd9958629bb73d4046604524ce3a6734b813120c";
  udShard1Url = "https://huggingface.co/${udRepo}/resolve/${udRev}/UD-IQ4_XS/${udShard1File}?download=true";

  strataRepo = "strata-engine/Qwen4-35B-A3B-Strata";
  pleSha256 = "d40e5a44c5859d1a9c215c219feb1108d212898f8f3b74565703e3147d7bbf56";
  pleUrl = "https://huggingface.co/${strataRepo}/resolve/main/Qwen4-35B-A3B-PLE-Q8_0.gguf?download=true";
  visionStrataSha256 = "950cf1924f70cc7022d77a8608e2530441c877c4668095571392ded39f2005b0";
  visionStrataUrl = "https://huggingface.co/${strataRepo}/resolve/main/Qwen4-35B-A3B-Vision.strata?download=true";
  mtpHfRepoUrl = "https://huggingface.co/Qwen/Qwen4-35B-A3B/resolve/849378c8db0d4537b7c6731738147378729d8920/";

  # Workstation Strata config (RX 7900 GRE 16 GiB gfx1100 + Ryzen 9 9950X + 186 GiB RAM).
  # Tuned across 5 benchmark rounds against llama.cpp ROCm baseline:
  #   - Full `strata` (qwen4exp) engine pairs GPU VRAM LRU expert caching (~4,890 slots,
  #     95%+ hit rate) with the 15-core Zen 5 AVX-512 CPU pool (~38 GB/s on misses).
  #   - `--kv int8 --kv-resident 32768` keeps the fused QSA attention-gate epilogue active
  #     (~1,944 tok/s fresh 6K/25K prefill, vs ~998 tok/s under k8v4).
  #   - `--vram-reserve-mib 2560` keeps total VRAM safely under 16 GiB alongside Wayland/Niri.
  #   - `--spec 4 --spec-min-p 0.45` + Q8_0 MTP + `STRATA_ADAPT_OVERLAP=1` + `STRATA_POOL_SPIN_US=1000`
  #     delivers ~77 tok/s avg decode (+95% vs baseline) and ~1,931 tok/s fresh prefill (+144%).
  #   - Elastic GPU vision (`strata-vision-hip`) uses 0 MiB VRAM until an image is sent.
  strataConfig = pkgs.writeText "strata-qwen4-workstation.json" (
    builtins.toJSON {
      exe = "${strata}/libexec/strata/engine/strata";
      cwd = "${strata}/libexec/strata/engine";
      lib_dirs = [ "${strata}/libexec/strata/engine" ];
      arch = "qwen4exp_q4_lite";
      backend = "hip";
      tokenizer = tokenizerDir;
      model_name = "qwen4-35b-a3b-ud-iq4-xs";
      aliases = [
        model.id
        "qwen4-35b-a3b"
      ];
      drafting = "mtp";
      effort = "high";
      parallel = 1;
      host = "127.0.0.1";
      port = 8080;
      open_browser = false;
      api_key = "none";
      vision = {
        exe = "${strata}/libexec/strata/engine/strata-vision-hip";
        mmproj = mmprojPath;
        model = trunkPath;
        gpu = true;
        elastic = true;
        max_tokens = 1024;
      };
      args = [
        "--pack"
        packDir
        "--native"
        trunkPath
        "--native-dense-gguf"
        trunkPath
        "--ple-gguf"
        plePath
        "--expert-profile"
        profilePath
        "--expert-cache"
        "auto"
        "--max-context"
        (toString model.contextWindow)
        "--kv"
        "int8"
        "--kv-resident"
        "32768"
        "--vram-reserve-mib"
        "2560"
        "--prefill"
        "8192"
        "--ple-io"
        "ram"
        "--vision"
        "--mtp"
        mtpDir
        "--spec"
        "4"
        "--spec-min-p"
        "0.45"
        "--prompt-cache"
        "6"
        "--conversation-cache-mib"
        "16384"
        "--conversation-cache-slots"
        "4"
      ];
      env = {
        HIP_VISIBLE_DEVICES = "0";
        ROCR_VISIBLE_DEVICES = "0";
        GPU_DEVICE_ORDINAL = "0";
        HSA_OVERRIDE_GFX_VERSION = "11.0.0";
        STRATA_ENGINE_NICE = "0";
        STRATA_POOL_SPIN_US = "1000";
        STRATA_ADAPT_OVERLAP = "1";
        STRATA_PF_FUSED = "1";
        STRATA_PREFILL_RING = "96";
        STRATA_GDN_CHUNKED = "1";
      };
    }
  );

  commonPath = lib.makeBinPath [
    pkgs.coreutils
    pkgs.curl
    pkgs.gnugrep
    pkgs.openssl
    pkgs.procps
    pkgs.systemd
    strata
  ];

  # Probe / start helper used by `local-pi`.
  # On workstation this kicks the local systemd user service and polls
  # 127.0.0.1. mac-work and VM hosts probe its LaunchAgent; VM failures
  # include remote diagnostics because the server runs on mac-work.
  ensureLocalLlm =
    if isWorkstation then
      ''
        set -euo pipefail

        if [ ! -s ${lib.escapeShellArg trunkPath} ] || [ ! -s ${lib.escapeShellArg plePath} ] || [ ! -s ${lib.escapeShellArg "${tokenizerDir}/vocab.json"} ]; then
          local-llm-download
        fi

        ${pkgs.systemd}/bin/systemctl --user start local-llm.service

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
        strata
        (pkgs.writeShellScriptBin "local-llm-download" ''
          set -euo pipefail

          py="${strata}/libexec/strata/control/python/bin/python3.12"
          tools="${strata}/libexec/strata/control/tools"
          ctl="${strata}/libexec/strata/control"
          mkdir -p ${lib.escapeShellArg modelDir} ${lib.escapeShellArg pleDir}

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

          fetch_verified ${lib.escapeShellArg plePath} ${lib.escapeShellArg pleUrl} ${lib.escapeShellArg pleSha256} "Qwen4 PLE-Q8_0"

          if [ ! -s ${lib.escapeShellArg trunkPath} ] || [ ! -s ${lib.escapeShellArg "${tokenizerDir}/vocab.json"} ]; then
            shard1="${modelDir}/${udShard1File}"
            fetch_verified "$shard1" ${lib.escapeShellArg udShard1Url} ${lib.escapeShellArg udShard1Sha256} "Qwen4 UD-IQ4_XS shard 1"
            if [ ! -s ${lib.escapeShellArg trunkPath} ]; then
              "$py" "$tools/qwen4_split_gguf.py" --gguf "$shard1" --out ${lib.escapeShellArg trunkPath}
            fi
            if [ ! -s ${lib.escapeShellArg "${tokenizerDir}/vocab.json"} ]; then
              "$py" "$tools/iq_pack.py" --gguf ${lib.escapeShellArg trunkPath} --out ${lib.escapeShellArg packDir} --compat-bf16
            fi
            rm -f "$shard1"
          fi

          if [ ! -s ${lib.escapeShellArg profilePath} ]; then
            PYTHONPATH="$ctl" "$py" -c "from pathlib import Path; from strata_control import qwen4_family; qwen4_family.write_uniform_profile(Path(${lib.escapeShellArg profilePath}))"
          fi

          if [ ! -s ${lib.escapeShellArg "${mtpDir}/dense.bin"} ]; then
            work="${modelDir}/mtp-bf16"
            mkdir -p "$work"
            "$py" "$tools/mtp_fetch.py" fetch --out "$work" --repo ${lib.escapeShellArg mtpHfRepoUrl}
            "$py" "$tools/mtp_pack.py" --src "$work" --experts q8_0 --out "$work/mtp-q8_0.gguf"
            "$py" "$tools/mtp_rt.py" --gguf "$work/mtp-q8_0.gguf" --out ${lib.escapeShellArg mtpDir}
            rm -rf "$work"
          fi

          if [ ! -s ${lib.escapeShellArg mmprojPath} ]; then
            fetch_verified ${lib.escapeShellArg visionStrataPath} ${lib.escapeShellArg visionStrataUrl} ${lib.escapeShellArg visionStrataSha256} "Qwen4 Vision.strata"
            "$py" "$tools/qwen4_vision_strata_to_gguf.py" --strata ${lib.escapeShellArg visionStrataPath} --out ${lib.escapeShellArg mmprojPath}
            rm -f ${lib.escapeShellArg visionStrataPath}
          fi

          echo "Qwen4-35B-A3B Strata assets ready in ${modelDir}"
        '')
        (pkgs.writeShellScriptBin "local-llm-start" ''
          set -euo pipefail

          if [ ! -s ${lib.escapeShellArg trunkPath} ] || [ ! -s ${lib.escapeShellArg plePath} ] || [ ! -s ${lib.escapeShellArg "${tokenizerDir}/vocab.json"} ]; then
            local-llm-download
          fi

          exec ${pkgs.systemd}/bin/systemctl --user start local-llm.service
        '')
        (pkgs.writeShellScriptBin "local-llm-logs" ''
          exec ${pkgs.systemd}/bin/journalctl --user -u local-llm.service -f
        '')
      ]
      # Client wrappers ship everywhere — same name, same UX, just a
      # different baseUrl baked in. Keeps muscle memory portable between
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
      LOCAL_STRATA = "${strata}";
    };

    # Workstation also owns the model-store directory; client hosts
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

  # Server-side systemd unit — only on workstation. On VM hosts the
  # equivalent role is filled by mac-work's launchd LaunchAgent (see
  # darwin/services/local-llm.nix).
  systemd.user.services.local-llm = lib.mkIf isWorkstation {
    Unit = {
      Description = "Local Strata coding model server (Qwen4-35B-A3B HIP gfx1100)";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };

    Service = {
      Type = "exec";
      Environment = [
        "PATH=${commonPath}"
        "STRATA_DATA_DIR=${stateDir}"
        "STRATA_COMPONENTS_DIR=${strata}/libexec/strata/components"
        "XDG_CACHE_HOME=${cacheDir}"
        "HIP_VISIBLE_DEVICES=0"
        "ROCR_VISIBLE_DEVICES=0"
        "GPU_DEVICE_ORDINAL=0"
        "HSA_OVERRIDE_GFX_VERSION=11.0.0"
      ];
      ExecStartPre = [
        "${pkgs.coreutils}/bin/mkdir -p ${lib.escapeShellArg stateDir} ${lib.escapeShellArg cacheDir}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg trunkPath}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg plePath}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg "${tokenizerDir}/vocab.json"}"
      ];
      ExecStart = ''
        ${strata}/bin/strata-server \
          --engine strata \
          --config ${strataConfig} \
          --host 127.0.0.1 \
          --port 8080 \
          --no-api-key \
          --offline
      '';
      LimitMEMLOCK = "infinity";
      TimeoutStopSec = "60s";
      KillSignal = "SIGTERM";
      Restart = "on-failure";
      RestartSec = "5s";
    };

    Install.WantedBy = [ "default.target" ];
  };
}
