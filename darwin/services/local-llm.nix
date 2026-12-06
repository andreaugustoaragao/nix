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
    version = "b13004";
    src = pkgs.fetchurl {
      url = "https://github.com/ggml-org/llama.cpp/releases/download/b13004/llama-b13004-bin-macos-arm64.tar.gz";
      sha256 = "fff2280a4b4dd78344554d5c418517f9d24bbc62719bd65ae249669f63cec9ac";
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

  model = {
    id = "qwen4-35b-a3b-local";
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
    contextWindow = 262144;
    maxTokens = 32768;
  };

  homeDir = "${homePrefix}/${owner.name}";
  modelDir = "${homeDir}/.local/share/llm/models/${model.subdir}";
  artifactUrl =
    remote: "https://huggingface.co/${model.repo}/resolve/${model.hfRev}/${remote}?download=true";
  shard1Path = "${modelDir}/${model.shard1.file}";
  shard2Path = "${modelDir}/${model.shard2.file}";
  mmprojPath = "${modelDir}/${model.mmproj.file}";
  # Parallels Shared-network host stub — the Mac's own IP on the
  # bridge100 interface (verified via `ifconfig` on mac-work). NOT
  # 10.211.55.1: that's the virtual router endpoint prl-dev-vm uses
  # as its default gateway and is not a NIC address on the Mac, so
  # bind(2) would fail with EADDRNOTAVAIL. The security property
  # still holds: bridge100 only exists on the Mac↔Parallels link,
  # hostile peers on public Wi-Fi have no route to 10.211.55.2.
  bindHost = "10.211.55.2";
  port = 8080;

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
  '';

  # Qwen4-35B-A3B UD-Q4_K_XL on Metal (M5 Max 128 GiB, sharing host with prl-dev-vm):
  # Exclusive interleaved A/B (b13004, 4K/16K code prompts):
  # - --load-mode mmap --lazy-mode on -ot per_layer_token_embd=CPU keeps the
  #   11.5 GB layer-2 PLE n-gram table lazily mmap'd on SSD, beating non-lazy
  #   CPU/Metal placement on both prefill and decode while saving ~10.5 GiB RSS.
  # - --ubatch-size 2048 (vs 512) raises prefill +19.2% at 4K/16K (~2.0-2.2K tok/s)
  #   by giving M5 Max Metal 4 tensor tiles 4x more tokens per MoE expert dispatch.
  # - --spec-type draft-mtp --spec-draft-n-max 2 --spec-draft-sampling probabilistic
  #   raises temp=1.0 MTP acceptance from 44.6% -> 56.1% and sampled decode +12.6%
  #   (~102 tok/s) while keeping greedy decode (~117 tok/s) and distribution exact.
  startScript = pkgs.writeShellScript "local-llm-start" ''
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
in
{
  environment.systemPackages = [
    llama-cpp-metal
    (pkgs.writeShellScriptBin "local-llm-download" ''
      exec ${ensureModel}
    '')
    (pkgs.writeShellScriptBin "local-llm-logs" ''
      exec ${pkgs.coreutils}/bin/tail -F /tmp/local-llm.out /tmp/local-llm.err
    '')
    (pkgs.writeShellScriptBin "local-llm-restart" ''
      set -euo pipefail
      # launchctl is a macOS base-system binary at /bin/launchctl;
      # don't pull a Nix-store cctools just for the kickstart call.
      uid=$(${pkgs.coreutils}/bin/id -u)
      exec /bin/launchctl kickstart -k "gui/$uid/net.faragao.local-llm"
    '')
  ];

  # User-scope LaunchAgent: comes up when the user logs in, has access
  # to ~/.local/share/llm/models/. Mirrors the workstation pattern
  # where `local-llm.service` is a systemd --user unit.
  #
  # The first activation kicks off a ~34.6GiB split GGUF + projector download
  # via curl --continue-at - with SHA-256 verification before promote/load.
  # launchd will restart the agent on crash; ThrottleInterval=30s
  # prevents a tight loop if `bindHost` isn't up (e.g. Parallels not
  # yet initialized post-boot).
  launchd.user.agents.local-llm = {
    serviceConfig = {
      Label = "net.faragao.local-llm";
      ProgramArguments = [ "${startScript}" ];
      RunAtLoad = true;
      KeepAlive = true;
      StandardOutPath = "/tmp/local-llm.out";
      StandardErrorPath = "/tmp/local-llm.err";
      ThrottleInterval = 30;
      ProcessType = "Interactive";
      # LaunchAgents inherit a minimal env from launchd — nothing
      # like the systemd-user case on NixOS where NIX_SSL_CERT_FILE
      # is set globally. Without these the first-launch curl that
      # pulls the GGUF from HuggingFace dies with
      # `SSL certificate ... unable to get local issuer certificate`
      # and the agent restart-loops on exit code 60 forever.
      #
      # We deliberately re-use the combined corporate + system bundle
      # that darwin/certs.nix exports via environment.variables.
      # Pointing at plain pkgs.cacert would still TLS-fail behind the
      # corporate MITM proxy, since the proxy's root isn't in the
      # Mozilla store. Reading from `config.environment.variables` also
      # means any future cert added to certs.nix is automatically
      # picked up here — no second source of truth.
      EnvironmentVariables = {
        inherit (config.environment.variables) SSL_CERT_FILE NIX_SSL_CERT_FILE;
      };
    };
  };
}
