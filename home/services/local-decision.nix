{
  config,
  pkgs,
  lib,
  hostName ? "",
  isWorkstation ? false,
  isDarwinHost ? false,
  ...
}:

let
  modelDir = "${config.home.homeDirectory}/.local/share/llm/models/d1-2B-Q8_0";
  modelFile = "d1-2B-Q8_0.gguf";
  mmprojFile = "mmproj-d1-2B-BF16.gguf";
  modelPath = "${modelDir}/${modelFile}";
  mmprojPath = "${modelDir}/${mmprojFile}";

  bindHost = "127.0.0.1";
  darwinBridgeHost = "10.211.55.2";
  proxyPort = 8090;
  backendPort = 8091;

  proxyBaseUrl = "http://${bindHost}:${toString proxyPort}";
  darwinBridgeBaseUrl = "http://${darwinBridgeHost}:${toString proxyPort}";
  backendBaseUrl = "http://${bindHost}:${toString backendPort}";

  localDecisionCtl = pkgs.callPackage ../../pkgs/local-decision-ctl { };

  localDecisionStatus =
    if isWorkstation then
      pkgs.writeShellApplication {
        name = "local-decision-status";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.curl
          pkgs.systemd
        ];
        text = ''
          unit_state() {
            if systemctl --user is-active --quiet "$1"; then
              echo "active"
            else
              echo "inactive"
            fi
          }
          url_health() {
            if curl -fsS --max-time 2 "$1/health" >/dev/null 2>&1; then
              echo "ok"
            else
              echo "down"
            fi
          }
          file_state() {
            if [ -s "$1" ]; then
              echo "present"
            else
              echo "missing"
            fi
          }

          echo "proxy:   $(unit_state local-decision-proxy.service) (${proxyBaseUrl}/v1/systemone, $(url_health ${lib.escapeShellArg proxyBaseUrl}))"
          echo "d1-2b:   $(unit_state local-decision.service) (${backendBaseUrl}, $(url_health ${lib.escapeShellArg backendBaseUrl}), Vulkan0, RX 7900 GRE)"
          echo "weights: d1-2B-Q8_0=$(file_state ${lib.escapeShellArg modelPath}), mmproj-BF16=$(file_state ${lib.escapeShellArg mmprojPath}) (${modelDir})"
        '';
      }
    else if isDarwinHost then
      pkgs.writeShellApplication {
        name = "local-decision-status";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.curl
          pkgs.gnugrep
        ];
        text = ''
          uid="$(id -u)"
          agent_state() {
            local out
            if out="$(/bin/launchctl print "gui/$uid/$1" 2>/dev/null)" &&
               printf '%s\n' "$out" | grep '^[[:space:]]*state = running$' >/dev/null; then
              echo "running"
            else
              echo "stopped"
            fi
          }
          url_health() {
            if curl -fsS --max-time 2 "$1/health" >/dev/null 2>&1; then
              echo "ok"
            else
              echo "down"
            fi
          }
          file_state() {
            if [ -s "$1" ]; then
              echo "present"
            else
              echo "missing"
            fi
          }

          echo "proxy:   $(agent_state net.faragao.local-decision-proxy) (loopback=${proxyBaseUrl} $(url_health ${lib.escapeShellArg proxyBaseUrl}), bridge=${darwinBridgeBaseUrl} $(url_health ${lib.escapeShellArg darwinBridgeBaseUrl}))"
          echo "d1-2b:   $(agent_state net.faragao.local-decision) (${backendBaseUrl}, $(url_health ${lib.escapeShellArg backendBaseUrl}), Metal)"
          echo "weights: d1-2B-Q8_0=$(file_state ${lib.escapeShellArg modelPath}), mmproj-BF16=$(file_state ${lib.escapeShellArg mmprojPath}) (${modelDir})"
        '';
      }
    else
      pkgs.writeShellApplication {
        name = "local-decision-status";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.curl
          pkgs.systemd
        ];
        text = ''
          unit_state() {
            if systemctl --user is-active --quiet "$1"; then
              echo "active"
            else
              echo "inactive"
            fi
          }
          health="down"
          if curl -fsS --max-time 2 ${lib.escapeShellArg "${proxyBaseUrl}/health"} >/dev/null 2>&1; then
            health="ok"
          fi

          echo "forward-socket:  $(unit_state local-decision-forward.socket) (${proxyBaseUrl}/v1/systemone)"
          echo "forward-service: $(unit_state local-decision-forward.service) (mac-work.local:${toString proxyPort})"
          echo "health:          $health"
          if [ "$health" != "ok" ]; then
            echo "Hint: check mac-work with: ssh mac-work.local 'local-decision-status'" >&2
          fi
        '';
      };
in
lib.mkMerge [
  {
    home = {
      packages = [
        localDecisionStatus
        localDecisionCtl
      ];
      sessionVariables = {
        LOCAL_DECISION_URL = "${proxyBaseUrl}/v1/systemone";
      };
    };
  }

  (lib.optionalAttrs isWorkstation (
    let
      llamaCpp = pkgs.callPackage ../../pkgs/llama-cpp-vulkan.nix { };
      localDecisionProxy = pkgs.callPackage ../../pkgs/local-decision-proxy { };

      # LiquidAI d1-2B (lfm3-d1: single backend for all System One decisions)
      hfRepo = "LiquidAI/d1-2B-GGUF";
      hfRev = "929bede74eacc1f46df9785207e979717818c639";
      modelSha256 = "21ae6d9eb6cbb9f5817786b95f3b08f9ea307abef91acc7726ce852c4d7fa687";
      mmprojSha256 = "5189f0b93d829a4ed69b372d9762fbabf9a30c70b94f0b0d195fd569247b87cf";
      modelUrl = "https://huggingface.co/${hfRepo}/resolve/${hfRev}/${modelFile}?download=true";
      mmprojUrl = "https://huggingface.co/${hfRepo}/resolve/${hfRev}/${mmprojFile}?download=true";

      localDecisionDownload = pkgs.writeShellApplication {
        name = "local-decision-download";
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

          fetch_verified ${lib.escapeShellArg modelPath} ${lib.escapeShellArg modelUrl} ${lib.escapeShellArg modelSha256} "LiquidAI d1-2B Q8_0"
          fetch_verified ${lib.escapeShellArg mmprojPath} ${lib.escapeShellArg mmprojUrl} ${lib.escapeShellArg mmprojSha256} "LiquidAI d1-2B BF16 vision projector"

          echo "d1-2B ready in ${modelDir}"
        '';
      };

      localDecisionStart = pkgs.writeShellApplication {
        name = "local-decision-start";
        runtimeInputs = [
          pkgs.coreutils
          pkgs.curl
          pkgs.systemd
          localDecisionDownload
        ];
        text = ''
          if [ ! -s ${lib.escapeShellArg modelPath} ] || [ ! -s ${lib.escapeShellArg mmprojPath} ]; then
            local-decision-download
          fi

          systemctl --user start local-decision.service local-decision-proxy.service

          for _ in $(seq 1 120); do
            if curl -fsS --max-time 2 ${lib.escapeShellArg "${proxyBaseUrl}/health"} >/dev/null 2>&1 && \
               curl -fsS --max-time 2 ${lib.escapeShellArg "${backendBaseUrl}/health"} >/dev/null 2>&1; then
              echo "local-decision stack ready at ${proxyBaseUrl}/v1/systemone (backend=${backendBaseUrl})"
              exit 0
            fi
            for unit in local-decision.service local-decision-proxy.service; do
              if ! systemctl --user is-active --quiet "$unit"; then
                echo "$unit failed to stay active" >&2
                echo "Run: local-decision-logs" >&2
                exit 1
              fi
            done
            sleep 0.5
          done

          echo "local-decision stack did not become ready within 60s" >&2
          echo "Run: local-decision-logs" >&2
          exit 1
        '';
      };

      localDecisionStop = pkgs.writeShellApplication {
        name = "local-decision-stop";
        runtimeInputs = [ pkgs.systemd ];
        text = ''
          exec systemctl --user stop local-decision-proxy.service local-decision.service
        '';
      };

      localDecisionLogs = pkgs.writeShellApplication {
        name = "local-decision-logs";
        runtimeInputs = [ pkgs.systemd ];
        text = ''
          exec journalctl --user \
            -u local-decision-proxy.service \
            -u local-decision.service \
            -f
        '';
      };
    in
    {
      home.packages = [
        localDecisionDownload
        localDecisionStart
        localDecisionStop
        localDecisionLogs
      ];

      systemd.user.services.local-decision = {
        Unit = {
          Description = "Local LiquidAI d1-2B (lfm3-d1) System One backend on RX 7900 GRE (GPU 1)";
          After = [ "network-online.target" ];
          Wants = [ "network-online.target" ];
          Conflicts = [ "local-tts.service" ];
          ConditionPathExists = [
            modelPath
            mmprojPath
          ];
        };
        Service = {
          Type = "exec";
          Environment = [
            "AMD_VULKAN_ICD=RADV"
            "VK_DRIVER_FILES=/run/opengl-driver/share/vulkan/icd.d/radeon_icd.x86_64.json"
            "MESA_VK_DEVICE_SELECT=1002:744c!"
          ];
          ExecStartPre = [
            "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg modelPath}"
            "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg mmprojPath}"
          ];
          ExecStart = lib.escapeShellArgs [
            "${llamaCpp}/bin/llama-server"
            "--device"
            "Vulkan0"
            "--model"
            modelPath
            "--mmproj"
            mmprojPath
            "--alias"
            "d1-2b"
            "--host"
            bindHost
            "--port"
            (toString backendPort)
            "--parallel"
            "1"
            "--n-gpu-layers"
            "99"
            "--ctx-size"
            "16384"
            "-b"
            "8192"
            "-ub"
            "8192"
            "-fa"
            "on"
            "--sleep-idle-seconds"
            "300"
            "--no-webui"
          ];
          NoNewPrivileges = true;
          LimitCORE = 0;
          TimeoutStopSec = "30s";
          KillSignal = "SIGTERM";
          Restart = "on-failure";
          RestartSec = "5s";
        };
        Install.WantedBy = [ "default.target" ];
      };

      systemd.user.services.local-decision-proxy = {
        Unit = {
          Description = "Local TypeSafe System One API proxy forwarding to d1-2B";
          After = [ "network-online.target" ];
          Wants = [ "local-decision.service" ];
        };
        Service = {
          Type = "exec";
          ExecStart = lib.escapeShellArgs [
            (lib.getExe' localDecisionProxy "local-decision-proxy")
            "--listen"
            "${bindHost}:${toString proxyPort}"
            "--backend-url"
            backendBaseUrl
          ];
          NoNewPrivileges = true;
          LimitCORE = 0;
          TimeoutStopSec = "15s";
          KillSignal = "SIGTERM";
          Restart = "on-failure";
          RestartSec = "3s";
        };
        Install.WantedBy = [ "default.target" ];
      };
    }
  ))

  (lib.optionalAttrs (hostName == "prl-dev-vm") {
    systemd.user.sockets.local-decision-forward = {
      Unit.Description = "Loopback endpoint for the mac-work local decision proxy";
      Socket.ListenStream = [ "${bindHost}:${toString proxyPort}" ];
      Install.WantedBy = [ "sockets.target" ];
    };
    systemd.user.services.local-decision-forward = {
      Unit.Description = "Forward loopback :${toString proxyPort} to the mac-work local decision proxy";
      Service = {
        ExecStart = "${pkgs.systemd}/lib/systemd/systemd-socket-proxyd mac-work.local:${toString proxyPort}";
        NoNewPrivileges = true;
        Restart = "on-failure";
      };
    };
  })
]
