{
  config,
  pkgs,
  lib,
  unstable-pkgs,
  hostName,
  isServer ? false,
  isBuildWorker ? false,
  isCloudAgent ? false,
  ...
}:

let
  rustToolchain =
    if isBuildWorker then
      let
        tc = (builtins.fromTOML (builtins.readFile ../../rust-toolchain.toml)).toolchain;
      in
      pkgs.rust-bin.stable.${tc.channel}.minimal.override {
        extensions = lib.unique (
          [
            "rustfmt"
            "clippy"
          ]
          ++ (tc.components or [ ])
        );
      }
    else if hostName == "workstation" then
      let
        tc = (builtins.fromTOML (builtins.readFile ../../rust-toolchain.toml)).toolchain;
      in
      pkgs.rust-bin.stable.${tc.channel}.${tc.profile}.override {
        extensions = tc.components or [ ];
        targets = [
          "aarch64-linux-android"
          "armv7-linux-androideabi"
          "x86_64-linux-android"
          "wasm32-unknown-unknown"
        ];
      }
    else
      pkgs.callPackage ../../pkgs/rust-toolchain.nix { };
  ubTools = pkgs.callPackage ../../pkgs/ub-tools.nix { };
  hasMrBoxington = pkgs.stdenv.hostPlatform.system != "x86_64-darwin";
  mrBoxington = pkgs.callPackage ../../pkgs/mr-boxington.nix { };
  mbxShimDir =
    if pkgs.stdenv.hostPlatform.isDarwin then
      "$HOME/Library/Application Support/mbx/bin"
    else
      "${config.xdg.dataHome}/mbx/bin";

  # Script to install goplay (Go Playground client) via go install
  install-goplay = pkgs.writeShellScriptBin "install-goplay" ''
    export GOPATH="''${GOPATH:-${config.xdg.dataHome}/go}"
    export GOBIN="''${GOBIN:-$GOPATH/bin}"
    ${unstable-pkgs.go}/bin/go install github.com/haya14busa/goplay/cmd/goplay@v1.0.0
    echo "goplay installed to $GOBIN/goplay"
  '';

  nixfmt-rfc-style-command = pkgs.writeShellScriptBin "nixfmt-rfc-style" ''
    exec ${pkgs.nixfmt}/bin/nixfmt "$@"
  '';

  direnvZshInit = pkgs.runCommand "direnv-init.zsh" { } ''
    ${pkgs.direnv}/bin/direnv hook zsh > "$out"
  '';

in

{
  home = {
    packages =
      with pkgs;
      [
        # Language Servers
        nil # Nix LSP
        nixfmt # Nix formatter (RFC 166 style; provides the `nixfmt` binary)
        nixfmt-rfc-style-command # Compatibility command for `nixfmt-rfc-style`
        statix # Nix linter (anti-pattern detection)
        deadnix # Nix dead-code detector
        dix # Fast Rust Nix closure diff tool (nvd replacement)
        rom # Rust Nix build output monitor (nom replacement)
        bash-language-server # Bash LSP
        marksman # Markdown LSP
        pyright # Python LSP
        gopls # Go LSP
        typescript-language-server # TypeScript LSP
        vscode-langservers-extracted # CSS/HTML/JSON LSP

        # Node.js/TypeScript Development
        nodejs_22 # Node.js runtime (includes npm)
        pnpm # Fast package manager
        yarn # Alternative package manager
        unstable-pkgs.bun
        typescript # TypeScript compiler
        nodemon # Development server with auto-restart

        # Formatting & Linting
        prettier # Code formatter
        eslint # JavaScript/TypeScript linter
        eslint_d # ESLint daemon for faster linting
        stylua # Lua formatter used by conform.nvim
        shfmt # Shell formatter used by conform.nvim

        # Python Development
        (python3.withPackages (
          ps:
          with ps;
          [
            pylint # Python linter
            black # Python code formatter
            isort # Python import sorter
            flake8 # Python style checker
            pyyaml # YAML parsing for Python tools and skill validation
          ]
          ++ lib.optionals (!isBuildWorker) [
            python-pptx # PowerPoint file creation/manipulation
          ]
        ))
        uv # Ultra-fast Python package manager

        # Go Development
        # The Go toolchain itself is pulled from unstable further down;
        # install-goplay is a host script (wraps `go install`) so it stays
        # on stable pkgs. Everything else here is Go tooling and lives on
        # unstable (see the `++ [ unstable-pkgs.* ]` block below) to stay
        # in sync with the unstable Go runtime.
        install-goplay # Script to install goplay (Go Playground client)

        # Rust Development
        rustToolchain # Pinned rustc, cargo, rustfmt, clippy, rust-src and rust-analyzer
        cargo-watch # Auto-reload for Rust projects
        cargo-edit # Cargo add/remove/upgrade commands
        cargo-expand # Show macro expansion
        cargo-outdated # Check for outdated dependencies
        cargo-audit # Security vulnerability scanner
        cargo-deny # Cargo plugin for linting dependencies
        cargo-flamegraph # Flamegraph profiling
        cargo-udeps # Find unused dependencies
        cargo-bloat # Find what takes most space in binary
        cargo-nextest # Next-generation test runner
        cargo-tarpaulin # Code coverage tool
        cargo-criterion # Benchmarking
        sccache # Shared Rust/C/C++ compilation cache (opt-in via RUSTC_WRAPPER=sccache)
      ]
      ++ lib.optionals hasMrBoxington [ mrBoxington ]
      ++ [

        # Shell & Docker Development
        shellcheck # Shell script analysis
        hadolint # Dockerfile linter

        # Security Scanning
        gitleaks # Secret detection in source & git history
        # Pinned to 0.74.0 to match Fulcrum's exact `scripts/run-trivy.sh` gate.
        (pkgs.callPackage ../../pkgs/trivy.nix { })

        # Build Tools & Compilers (needed for nvim-treesitter & LuaSnip)
        gcc # C compiler
        gnumake # Make build tool
        cmake # Build system
        pkg-config # Package config tool
        tree-sitter # Parser generator for treesitter

        # Additional Development Tools
        ast-grep # Structural code search (AST-aware grep)
        gitui # Terminal UI for Git
        lazygit # Another terminal UI for Git
        git-filter-repo # Rewrite/filter git history
        docker-compose # Container orchestration
        # nerdctl is Linux-only (talks to containerd via runc); see the
        # `linuxOnly` block below where we re-add it via lib.optionals.
        sqlite # Database for development

        # Database tools
        sql-formatter # SQL formatter

        # API development
        httpie # Modern HTTP client
        bc # Arbitrary precision calculator
        jq # JSON processor
        openssl # TLS/SSL toolkit and crypto library
        openssl.dev # OpenSSL headers and pkg-config files
        curl.dev # libcurl headers and pkg-config files
        rdkafka # Apache Kafka C/C++ client library (for rdkafka-sys)
        rdkafka.dev # librdkafka headers and pkg-config files
        k6 # Load testing tool
        websocat # WebSocket client (like curl for WebSockets)

        # Cloud & Networking
        cloudflared # Cloudflare Tunnel client for exposing local services

        # CI / GitOps / Infra
        actionlint # GitHub Actions workflow linter
        argocd # ArgoCD CLI
        cosign # Container image signing and verification
        crane # OCI registry / image digest tool
        kind # Local Kubernetes in Docker clusters
        kubeconform # Kubernetes manifest validator
        opentofu # OpenTofu (Terraform) CLI
        protobuf # Protocol Buffers compiler (protoc)
        tesseract # OCR engine

        # AI/ML Development
        (pkgs.callPackage ../../pkgs/workstation-jobs.nix { }).client
        (pkgs.callPackage ../../pkgs/workstation-jobs.nix { }).enroll
        (pkgs.callPackage ../../pkgs/worktree-clean.nix { })
        (pkgs.callPackage ../../pkgs/vault-checkpoint.nix { })
      ]
      ++ lib.optionals (!isBuildWorker) [
        # Heavy Java / diagramming / media / cloud-mount tools omitted from worker VM image
        jdt-language-server # Java LSP
        openjdk21 # Java runtime
        maven # Java build tool
        gradle # Alternative Java build tool
        tilt # Local Kubernetes development tool
        rclone # Mount Google Drive (and other cloud storage) as local filesystem
        restic # Encrypted deduplicated backups (used for local-only Vault Call Transcripts)
        ffmpeg # Audio/video conversion (needed for voice message transcription)
        whisper-cpp # Speech-to-text engine (Whisper.cpp - fast, local, ARM-native)
        plantuml-c4 # PlantUML with C4 model library (includes plantuml)
        graphviz # Graph layout engine (required by PlantUML)
      ]
      ++
        lib.optionals
          (
            hostName != "prl-dev-vm"
            && hostName != "workstation"
            && !isBuildWorker
            && !isCloudAgent
            && !isServer
          )
          [
            pkgs.lazydocker
            (pkgs.callPackage ../../pkgs/uml-viewer.nix { })
            (pkgs.callPackage ../../pkgs/agent-browser-background.nix { })
            pkgs.playwright-driver.browsers
          ]
      ++ [
        # Static analysis / SAST — pinned to stable (1.161.0). Unstable's 1.164.0
        # ships a semgrep-core that segfaults on startup on aarch64-linux
        # (verified on prl-dev-vm: `semgrep-core -version` → SIGSEGV; 1.161.0 is
        # fine). Both engines shell out to semgrep-core, so there's no runtime
        # workaround. Stable scans cleanly with no SSL issues.
        pkgs.semgrep

        # Python linter/formatter/LSP pulled from unstable for the latest rule set.
        unstable-pkgs.ruff

        # Go toolchain pulled from unstable to get the newer runtime (stable
        # nixpkgs' default `go` lags). The companion tools follow so they're
        # built against the same Go stdlib as the runtime.
        unstable-pkgs.go # Go runtime
        unstable-pkgs.gotools # Provides goimports for conform.nvim
        unstable-pkgs.delve # Go debugger
        unstable-pkgs.golangci-lint # Go meta-linter
        unstable-pkgs.govulncheck # Go vulnerability checker
        unstable-pkgs.gosec # Go security analyzer
        unstable-pkgs.go-licenses # Go dependency license checker
        unstable-pkgs.gotests # Generate Go tests from source code
        unstable-pkgs.impl # Generate method stubs for implementing an interface
      ]
      # The parser dependency has no Intel macOS wheel.
      ++ lib.optionals (pkgs.stdenv.hostPlatform.system != "x86_64-darwin") [
        ubTools.crapper # Complexity and coverage
        ubTools.dryer # Structural duplicate detection
        ubTools.mutator # Mutation testing
      ]
      ++
        lib.optionals
          (
            pkgs.stdenv.hostPlatform.isLinux
            && (
              hostName != "prl-dev-vm"
              && hostName != "workstation"
              && !isBuildWorker
              && !isCloudAgent
              && !isServer
            )
          )
          (
            with pkgs;
            [
              # Linux-only containerd CLI; Darwin uses Docker Desktop /
              # podman-machine instead.
              nerdctl
            ]
          );

    # Development environment variables
    sessionVariables = {
      # Node.js
      NODE_OPTIONS = "--max-old-space-size=4096";

      # Go
      GOPATH = "${config.xdg.dataHome}/go";
      GOBIN = "${config.xdg.dataHome}/go/bin";

      # Rust (opt-in sccache cache config; keep RUSTC_WRAPPER / CARGO_INCREMENTAL
      # per-command so single-crate incremental dev loops stay untouched)
      CARGO_HOME = "$HOME/.cargo";
      RUSTUP_HOME = "$HOME/.rustup";
      SCCACHE_DIR = lib.mkDefault "${config.xdg.cacheHome}/sccache";
      SCCACHE_CACHE_SIZE = lib.mkDefault "20G";

      # NOTE: OPENAI_* are intentionally NOT set globally. They would shadow a
      # real key for any OpenAI-compatible tool, and the local llama.cpp
      # endpoint is configured per harness via `services.piModels` and `local-pi`.

      # Development paths
      PATH = "${lib.optionalString hasMrBoxington "${mbxShimDir}:"}$PATH:$HOME/.local/bin:${config.xdg.dataHome}/go/bin:$HOME/.cargo/bin:$HOME/.npm-global/bin";
    }
    //
      lib.optionalAttrs
        (
          hostName != "prl-dev-vm"
          && hostName != "workstation"
          && !isBuildWorker
          && !isCloudAgent
          && !isServer
        )
        {
          PLAYWRIGHT_BROWSERS_PATH = "${pkgs.playwright-driver.browsers}";
        };

    activation = {
      # The initial local installation works before a system rebuild. Once
      # home.packages is active, remove only that installation's bootstrap links.
      removeUbToolsBootstrap = lib.hm.dag.entryAfter [ "linkGeneration" ] ''
        for tool in crapper dryer mutator uml-viewer uml-ir; do
          commandPath="$HOME/.local/bin/$tool"
          if [[ -L "$commandPath" ]] && \
            [[ "$(${pkgs.coreutils}/bin/readlink "$commandPath")" == "$HOME/.local/share/ub-tools/bin/$tool" ]]; then
            run ${pkgs.coreutils}/bin/rm -- "$commandPath"
          fi
        done
      '';
    }
    // lib.optionalAttrs hasMrBoxington {
      setupMbx = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        run env -u MISE_SHELL ${lib.getExe mrBoxington} setup >/dev/null || true
      '';
    };
  };

  # Development-related programs
  programs = {
    # Git configuration (already configured in git.nix if exists)

    # Development shells
    gh = {
      enable = true;
      gitCredentialHelper.enable = false;
      settings = {
        git_protocol = "https";
        prompt = "enabled";
        aliases = {
          co = "pr checkout";
        };
      };
    };

    direnv = {
      enable = true;
      enableZshIntegration = false;
      nix-direnv.enable = true;
      config = {
        warn_timeout = "1h";
      };
    };

    zsh.initContent = lib.mkIf config.programs.zsh.enable (
      lib.mkAfter ''
        source ${direnvZshInit}
      ''
    );
  };

  # XDG configuration for development tools
  xdg.configFile = {
    # Prettier configuration
    "prettier/.prettierrc.json".text = builtins.toJSON {
      semi = true;
      singleQuote = false;
      quoteProps = "as-needed";
      trailingComma = "es5";
      bracketSpacing = true;
      bracketSameLine = false;
      arrowParens = "always";
      printWidth = 80;
      tabWidth = 2;
      useTabs = false;
      endOfLine = "lf";
    };

    # ESLint configuration
    "eslint/.eslintrc.json".text = builtins.toJSON {
      env = {
        browser = true;
        es2021 = true;
        node = true;
      };
      extends = [
        "eslint:recommended"
        "@typescript-eslint/recommended"
      ];
      parser = "@typescript-eslint/parser";
      parserOptions = {
        ecmaVersion = 12;
        sourceType = "module";
      };
      plugins = [ "@typescript-eslint" ];
      rules = {
        indent = [
          "error"
          2
        ];
        quotes = [
          "error"
          "double"
        ];
        semi = [
          "error"
          "always"
        ];
      };
    };
  };

}
