{
  config,
  pkgs,
  lib,
  owner,
  homePrefix,
  ...
}:

let
  # Official ggml-org/llama.cpp b13710 macOS arm64 prebuilt.
  # Kept out of environment.systemPackages to avoid colliding with
  # local-llm.nix's llama-cpp-metal (b13171) on bin/llama-server and dylibs.
  llamaCppMetal = pkgs.stdenvNoCC.mkDerivation {
    pname = "llama-cpp-metal";
    version = "b13710";
    src = pkgs.fetchurl {
      url = "https://github.com/ggml-org/llama.cpp/releases/download/b13710/llama-b13710-bin-macos-arm64.tar.gz";
      hash = "sha256-tyMOEr9jDBfGoVKu13xcn54uFUIDATwOVNXBvn/rtV0=";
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

  localDecisionProxy = pkgs.callPackage ../../pkgs/local-decision-proxy { };

  homeDir = "${homePrefix}/${owner.name}";
  modelDir = "${homeDir}/.local/share/llm/models/d1-2B-Q8_0";
  hfRepo = "LiquidAI/d1-2B-GGUF";
  hfRev = "929bede74eacc1f46df9785207e979717818c639";
  modelFile = "d1-2B-Q8_0.gguf";
  mmprojFile = "mmproj-d1-2B-BF16.gguf";
  modelPath = "${modelDir}/${modelFile}";
  mmprojPath = "${modelDir}/${mmprojFile}";
  modelSha256 = "21ae6d9eb6cbb9f5817786b95f3b08f9ea307abef91acc7726ce852c4d7fa687";
  mmprojSha256 = "5189f0b93d829a4ed69b372d9762fbabf9a30c70b94f0b0d195fd569247b87cf";
  modelUrl = "https://huggingface.co/${hfRepo}/resolve/${hfRev}/${modelFile}?download=true";
  mmprojUrl = "https://huggingface.co/${hfRepo}/resolve/${hfRev}/${mmprojFile}?download=true";

  loopbackHost = "127.0.0.1";
  bridgeHost = "10.211.55.2";
  proxyPort = 8090;
  backendPort = 8091;

  ensureModel = pkgs.writeShellApplication {
    name = "local-decision-ensure-model";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.curl
      pkgs.openssl
    ];
    text = ''
      mkdir -p ${lib.escapeShellArg modelDir}

      verify_or_fail() {
        local path="$1" expected="$2" label="$3"
        local actual
        actual="$(openssl dgst -sha256 -r "$path" | cut -d' ' -f1)"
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
          echo "Downloading $label -> $dest"
          curl \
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
        ${lib.escapeShellArg modelPath} \
        ${lib.escapeShellArg modelUrl} \
        ${lib.escapeShellArg modelSha256} \
        "LiquidAI d1-2B Q8_0"

      fetch_and_verify \
        ${lib.escapeShellArg mmprojPath} \
        ${lib.escapeShellArg mmprojUrl} \
        ${lib.escapeShellArg mmprojSha256} \
        "LiquidAI d1-2B BF16 vision projector"

      echo "d1-2B ready in ${modelDir}"
    '';
  };

  startScript = pkgs.writeShellApplication {
    name = "local-decision-start";
    runtimeInputs = [ ensureModel ];
    text = ''
      local-decision-ensure-model
      exec ${lib.escapeShellArg "${llamaCppMetal}/bin/llama-server"} \
        --model ${lib.escapeShellArg modelPath} \
        --mmproj ${lib.escapeShellArg mmprojPath} \
        --alias d1-2b \
        --host ${loopbackHost} \
        --port ${toString backendPort} \
        --parallel 1 \
        --n-gpu-layers 99 \
        --ctx-size 16384 \
        -b 8192 \
        -ub 8192 \
        -fa on \
        --sleep-idle-seconds 300 \
        --no-webui
    '';
  };
in
{
  environment.systemPackages = [
    (pkgs.writeShellApplication {
      name = "local-decision-download";
      runtimeInputs = [ ensureModel ];
      text = ''
        exec local-decision-ensure-model
      '';
    })
    (pkgs.writeShellApplication {
      name = "local-decision-logs";
      runtimeInputs = [ pkgs.coreutils ];
      text = ''
        exec tail -F \
          /tmp/local-decision.out \
          /tmp/local-decision.err \
          /tmp/local-decision-proxy.out \
          /tmp/local-decision-proxy.err
      '';
    })
    (pkgs.writeShellApplication {
      name = "local-decision-restart";
      runtimeInputs = [ pkgs.coreutils ];
      text = ''
        uid="$(id -u)"
        for label in net.faragao.local-decision net.faragao.local-decision-proxy; do
          /bin/launchctl enable "gui/$uid/$label" || true
          /bin/launchctl kickstart -k "gui/$uid/$label"
        done
      '';
    })
  ];

  launchd.user.agents.local-decision = {
    serviceConfig = {
      Label = "net.faragao.local-decision";
      ProgramArguments = [ "${lib.getExe startScript}" ];
      WorkingDirectory = homeDir;
      RunAtLoad = true;
      KeepAlive = true;
      ThrottleInterval = 30;
      ProcessType = "Interactive";
      StandardOutPath = "/tmp/local-decision.out";
      StandardErrorPath = "/tmp/local-decision.err";
      EnvironmentVariables = {
        inherit (config.environment.variables) SSL_CERT_FILE NIX_SSL_CERT_FILE;
      };
    };
  };

  launchd.user.agents.local-decision-proxy = {
    serviceConfig = {
      Label = "net.faragao.local-decision-proxy";
      ProgramArguments = [
        (lib.getExe' localDecisionProxy "local-decision-proxy")
        "--listen"
        "${loopbackHost}:${toString proxyPort}"
        "--extra-listen"
        "${bridgeHost}:${toString proxyPort}"
        "--backend-url"
        "http://${loopbackHost}:${toString backendPort}"
      ];
      WorkingDirectory = homeDir;
      RunAtLoad = true;
      KeepAlive = true;
      ThrottleInterval = 10;
      ProcessType = "Interactive";
      StandardOutPath = "/tmp/local-decision-proxy.out";
      StandardErrorPath = "/tmp/local-decision-proxy.err";
    };
  };

  system.activationScripts.postActivation.text = lib.mkAfter ''
    uid=$(/usr/bin/id -u ${lib.escapeShellArg owner.name})
    for label in net.faragao.local-decision net.faragao.local-decision-proxy; do
      agent="gui/$uid/$label"
      /bin/launchctl enable "$agent" || true
      if agent_state=$(/bin/launchctl print "$agent" 2>/dev/null) &&
         ! printf '%s\n' "$agent_state" | /usr/bin/grep '^[[:space:]]*state = running$' >/dev/null; then
        /bin/launchctl kickstart "$agent"
      fi
    done
  '';
}
