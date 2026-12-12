{
  lib,
  pkgs,
  owner,
  isWorkstation,
  ...
}:

let
  strata = pkgs.callPackage ../pkgs/strata.nix { };

  modelRoot = "/var/lib/local-llm/models";
  modelDir = "${modelRoot}/Qwen4-35B-A3B-UD-IQ4_XS";
  pleDir = "${modelRoot}/Qwen4-35B-A3B-Strata";
  stateDir = "/var/lib/local-llm/state";
  cacheDir = "/var/cache/local-llm";

  trunkPath = "${modelDir}/trunk40-UD-IQ4_XS.gguf";
  packDir = "${modelDir}/pack-UD-IQ4_XS";
  tokenizerDir = "${packDir}/tokenizer";
  profilePath = "${modelDir}/expert-profile-40x256.bin";
  mtpDir = "${modelDir}/mtp-rt";
  mmprojPath = "${modelDir}/mmproj-Qwen4-35B-A3B-Vision.gguf";
  plePath = "${pleDir}/Qwen4-35B-A3B-PLE-Q8_0.gguf";
  visionStrataPath = "${pleDir}/Qwen4-35B-A3B-Vision.strata";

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
        "qwen4-35b-a3b-local"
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
        "262144"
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

  downloadCmd = pkgs.writeShellApplication {
    name = "local-llm-download";
    runtimeInputs = with pkgs; [
      aria2
      coreutils
      openssl
      strata
    ];
    text = ''
      set -euo pipefail
      if [ "$(id -u)" -ne 0 ]; then
        echo "Run as root (e.g. sudo local-llm-download) so model files stay owned by local-llm." >&2
        exit 1
      fi

      py="${strata}/libexec/strata/control/python/bin/python3.12"
      tools="${strata}/libexec/strata/control/tools"
      ctl="${strata}/libexec/strata/control"
      install -d -o local-llm -g local-llm -m 0750 ${lib.escapeShellArg modelRoot} ${lib.escapeShellArg modelDir} ${lib.escapeShellArg pleDir}

      verify_sha256() {
        local path="$1" expected="$2" label="$3"
        local actual
        actual="$(openssl dgst -sha256 -r "$path" | cut -d' ' -f1)"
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
        dir="$(dirname "$dest")"
        base="$(basename "$dest")"
        echo "Downloading $label -> $dest"
        aria2c \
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

      chown -R local-llm:local-llm ${lib.escapeShellArg modelRoot}
      echo "Qwen4-35B-A3B Strata assets ready in ${modelDir}"
    '';
  };

  startCmd = pkgs.writeShellApplication {
    name = "local-llm-start";
    runtimeInputs = [ pkgs.systemd ];
    text = ''
      exec systemctl start local-llm.service
    '';
  };

  logsCmd = pkgs.writeShellApplication {
    name = "local-llm-logs";
    runtimeInputs = [ pkgs.systemd ];
    text = ''
      exec journalctl -u local-llm.service -f
    '';
  };

  legacyModelsRoot = "/home/${owner.name}/.local/share/llm/models";
in
lib.mkIf isWorkstation {
  users.groups.local-llm = { };
  users.users.local-llm = {
    isSystemUser = true;
    group = "local-llm";
    extraGroups = [
      "video"
      "render"
    ];
    home = "/var/lib/local-llm";
    createHome = true;
    homeMode = "0750";
  };

  environment.systemPackages = [
    strata
    downloadCmd
    startCmd
    logsCmd
  ];

  environment.variables.LOCAL_STRATA = "${strata}";

  systemd.tmpfiles.rules = [
    "d /var/lib/local-llm 0750 local-llm local-llm -"
    "d ${modelRoot} 0750 local-llm local-llm -"
    "d ${stateDir} 0750 local-llm local-llm -"
    "d ${cacheDir} 0750 local-llm local-llm -"
  ];

  # One-time migration of pre-downloaded model weights from the legacy per-user directory.
  system.activationScripts.migrateLocalLlmModels = lib.stringAfter [ "users" ] ''
    if [ -d ${lib.escapeShellArg legacyModelsRoot} ]; then
      ${pkgs.coreutils}/bin/install -d -o local-llm -g local-llm -m 0750 ${lib.escapeShellArg modelRoot}
      for sub in Qwen4-35B-A3B-UD-IQ4_XS Qwen4-35B-A3B-Strata; do
        if [ -d ${lib.escapeShellArg legacyModelsRoot}/"$sub" ] && [ ! -e ${lib.escapeShellArg modelRoot}/"$sub" ]; then
          ${pkgs.coreutils}/bin/mv ${lib.escapeShellArg legacyModelsRoot}/"$sub" ${lib.escapeShellArg modelRoot}/"$sub"
          ${pkgs.coreutils}/bin/chown -R local-llm:local-llm ${lib.escapeShellArg modelRoot}/"$sub"
        fi
      done
    fi
  '';

  systemd.services.local-llm = {
    description = "Shared Local Strata coding model server (Qwen4-35B-A3B HIP gfx1100)";
    wantedBy = [ "multi-user.target" ];
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
    unitConfig = {
      ConditionPathExists = [
        trunkPath
        plePath
        "${tokenizerDir}/vocab.json"
      ];
    };
    serviceConfig = {
      Type = "exec";
      User = "local-llm";
      Group = "local-llm";
      StateDirectory = "local-llm";
      StateDirectoryMode = "0750";
      CacheDirectory = "local-llm";
      CacheDirectoryMode = "0750";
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
      NoNewPrivileges = true;
      ProtectHome = true;
      ProtectSystem = "strict";
      ReadWritePaths = [
        "/var/lib/local-llm"
        "/var/cache/local-llm"
      ];
      PrivateTmp = true;
      ProtectKernelTunables = true;
      ProtectKernelModules = true;
      ProtectControlGroups = true;
      LockPersonality = true;
      RestrictAddressFamilies = [
        "AF_UNIX"
        "AF_INET"
      ];
      TimeoutStopSec = "60s";
      KillSignal = "SIGTERM";
      Restart = "on-failure";
      RestartSec = "5s";
    };
  };
}
