{
  config,
  pkgs,
  lib,
  owner,
  homePrefix,
  ...
}:

let
  # Official ggml-org/llama.cpp b13004 macOS arm64 prebuilt (commit a105b19):
  # includes Qwen4-35B-A3B support (#33626), lazy PLE mmap loading, and
  # fused multi-stream Qwen4 MTP eh_proj matmul (#33702). Pure C++/Metal —
  # executes zero Python or remote code from model repositories.
  llama-cpp-metal = pkgs.stdenvNoCC.mkDerivation {
    pname = "llama-cpp";
    version = "b13895";
    src = pkgs.fetchurl {
      url = "https://github.com/ggml-org/llama.cpp/releases/download/b13895/llama-b13895-bin-macos-arm64.tar.gz";
      hash = "sha256-ZPvbRtOGj8d4Ls0vHk4X1gAnc6+hpskAt9f++RDJD8E=";
    };
    dontConfigure = true;
    dontBuild = true;
    dontFixup = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/bin"
      cp -a . "$out/bin/"
      runHook postInstall
    '';
  };

  # Strata v0.2.46 pieces for macOS Metal:
  # Control 0.1.98 and the Metal q4-lite engine 0.1.98.
  # Held at v0.2.46 (0.1.98): v0.2.49 (0.1.101) drops strata-q4-lite and its
  # Linux strata binary segfaults (exit 139) on --version/--features in installCheckPhase.
  # Both archives are flat and the binaries are Mach-O, so they are
  # copied into place and not strip/fixup'd. The engine is started by
  # absolute path from the profile; only Control's `strata` is on PATH.
  strataControl = pkgs.stdenvNoCC.mkDerivation {
    pname = "strata-control";
    version = "0.1.98";
    src = pkgs.fetchurl {
      url = "https://github.com/Niko1221/Strata/releases/download/v0.2.46/strata-control-0.1.98-macos-arm64.tar.gz";
      sha256 = "aa9f73125393211ec92d47bcfa2674061e8ffe5555bc99d72d2f08aec8054982";
    };
    dontUnpack = true;
    dontConfigure = true;
    dontBuild = true;
    dontFixup = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      tar -xzf "$src" -C "$out"
      runHook postInstall
    '';
  };

  strataEngine = pkgs.stdenvNoCC.mkDerivation {
    pname = "strata-q4-lite";
    version = "0.1.98-metal";
    src = pkgs.fetchurl {
      url = "https://github.com/Niko1221/Strata/releases/download/v0.2.46/strata-q4-lite-0.1.98-macos-arm64-metal.tar.gz";
      sha256 = "f42ac3c7655fe0d9e7d1c53a6b4a2087f18a7ee8ea210038493114646024944a";
    };
    dontUnpack = true;
    dontConfigure = true;
    dontBuild = true;
    dontFixup = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      tar -xzf "$src" -C "$out"
      runHook postInstall
    '';
  };

  model = {
    id = "local-default";
    name = "Qwen4 35B A3B Local (UD-Q4_K_XL + MTP)";
    repo = "unsloth/Qwen4-35B-A3B-GGUF";
    # Pinned HF revision + LFS SHA-256 digests so fresh and cached loads
    # verify exact cryptographic integrity before llama-server starts.
    hfRev = "85a51187d937d87d799be9a10fa30732ee31432c";
    subdir = "Qwen4-35B-A3B-UD-Q4_K_XL";
    shard1 = {
      remote = "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf";
      file = "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf";
      sha256 = "c70ce391c1a6bb464837e52c5c5648292cb48b7ab38fb01b2238ed0676b97cb8";
      label = "shard 1/2 (~23.0GiB weights + MTP)";
    };
    shard2 = {
      remote = "UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf";
      file = "Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf";
      sha256 = "419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4";
      label = "shard 2/2 (~10.7GiB PLE engram)";
    };
    mmproj = {
      remote = "mmproj-BF16.gguf";
      file = "mmproj-BF16.gguf";
      sha256 = "db3ccef727493272bd338ca87a3e186caaf5fe442118de1c561f7e07ac15a70e";
      label = "vision projector (~861MiB)";
    };
    mtp = {
      repo = "strata-engine/Qwen4-35B-A3B-Strata";
      hfRev = "e41f3637798568c4e0f7844bf14c217bbbe0f69e";
      remote = "Qwen4-35B-A3B-MTP.strata";
      file = "Qwen4-35B-A3B-MTP.strata";
      sha256 = "a88c15d27b271bb379ff03755c49bea761d5c17ec55ddb0b3ef36e1a3eebcbc2";
      label = "MTP draft layer (~358MiB)";
    };
    contextWindow = 262144;
    maxTokens = 32768;
  };

  homeDir = "${homePrefix}/${owner.name}";
  modelDir = "${homeDir}/.local/share/llm/models/${model.subdir}";
  artifactUrl =
    remote: "https://huggingface.co/${model.repo}/resolve/${model.hfRev}/${remote}?download=true";
  mtpUrl = "https://huggingface.co/${model.mtp.repo}/resolve/${model.mtp.hfRev}/${model.mtp.remote}?download=true";
  shard1Path = "${modelDir}/${model.shard1.file}";
  shard2Path = "${modelDir}/${model.shard2.file}";
  mmprojPath = "${modelDir}/${model.mmproj.file}";
  mtpStrataPath = "${modelDir}/${model.mtp.file}";
  # Parallels Shared-network host stub — the Mac's own IP on the
  # bridge100 interface (verified via `ifconfig` on mac-work). NOT
  # 10.211.55.1: that's the virtual router endpoint prl-dev-vm uses
  # as its default gateway and is not a NIC address on the Mac, so
  # bind(2) would fail with EADDRNOTAVAIL. The security property
  # still holds: bridge100 only exists on the Mac↔Parallels link,
  # hostile peers on public Wi-Fi have no route to 10.211.55.2.
  bindHost = "10.211.55.2";
  port = 8080;

  # Prepared files stay under the user's home. The trunk sits beside
  # the shards (where qwen4_split_gguf.py writes it). The pack is the
  # canonical path; the first start symlinks the already-built trial
  # pack instead of rewriting it while that server still has it mapped.
  stateDir = "${homeDir}/.local/share/strata";
  trialPack = "${homeDir}/.local/share/strata-vision-trial/pack-UD-Q4_K_XL";
  packDir = "${stateDir}/pack-UD-Q4_K_XL";
  trunkPath = "${modelDir}/trunk40.gguf";
  profileBin = "${packDir}/profile.bin";
  mtpDir = "${stateDir}/mtp";
  mtpGgufPath = "${mtpDir}/mtp-q2_0.gguf";
  mtpSourceFile = "${mtpDir}/mtp-source.txt";
  mtpRtDir = "${mtpDir}/rt";
  configPath = "${stateDir}/qwen4-ud-q4_k_xl.json";
  serveLog = "${stateDir}/serve.log";
  trialPlist = "${homeDir}/Library/LaunchAgents/net.faragao.local-llm-strata-trial.plist";

  # Download each artifact to `.tmp`, verify its pinned HF LFS SHA-256 via
  # hardware-accelerated OpenSSL before atomically promoting it into place,
  # and re-verify cached files before llama-server loads them so neither a
  # truncated resume nor a corrupted/tampered cache file is ever loaded.
  ensureModel = pkgs.writeShellScript "local-llm-ensure-model" ''
    set -euo pipefail
    mkdir -p ${lib.escapeShellArg modelDir}

    sha256_of() {
      ${pkgs.openssl}/bin/openssl dgst -sha256 -r "$1" | ${pkgs.coreutils}/bin/cut -d' ' -f1
    }

    verify_or_fail() {
      local path="$1" expected="$2" label="$3"
      local actual
      actual="$(sha256_of "$path")"
      if [ "$actual" != "$expected" ]; then
        echo "SHA-256 mismatch for $label ($path):" >&2
        echo "  expected: $expected" >&2
        echo "  actual:   $actual" >&2
        return 1
      fi
    }

    fetch_and_verify() {
      local dest="$1" url="$2" expected="$3" label="$4"
      if [ ! -s "$dest" ]; then
        echo "Downloading ${model.name} $label -> $dest"
        ${pkgs.curl}/bin/curl \
          --location \
          --fail \
          --continue-at - \
          --output "$dest.tmp" \
          "$url"
        if ! verify_or_fail "$dest.tmp" "$expected" "$label"; then
          rm -f "$dest.tmp"
          exit 1
        fi
        mv "$dest.tmp" "$dest"
      else
        if ! verify_or_fail "$dest" "$expected" "$label"; then
          echo "Refusing to load unverified cached file: $dest" >&2
          exit 1
        fi
      fi
    }

    fetch_and_verify \
      ${lib.escapeShellArg shard1Path} \
      ${lib.escapeShellArg (artifactUrl model.shard1.remote)} \
      ${lib.escapeShellArg model.shard1.sha256} \
      ${lib.escapeShellArg model.shard1.label}

    fetch_and_verify \
      ${lib.escapeShellArg shard2Path} \
      ${lib.escapeShellArg (artifactUrl model.shard2.remote)} \
      ${lib.escapeShellArg model.shard2.sha256} \
      ${lib.escapeShellArg model.shard2.label}

    fetch_and_verify \
      ${lib.escapeShellArg mmprojPath} \
      ${lib.escapeShellArg (artifactUrl model.mmproj.remote)} \
      ${lib.escapeShellArg model.mmproj.sha256} \
      ${lib.escapeShellArg model.mmproj.label}

    fetch_and_verify \
      ${lib.escapeShellArg mtpStrataPath} \
      ${lib.escapeShellArg mtpUrl} \
      ${lib.escapeShellArg model.mtp.sha256} \
      ${lib.escapeShellArg model.mtp.label}
  '';

  # llama.cpp rollback. Same address as Strata, so stop
  # net.faragao.local-llm before running local-llm-llama.
  llamaStart = pkgs.writeShellScript "local-llm-llama-start" ''
    set -euo pipefail
    ${ensureModel}
    exec ${llama-cpp-metal}/bin/llama-server \
      --model ${lib.escapeShellArg shard1Path} \
      --mmproj ${lib.escapeShellArg mmprojPath} \
      --spec-type draft-mtp \
      --spec-draft-n-max 2 \
      --spec-draft-sampling probabilistic \
      --load-mode mmap \
      --lazy-mode on \
      -ot per_layer_token_embd=CPU \
      --alias ${model.id} \
      --host ${bindHost} \
      --port ${toString port} \
      --ctx-size ${toString model.contextWindow} \
      --n-gpu-layers 99 \
      --flash-attn on \
      --batch-size 2048 \
      --ubatch-size 2048 \
      --threads 6 \
      --parallel 1 \
      --cont-batching \
      --jinja \
      --temp 1.0 \
      --top-p 0.95 \
      --top-k 20 \
      --min-p 0.0
  '';

  # Foreground `strata serve` for launchd. Preparation matches the
  # GGUF install path (trunk view, then iq_pack --compat-bf16, then
  # the uniform 40x256 profile) and is skipped when those outputs
  # are already present. The hand-installed trial agent is retired
  # only after `strata serve --plan` accepts the profile, so a
  # rejected profile leaves the server that is serving now running.
  startScript = pkgs.writeShellScript "local-llm-start" ''
    set -euo pipefail
    ${ensureModel}
    mkdir -p ${lib.escapeShellArg stateDir}

    py=${lib.escapeShellArg "${strataControl}/python/bin/python3"}
    export PYTHONPATH=${lib.escapeShellArg "${strataControl}"}
    trunk=${lib.escapeShellArg trunkPath}
    pack=${lib.escapeShellArg packDir}
    shard1=${lib.escapeShellArg shard1Path}

    if [ ! -s "$trunk" ] || [ "$trunk" -ot "$shard1" ]; then
      echo "Preparing the Qwen4 trunk view (one time) ..."
      "$py" ${lib.escapeShellArg "${strataControl}/tools/qwen4_split_gguf.py"} \
        --gguf "$shard1" \
        --out "$trunk.partial"
      mv "$trunk.partial" "$trunk"
    fi

    # The trial pack is the managed server's pack. dense.bin there is
    # the converted weights (~810 MB), not a cache. A symlink keeps the
    # running server's mapping intact; deleting the trial directory
    # leaves this path dangling and the next start cannot open it.
    if [ ! -e "$pack" ] && [ ! -L "$pack" ] \
      && [ -f ${lib.escapeShellArg "${trialPack}/native_experts.txt"} ] \
      && [ -f ${lib.escapeShellArg "${trialPack}/tokenizer/vocab.json"} ]; then
      ln -s ${lib.escapeShellArg trialPack} "$pack"
    fi
    if [ ! -f "$pack/native_experts.txt" ] || [ ! -f "$pack/tokenizer/vocab.json" ]; then
      echo "Preparing the Qwen4 expert pack (one time) ..."
      "$py" ${lib.escapeShellArg "${strataControl}/tools/iq_pack.py"} \
        --gguf "$trunk" \
        --out "$pack" \
        --compat-bf16
    fi
    if [ ! -s ${lib.escapeShellArg profileBin} ]; then
      "$py" -c 'from strata_control.qwen4_family import write_uniform_profile; import sys; write_uniform_profile(sys.argv[1])' \
        ${lib.escapeShellArg profileBin}
    fi

    mtp_strata=${lib.escapeShellArg mtpStrataPath}
    mtp_dir=${lib.escapeShellArg mtpDir}
    mtp_gguf=${lib.escapeShellArg mtpGgufPath}
    mtp_source=${lib.escapeShellArg mtpSourceFile}
    mtp_rt=${lib.escapeShellArg mtpRtDir}
    draft_vocab_src=${lib.escapeShellArg "${strataControl}/data/draft_vocab.bin"}
    if [ ! -s "$mtp_gguf" ] || [ "$mtp_gguf" -ot "$mtp_strata" ] \
      || [ ! -f "$mtp_source" ] || [ "$(${pkgs.coreutils}/bin/cat "$mtp_source")" != "$mtp_strata" ]; then
      echo "Preparing the Qwen4 MTP draft layer (one time) ..."
      mkdir -p "$mtp_dir"
      "$py" ${lib.escapeShellArg "${strataControl}/tools/qwen4_mtp_strata_to_gguf.py"} \
        --strata "$mtp_strata" \
        --out "$mtp_gguf.partial"
      mv "$mtp_gguf.partial" "$mtp_gguf"
      printf '%s\n' "$mtp_strata" > "$mtp_source.partial"
      mv "$mtp_source.partial" "$mtp_source"
    fi
    mkdir -p "$mtp_rt"
    if [ ! -s "$mtp_rt/draft_vocab.bin" ] || ! ${pkgs.diffutils}/bin/cmp -s "$draft_vocab_src" "$mtp_rt/draft_vocab.bin"; then
      cp "$draft_vocab_src" "$mtp_rt/draft_vocab.bin.partial"
      mv "$mtp_rt/draft_vocab.bin.partial" "$mtp_rt/draft_vocab.bin"
    fi

    ${pkgs.jq}/bin/jq -n \
      --arg pack "$pack" \
      --arg trunk "$trunk" \
      --arg exe ${lib.escapeShellArg "${strataEngine}/strata"} \
      --arg vision ${lib.escapeShellArg "${strataEngine}/strata-vision"} \
      --arg control ${lib.escapeShellArg "${strataControl}"} \
      --arg ple ${lib.escapeShellArg shard2Path} \
      --arg profile ${lib.escapeShellArg profileBin} \
      --arg mtp_rt "$mtp_rt" \
      --arg mmproj ${lib.escapeShellArg mmprojPath} \
      --arg log ${lib.escapeShellArg serveLog} \
      --arg host ${lib.escapeShellArg bindHost} \
      --arg port ${lib.escapeShellArg (toString port)} \
      --arg ctx ${lib.escapeShellArg (toString model.contextWindow)} \
      '{
        exe: $exe,
        args: [
          "--pack", $pack,
          "--native", $trunk,
          "--native-dense-gguf", $trunk,
          "--ple-gguf", $ple,
          "--expert-profile", $profile,
          "--expert-cache", "64",
          "--mmap-experts",
          "--prefill", "auto",
          "--spec", "2",
          "--lookup-chain", "3",
          "--conversation-cache-min-tokens", "512",
          "--conversation-cache-slots", "16",
          "--vision",
          "--max-context", $ctx
        ],
        cwd: $control,
        tokenizer: ($pack + "/tokenizer"),
        model_name: "qwen4-35b-a3b-ud-q4_k_xl",
        arch: "qwen4exp_q4_lite",
        backend: "metal",
        mtp: true,
        drafting: "mtp",
        qwen4_mtp: $mtp_rt,
        qwen4_mtp_mode: "on",
        qwen4_mtp_spec: 3,
        parallel: 1,
        host: $host,
        port: ($port | tonumber),
        api_key: "none",
        allowed_hosts: ["mac-work.local"],
        log: $log,
        env: {
          STRATA_METAL_STREAM: "0",
          STRATA_PREFILL_CPU_SHARE: "0"
        },
        vision: {
          exe: $vision,
          mmproj: $mmproj,
          model: $trunk,
          gpu: true,
          max_tokens: 1024
        }
      }' > ${lib.escapeShellArg "${configPath}.partial"}
    mv ${lib.escapeShellArg "${configPath}.partial"} ${lib.escapeShellArg configPath}

    # The pinned Control has to accept this profile before the trial
    # agent is disabled. A rejected plan exits here, so port 8080 stays
    # on the hand-installed server.
    ${strataControl}/bin/strata serve \
      --plan \
      --profile ${lib.escapeShellArg configPath} \
      --host ${bindHost} \
      --port ${toString port}

    # Take the port from the hand-installed trial only as this job
    # starts. Disable keeps a later login from loading that plist again.
    uid=$(${pkgs.coreutils}/bin/id -u)
    if [ -f ${lib.escapeShellArg trialPlist} ]; then
      mv ${lib.escapeShellArg trialPlist} ${lib.escapeShellArg "${trialPlist}.retired-by-nix"}
    fi
    /bin/launchctl disable "gui/$uid/net.faragao.local-llm-strata-trial" 2>/dev/null || true
    /bin/launchctl bootout "gui/$uid/net.faragao.local-llm-strata-trial" 2>/dev/null || true

    exec ${strataControl}/bin/strata serve \
      --profile ${lib.escapeShellArg configPath} \
      --host ${bindHost} \
      --port ${toString port}
  '';
in
{
  environment.systemPackages = [
    strataControl
    llama-cpp-metal
    (pkgs.writeShellScriptBin "local-llm-download" ''
      exec ${ensureModel}
    '')
    # Manual llama.cpp rollback. It binds the same address as Strata,
    # so stop net.faragao.local-llm before running it.
    # writeShellApplication so this wrapper is checked at build time
    # and does not add a fourth legacy shell-script call in this file.
    (pkgs.writeShellApplication {
      name = "local-llm-llama";
      text = ''
        exec ${llamaStart}
      '';
    })
    (pkgs.writeShellScriptBin "local-llm-logs" ''
      exec ${pkgs.coreutils}/bin/tail -F \
        /tmp/local-llm.out \
        /tmp/local-llm.err \
        ${lib.escapeShellArg serveLog}
    '')
    (pkgs.writeShellScriptBin "local-llm-restart" ''
      set -euo pipefail
      # launchctl is a macOS base-system binary at /bin/launchctl.
      # The label was disabled when llama.cpp was retired; enable is
      # what lets this kickstart load the Strata agent.
      uid=$(${pkgs.coreutils}/bin/id -u)
      /bin/launchctl enable "gui/$uid/net.faragao.local-llm" || true
      exec /bin/launchctl kickstart -k "gui/$uid/net.faragao.local-llm"
    '')
  ];

  launchd.user.agents.local-llm = {
    serviceConfig = {
      Label = "net.faragao.local-llm";
      ProgramArguments = [ "${startScript}" ];
      WorkingDirectory = homeDir;
      RunAtLoad = true;
      KeepAlive = true;
      StandardOutPath = "/tmp/local-llm.out";
      StandardErrorPath = "/tmp/local-llm.err";
      ThrottleInterval = 30;
      # Interactive keeps launchd from suspending this HTTP server
      # while it waits for clients.
      ProcessType = "Interactive";
      EnvironmentVariables = {
        inherit (config.environment.variables) SSL_CERT_FILE NIX_SSL_CERT_FILE;
      };
    };
  };

  # The llama agent used this same label and was disabled. Remote
  # activation can also install the plist without starting it. Enable,
  # then start only when it is not already running. The start script
  # retires the trial agent as it binds the port.
  system.activationScripts.postActivation.text = lib.mkAfter ''
    uid=$(/usr/bin/id -u ${lib.escapeShellArg owner.name})
    agent="gui/$uid/net.faragao.local-llm"
    /bin/launchctl enable "$agent" || true
    if agent_state=$(/bin/launchctl print "$agent" 2>/dev/null) &&
       ! printf '%s\n' "$agent_state" | /usr/bin/grep '^[[:space:]]*state = running$' >/dev/null; then
      /bin/launchctl kickstart "$agent"
    fi
  '';
}
