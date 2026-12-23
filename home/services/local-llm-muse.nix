{
  config,
  pkgs,
  lib,
  ...
}:

let
  # llama.cpp b13665 built from source with native ROCm/HIP for gfx1201
  # (Radeon AI PRO R9700). Includes PR #35153 for Muse Glimmer 1.5
  # vision/video and DFlash-2 speculative decoding. Kept separate from
  # local-llm.nix's b13171 binary so Qwen4's patched Swift router stays intact.
  llamaCppMuse = pkgs.stdenv.mkDerivation {
    pname = "llama-cpp-rocm-muse";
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
  model = {
    id = "muse-glimmer-1.5-30b-local";
    name = "Muse Glimmer 1.5 30B Local (ROCm R9700 UD-Q4_K_XL + DFlash-2)";
    input = [
      "text"
      "image"
    ];
    contextWindow = 262144;
    maxTokens = 32768;
  };

  baseUrl = "http://127.0.0.1:8081/v1";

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
    pkgs.gnugrep
    pkgs.openssl
    pkgs.procps
    pkgs.systemd
    llamaCppMuse
  ];

  museDownload = pkgs.writeShellApplication {
    name = "local-llm-muse-download";
    runtimeInputs = [
      pkgs.aria2
      pkgs.coreutils
      pkgs.openssl
    ];
    text = ''
      mkdir -p ${lib.escapeShellArg modelDir}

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

      fetch_verified ${lib.escapeShellArg modelPath} ${lib.escapeShellArg modelUrl} ${lib.escapeShellArg modelSha256} "${variant}"
      fetch_verified ${lib.escapeShellArg mmprojPath} ${lib.escapeShellArg mmprojUrl} ${lib.escapeShellArg mmprojSha256} "Muse Glimmer 1.5 BF16 vision projector"
      fetch_verified ${lib.escapeShellArg dflashPath} ${lib.escapeShellArg dflashUrl} ${lib.escapeShellArg dflashSha256} "Muse Glimmer 1.5 DFlash-2 Q4_K_M drafter"

      echo "${variant} ready in ${modelDir}"
    '';
  };

  museStart = pkgs.writeShellApplication {
    name = "local-llm-muse-start";
    runtimeInputs = [
      museDownload
      pkgs.systemd
    ];
    text = ''
      if [ ! -s ${lib.escapeShellArg modelPath} ] || [ ! -s ${lib.escapeShellArg mmprojPath} ] || [ ! -s ${lib.escapeShellArg dflashPath} ]; then
        local-llm-muse-download
      fi

      exec systemctl --user start local-llm-muse.service
    '';
  };

  museStop = pkgs.writeShellApplication {
    name = "local-llm-muse-stop";
    runtimeInputs = [ pkgs.systemd ];
    text = ''
      systemctl --user stop local-llm-muse.service
      exec systemctl --user start local-llm.service
    '';
  };

  museLogs = pkgs.writeShellApplication {
    name = "local-llm-muse-logs";
    runtimeInputs = [ pkgs.systemd ];
    text = ''
      exec journalctl --user -u local-llm-muse.service -f
    '';
  };

  localPiMuse = pkgs.writeShellApplication {
    name = "local-pi-muse";
    runtimeInputs = [
      museStart
      pkgs.coreutils
      pkgs.curl
    ];
    text = ''
      local-llm-muse-start

      ready=0
      for _ in $(seq 1 120); do
        if curl -fsS ${lib.escapeShellArg "${baseUrl}/models"} >/dev/null 2>&1; then
          ready=1
          break
        fi
        sleep 1
      done

      if [ "$ready" != 1 ]; then
        echo "local-llm-muse.service did not become ready within 120s" >&2
        echo "Run: local-llm-muse-logs" >&2
        exit 1
      fi

      exec pi-task --model ${lib.escapeShellArg "llama-cpp-muse/${model.id}"} --tools read,bash,edit,write "$@"
    '';
  };
in
{
  home = {
    packages = [
      museDownload
      museStart
      museStop
      museLogs
      localPiMuse
    ];

    sessionVariables = {
      LOCAL_LLAMA_CPP_MUSE = "${llamaCppMuse}";
    };
  };

  services.piModels = {
    modelThinkingLevels."llama-cpp-muse/${model.id}" = "medium";
    providers.llama-cpp-muse = {
      inherit baseUrl;
      api = "openai-completions";
      apiKey = "local";
      compat = {
        supportsDeveloperRole = false;
        supportsReasoningEffort = true;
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

  # On-demand only (no Install.WantedBy): stops Qwen4 cleanly via Conflicts
  # so both models never compete for the R9700 GPU.
  systemd.user.services.local-llm-muse = {
    Unit = {
      Description = "Local ${model.name} on R9700 (on-demand)";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
      Conflicts = [ "local-llm.service" ];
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
        "${llamaCppMuse}/bin/llama-server"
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
        "8081"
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
        "medium"
        "--jinja"
      ];
      TimeoutStopSec = "30s";
      KillSignal = "SIGTERM";
      Restart = "on-failure";
      RestartSec = "5s";
    };
  };
}
