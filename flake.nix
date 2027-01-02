{
  description = "NixOS + nix-darwin configuration for a handful of personal hosts ";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
    rust-overlay = {
      url = "github:oxalica/rust-overlay";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    # Tracks nixpkgs-unstable for packages we want fresher than 26.11
    # (niri, zellij, pipewire). See `unstable-pkgs` consumers across
    # system/ and home/.
    nixpkgs-unstable.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    # Pinned nixos-26.11 stable input exclusively for maui (DEF-04 resolved).
    nixpkgs-maui.url = "github:NixOS/nixpkgs/nixos-26.11";
    # Pinned to nixos-25.05 solely to keep xdg-desktop-portal-gnome at
    # version 48.x. GNOME 49 added a hard requirement on
    # org.gnome.Mutter.ServiceChannel that the niri 26.04 in nixpkgs
    # doesn't yet expose, which sends the gnome portal into
    # "Non-compatible display server, exposing settings only" mode and
    # breaks ScreenCast/RemoteDesktop/Screenshot. Drop this input once
    # niri implements ServiceChannel.
    nixpkgs-gnome48.url = "github:NixOS/nixpkgs/nixos-25.05";

    home-manager = {
      url = "github:nix-community/home-manager/release-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # Snapshot channel: newest published Rex build. The lock pins one tarball.
    rex = {
      url = "https://pkgs.superlogical.com/rex/nix/snapshot.tar.gz";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    nix-darwin = {
      url = "github:nix-darwin/nix-darwin/nix-darwin-26.11";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    sops-nix = {
      url = "github:Mic92/sops-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    nix-index-database = {
      url = "github:nix-community/nix-index-database";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    disko = {
      url = "github:nix-community/disko";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    lanzaboote = {
      url = "github:nix-community/lanzaboote/v1.2.0";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    fulcrum-src = {
      url = "git+ssh://git@github-work/andrearagao/fulcrum.git?ref=main";
      flake = false;
    };
    # Release the workstation independently of the Parallels VM.
    fulcrum-workstation-src = {
      url = "git+ssh://git@github-work/andrearagao/fulcrum.git?ref=main";
      flake = false;
    };

    tyler = {
      url = "git+ssh://git@github-personal/andreaugustoaragao/tyler.git?ref=main";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.rust-overlay.follows = "rust-overlay";
    };

    gridshot = {
      url = "git+ssh://git@github-personal/andreaugustoaragao/gridshot.git?ref=main";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.rust-overlay.follows = "rust-overlay";
    };

    call-recorder = {
      url = "git+ssh://git@github-personal/andreaugustoaragao/call-recorder.git?ref=main";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    cursor-bridge = {
      url = "git+ssh://git@github-personal/andreaugustoaragao/cursor-bridge.git?ref=main";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    browser-task = {
      url = "git+ssh://git@github-personal/andreaugustoaragao/browser-task.git?ref=main";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    google-ws-tools = {
      url = "git+ssh://git@github-personal/andreaugustoaragao/google-ws-tools.git?ref=main";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    vereda-src = {
      url = "git+ssh://git@github-work/andrearagao/vereda.git?rev=b5bc04f148a402b0f2a340fb848b1f042aa83512";
      flake = false;
    };

    nixploit = {
      url = "github:manic-systems/nixploit";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    zmk-nix = {
      url = "github:lilyinstarlight/zmk-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

  };

  outputs =
    {
      self,
      nixpkgs,
      home-manager,
      nix-darwin,
      sops-nix,

      ...
    }@inputs:
    let
      metadata = builtins.fromTOML (builtins.readFile ./machines.toml);
      fulcrumInputFor =
        system: if system == "x86_64-linux" then "fulcrum-workstation-src" else "fulcrum-src";

      # Get username for the platform
      getUserName = user: _host: user.name;

      # Darwin-platform predicate. macOS hosts live under
      # /Users/<name> and are built with darwinSystem; everywhere else
      # we assume Linux and use nixosSystem.
      isDarwinPlatform = platform: platform == "aarch64-darwin" || platform == "x86_64-darwin";

      homePrefixFor = platform: if isDarwinPlatform platform then "/Users" else "/home";

      desktopShellFor =
        host:
        let
          shell = host.desktopShell or "components";
        in
        assert builtins.elem shell [
          "noctalia"
          "components"
        ];
        shell;

      # Set special args for each machine
      setSpecialArgs = host: {
        appearance = import ./home/appearance/palette.nix {
          inherit (nixpkgs) lib;
          colorScheme = host.colorScheme or "catppuccin";
        };
        # Shared alternate-nixpkgs instance, instantiated ONCE per host
        # eval and threaded to every consumer through specialArgs /
        # extraSpecialArgs. Modules must take `unstable-pkgs` as a
        # function argument instead of calling
        # `import inputs.nixpkgs-unstable { ... }` locally — each such
        # import re-evaluates the entire package set, and at one point
        # 15+ modules were paying that cost independently.
        unstable-pkgs = unstablePkgsBySystem.${host.platform};
        isWorkstation = host.profile == "workstation";
        isBuildWorker = host.profile == "worker";
        isCloudAgent = host.profile == "gcp-agent";
        # Branding follows ownership, independently of the hardware profile.
        isWorkMachine = host.isWorkMachine or false;
        # Opt-in isolation for fresh personal installations. Existing hosts
        # retain their mixed environment until explicitly migrated.
        personalOnly = host.personalOnly or false;
        isVm = builtins.elem host.profile [
          "vm"
          "kubernetes"
          "worker"
          "gcp-agent"
        ];
        isServer = builtins.elem host.profile [
          "server"
          "kubernetes"
          "gcp-agent"
          "maui"
        ];
        hostAddress = host.address or null;
        kubernetesVmAddress = metadata.machines.prl-k8s-vm.address;
        isDarwinHost = isDarwinPlatform host.platform;
        homePrefix = homePrefixFor host.platform;
        owner = metadata.user // {
          name = getUserName metadata.user host;
        };
        inherit (host) hostName stateVersion profile;
        # Optional wireless configuration
        wirelessInterface = host.wirelessInterface or null;
        # Optional bluetooth configuration
        bluetooth = host.bluetooth or false;
        # Optional lock screen configuration
        lockScreen = host.lockScreen or false;
        # Optional auto login configuration
        autoLogin = host.autoLogin or false;
        useNoctalia = desktopShellFor host == "noctalia";
        useFulcrumV2 = host.useFulcrumV2 or false;
        useTyler = host.useTyler or false;
        weatherLocation =
          host.weatherLocation or (metadata.user.weatherLocation or {
            autoLocate = false;
            latitude = 39.9403995;
            longitude = -105.0520800;
          }
          );
        fulcrumSourceInput = fulcrumInputFor host.platform;
        # Per-host connector name map. The DMS config (and anywhere else
        # this flake references monitor outputs by name) thinks in
        # canonical dp1/dp2 slots — landscape primary on the right,
        # portrait secondary on the left on the workstation. The Wayland
        # connector names are platform-dependent: bare-metal DP outputs
        # come up as DP-1/DP-2, while Parallels (and VMware) virtio_gpu
        # exposes Virtual-1/Virtual-2. Map them here so screenPreferences,
        # monitorWallpapers, etc. resolve to the right strings without
        # per-host branches downstream. Override in machines.toml if a
        # host needs different names (e.g. eDP-1 on a laptop).
        displays =
          host.displays or (
            if host.profile == "vm" then
              {
                dp1 = "Virtual-1";
                dp2 = "Virtual-2";
              }
            else
              {
                dp1 = "DP-1";
                dp2 = "DP-2";
              }
          );
        # Logical dimensions of the dp2 slot (the portrait/secondary
        # screen) in scaled pixels. Used by DMS to anchor desktop widgets
        # — the cava visualizer in particular has its rectangle computed
        # from these so it lands flush with the bottom edge on whatever
        # connector the slot resolves to. Workstation = Dell S2725QC
        # rotated 270° at scale 1.5 (3840x2160 → 1440x2560 portrait); VM
        # = Parallels Virtual-2 retina mode at scale 2.0 (3384x6016 →
        # 1692x3008). Override in machines.toml if the Parallels window
        # size or workstation monitor changes.
        dp2Dimensions =
          host.dp2Dimensions or (
            if host.profile == "vm" then
              {
                width = 1692;
                height = 3008;
              }
            else
              {
                width = 1440;
                height = 2560;
              }
          );
        # Optional homebrew casks / brews for Darwin hosts. Ignored on
        # Linux where the darwin/homebrew.nix module isn't imported.
        homebrewCasks = host.homebrewCasks or [ ];
        homebrewBrews = host.homebrewBrews or [ ];
        inherit inputs;
      };

      # Set Home Manager template (works for both NixOS and nix-darwin
      # since both expose `home-manager = { useUserPackages, useGlobalPkgs,
      # ... }` once the corresponding HM module is imported).
      setHomeManagerTemplate = host: {
        home-manager = {
          useUserPackages = true;
          useGlobalPkgs = true;
          extraSpecialArgs = setSpecialArgs host;
          users.${getUserName metadata.user host} = import ./home;
          backupFileExtension = "hm-backup";
        };
      };

      # Partition machines.toml entries by platform.
      machinesBy = pred: nixpkgs.lib.filterAttrs (_: host: pred host.platform) metadata.machines;
      linuxMachines = machinesBy (p: !isDarwinPlatform p);
      darwinMachines = machinesBy isDarwinPlatform;

      # Systems we expose `nix run .#<app>` on. Anything that can run
      # `nix run` from inside the flake checkout. Keep this list aligned
      # with the platforms in machines.toml.
      appSystems = [
        "aarch64-darwin"
        "x86_64-linux"
        "aarch64-linux"
      ];
      forEachAppSystem = nixpkgs.lib.genAttrs appSystems;
      unstablePkgsBySystem = forEachAppSystem (
        system:
        import inputs.nixpkgs-unstable {
          inherit system;
          config.allowUnfree = true;
          overlays = [ ];
        }
      );
      applicationPkgs = forEachAppSystem (
        system:
        import nixpkgs {
          inherit system;
          config.allowUnfree = true;
          overlays = [ inputs.rust-overlay.overlays.default ];
        }
      );

      privateSshInputs = [
        "fulcrum-src"
        "fulcrum-workstation-src"
        "tyler"
        "gridshot"
        "call-recorder"
        "cursor-bridge"
        "browser-task"
        "google-ws-tools"
      ];

      # Parameterize inputsSet so the `server-no-private-ssh` flake check can
      # re-evaluate production server hosts with all private SSH inputs poisoned.
      mkLinuxHost =
        inputsSet: machineName: host:
        (if host.profile == "maui" then inputsSet.nixpkgs-maui else inputsSet.nixpkgs).lib.nixosSystem {
          specialArgs = (setSpecialArgs host) // {
            inputs = inputsSet;
          };
          modules = [
            { nixpkgs.hostPlatform = host.platform; }
            (./hardware + "/${machineName}" + /hardware-configuration.nix)
          ]
          ++ (
            if host.profile == "maui" then
              [
                ./system/maui
                inputsSet.sops-nix.nixosModules.sops
                inputsSet.nixploit.nixosModules.default
              ]
            else if host.profile == "kubernetes" then
              [ ./system/kubernetes ]
            else if host.profile == "worker" then
              [
                ./system/build-worker
                inputsSet.sops-nix.nixosModules.sops
                { nixpkgs.overlays = [ inputsSet.rust-overlay.overlays.default ]; }
                inputsSet.home-manager.nixosModules.home-manager
                {
                  home-manager = {
                    useUserPackages = true;
                    useGlobalPkgs = true;
                    extraSpecialArgs = (setSpecialArgs host) // {
                      inputs = inputsSet;
                    };
                    users.${metadata.user.name} = import ./home/worker.nix;
                  };
                }
              ]
            else if host.profile == "gcp-agent" then
              [
                inputsSet.disko.nixosModules.disko
                { nixpkgs.overlays = [ inputsSet.rust-overlay.overlays.default ]; }
                ./system/gcp-agent
                inputsSet.nix-index-database.nixosModules.nix-index
                inputsSet.sops-nix.nixosModules.sops
                inputsSet.home-manager.nixosModules.home-manager
                {
                  home-manager = {
                    useUserPackages = true;
                    useGlobalPkgs = true;
                    extraSpecialArgs = (setSpecialArgs host) // {
                      inputs = inputsSet;
                    };
                    users.${metadata.user.name} = import ./home/gcp-agent.nix;
                    backupFileExtension = "hm-backup";
                  };
                }
              ]
            else if host.profile == "server" then
              [
                ./system
                inputsSet.nix-index-database.nixosModules.nix-index
                inputsSet.sops-nix.nixosModules.sops
                inputsSet.home-manager.nixosModules.home-manager
                {
                  home-manager = {
                    useUserPackages = true;
                    useGlobalPkgs = true;
                    extraSpecialArgs = (setSpecialArgs host) // {
                      inputs = inputsSet;
                    };
                    users.${metadata.user.name} = import ./home/server.nix;
                    backupFileExtension = "hm-backup";
                  };
                }
              ]
            else
              [
                {
                  nixpkgs.overlays = [
                    inputsSet.rust-overlay.overlays.default
                    # See nixpkgs-gnome48 input above for the why.
                    (_final: _prev: {
                      inherit (inputsSet.nixpkgs-gnome48.legacyPackages.${host.platform}) xdg-desktop-portal-gnome;
                    })
                  ];
                }
                # System configuration
                ./system
                # Prebuilt nix-index database for command-not-found lookup.
                inputsSet.nix-index-database.nixosModules.nix-index
                # Secrets management
                inputsSet.sops-nix.nixosModules.sops
                # Home Manager configuration
                inputsSet.home-manager.nixosModules.home-manager
                (setHomeManagerTemplate host)
              ]
              ++ nixpkgs.lib.optional (machineName == "workstation") inputsSet.lanzaboote.nixosModules.lanzaboote
              ++
                nixpkgs.lib.optional
                  (builtins.elem machineName [
                    "workstation"
                    "prl-dev-vm"
                  ])
                  {
                    home-manager.users.${metadata.user.name} = {
                      imports = [ inputsSet.rex.homeManagerModules.default ];
                      programs.rex.enable = true;
                      programs.rex.sshGuard = false;
                      services.rex.enable = true;
                    };
                  }
          );
        };
    in
    {
      # NixOS configurations for Linux machines
      nixosConfigurations = builtins.mapAttrs (mkLinuxHost inputs) linuxMachines;

      # nix-darwin configurations for macOS machines. The Darwin module
      # set (./darwin) is intentionally small: no boot/audio/wireless/
      # display-manager, and the home-manager module set under ./home
      # gates its Linux-only pieces on pkgs.stdenv.isLinux.
      darwinConfigurations =
        let
          base = builtins.mapAttrs (
            _machineName: host:
            nix-darwin.lib.darwinSystem {
              specialArgs = setSpecialArgs host;
              modules = [
                { nixpkgs.hostPlatform = host.platform; }
                {
                  nixpkgs.overlays = [
                    inputs.rust-overlay.overlays.default
                    # Upstream llama-cpp 1.0.0's Qwen3.6-27B quantization snapshot
                    # test fails on aarch64-darwin (56/57 pass), blocking whisper-cpp.
                    (_final: prev: {
                      llama-cpp = prev.llama-cpp.overrideAttrs (oldAttrs: {
                        disabledTests = (oldAttrs.disabledTests or [ ]) ++ [
                          "test-quant-type-selection"
                        ];
                      });
                    })
                  ];
                }
                ./darwin
                inputs.nix-index-database.darwinModules.nix-index
                sops-nix.darwinModules.sops
                home-manager.darwinModules.home-manager
                (setHomeManagerTemplate host)
                {
                  home-manager.users.${metadata.user.name} = {
                    imports = [ inputs.rex.homeManagerModules.default ];
                    programs.rex.enable = true;
                    programs.rex.sshGuard = false;
                  };
                }
              ];
            }
          ) darwinMachines;
        in
        # Convenience alias: darwin-rebuild with bare `--flake .` looks
        # up `darwinConfigurations.<hostname>`, and the macOS HostName
        # is pinned to IT's asset tag (G7CH2W2XYR), not the flake key
        # (mac-work). Expose both names so either invocation works.
        base // { G7CH2W2XYR = base.mac-work; };

      packages = forEachAppSystem (
        system:
        let
          pkgs = applicationPkgs.${system};
          agents = pkgs.callPackage ./pkgs/agent-binaries { };
          ubTools = pkgs.callPackage ./pkgs/ub-tools.nix { };
          umlViewer = pkgs.callPackage ./pkgs/uml-viewer.nix { };
          fulcrumSource = inputs.${fulcrumInputFor system};
        in
        {
          inherit (agents) codex pi cursor-agent;
          workstation-job = (pkgs.callPackage ./pkgs/workstation-jobs.nix { }).client;
          workstation-worker-enroll = (pkgs.callPackage ./pkgs/workstation-jobs.nix { }).enroll;
          browser-task = pkgs.callPackage ./pkgs/browser-task.nix {
            browser-task-unwrapped = inputs.browser-task.packages.${system}.browser-task;
          };
          dev-browser-mcp = pkgs.callPackage ./pkgs/dev-browser-mcp.nix {
            browser-task = self.packages.${system}.browser-task;
          };
          chat-send = inputs.google-ws-tools.lib.mkChatSend {
            inherit pkgs;
            browser-task = self.packages.${system}.browser-task;
          };
          email-send = inputs.google-ws-tools.lib.mkEmailSend {
            inherit pkgs;
            browser-task = self.packages.${system}.browser-task;
          };
          gws = inputs.google-ws-tools.lib.mkGws {
            inherit pkgs;
            browser-task = self.packages.${system}.browser-task;
          };
          herdr-agent-preview = pkgs.callPackage ./pkgs/herdr-agent-preview.nix { };
          rust-toolchain = pkgs.callPackage ./pkgs/rust-toolchain.nix { };
          pi-rs = pkgs.callPackage ./home/cli/pi-rs { };
          omp = pkgs.callPackage ./pkgs/omp.nix { };
          herdr = pkgs.callPackage ./pkgs/herdr.nix { };
          herdr-core = pkgs.callPackage ./pkgs/herdr-core.nix { };
          tern = pkgs.callPackage ./pkgs/tern.nix { };
          mr-boxington = pkgs.callPackage ./pkgs/mr-boxington.nix { };
          netwatch = pkgs.callPackage ./pkgs/netwatch.nix { };
          nix-flake-check = pkgs.callPackage ./pkgs/nix-flake-check.nix { };
          nix-hygiene = pkgs.callPackage ./pkgs/nix-hygiene.nix { };
          pi-race-bench = pkgs.callPackage ./pkgs/pi-race-bench.nix { };
          pi-usage-audit = pkgs.callPackage ./pkgs/pi-usage-audit { };
          repo-check = pkgs.callPackage ./pkgs/repo-check { };
          pi-wt = pkgs.callPackage ./pkgs/pi-wt.nix { };
          worktree-clean = pkgs.callPackage ./pkgs/worktree-clean.nix { };
          git-pre-push-guard = pkgs.callPackage ./pkgs/git-pre-push-guard.nix { };
          ship-tyler = pkgs.callPackage ./pkgs/ship-tyler.nix {
            git-pre-push-guard = self.packages.${system}.git-pre-push-guard;
          };
          t3-hygiene = pkgs.callPackage ./pkgs/t3-hygiene.nix { };
          flake-bump = pkgs.callPackage ./pkgs/flake-bump.nix { };
          hc-close-session = pkgs.callPackage ./pkgs/hc-close-session.nix { };
          herdr-mod-sync = pkgs.callPackage ./pkgs/herdr-mod-sync.nix { };
          tyler-config-parity = pkgs.callPackage ./pkgs/tyler-config-parity.nix { };
          darwin-nix-rebuild = pkgs.callPackage ./pkgs/darwin-nix-rebuild.nix { };
          local-decision-proxy = pkgs.callPackage ./pkgs/local-decision-proxy { };
          local-decision-ctl = pkgs.callPackage ./pkgs/local-decision-ctl { };
          t3-notify-grokbot = pkgs.callPackage ./pkgs/t3-notify-grokbot { };
          t3-question-hook = pkgs.callPackage ./pkgs/t3-question-hook { };
          uml-viewer = umlViewer;
          inherit (ubTools) crapper dryer mutator;
          ub-tools = pkgs.symlinkJoin {
            name = "ub-tools";
            paths = [
              ubTools.crapper
              ubTools.dryer
              ubTools.mutator
              umlViewer
            ];
          };
          graphify = pkgs.callPackage ./pkgs/graphify.nix { };
          glove80-zmk = pkgs.callPackage ./pkgs/glove80-zmk.nix {
            inherit (inputs.zmk-nix.lib.buildersFor pkgs) buildKeyboard;
          };
        }
        // nixpkgs.lib.optionalAttrs (nixpkgs.lib.hasSuffix "-linux" system) {
          wayland-screensaver = pkgs.callPackage ./pkgs/wayland-screensaver.nix { };
          vaultctl = inputs.nixpkgs-unstable.legacyPackages.${system}.callPackage ./pkgs/vaultctl.nix { };
          workstation-build-client-identity =
            (pkgs.callPackage ./pkgs/workstation-build-client-identity.nix { }).client;
          noctalia = pkgs.callPackage ./pkgs/noctalia.nix {
            inherit (inputs.nixpkgs-unstable.legacyPackages.${system}) noctalia;
          };
          browser-assist = pkgs.callPackage ./pkgs/browser-assist.nix {
            browser-task = self.packages.${system}.browser-task;
            zig = inputs.nixpkgs-unstable.legacyPackages.${system}.zig_0_17;
          };
          gruvbox-trial = pkgs.callPackage ./pkgs/gruvbox-trial.nix {
            noctalia = self.packages.${system}.noctalia;
          };
          herdr-app = pkgs.callPackage ./pkgs/herdr-app.nix { };
          orca-ide = pkgs.callPackage ./pkgs/orca-ide.nix { };
          pdfcraft = pkgs.callPackage ./pkgs/pdfcraft.nix { };
          terminal-browser = pkgs.callPackage ./pkgs/terminal-browser.nix { };
          grok-bot = pkgs.callPackage ./pkgs/grok-bot.nix { };
          folio = pkgs.callPackage ./pkgs/folio.nix { };
          vereda = pkgs.callPackage ./pkgs/vereda.nix {
            veredaSource = inputs.vereda-src;
            zig = inputs.nixpkgs-unstable.legacyPackages.${system}.zig_0_17;
          };
          vitals = pkgs.callPackage ./pkgs/vitals.nix { };
          fulcrum-vault-v2 = pkgs.callPackage ./pkgs/vault-v2.nix {
            src = fulcrumSource;
          };
          fulcrum-work-intake = pkgs.callPackage ./pkgs/fulcrum-work-intake.nix {
            src = fulcrumSource;
          };
          fulcrum-activate = pkgs.callPackage ./pkgs/fulcrum-activate.nix { };
          fulcrum-node-modules = pkgs.callPackage ./pkgs/fulcrum-node-modules.nix {
            src = fulcrumSource;
          };
          fulcrum-v2-web-node-modules = pkgs.callPackage ./pkgs/fulcrum-v2-web-node-modules.nix {
            src = fulcrumSource;
          };
          fulcrum-app = pkgs.callPackage ./pkgs/fulcrum-app.nix {
            src = fulcrumSource;
            sourceRevision = fulcrumSource.rev;
            fulcrumNodeModules = self.packages.${system}.fulcrum-node-modules;
            fulcrumV2WebNodeModules = self.packages.${system}.fulcrum-v2-web-node-modules;
          };
        }
        // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
          llama-cpp-rocm = pkgs.callPackage ./pkgs/llama-cpp-rocm.nix { };
          voxcpm2-rocm = pkgs.callPackage ./pkgs/voxcpm2-rocm.nix { };
          llama-token-alpha = pkgs.callPackage ./pkgs/llama-token-alpha.nix { };
          llama-feedback = import ./pkgs/llama-feedback.nix {
            router = self.packages.${system}.llama-token-alpha;
          };
          llm-stability = pkgs.callPackage ./pkgs/llm-stability { };
          strata = pkgs.callPackage ./pkgs/strata.nix { };
          workstation-rootful-docker-retire =
            pkgs.callPackage ./pkgs/workstation-rootful-docker-retire.nix
              { };
          workstation-k3s-retire = pkgs.callPackage ./pkgs/workstation-k3s-retire.nix {
            guestImage = self.nixosConfigurations.workstation-k8s-vm.config.system.build.kubernetesImage;
          };
          workstation-encrypt-migrate = pkgs.callPackage ./pkgs/workstation-encrypt-migrate.nix { };
          workstation-migration-iso =
            (nixpkgs.lib.nixosSystem {
              system = "x86_64-linux";
              modules = [ ./hardware/workstation/migration-iso.nix ];
            }).config.system.build.isoImage;
        }

      );

      devShells = forEachAppSystem (
        system:
        let
          pkgs = applicationPkgs.${system};
        in
        {
          pi-extensions = pkgs.mkShell {
            packages = [
              pkgs.nodejs_26
              pkgs.typescript
              pkgs.python3
            ];
            PI_EXTENSION_NODE_MODULES = "${(pkgs.callPackage ./pkgs/agent-binaries { }).pi}/lib/node_modules";
            PI_HUD_FONT_DIR = "${pkgs.nerd-fonts.fira-code}/share/fonts/truetype/NerdFonts/FiraCode";
          };
          rust-worker = pkgs.callPackage ./pkgs/rust-worker-shell.nix { };
        }
      );

      # Cross-host SSH bootstrap apps. Exposed on every system in appSystems
      # so the same `nix run .#peers-bootstrap` works from any host in
      # the set. The scripts are deliberately self-contained shell
      # applications — they only need git, openssh, and coreutils.
      apps = forEachAppSystem (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};

          # Generates ~/.ssh/id_ed25519_peers on the current host, drops
          # the pubkey into the flake at secrets/ssh_pubkeys/, scans the
          # host keys of well-known peers into secrets/ssh_host_keys/,
          # then commits and pushes. Idempotent: rerunning is a no-op if
          # nothing changed.
          peersBootstrap = pkgs.writeShellApplication {
            name = "peers-bootstrap";
            runtimeInputs = with pkgs; [
              openssh
              git
              coreutils
              gnused
              gawk
            ];
            text = ''
              set -euo pipefail

              log() { printf '[peers-bootstrap] %s\n' "$*" >&2; }

              FLAKE_DIR="$(git rev-parse --show-toplevel 2>/dev/null || true)"
              if [ -z "$FLAKE_DIR" ]; then
                log "error: not inside a git checkout. cd to the flake root first."
                exit 1
              fi

              raw_host="$(uname -n)"
              HOST="''${raw_host%%.*}"

              KEY="$HOME/.ssh/id_ed25519_peers"
              PUB="$KEY.pub"

              mkdir -p "$HOME/.ssh"
              chmod 700 "$HOME/.ssh"

              if [ ! -f "$KEY" ]; then
                log "generating ed25519 keypair at $KEY"
                ssh-keygen -t ed25519 -f "$KEY" -N "" -C "aragao@''${HOST}-peers"
              else
                log "keypair already exists at $KEY"
              fi

              DEST_PUB_DIR="$FLAKE_DIR/secrets/ssh_pubkeys"
              DEST_PUB="$DEST_PUB_DIR/''${HOST}_peers.pub"
              mkdir -p "$DEST_PUB_DIR"

              if ! cmp -s "$PUB" "$DEST_PUB" 2>/dev/null; then
                log "registering pubkey at secrets/ssh_pubkeys/''${HOST}_peers.pub"
                cp "$PUB" "$DEST_PUB"
              else
                log "pubkey already registered"
              fi

              # Pin well-known peers' host keys so StrictHostKeyChecking=yes
              # can be enforced without a TOFU first-connect window. Add
              # new peers to this list as they come online.
              DEST_HOST_DIR="$FLAKE_DIR/secrets/ssh_host_keys"
              mkdir -p "$DEST_HOST_DIR"

              # Each entry is "<hostname>=<address>". The hostname is what
              # we save the .pub under (and what ssh-config.nix prepends to
              # the known_hosts line). The address is what ssh-keyscan
              # actually connects to — using IPs sidesteps the Bonjour
              # dependency the rest of this flake used to lean on.
              KEYSCAN_TARGETS=( "prl-dev-vm=10.211.55.4" )
              for entry in "''${KEYSCAN_TARGETS[@]}"; do
                target_short="''${entry%%=*}"
                target="''${entry#*=}"
                host_file="$DEST_HOST_DIR/''${target_short}.pub"
                log "ssh-keyscan -t ed25519 $target  ($target_short)"
                if scan="$(ssh-keyscan -t ed25519 -T 5 "$target" 2>/dev/null || true)" && [ -n "$scan" ]; then
                  # ssh-keyscan emits BOTH a `# <host>:<port> SSH-2.0-...`
                  # banner comment and one or more key lines. Filter
                  # explicitly to lines whose second column begins with
                  # `ssh-` — the comment line has `# <host>:port ...`
                  # which doesn't match. Strip the leading hostname column
                  # so the file matches the bare-key format that the
                  # known_hosts assembler in home/cli/ssh-config.nix
                  # prepends `<host>,<host>.local ` to.
                  key_line="$(echo "$scan" | awk '$2 ~ /^ssh-/ { $1=""; sub(/^ /,""); print; exit }')"
                  if [ -n "$key_line" ] && [[ "$key_line" =~ ^ssh- ]]; then
                    echo "$key_line" > "$host_file"
                    log "  wrote secrets/ssh_host_keys/''${target_short}.pub"
                  else
                    log "  warning: keyscan returned no usable key (got: $scan)"
                  fi
                else
                  log "  warning: ssh-keyscan failed for $target (host unreachable?)"
                fi
              done

              cd "$FLAKE_DIR"
              git add secrets/ssh_pubkeys secrets/ssh_host_keys

              if git diff --cached --quiet; then
                log "no flake changes to commit"
              else
                log "committing"
                git commit -m "peers: bootstrap ''${HOST} pubkey + scanned hostkeys"
                log "pushing to origin/main"
                git push origin HEAD:main
              fi

              # Best-effort: load the key into the running agent so this
              # session can SSH immediately, without re-login / launchctl
              # kickstart. Harmless if no agent is running.
              if [ -n "''${SSH_AUTH_SOCK:-}" ]; then
                # Use a real if/else rather than the `A && B || C`
                # shorthand. writeShellApplication runs shellcheck on
                # the script body and flags the shorthand under SC2015,
                # because C runs when A is true but B fails — which
                # would silently misreport the agent state here.
                if ssh-add "$KEY" </dev/null 2>/dev/null; then
                  log "loaded key into running ssh-agent"
                else
                  log "note: ssh-add to agent failed (re-login to pick up)"
                fi
              fi

              cat >&2 <<EOF

              peers-bootstrap complete.

              Next steps:
                1. On the target host (e.g. prl-dev-vm):
                     cd ~/projects/personal/nix
                     git pull
                     nixos-rebuild --sudo switch --flake .#prl-dev-vm

                2. Back here, test:
                     ssh prl-dev-vm

                3. Once SSH works, fetch the kubeconfig:
                     nix run .#peers-kube-fetch -- prl-dev-vm
              EOF
            '';
          };

          # Imports embedded certificates from a peer's kubeconfig over SSH.
          # The remote host is untrusted: construct a minimal kubeconfig with
          # a locally chosen server and no executable plugins or local paths.
          # Writes ~/.kube/config-<host> atomically with mode 0600.
          # Also symlinks ~/.kube/config to point at the most
          # recently fetched cluster, making it kubectl's default with
          # no KUBECONFIG env var needed. Idempotent: re-run after k3s
          # reinstalls to refresh the cert.
          peersKubeFetch = pkgs.writeShellApplication {
            name = "peers-kube-fetch";
            runtimeInputs = with pkgs; [
              openssh
              coreutils
              (python3.withPackages (ps: [ ps.pyyaml ]))
            ];
            text = ''
              set -euo pipefail

              log() { printf '[peers-kube-fetch] %s\n' "$*" >&2; }

              host="''${1:-prl-dev-vm}"
              if [[ ! "$host" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]]; then
                log "expected an SSH host name or alias"
                exit 1
              fi
              kube_host="$host.local"
              ssh_args=()
              if [ "$host" = "prl-k8s-vm" ]; then
                kube_host="${metadata.machines.prl-k8s-vm.address}"
                # Also works before the desktop's SSH config is rebuilt.
                # Bootstrap known_hosts_k8s against the new VM's console.
                ssh_args=(
                  -o "HostName=$kube_host"
                  -o "HostKeyAlias=$host"
                  -o "User=${metadata.user.name}"
                  -o ForwardAgent=no
                  -o IdentitiesOnly=yes
                  -o StrictHostKeyChecking=yes
                  -o "UserKnownHostsFile=$HOME/.ssh/known_hosts_k8s"
                  -i "$HOME/.ssh/id_ed25519_peers"
                  -i "$HOME/.ssh/id_rsa_personal"
                )
              fi

              umask 077
              mkdir -p "$HOME/.kube"
              dest="$HOME/.kube/config-$host"
              default_link="$HOME/.kube/config"

              log "fetching and validating kubeconfig from $host"
              tmp="$(mktemp "$dest.tmp.XXXXXX")"
              trap 'rm -f "$tmp"' EXIT
              ssh -o BatchMode=yes "''${ssh_args[@]}" "$host" 'cat /etc/rancher/k3s/k3s.yaml' \
                | python3 ${./scripts/peers-kubeconfig.py} "$host" "https://$kube_host:6443" > "$tmp"
              mv -fT "$tmp" "$dest"
              trap - EXIT
              log "wrote $dest (mode 0600)"

              # Make this the kubectl default. Honor any existing
              # ~/.kube/config: if it's a regular file (manually managed),
              # back it up before replacing with our symlink. If it's
              # already a symlink to a different target, log and replace.
              # If it already points at our file, ln -sf is idempotent.
              if [ -e "$default_link" ] && [ ! -L "$default_link" ]; then
                backup="$default_link.bak-$(date +%Y%m%d-%H%M%S)"
                log "backing up existing $default_link -> $backup"
                mv "$default_link" "$backup"
              elif [ -L "$default_link" ]; then
                current_target="$(readlink "$default_link")"
                if [ "$current_target" != "$dest" ]; then
                  log "replacing default symlink (was: $current_target)"
                fi
              fi
              ln -sf "$dest" "$default_link"
              # SC2088: `~` inside double quotes is literal text, not
              # $HOME, so use $HOME explicitly. Bonus: the printed path
              # is the real one users can copy into other commands.
              log "$HOME/.kube/config -> $HOME/.kube/config-$host (current default)"
              log ""
              log "test with:"
              log "  kubectl get nodes"
              log "  kubectl config get-contexts    # should show '$host' marked *"
            '';
          };

          # Sets up a Docker context that targets a peer host's dockerd
          # over SSH (`docker host=ssh://<host>`), then marks it as the
          # active default. Mirrors the kubectl flow but uses Docker's
          # native context mechanism instead of a config file — no env
          # var, no daemon TCP socket, no TLS certs.
          #
          # Prerequisites (already met for prl-dev-vm via system/users.nix
          # + ssh.nix + virtualization.nix):
          #   - SSH works from this host to <host> as the local user
          #   - That user is in the `docker` group on <host>
          #   - dockerd is running on <host>
          #
          # Caveat: bind mounts (`docker run -v <path>:<dest>`) resolve
          # <path> on the SERVER (<host>), not on the client. Same
          # caveat that applies to any remote-Docker setup.
          peersDockerSetup = pkgs.writeShellApplication {
            name = "peers-docker-setup";
            runtimeInputs = with pkgs; [
              openssh
              docker-client
              coreutils
            ];
            text = ''
              set -euo pipefail

              log() { printf '[peers-docker-setup] %s\n' "$*" >&2; }

              host="''${1:-prl-dev-vm}"
              endpoint="ssh://$host"

              # Smoke-test the SSH+docker chain before mutating local
              # docker state. Fast failure with a clear message beats
              # creating a context that then errors at every `docker ps`.
              log "smoke-testing ssh $host docker version"
              if ! ssh -o BatchMode=yes "$host" 'docker version --format "{{.Server.Version}}"' >/dev/null 2>&1; then
                log "  FAILED. Check that:"
                log "    - ssh $host    works without a prompt"
                log "    - the remote user is in the docker group"
                log "    - dockerd is running on $host"
                exit 1
              fi
              log "  ok"

              # `docker context create` errors if the context exists;
              # `docker context update` errors if it doesn't. Pick the
              # right one so re-runs are idempotent.
              if docker context inspect "$host" >/dev/null 2>&1; then
                log "updating existing context: $host -> $endpoint"
                docker context update "$host" --docker "host=$endpoint" >/dev/null
              else
                log "creating context: $host -> $endpoint"
                docker context create "$host" --docker "host=$endpoint" >/dev/null
              fi

              log "setting $host as the active default context"
              docker context use "$host" >/dev/null

              log "verifying via local docker CLI"
              if docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
                remote_version="$(docker version --format '{{.Server.Version}}')"
                log "  ok — remote daemon version: $remote_version"
              else
                log "  warning: docker version against $host failed unexpectedly"
              fi

              log ""
              log "docker is now talking to $host. test with:"
              log "  docker ps"
              log "  docker context ls           # shows '$host' marked *"
              log ""
              log "to revert to local Docker (e.g. OrbStack on mac-work):"
              log "  docker context use default"
            '';
          };
        in
        {
          peers-bootstrap = {
            type = "app";
            program = "${peersBootstrap}/bin/peers-bootstrap";
            meta.description = "Generate the peer identity key, exchange host keys, and authorise this host on every other machine in the flake.";
          };
          peers-kube-fetch = {
            type = "app";
            program = "${peersKubeFetch}/bin/peers-kube-fetch";
            meta.description = "Fetch a remote host's k3s/kubectl kubeconfig over SSH and merge it into ~/.kube/config.";
          };
          peers-docker-setup = {
            type = "app";
            program = "${peersDockerSetup}/bin/peers-docker-setup";
            meta.description = "Configure a Docker context that talks to a remote host's Docker daemon over the peer SSH link.";
          };
          check = {
            type = "app";
            program = "${self.packages.${system}.repo-check}/bin/repo-check";
            meta.description = "Run fast repository checks, pi-extensions tests, or Nix builds.";
          };
          ship-tyler = {
            type = "app";
            program = "${self.packages.${system}.ship-tyler}/bin/ship-tyler";
            meta.description = "Verify and push Tyler, update Nix flake, switch workstation, recycle automation-personal, and run MCP smoke checks.";
          };
          t3-hygiene = {
            type = "app";
            program = "${self.packages.${system}.t3-hygiene}/bin/t3-hygiene";
            meta.description = "Read-only diagnostic for stuck T3 Code subtasks (>24h) and orphaned git worktrees.";
          };
        }
      );

      # `nix fmt` runs the RFC 166 formatter (nixfmt), matching the
      # AGENTS.md quality gate. Exposed for every system in appSystems.
      formatter = forEachAppSystem (system: nixpkgs.legacyPackages.${system}.nixfmt);

      # Run these checks locally with `nix flake check`.
      checks = forEachAppSystem (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          agents = pkgs.callPackage ./pkgs/agent-binaries { };
          extensionHome =
            if system == "x86_64-linux" then
              self.nixosConfigurations.workstation-worker.config.home-manager.users.aragao
            else if system == "aarch64-linux" then
              self.nixosConfigurations.prl-dev-vm.config.home-manager.users.aragao
            else
              self.darwinConfigurations.mac-work.config.home-manager.users.aragao;
          piManagedExtensions = extensionHome.my.agentHarness.piManagedExtensions;
        in
        {
          niri-session =
            pkgs.runCommand "check-niri-session"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.python3
                ];
              }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/system/niri-session.test.py
                touch "$out"
              '';
          display-manager =
            pkgs.runCommand "check-display-manager"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.python3
                ];
              }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/system/display-manager.test.py
                touch "$out"
              '';
          boot-desktop =
            if system == "x86_64-linux" then
              let
                cfg = self.nixosConfigurations.workstation.config;
                home = cfg.home-manager.users.aragao;
                env = cfg.systemd.services.home-manager-aragao.environment;
                darkman = home.services.darkman;
                dark = pkgs.writeShellScript "darkman-dark" darkman.darkModeScripts.gnome-color-scheme;
                light = pkgs.writeShellScript "darkman-light" darkman.lightModeScripts.gnome-color-scheme;
                schema = pkgs.gsettings-desktop-schemas;
                desktopGreeter = builtins.head (
                  builtins.filter (p: (p.name or "") == "desktop-greeter") cfg.environment.systemPackages
                );
                regreetStateArg =
                  cfg.systemd.tmpfiles.settings."11-regreet-default-session"."/var/lib/regreet/state.toml"."f+".argument;
                wsDisplays = metadata.machines.workstation.displays;
              in
              assert env.GIO_USE_VFS or null == "local";
              assert env.GVFS_DISABLE_FUSE or null == "1";
              assert cfg.systemd.services.greetd.serviceConfig.Type == "exec";
              assert cfg.boot.loader.systemd-boot.consoleMode == "max";
              assert builtins.elem "amdgpu" cfg.boot.initrd.kernelModules;
              assert builtins.elem "video=${wsDisplays.dp2}:panel_orientation=right_side_up"
                cfg.boot.kernelParams;
              assert builtins.elem "video=${wsDisplays.dp3}:panel_orientation=right_side_up"
                cfg.boot.kernelParams;
              assert
                !(builtins.any (p: nixpkgs.lib.hasPrefix "video=${wsDisplays.dp1}:" p) cfg.boot.kernelParams);
              assert cfg.services.displayManager.regreet.enable;
              assert builtins.elem "video" cfg.users.users.greeter.extraGroups;
              assert builtins.elem "render" cfg.users.users.greeter.extraGroups;
              assert (cfg.systemd.services."wpa_supplicant-wlp12s0".before or [ ]) == [ ];
              pkgs.runCommand "check-boot-desktop" { } ''
                export HOME="$TMPDIR/home" XDG_CONFIG_HOME="$TMPDIR/home/.config" XDG_RUNTIME_DIR="$TMPDIR/runtime"
                mkdir -p "$XDG_CONFIG_HOME" "$XDG_RUNTIME_DIR"
                export XDG_DATA_DIRS=${pkgs.dconf}/share
                gsettings=${pkgs.glib}/bin/gsettings
                expect() {
                  mode=$1
                  GSETTINGS_SCHEMA_DIR=${schema}/share/gsettings-schemas/${schema.name}/glib-2.0/schemas \
                    "$gsettings" get org.gnome.desktop.interface color-scheme > actual
                  printf "'prefer-%s'\n" "$mode" > expected
                  diff expected actual
                }
                export -f expect
                export gsettings
                ${pkgs.dbus}/bin/dbus-run-session --dbus-daemon=${pkgs.dbus}/bin/dbus-daemon \
                  --config-file=${pkgs.dbus}/share/dbus-1/session.conf -- \
                  ${pkgs.bash}/bin/bash -e -c '${dark}; expect dark; ${light}; expect light'
                lua_cfg="$(grep -o '/nix/store/[^ ]*-workstation-greeter-hyprland\.lua' ${desktopGreeter}/bin/desktop-greeter)"
                test -r "$lua_cfg"
                ${cfg.programs.hyprland.package}/bin/Hyprland --verify-config -c "$lua_cfg"
                ${pkgs.python3}/bin/python3 -c '
                  import tomllib
                  data = tomllib.loads(${builtins.toJSON regreetStateArg})
                  assert data["last_user"] == "aragao", data
                  assert data["user_to_last_sess"]["aragao"] == "Hyprland", data
                '
                touch "$out"
              ''
            else
              self.checks.x86_64-linux.boot-desktop;
          mcp-activation-settlement =
            if system == "x86_64-linux" then
              let
                testHome = "/tmp/hm-mcp-settlement-test";
                wsTest = self.nixosConfigurations.workstation.extendModules {
                  modules = [
                    (
                      { lib, ... }:
                      {
                        home-manager.users.aragao.home.homeDirectory = lib.mkForce testHome;
                      }
                    )
                  ];
                };
                wsHome = wsTest.config.home-manager.users.aragao;
                hookNames = [
                  "tylerBrowserMcpPrepare"
                  "vaultV2ClientsPrepare"
                  "cursorAtlassianMcpPrepare"
                  "piAtlassianMcpPrepare"
                  "codexConfig"
                  "ompConfig"
                  "vaultV2Clients"
                  "tylerBrowserMcp"
                  "cursorAtlassianMcp"
                  "piAtlassianMcp"
                ];
                sorted = home-manager.lib.hm.dag.topoSort wsHome.home.activation;
                orderedHooks = builtins.filter (item: builtins.elem item.name hookNames) (sorted.result or [ ]);
                vaultClientConfig = builtins.head (
                  builtins.filter (p: (p.pname or p.name or "") == "vault-v2-client-config") wsHome.home.packages
                );
                activationSlice = pkgs.writeShellScript "mcp-activation-slice" ''
                  set -euo pipefail
                  run() {
                    if [[ "''${1:-}" == "--silence" ]]; then
                      shift
                    fi
                    "$@"
                  }
                  ${pkgs.lib.concatMapStringsSep "\n" (item: item.data) orderedHooks}
                '';
              in
              assert sorted ? result;
              assert builtins.length orderedHooks == builtins.length hookNames;
              pkgs.runCommand "check-mcp-activation-settlement"
                {
                  nativeBuildInputs = [
                    pkgs.coreutils
                    pkgs.diffutils
                    pkgs.findutils
                    pkgs.jq
                  ];
                }
                ''
                  export HOME=${pkgs.lib.escapeShellArg testHome}
                  export XDG_CONFIG_HOME="$HOME/.config"
                  export XDG_DATA_HOME="$HOME/.local/share"
                  export XDG_STATE_HOME="$HOME/.local/state"
                  rm -rf "$HOME"
                  trap 'rm -rf "$HOME"' EXIT
                  mkdir -p "$HOME"

                  snapshot_state() {
                    find "$HOME" \( -type f -o -type l \) | sort | xargs -r stat -c '%n|%i|%Y:%y|%s'
                  }

                  # Boot 1: cold bootstrap runs all 10 MCP prepare/apply commands.
                  boot1="$(${activationSlice})"
                  [ "$(printf '%s\n' "$boot1" | jq -cs 'map(select(type == "object" and .version == 1)) | length')" -eq 10 ]

                  # Boot 2: converges cross-client timestamps after first apply.
                  ${activationSlice} >/dev/null
                  ${vaultClientConfig}/bin/vault-v2-client-config check >/dev/null
                  jq -e '.phase == "settled"' "$XDG_STATE_HOME/tyler-browser/registrations/activation.json" >/dev/null
                  jq -e '.phase == "settled"' "$XDG_STATE_HOME/cursor-atlassian/registrations/activation.json" >/dev/null
                  jq -e '.phase == "settled"' "$XDG_STATE_HOME/pi-atlassian/registrations/activation.json" >/dev/null

                  # Boot 3 & Boot 4: settled repeat boots must run 0 MCP commands and rewrite nothing.
                  snapshot_state > "$TMPDIR/state.before"
                  for boot in 3 4; do
                    boot_out="$(${activationSlice})"
                    if [ -n "$boot_out" ]; then
                      echo "mcp-activation-settlement: boot $boot unexpectedly ran activation commands:" >&2
                      printf '%s\n' "$boot_out" >&2
                      exit 1
                    fi
                    snapshot_state > "$TMPDIR/state.after"
                    diff -u "$TMPDIR/state.before" "$TMPDIR/state.after"
                  done

                  # Drift in a shared target invalidates and re-settles while preserving user edits.
                  jq '.mcpServers.custom = {"command": "echo", "args": ["ok"]}' \
                    "$HOME/.cursor/mcp.json" > "$TMPDIR/cursor.mcp.json"
                  mv "$TMPDIR/cursor.mcp.json" "$HOME/.cursor/mcp.json"

                  boot5="$(${activationSlice})"
                  [ "$(printf '%s\n' "$boot5" | jq -cs 'map(select(type == "object" and .version == 1)) | length')" -gt 0 ]
                  ${vaultClientConfig}/bin/vault-v2-client-config check >/dev/null
                  jq -e '.phase == "settled"' "$XDG_STATE_HOME/tyler-browser/registrations/activation.json" >/dev/null
                  jq -e '.phase == "settled"' "$XDG_STATE_HOME/cursor-atlassian/registrations/activation.json" >/dev/null
                  jq -e '.phase == "settled"' "$XDG_STATE_HOME/pi-atlassian/registrations/activation.json" >/dev/null
                  jq -e '.mcpServers.custom.command == "echo" and .mcpServers."shared-vault" and .mcpServers."ai-task-scheduler" and .mcpServers.tyler and .mcpServers.atlassian.url == "https://mcp.atlassian.com/v2/mcp"' \
                    "$HOME/.cursor/mcp.json" >/dev/null
                  jq -e '.mcpServers.atlassian.url == "https://mcp.atlassian.com/v2/mcp"' \
                    "$HOME/.pi/agent/mcp.json" >/dev/null

                  snapshot_state > "$TMPDIR/state.resettled"
                  boot6="$(${activationSlice})"
                  if [ -n "$boot6" ]; then
                    echo "mcp-activation-settlement: boot 6 unexpectedly ran activation commands after re-settlement:" >&2
                    printf '%s\n' "$boot6" >&2
                    exit 1
                  fi
                  snapshot_state > "$TMPDIR/state.after_resettle"
                  diff -u "$TMPDIR/state.resettled" "$TMPDIR/state.after_resettle"

                  touch "$out"
                ''
            else
              self.checks.x86_64-linux.mcp-activation-settlement;
          dev-browser-mcp = self.packages.${system}.browser-task.tests.protocol;
          browser-task-failures = self.packages.${system}.browser-task.tests.failure-modes;
          pi-task =
            pkgs.runCommand "check-pi-task-launcher"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.python3
                ];
              }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/cli/pi-task.test.py
                touch "$out"
              '';
          pi-models-activation = pkgs.runCommand "check-pi-models-activation" { } ''
            PYTHONDONTWRITEBYTECODE=1 ${pkgs.python3}/bin/python3 ${self.outPath}/home/cli/pi-models-activation.test.py
            touch "$out"
          '';
          pi-lifecycle-sampler = pkgs.runCommand "check-pi-lifecycle-sampler" { } ''
            PYTHONDONTWRITEBYTECODE=1 ${pkgs.python3}/bin/python3 ${self.outPath}/home/cli/pi-lifecycle-sampler.test.py
            touch "$out"
          '';
          pi-extensions =
            pkgs.runCommand "check-pi-extensions"
              (
                {
                  nativeBuildInputs = [
                    pkgs.nodejs_26
                    pkgs.typescript
                    pkgs.python3
                    pkgs.gnupg
                    pkgs.git
                  ];
                  PI_EXTENSION_NODE_MODULES = "${agents.pi}/lib/node_modules";
                  PI_MANAGED_EXTENSIONS = piManagedExtensions;
                  PI_WEB_FETCH_EXTENSION = pkgs.callPackage ./home/cli/pi-extensions/web-fetch {
                    piRs = self.packages.${system}.pi-rs;
                  };
                  PI_RS_BIN = "${self.packages.${system}.pi-rs}/bin/pi-rs";
                  PI_HUD_FONT_DIR = "${pkgs.nerd-fonts.fira-code}/share/fonts/truetype/NerdFonts/FiraCode";
                }
                // nixpkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
                  PI_ELEVATE_ASKPASS_BIN = "${pkgs.callPackage ./pkgs/pi-elevate { }}/bin/pi-elevate-askpass";
                }
              )
              ''
                node --input-type=module - ${self.outPath}/home/cli/tsconfig.json ${self.outPath}/home/cli "$PI_EXTENSION_NODE_MODULES" <<'JS'
                import fs from "node:fs";
                const [tsconfigPath, srcDir, nodeModules] = process.argv.slice(2);
                const base = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
                base.compilerOptions.paths = {
                  "typebox/value": [`''${nodeModules}/typebox/build/value/index.d.mts`],
                  "*": [`''${nodeModules}/*`],
                };
                base.compilerOptions.typeRoots = [`''${nodeModules}/@types`];
                if (Array.isArray(base.files)) {
                  base.files = base.files.map((f) => `''${srcDir}/''${f}`);
                }
                if (Array.isArray(base.include)) {
                  base.include = base.include.map((f) => `''${srcDir}/''${f}`);
                }
                if (Array.isArray(base.exclude)) {
                  base.exclude = base.exclude.map((f) => `''${srcDir}/''${f}`);
                }
                fs.writeFileSync("tsconfig.source.json", JSON.stringify(base));
                JS
                tsc -p tsconfig.source.json --noEmit
                tsc -p "$PI_MANAGED_EXTENSIONS/tsconfig.json" --noEmit
                node --input-type=module - "$PI_EXTENSION_NODE_MODULES" "$PI_MANAGED_EXTENSIONS" <<'JS'
                import assert from "node:assert/strict";
                import cp from "node:child_process";
                import { syncBuiltinESMExports } from "node:module";
                import { access, mkdir, readdir, symlink, realpath } from "node:fs/promises";
                import { join } from "node:path";
                import { pathToFileURL } from "node:url";
                const [modules, bundle] = process.argv.slice(2);
                let spawns = 0;
                const original = cp.spawn;
                cp.spawn = () => { spawns++; throw new Error("Factory load must not spawn children"); };
                syncBuiltinESMExports();
                try {
                  const { loadExtensions } = await import(pathToFileURL(join(modules, "@earendil-works/pi-coding-agent/dist/core/extensions/loader.js")));
                  const names = (await readdir(bundle))
                    .filter(entry => entry.endsWith(".ts"))
                    .map(entry => entry.slice(0, -3))
                    .sort();
                  await mkdir("ext-links");
                  const paths = [];
                  for (const name of names) {
                    const path = join(process.cwd(), "ext-links", name + ".ts");
                    await symlink(join(bundle, name + ".ts"), path); paths.push(path);
                    assert.equal(await realpath(path), join(bundle, name + ".ts"));
                  }
                  const result = await loadExtensions(paths, process.cwd());
                  assert.deepEqual(result.errors, []);
                  assert.equal(result.extensions.length, names.length);
                  const tools = result.extensions.flatMap(extension => [...extension.tools.keys()]).sort();
                  assert.deepEqual(tools, ["ask_user", "ast_edit", "ast_grep", "code_search", "code_summary", "context7", "decision_classify", "decision_locate", "edit", "lsp", "nixos", "session_search"]);
                  // Verify co-located directory extensions resolve ../lib/* via symlinks with zero spawns.
                  const entries = await readdir(bundle, { withFileTypes: true });
                  const dirExts = [];
                  for (const entry of entries) {
                    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
                    try {
                      await access(join(bundle, entry.name, "index.ts"));
                      dirExts.push(entry.name);
                    } catch {}
                  }
                  dirExts.sort();
                  assert(dirExts.length > 0, "Expected at least one directory extension in bundle");
                  for (const dirExt of dirExts) {
                    const linkPath = join(process.cwd(), "ext-links", dirExt);
                    await symlink(join(bundle, dirExt), linkPath);
                    const dirRes = await loadExtensions([join(linkPath, "index.ts")], process.cwd());
                    assert.deepEqual(dirRes.errors, [], "Failed loading bundled " + dirExt);
                    assert.equal(dirRes.extensions.length, 1);
                  }
                  assert.equal(spawns, 0);
                  console.log(JSON.stringify({ check: "A3b", bundle, loaded: names, registered: tools, spawns }));
                } finally { cp.spawn = original; syncBuiltinESMExports(); }
                JS
                mapfile -t pi_ext_tests < <(
                  {
                    printf '%s\n' "${self.outPath}/home/cli/pi-extensions-lifecycle.test.ts"
                    find "${self.outPath}/home/cli/pi-extensions" -name '*.test.ts' -not -path '*/node_modules/*'
                  } | sort -u
                )
                test "''${#pi_ext_tests[@]}" -gt 0
                for t in "''${pi_ext_tests[@]}"; do
                  node --experimental-strip-types --test "$t"
                done
                touch "$out"
              '';
          retire-hm-backups =
            let
              retireScript = import ./home/cli/retire-hm-backups.nix { inherit pkgs; };
              fakeStoreTarget = pkgs.writeTextDir "SKILL.md" "managed";
              fakeStoreFile = pkgs.writeText "managed.js" "// managed";
            in
            pkgs.runCommand "check-retire-hm-backups" { } ''
              set -euo pipefail
              tmp="$(mktemp -d)"
              trap 'rm -rf "$tmp"' EXIT

              # Missing root exits cleanly.
              ${retireScript} "$tmp/missing" "$tmp/archive"

              root="$tmp/root"
              archive="$tmp/archive"
              mkdir -p "$root/rex.hm-backup" "$root/user-dir" "$root/user-dir.hm-backup"

              # 1. Store-symlinked directory + .hm-backup dir -> retired.
              ln -s "${fakeStoreTarget}" "$root/rex"
              printf 'old skill\n' > "$root/rex.hm-backup/SKILL.md"

              # 2. Store-symlinked file + .hm-backup file -> retired.
              ln -s "${fakeStoreFile}" "$root/herdr-preview.js"
              printf 'old preview\n' > "$root/herdr-preview.js.hm-backup"

              # 3. Orphaned .hm-backup with no canonical sibling -> retired.
              printf 'orphaned\n' > "$root/agent-hub.ts.hm-backup"

              # 4. User-owned non-store canonical + .hm-backup -> untouched.
              printf 'keep\n' > "$root/user-dir/SKILL.md"
              printf 'keep backup\n' > "$root/user-dir.hm-backup/SKILL.md"

              ${retireScript} "$root" "$archive"

              test ! -e "$root/rex.hm-backup"
              test ! -e "$root/herdr-preview.js.hm-backup"
              test ! -e "$root/agent-hub.ts.hm-backup"
              test -L "$root/rex"
              test -L "$root/herdr-preview.js"
              test -f "$root/user-dir.hm-backup/SKILL.md"

              test -f "$archive/rex"/backup.*/backup/SKILL.md
              test -f "$archive/herdr-preview.js"/backup.*/backup
              test -f "$archive/agent-hub.ts"/backup.*/backup
              test ! -e "$archive/user-dir"

              # Idempotent second run.
              ${retireScript} "$root" "$archive"
              test -f "$root/user-dir.hm-backup/SKILL.md"
              touch "$out"
            '';
          omp-elevate =
            pkgs.runCommand "check-omp-elevate"
              (
                {
                  nativeBuildInputs = [
                    pkgs.nodejs_26
                  ]
                  ++ nixpkgs.lib.optionals (system == "x86_64-linux") [ pkgs.patchelf ];
                }
                // nixpkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
                  PI_ELEVATE_ASKPASS_BIN = "${pkgs.callPackage ./pkgs/pi-elevate { }}/bin/pi-elevate-askpass";
                }
              )
              ''
                ${nixpkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
                  # Guardrail: omp must not be wrapped in buildFHSEnv/bwrap (which sets NoNewPrivs=1 and breaks setuid sudo).
                  omp_bin="${self.packages.${system}.omp}/bin/omp"
                  if grep -qa 'bwrap' "$omp_bin"; then
                    echo "omp must not use bwrap/buildFHSEnv" >&2
                    exit 1
                  fi
                  ${
                    if system == "aarch64-linux" then
                      ''
                        omp_elf="${self.packages.${system}.omp}/libexec/omp"
                        ${pkgs.python3}/bin/python3 -c '
                        import sys
                        with open(sys.argv[1], "rb") as f:
                            magic = f.read(4)
                        assert magic == b"\x7fELF", f"omp libexec target must be an ELF binary (got {magic!r})"
                        ' "$omp_elf"
                        libpath_line="$(grep -F -- 'LD_LIBRARY_PATH=' "$omp_bin")"
                        for libname in gcc alsa-lib libpulseaudio zlib; do
                          case "$libpath_line" in
                            *"$libname"*) ;;
                            *)
                              echo "omp LD_LIBRARY_PATH missing $libname: $libpath_line" >&2
                              exit 1
                              ;;
                          esac
                        done
                        "$omp_bin" --version >/dev/null
                        exec_path="$(BUN_BE_BUN=1 "$omp_bin" -e 'console.log(process.execPath)')"
                        test "$exec_path" = "$omp_elf"
                      ''
                    else
                      ''
                        ${pkgs.python3}/bin/python3 -c '
                        import sys
                        with open(sys.argv[1], "rb") as f:
                            magic = f.read(4)
                        assert magic == b"\x7fELF", f"omp must be an ELF binary, not a wrapper script (got {magic!r})"
                        ' "$omp_bin"
                        rpath="$(patchelf --print-rpath "$omp_bin")"
                        for libname in gcc alsa-lib libpulseaudio zlib; do
                          case "$rpath" in
                            *"$libname"*) ;;
                            *)
                              echo "omp RPATH missing $libname: $rpath" >&2
                              exit 1
                              ;;
                          esac
                        done
                      ''
                  }
                ''}
                node --experimental-strip-types --test ${self.outPath}/home/cli/omp-extensions/elevate/elevate.test.ts
                touch "$out"
              '';
          omp-gpg-unlock =
            pkgs.runCommand "check-omp-gpg-unlock"
              {
                nativeBuildInputs = [
                  pkgs.nodejs_26
                  pkgs.gnupg
                  pkgs.git
                ];
              }
              ''
                node --experimental-strip-types --test ${self.outPath}/home/cli/omp-extensions/gpg-unlock/gpg-unlock.test.ts
                touch "$out"
              '';
          omp-tern-hud =
            pkgs.runCommand "check-omp-tern-hud"
              {
                nativeBuildInputs = [
                  pkgs.nodejs_26
                ];
              }
              ''
                node --experimental-strip-types --test ${self.outPath}/home/cli/omp-extensions/tern-hud/tern-hud.test.ts
                touch "$out"
              '';
          omp-orchestrator =
            let
              ompOrchestratorExt = pkgs.runCommand "omp-orchestrator-check-ext" { } ''
                cp -r ${./home/cli/omp-extensions/orchestrator} "$out"
                chmod -R u+w "$out"
                rm -f "$out"/*.test.ts
                for f in protocol.ts evidence.ts policy.ts check-read.ts check-deployment.ts; do
                  cp "${./home/cli/pi-extensions/orchestrator}/$f" "$out/$f"
                  chmod u+w "$out/$f"
                done
                substituteInPlace "$out/protocol.ts" \
                  --replace-fail 'import type { ToolAnnotations } from "@earendil-works/pi-coding-agent";' \
                  'export interface ToolAnnotations { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; }'
                substituteInPlace "$out/index.ts" "$out/ui.ts" \
                  --replace-fail "../../pi-extensions/orchestrator/" "./"
              '';
            in
            pkgs.runCommand "check-omp-orchestrator"
              {
                nativeBuildInputs = [
                  pkgs.nodejs_26
                  pkgs.typescript
                ];
                PI_EXTENSION_NODE_MODULES = "${agents.pi}/lib/node_modules";
                OMP_BIN = "${self.packages.${system}.omp}/bin/omp";
                OMP_ORCHESTRATOR_EXT = "${ompOrchestratorExt}/index.ts";
              }
              ''
                node --experimental-strip-types --test ${self.outPath}/home/cli/omp-extensions/orchestrator/orchestrator.test.ts
                node --experimental-strip-types --test ${self.outPath}/home/cli/omp-extensions/orchestrator/transport.test.ts
                cat > omp-ambient.d.ts <<'EOF'
                declare module "@earendil-works/pi-coding-agent" {
                  export interface ToolAnnotations {
                    readOnlyHint?: boolean;
                    destructiveHint?: boolean;
                    idempotentHint?: boolean;
                    openWorldHint?: boolean;
                  }
                }
                declare module "@oh-my-pi/pi-coding-agent" {
                  export interface ExtensionContext {
                    cwd: string;
                    mode: string;
                    hasUI: boolean;
                    model?: { provider: string; id: string; api?: string };
                    agent?: { kind: "main" | "sub"; id: string; name: string; depth: number; parentId?: string };
                    sessionModes?: { getState(): { plan?: string } };
                    models?: {
                      resolve(spec: string): { provider: string; id: string; api?: string } | undefined;
                      current(): { provider: string; id: string; api?: string } | undefined;
                    };
                    modelRegistry?: {
                      find(provider: string, id: string): { provider: string; id: string; api?: string } | undefined;
                    };
                    sessionManager: {
                      getBranch(): Array<{ type: string; customType?: string; data?: unknown; message?: Record<string, unknown> }>;
                    };
                    isIdle(): boolean;
                    hasPendingMessages(): boolean;
                    ui: {
                      notify(msg: string, level?: string): void;
                      setStatus(key: string, value: string | undefined): void;
                    };
                  }
                  export interface ExtensionAPI {
                    appendEntry(customType: string, data: unknown): void;
                    sendMessage(payload: Record<string, unknown>, options?: Record<string, unknown>): void;
                    getActiveTools(): string[];
                    setActiveTools(tools: string[]): Promise<void>;
                    setModel(model: unknown): Promise<void>;
                    getThinkingLevel(): string | undefined;
                    setThinkingLevel(level: string): void;
                    registerMessageRenderer(customType: string, renderer: (message: unknown, options: unknown, theme: unknown) => unknown): void;
                    registerTool(spec: {
                      name: string;
                      label: string;
                      description: string;
                      parameters: unknown;
                      defaultInactive?: boolean;
                      renderCall?: (args: unknown, options: unknown, theme: unknown) => unknown;
                      renderResult?: (result: unknown, options: unknown, theme: unknown) => unknown;
                      execute(toolCallId: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: ExtensionContext): Promise<unknown>;
                    }): void;
                    registerCommand(name: string, spec: {
                      description: string;
                      getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }>;
                      handler(args: string, ctx: ExtensionContext): Promise<void> | void;
                    }): void;
                    on(event: "before_agent_start", handler: (event: { reason: "prompt" | "revive"; systemPrompt: string[] }, ctx: ExtensionContext) => { systemPrompt?: string[] } | void | Promise<{ systemPrompt?: string[] } | void>): void;
                    on(event: "session_stop", handler: (event: { last_assistant_message?: { role: string; stopReason?: string; provider?: string; model?: string; errorStatus?: number } }, ctx: ExtensionContext) => unknown): void;
                    on<E extends string>(event: E extends "before_agent_start" | "session_stop" ? never : E, handler: (event: any, ctx: ExtensionContext) => unknown): void;
                  }
                }
                EOF
                cat > tsconfig.omp.json <<EOF
                {
                  "compilerOptions": {
                    "target": "ES2024",
                    "module": "ESNext",
                    "moduleResolution": "bundler",
                    "allowImportingTsExtensions": true,
                    "strict": true,
                    "noImplicitAny": true,
                    "noEmit": true,
                    "skipLibCheck": true,
                    "types": ["node"],
                    "typeRoots": ["$PI_EXTENSION_NODE_MODULES/@types"]
                  },
                  "files": [
                    "omp-ambient.d.ts",
                    "${self.outPath}/home/cli/pi-extensions/orchestrator/check-read.ts",
                    "${self.outPath}/home/cli/pi-extensions/orchestrator/check-deployment.ts",
                    "${self.outPath}/home/cli/pi-extensions/orchestrator/protocol.ts",
                    "${self.outPath}/home/cli/pi-extensions/orchestrator/evidence.ts",
                    "${self.outPath}/home/cli/pi-extensions/orchestrator/policy.ts",
                    "${self.outPath}/home/cli/omp-extensions/orchestrator/pair.ts",
                    "${self.outPath}/home/cli/omp-extensions/orchestrator/ui.ts",
                    "${self.outPath}/home/cli/omp-extensions/orchestrator/index.ts",
                    "${self.outPath}/home/cli/omp-extensions/orchestrator/orchestrator.test.ts",
                    "${self.outPath}/home/cli/omp-extensions/orchestrator/transport.test.ts"
                  ]
                }
                EOF
                tsc -p tsconfig.omp.json --noEmit
                touch "$out"
              '';
          omp-outline =
            pkgs.runCommand "check-omp-outline"
              {
                nativeBuildInputs = [
                  pkgs.nodejs_26
                  pkgs.typescript
                ];
                PI_EXTENSION_NODE_MODULES = "${agents.pi}/lib/node_modules";
              }
              ''
                node --experimental-strip-types --test ${self.outPath}/home/cli/omp-extensions/outline/outline.test.ts
                cat > omp-ambient.d.ts <<'EOF'
                declare module "@oh-my-pi/pi-ai" {
                  export function completeSimple(model: unknown, context: unknown, options?: Record<string, unknown>): Promise<unknown>;
                }
                declare module "@oh-my-pi/pi-tui" {
                  export function onCleanup(fn: () => void): void;
                  export function signal<T>(initial: T): { (): T; set(next: T): void };
                  export namespace JSX {
                    type Element = unknown;
                    interface IntrinsicElements { [elemName: string]: Record<string, unknown>; }
                  }
                }
                declare module "@oh-my-pi/pi-tui/jsx-runtime" {
                  export function jsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown;
                  export function jsxs(type: unknown, props: Record<string, unknown>, key?: unknown): unknown;
                  export const Fragment: unique symbol;
                  export namespace JSX {
                    type Element = unknown;
                    interface IntrinsicElements { [elemName: string]: Record<string, unknown>; }
                  }
                }
                declare module "@oh-my-pi/pi-coding-agent" {
                  export interface ExtensionUiHost {
                    size?(): { columns: number; rows: number };
                    requestRender?(): void;
                  }
                  export interface ExtensionContext {
                    cwd: string;
                    mode: string;
                    hasUI: boolean;
                    agent?: { kind: "main" | "sub"; id: string; name: string; depth: number; parentId?: string };
                    isIdle(): boolean;
                    ui: {
                      custom<T>(factory: (uiHost: ExtensionUiHost, theme: unknown, kb: unknown, done: (v: T) => void) => unknown, opts?: Record<string, unknown>): Promise<T>;
                      notify(msg: string, level?: string): void;
                    };
                  }
                  export interface ExtensionCommandContext extends ExtensionContext {
                    navigateTree(targetId: string, options?: { summarize?: boolean }): Promise<unknown>;
                  }
                  export interface ExtensionAPI {
                    appendEntry(customType: string, data: unknown): void;
                    registerShortcut(chord: string, spec: { description: string; handler(ctx: ExtensionContext): Promise<void> | void }): void;
                    registerCommand(name: string, spec: { description: string; handler(args: string, ctx: ExtensionCommandContext): Promise<void> | void }): void;
                    on(event: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown): void;
                  }
                }
                EOF
                cat > tsconfig.omp.json <<EOF
                {
                  "compilerOptions": {
                    "target": "ES2024",
                    "module": "ESNext",
                    "moduleResolution": "bundler",
                    "jsx": "react-jsx",
                    "jsxImportSource": "@oh-my-pi/pi-tui",
                    "allowImportingTsExtensions": true,
                    "strict": true,
                    "noImplicitAny": true,
                    "noEmit": true,
                    "skipLibCheck": true,
                    "types": ["node"],
                    "typeRoots": ["$PI_EXTENSION_NODE_MODULES/@types"]
                  },
                  "files": [
                    "omp-ambient.d.ts",
                    "${self.outPath}/home/cli/outline-ext/model.ts",
                    "${self.outPath}/home/cli/outline-ext/host.ts",
                    "${self.outPath}/home/cli/omp-extensions/outline/controller.ts",
                    "${self.outPath}/home/cli/omp-extensions/outline/overlay.tsx",
                    "${self.outPath}/home/cli/omp-extensions/outline/runtime.ts",
                    "${self.outPath}/home/cli/omp-extensions/outline/index.ts",
                    "${self.outPath}/home/cli/omp-extensions/outline/outline.test.ts"
                  ]
                }
                EOF
                tsc -p tsconfig.omp.json --noEmit
                touch "$out"
              '';
          tyler-vault-ext =
            pkgs.runCommand "check-tyler-vault-ext"
              {
                nativeBuildInputs = [
                  pkgs.nodejs_26
                  pkgs.typescript
                ];
                PI_EXTENSION_NODE_MODULES = "${agents.pi}/lib/node_modules";
              }
              ''
                set -euo pipefail
                tyler_vault_test_dirs=(
                  "${self.outPath}/home/cli/tyler-vault-ext"
                  "${self.outPath}/home/cli/omp-extensions/tyler-vault"
                )
                for dir in "''${tyler_vault_test_dirs[@]}"; do
                  if [ ! -d "$dir" ]; then
                    echo "ERROR: missing tyler-vault test directory: $dir" >&2
                    exit 1
                  fi
                done
                tyler_vault_tests_raw="$(
                  {
                    find "${self.outPath}/home/cli/tyler-vault-ext" -name '*.test.ts' -not -path '*/node_modules/*'
                    find "${self.outPath}/home/cli/omp-extensions/tyler-vault" -name '*.test.ts' -not -path '*/node_modules/*'
                  } | sort -u
                )"
                mapfile -t tyler_vault_tests <<<"$tyler_vault_tests_raw"
                test "''${#tyler_vault_tests[@]}" -gt 0 && test -n "''${tyler_vault_tests[0]}"
                for t in "''${tyler_vault_tests[@]}"; do
                  node --experimental-strip-types --test "$t"
                done
                cat > omp-ambient.d.ts <<'EOF'
                declare module "@oh-my-pi/pi-tui" {
                  export function onCleanup(fn: () => void): void;
                  export function signal<T>(initial: T): { (): T; set(next: T): void };
                  export namespace JSX {
                    type Element = unknown;
                    interface IntrinsicElements { [elemName: string]: Record<string, unknown>; }
                  }
                }
                declare module "@oh-my-pi/pi-tui/jsx-runtime" {
                  export function jsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown;
                  export function jsxs(type: unknown, props: Record<string, unknown>, key?: unknown): unknown;
                  export const Fragment: unique symbol;
                  export namespace JSX {
                    type Element = unknown;
                    interface IntrinsicElements { [elemName: string]: Record<string, unknown>; }
                  }
                }
                declare module "@oh-my-pi/pi-coding-agent" {
                  export interface AgentToolResult<T = unknown> {
                    content: Array<{ type: string; text?: string }>;
                    details?: T;
                    isError?: boolean;
                  }
                  export interface ExtensionUiHost {
                    size(): { columns: number; rows: number };
                  }
                  export interface ExtensionContext {
                    cwd: string;
                    mode: string;
                    hasUI: boolean;
                    ui: {
                      custom<T>(factory: (uiHost: ExtensionUiHost, theme: unknown, kb: unknown, done: (v: T) => void) => unknown, opts?: Record<string, unknown>): Promise<T>;
                      notify(msg: string, level?: string): void;
                    };
                  }
                  export interface ExtensionAPI {
                    zod: {
                      object(shape: Record<string, unknown>): unknown;
                      enum(values: readonly [string, ...string[]]): { optional(): unknown };
                      string(): { max(n: number): { optional(): unknown } };
                      record(key: unknown, val: unknown): { optional(): unknown };
                      unknown(): unknown;
                    };
                    registerTool(spec: {
                      name: string;
                      label: string;
                      loadMode?: string;
                      description: string;
                      parameters: unknown;
                      execute(id: string, params: Record<string, any>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext): Promise<AgentToolResult<unknown>>;
                      renderCall?(args: Record<string, unknown>): unknown;
                      renderResult?(result: AgentToolResult<unknown>): unknown;
                    }): void;
                    registerCommand(name: string, spec: {
                      description: string;
                      handler(args: string, ctx: ExtensionContext): Promise<void>;
                    }): void;
                    on?(
                      event: "tool_result",
                      handler: (
                        event: {
                          toolName: string;
                          content?: Array<{ type: string; text?: string }>;
                          structuredContent?: unknown;
                          isError?: boolean;
                        },
                        ctx: ExtensionContext,
                      ) => Promise<{
                        content?: Array<{ type: string; text?: string }>;
                        structuredContent?: unknown;
                        isError?: boolean;
                      } | void>,
                    ): void;
                  }
                }
                EOF
                cat > tsconfig.omp.json <<EOF
                {
                  "compilerOptions": {
                    "target": "ES2023",
                    "module": "ESNext",
                    "moduleResolution": "bundler",
                    "jsx": "react-jsx",
                    "jsxImportSource": "@oh-my-pi/pi-tui",
                    "allowImportingTsExtensions": true,
                    "strict": true,
                    "noImplicitAny": true,
                    "noEmit": true,
                    "skipLibCheck": true,
                    "types": ["node"],
                    "typeRoots": ["$PI_EXTENSION_NODE_MODULES/@types"]
                  },
                  "files": [
                    "omp-ambient.d.ts",
                    "${self.outPath}/home/cli/tyler-vault-ext/vault-core.ts",
                    "${self.outPath}/home/cli/tyler-vault-ext/vault-core.test.ts",
                    "${self.outPath}/home/cli/omp-extensions/tyler-vault/controller.ts",
                    "${self.outPath}/home/cli/omp-extensions/tyler-vault/overlay.tsx",
                    "${self.outPath}/home/cli/omp-extensions/tyler-vault/approval.ts",
                    "${self.outPath}/home/cli/omp-extensions/tyler-vault/index.ts",
                    "${self.outPath}/home/cli/omp-extensions/tyler-vault/tyler-vault.test.ts"
                  ]
                }
                EOF
                tsc -p tsconfig.omp.json --noEmit
                touch "$out"
              '';
          pi-race-bench = self.packages.${system}.pi-race-bench;
          pi-usage-audit = self.packages.${system}.pi-usage-audit;
          hc-close-session = self.packages.${system}.hc-close-session;
          netwatch = self.packages.${system}.netwatch;
          pi-wt = self.packages.${system}.pi-wt;
          repo-check = self.packages.${system}.repo-check;
          worktree-clean = self.packages.${system}.worktree-clean;
          agent-host-context = pkgs.callPackage ./pkgs/agent-host-context.nix { };
          qemu-powerdown = pkgs.callPackage ./pkgs/qemu-powerdown.nix { };
          auto-namer =
            pkgs.runCommand "check-auto-namer"
              {
                nativeBuildInputs = [ pkgs.nodejs ];
              }
              ''
                node --test ${self.outPath}/home/desktop/herdr/mods/auto-namer/rules.test.mjs
                node --test ${self.outPath}/home/desktop/herdr/mods/auto-namer/llm.test.mjs
                node --test ${self.outPath}/home/desktop/herdr/mods/auto-namer/controller.test.mjs
                node --test ${self.outPath}/home/desktop/herdr/mods/personal-browser/state.test.mjs
                touch "$out"
              '';
          herdr-mods =
            pkgs.runCommand "check-herdr-mods"
              {
                nativeBuildInputs = [
                  pkgs.findutils
                  pkgs.nodejs
                ];
              }
              ''
                find ${self.outPath}/home/desktop/herdr/mods -type f \( -name '*.js' -o -name '*.mjs' \) -print0 \
                  | xargs -0 -n1 node --check
                touch "$out"
              '';
          herdr-mod-sync = self.packages.${system}.herdr-mod-sync;
          chat-send = inputs.google-ws-tools.checks.${system}.chat-send;
          email-send = inputs.google-ws-tools.checks.${system}.email-send;
          chat-send-worker = inputs.google-ws-tools.checks.${system}.chat-send-worker;
          gws = inputs.google-ws-tools.checks.${system}.gws;
          darwin-nix-rebuild = pkgs.callPackage ./pkgs/darwin-nix-rebuild.nix { };
          noctalia-toolbar =
            pkgs.runCommand "check-noctalia-toolbar"
              {
                nativeBuildInputs = [
                  pkgs.python3
                  pkgs.luau
                ];
              }
              ''
                export NOCTALIA_TOOLBAR_LUAU_ONLY=1
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/desktop/noctalia-toolbar.test.py
                touch "$out"
              '';
          desktop-python-tests =
            pkgs.runCommand "check-desktop-python-tests"
              {
                nativeBuildInputs = [ pkgs.python3 ];
              }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/desktop/hypr-dropdown.test.py
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/desktop/niri-dropdown.test.py
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/desktop/parallels-display-layout.test.py
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/services/voxtype-auto-stop.test.py
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/services/voxtype-cancel-bind.test.py
                touch "$out"
              '';
          gruvbox-trial = pkgs.runCommand "check-gruvbox-trial" { } ''
            PYTHONDONTWRITEBYTECODE=1 ${pkgs.python3}/bin/python3 ${self.outPath}/home/desktop/gruvbox-trial.test.py
            touch "$out"
          '';
          avaya-infinity-video-mix-audio = pkgs.callPackage ./pkgs/avaya-infinity-video-mix-audio.nix { };
          hm-activation-stamp = pkgs.callPackage ./pkgs/hm-activation-stamp.nix { };
          matrix-ops = pkgs.callPackage ./pkgs/matrix-ops.nix { };
          matrix-ops-dashboards =
            pkgs.runCommand "check-matrix-ops-dashboards"
              {
                nativeBuildInputs = [ pkgs.go ];
              }
              ''
                export HOME="$TMPDIR" GOCACHE="$TMPDIR/go-cache" GOPROXY=off CGO_ENABLED=0
                mkdir -p src/pkgs src/system/maui
                cp -r ${self.outPath}/pkgs/matrix-ops src/pkgs/matrix-ops
                cp -r ${self.outPath}/system/maui/dashboards src/system/maui/dashboards
                cd src/pkgs/matrix-ops
                go test -run '^TestGrafanaProvisioning$' ./internal/chatops
                touch "$out"
              '';
          netskope-k8s-wrap = pkgs.callPackage ./pkgs/netskope-k8s-wrap.nix { };
          pua-inference = pkgs.callPackage ./pkgs/pua-inference { };
          local-decision-proxy = self.packages.${system}.local-decision-proxy;
          local-decision-ctl = self.packages.${system}.local-decision-ctl;
          t3-notify-grokbot = self.packages.${system}.t3-notify-grokbot;
          t3-question-hook = self.packages.${system}.t3-question-hook;
          tyler-vault-hook-guard = pkgs.callPackage ./pkgs/tyler-vault-hook-guard.nix { };
          tyler-vault-pair = pkgs.callPackage ./pkgs/tyler-vault-pair.nix { };
          yt-summarize = pkgs.callPackage ./pkgs/yt-summarize { };
          browser-system-theme = pkgs.callPackage ./pkgs/browser-system-theme-bin.nix { };
          gruvbox-appearance =
            assert import ./home/appearance/startup.test.nix { inherit (nixpkgs) lib; };
            pkgs.callPackage ./pkgs/gruvbox-appearance-check.nix { };
          agent-json-configure = pkgs.runCommand "check-agent-json-configure" { } ''
            PYTHONDONTWRITEBYTECODE=1 ${pkgs.python3}/bin/python3 ${self.outPath}/home/cli/agent-json-configure.test.py
            touch "$out"
          '';
          codex-configure =
            pkgs.runCommand "check-codex-configure"
              { nativeBuildInputs = [ (pkgs.python3.withPackages (ps: [ ps.tomlkit ])) ]; }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/cli/codex-configure.test.py
                touch "$out"
              '';
          omp-configure =
            pkgs.runCommand "check-omp-configure"
              { nativeBuildInputs = [ (pkgs.python3.withPackages (ps: [ ps.pyyaml ])) ]; }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/cli/omp-configure.test.py
                touch "$out"
              '';
          shared-vault-configure =
            pkgs.runCommand "check-shared-vault-configure"
              {
                nativeBuildInputs = [
                  (pkgs.python3.withPackages (ps: [
                    ps.tomlkit
                    ps.json5
                  ]))
                ];
              }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/cli/shared-vault-configure.test.py
                touch "$out"
              '';
          vault-backup =
            let
              backupExec = builtins.head self.nixosConfigurations.prl-dev-vm.config.home-manager.users.aragao.systemd.user.services.vault-backup.Service.ExecStart;
              checkExec = builtins.head self.nixosConfigurations.prl-dev-vm.config.home-manager.users.aragao.systemd.user.services.vault-backup-check.Service.ExecStart;
            in
            pkgs.runCommand "check-vault-backup"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.coreutils
                  pkgs.diffutils
                  pkgs.restic
                  pkgs.shellcheck
                  pkgs.sqlite
                ];
              }
              ''
                set -euo pipefail
                test -x "${backupExec}"
                test -x "${checkExec}"
                shellcheck "${backupExec}" "${checkExec}"
                export HOME="$TMPDIR/home"
                mkdir -p "$HOME" \
                  "$TMPDIR/notes/inbox/calls/2027-01" \
                  "$TMPDIR/notes/attachments/transcripts/2027-01" \
                  "$TMPDIR/notes/projects/demo" \
                  "$TMPDIR/notes/.git" \
                  "$TMPDIR/notes/.audit" \
                  "$TMPDIR/notes/.fulcrum" \
                  "$TMPDIR/fulcrum/app/config/personas" \
                  "$TMPDIR/fulcrum/app/attachments" \
                  "$TMPDIR/stage/sqlite/app" \
                  "$TMPDIR/restore"
                printf '%s\n' "call-canary-1" > "$TMPDIR/notes/inbox/calls/2027-01/call.md"
                printf '%s\n' "transcript-canary-2" > "$TMPDIR/notes/attachments/transcripts/2027-01/call.md"
                printf '%s\n' "note-canary-3" > "$TMPDIR/notes/projects/demo/note.md"
                printf '%s\n' "git-excluded" > "$TMPDIR/notes/.git/config"
                printf '%s\n' "audit-excluded" > "$TMPDIR/notes/.audit/dump.json"
                printf '%s\n' "fulcrum-excluded" > "$TMPDIR/notes/.fulcrum/legacy.json"
                printf '%s\n' "top-db-excluded" > "$TMPDIR/notes/legacy.db"
                printf '%s\n' "nested-db-excluded" > "$TMPDIR/notes/projects/demo/nested.db"
                printf '%s\n' "tmp-excluded" > "$TMPDIR/notes/projects/demo/.fulcrum-write-123.tmp"
                printf '%s\n' "config-canary-4" > "$TMPDIR/fulcrum/app/config/settings.json"
                printf '%s\n' "persona-canary-5" > "$TMPDIR/fulcrum/app/config/personas/cos.md"
                printf '%s\n' "att-canary-6" > "$TMPDIR/fulcrum/app/attachments/a.png"
                sqlite3 "$TMPDIR/fulcrum/app/app.db" "PRAGMA journal_mode=WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES('sqlite-canary-7');"
                sqlite3 -bail -cmd ".timeout 10000" "$TMPDIR/fulcrum/app/app.db" ".backup '$TMPDIR/stage/sqlite/app/app.db'"
                export RESTIC_REPOSITORY="$TMPDIR/restic-repo"
                export RESTIC_PASSWORD="test-fixture-password-only"
                restic init
                restic backup --host prl-dev-vm --tag vault-backup \
                  --exclude "$TMPDIR/notes/.git" \
                  --exclude "$TMPDIR/notes/.audit" \
                  --exclude "$TMPDIR/notes/.fulcrum" \
                  --exclude "$TMPDIR/notes/*.db" \
                  --exclude "$TMPDIR/notes/*.db-wal" \
                  --exclude "$TMPDIR/notes/*.db-shm" \
                  --exclude "$TMPDIR/notes/**/*.db" \
                  --exclude "$TMPDIR/notes/**/*.db-wal" \
                  --exclude "$TMPDIR/notes/**/*.db-shm" \
                  --exclude "$TMPDIR/notes/*.tmp" \
                  --exclude "$TMPDIR/notes/**/*.tmp" \
                  --exclude "$TMPDIR/notes/.fulcrum-write-*.tmp" \
                  --exclude "$TMPDIR/notes/**/.fulcrum-write-*.tmp" \
                  "$TMPDIR/notes" \
                  "$TMPDIR/fulcrum/app/config" \
                  "$TMPDIR/fulcrum/app/attachments" \
                  "$TMPDIR/stage/sqlite"
                restic check --read-data
                restic restore latest --target "$TMPDIR/restore"
                restored_notes="$TMPDIR/restore''${TMPDIR}/notes"
                restored_config="$TMPDIR/restore''${TMPDIR}/fulcrum/app/config"
                restored_att="$TMPDIR/restore''${TMPDIR}/fulcrum/app/attachments"
                restored_db="$TMPDIR/restore''${TMPDIR}/stage/sqlite/app/app.db"
                diff -u "$TMPDIR/notes/inbox/calls/2027-01/call.md" "$restored_notes/inbox/calls/2027-01/call.md"
                diff -u "$TMPDIR/notes/attachments/transcripts/2027-01/call.md" "$restored_notes/attachments/transcripts/2027-01/call.md"
                diff -u "$TMPDIR/notes/projects/demo/note.md" "$restored_notes/projects/demo/note.md"
                test ! -e "$restored_notes/.git"
                test ! -e "$restored_notes/.audit"
                test ! -e "$restored_notes/.fulcrum"
                test ! -e "$restored_notes/legacy.db"
                test ! -e "$restored_notes/projects/demo/nested.db"
                test ! -e "$restored_notes/projects/demo/.fulcrum-write-123.tmp"
                diff -ru "$TMPDIR/fulcrum/app/config" "$restored_config"
                diff -ru "$TMPDIR/fulcrum/app/attachments" "$restored_att"
                test "$(sqlite3 "$restored_db" 'PRAGMA integrity_check;')" = "ok"
                test "$(sqlite3 "$restored_db" 'SELECT v FROM t;')" = "sqlite-canary-7"
                touch "$out"
              '';
          herdr-integrations =
            pkgs.runCommand "check-herdr-integrations"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.nodejs
                  (pkgs.python3.withPackages (ps: [ ps.json5 ]))
                ];
              }
              ''
                cp ${./home/cli/herdr-configure.py} herdr-configure.py
                cp ${./home/cli/herdr-configure.test.py} herdr-configure.test.py
                PYTHONDONTWRITEBYTECODE=1 python3 herdr-configure.test.py \
                  --assets ${self.packages.${system}.herdr}/share/herdr/integrations
                touch "$out"
              '';
          herdr-layout-adoption =
            pkgs.runCommand "check-herdr-layout-adoption"
              {
                nativeBuildInputs = [
                  pkgs.python3
                ];
              }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/desktop/herdr-configure.test.py
                touch "$out"
              '';
          agent-desktop-parity = import ./home/cli/agent-parity-check.nix {
            inherit pkgs;
            vmHome = self.nixosConfigurations.prl-dev-vm.config.home-manager.users.aragao;
            workstationHome = self.nixosConfigurations.workstation.config.home-manager.users.aragao;
            workerHome = self.nixosConfigurations.workstation-worker.config.home-manager.users.aragao;
            darwinHome = self.darwinConfigurations.mac-work.config.home-manager.users.aragao;
          };
          antigravity-skills-parity =
            (import ./home/cli/antigravity-skills-parity.nix {
              inherit pkgs;
              vmHome = self.nixosConfigurations.prl-dev-vm.config.home-manager.users.aragao;
              workstationHome = self.nixosConfigurations.workstation.config.home-manager.users.aragao;
              workerHome = self.nixosConfigurations.workstation-worker.config.home-manager.users.aragao;
              darwinHome = self.darwinConfigurations.mac-work.config.home-manager.users.aragao;
            }).check;
          workstation-jobs =
            pkgs.runCommand "check-workstation-jobs"
              {
                nativeBuildInputs = [
                  (pkgs.python3.withPackages (ps: [ ps.pyyaml ]))
                  pkgs.git
                  pkgs.sops
                  pkgs.age
                ];
              }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/scripts/workstation-job.test.py
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/scripts/workstation-k3s-retire.test.py
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/scripts/workstation-worker-enroll.test.py
                touch "$out"
              '';
          worker-credentials = import ./system/build-worker/check.nix {
            inherit pkgs;
            worker = self.nixosConfigurations.workstation-worker;
          };
          workstation-kubernetes-vm = import ./system/kubernetes/check.nix {
            inherit pkgs;
            hostConfig = self.nixosConfigurations.workstation-k8s-vm.config;
          };
          workstation-security = import ./system/workstation-security-check.nix {
            inherit pkgs;
            workstation = self.nixosConfigurations.workstation;
          };
          ssh-hardening = import ./system/ssh-hardening-check.nix {
            inherit pkgs;
            prlDevVm = self.nixosConfigurations.prl-dev-vm;
            workstation = self.nixosConfigurations.workstation;
            tala = self.nixosConfigurations.tala;
          };
          ssh-config =
            let
              wsCfg =
                pkgs.writeText "ws-ssh-config"
                  self.nixosConfigurations.workstation.config.home-manager.users.${metadata.user.name}.home.file.".ssh/config".text;
              macCfg =
                pkgs.writeText "mac-ssh-config"
                  self.darwinConfigurations.mac-work.config.home-manager.users.${metadata.user.name}.home.file.".ssh/config".text;
              allHostConfigs =
                self.nixosConfigurations // (builtins.removeAttrs self.darwinConfigurations [ "G7CH2W2XYR" ]);
              hmUserFor = cfg: (cfg.config.home-manager.users or { }).${metadata.user.name} or null;
              sshClientConfigs = nixpkgs.lib.filterAttrs (
                _: cfg:
                let
                  u = hmUserFor cfg;
                in
                u != null && (u.programs.ssh.enable or false)
              ) allHostConfigs;
              sshCfgFiles = builtins.attrValues (
                builtins.mapAttrs (
                  name: cfg: pkgs.writeText "${name}-ssh-config" (hmUserFor cfg).home.file.".ssh/config".text
                ) sshClientConfigs
              );
              vmCfg =
                pkgs.writeText "vm-ssh-config"
                  self.nixosConfigurations.prl-dev-vm.config.home-manager.users.${metadata.user.name}.home.file.".ssh/config".text;
            in
            assert !(sshClientConfigs ? tala) && !(sshClientConfigs ? maui);
            pkgs.runCommand "check-ssh-config" { } ''
                            check_no_store_include() {
                              if grep -niE '^[[:space:]]*Include([[:space:]]|=).*/nix/store/' "$1"; then
                                echo "forbidden /nix/store Include in $1" >&2
                                return 1
                              fi
                            }
                            check_no_rex_guard() {
                              if grep -nE '/\.config/rex/ssh_config|xxterm-rex' "$1"; then
                                echo "unexpected Rex SSH guard in $1" >&2
                                return 1
                              fi
                            }

                            for cfg in ${nixpkgs.lib.concatStringsSep " " sshCfgFiles}; do
                              check_no_store_include "$cfg"
                            done
                            grep -qxF 'Include /home/${metadata.user.name}/.config/rex/ssh_config' ${wsCfg}
                            grep -qxF 'Include /home/${metadata.user.name}/.config/rex/ssh_config' ${vmCfg}
                            grep -qxF 'Include /Users/${metadata.user.name}/.config/rex/ssh_config' ${macCfg}
                            grep -q 'SetEnv TERM=xterm-256color' ${wsCfg}
                            grep -q 'SetEnv TERM=xterm-256color' ${vmCfg}
                            grep -q 'SetEnv TERM=xterm-256color' ${macCfg}
                            # Positive fixture: store-backed ProxyCommand and non-Rex Match must pass.
                            good_cfg=$(mktemp)
                            bad_cfg=$(mktemp)
                            trap 'rm -f "$good_cfg" "$bad_cfg"' EXIT
                            cat > "$good_cfg" <<'EOF'
              Host jump
                ProxyCommand /nix/store/deadbeef-helper/bin/proxy %h %p
              Match host *.example
                User builder
              EOF
                            check_no_store_include "$good_cfg"
                            check_no_rex_guard "$good_cfg"

                            # Negative fixture: store-backed Include must fail.
                            printf 'Include /nix/store/deadbeef-rex/share/rex/ssh_config.d/50-rex.conf\n' > "$bad_cfg"
                            if check_no_store_include "$bad_cfg" 2>/dev/null; then
                              echo "expected check_no_store_include to reject /nix/store Include" >&2
                              exit 1
                            fi

                            touch "$out"
            '';
          kubernetes-vm = import ./system/kubernetes/check.nix {
            inherit pkgs;
            hostConfig = self.nixosConfigurations.prl-k8s-vm.config;
          };
          kubeconfig-import =
            pkgs.runCommand "check-kubeconfig-import"
              { nativeBuildInputs = [ (pkgs.python3.withPackages (ps: [ ps.pyyaml ])) ]; }
              ''
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/scripts/peers-kubeconfig.test.py
                touch "$out"
              '';
          format =
            pkgs.runCommand "check-nixfmt"
              {
                nativeBuildInputs = [ pkgs.nixfmt ];
              }
              ''
                find ${self.outPath} -name '*.nix' -print0 | xargs -0 nixfmt --check
                touch $out
              '';
          statix =
            pkgs.runCommand "check-statix"
              {
                nativeBuildInputs = [ pkgs.statix ];
              }
              ''
                # --config: statix resolves statix.toml relative to cwd
                # (the sandbox build dir), not the checked target — point
                # it at the flake source explicitly.
                statix check --config ${self.outPath} ${self.outPath}
                touch $out
              '';
          deadnix =
            pkgs.runCommand "check-deadnix"
              {
                nativeBuildInputs = [ pkgs.deadnix ];
              }
              ''
                deadnix --fail ${self.outPath}
                touch $out
              '';
          nix-hygiene =
            pkgs.runCommand "check-nix-hygiene" { nativeBuildInputs = [ self.packages.${system}.nix-hygiene ]; }
              ''
                nix-hygiene ${self.outPath}
                touch "$out"
              '';
          nix-hygiene-go = self.packages.${system}.nix-hygiene;
          systemd-slices =
            let
              host =
                if system == "aarch64-linux" then
                  "prl-dev-vm"
                else if system == "x86_64-linux" then
                  "workstation"
                else
                  null;
            in
            if host == null then
              pkgs.runCommand "check-systemd-slices-skip" { } ''touch "$out"''
            else
              let
                cfg = self.nixosConfigurations.${host}.config;
                sysDropin = cfg.systemd.units."user-.slice".text or "";
              in
              pkgs.runCommand "check-systemd-slices" { nativeBuildInputs = [ pkgs.systemd ]; } ''
                mkdir -p "$TMPDIR/root/run/systemd" "$TMPDIR/root/etc/systemd/system/user-1000.slice.d"
                cat > "$TMPDIR/root/etc/systemd/system/user-1000.slice" <<'EOF'
                [Slice]
                EOF
                cat > "$TMPDIR/root/etc/systemd/system/user-1000.slice.d/override.conf" <<'EOF'
                ${sysDropin}
                EOF
                SYSTEMD_UNIT_PATH="$TMPDIR/root/etc/systemd/system" \
                XDG_RUNTIME_DIR="$TMPDIR/root/run" \
                systemd-analyze --user --man=no --generators=no verify user-1000.slice
                touch "$out"
              '';
          work-tls-parity =
            let
              workCerts = import ./certs/corp.nix;
              allHostConfigs =
                self.nixosConfigurations // (builtins.removeAttrs self.darwinConfigurations [ "G7CH2W2XYR" ]);
              workHosts = nixpkgs.lib.filterAttrs (_: host: host.isWorkMachine or false) metadata.machines;
              caBundle = "/etc/ssl/certs/ca-certificates.crt";
              checkHost =
                name: host:
                let
                  cfg = allHostConfigs.${name};
                  expectedCacert = cfg.pkgs.cacert.override {
                    extraCertificateFiles = workCerts;
                  };
                  u = cfg.pkgs.fetchurl {
                    url = "https://example.com/";
                    # nixpkgs fetchurl disables TLS (SSL_CERT_FILE=/no-cert-file.crt) for known
                    # hashes without credentials; set netrcPhase so it exposes the overridden cacert.
                    hash = "sha256-hR9as9nXKR+rexj0MJtgGOq9beDRx7X1bPXarGKcaKk=";
                    netrcPhase = "true";
                  };
                  g = cfg.pkgs.fetchgit {
                    url = "https://example.com/repo.git";
                    rev = "0000000000000000000000000000000000000000";
                    hash = "sha256-hR9as9nXKR+rexj0MJtgGOq9beDRx7X1bPXarGKcaKk=";
                  };
                  gCacert = builtins.head (builtins.filter (x: (x.pname or "") == "nss-cacert") g.nativeBuildInputs);
                  hasNetskopePki = builtins.any (
                    f: builtins.baseNameOf (toString f) == "netskope-root.pem"
                  ) cfg.config.security.pki.certificateFiles;
                  darwinOk =
                    !(isDarwinPlatform host.platform)
                    || (
                      (cfg.config.nix.settings.ssl-cert-file or null) == caBundle
                      && (cfg.config.environment.variables.SSL_CERT_FILE or null) == caBundle
                      && (cfg.config.environment.variables.NIX_SSL_CERT_FILE or null) == caBundle
                      && (cfg.config.environment.variables.REQUESTS_CA_BUNDLE or null) == caBundle
                      && (cfg.config.environment.variables.PYTHONPATH or null) != null
                      &&
                        (cfg.config.launchd.daemons.nix-daemon.serviceConfig.EnvironmentVariables.NIX_SSL_CERT_FILE or null)
                        == caBundle
                    );
                  linuxOk =
                    (isDarwinPlatform host.platform)
                    || (
                      (cfg.config.environment.sessionVariables.REQUESTS_CA_BUNDLE or null) == caBundle
                      && (cfg.config.environment.sessionVariables.PYTHONPATH or null) != null
                    );
                in
                assert nixpkgs.lib.assertMsg hasNetskopePki
                  "work host ${name}: security.pki.certificateFiles missing netskope-root.pem";
                assert nixpkgs.lib.assertMsg (
                  cfg.pkgs.cacert.drvPath != expectedCacert.drvPath
                ) "work host ${name}: global pkgs.cacert must not be overridden";
                assert nixpkgs.lib.assertMsg (
                  u.drvAttrs.SSL_CERT_FILE == "${expectedCacert}/etc/ssl/certs/ca-bundle.crt"
                ) "work host ${name}: pkgs.fetchurl missing corporate/Netskope cacert override";
                assert nixpkgs.lib.assertMsg (
                  gCacert.drvPath == expectedCacert.drvPath
                ) "work host ${name}: pkgs.fetchgit missing corporate/Netskope cacert override";
                assert nixpkgs.lib.assertMsg darwinOk
                  "work host ${name}: Darwin nix.settings.ssl-cert-file / env / nix-daemon must point to ${caBundle}";
                assert nixpkgs.lib.assertMsg linuxOk
                  "work host ${name}: Linux sessionVariables must set REQUESTS_CA_BUNDLE=${caBundle} and python-netskope-ssl PYTHONPATH";
                true;
              results = builtins.mapAttrs checkHost workHosts;
            in
            assert nixpkgs.lib.assertMsg (
              workHosts ? prl-dev-vm && workHosts ? gcp-aragao-agent-wk && workHosts ? mac-work
            ) "work-tls-parity expects prl-dev-vm, gcp-aragao-agent-wk, and mac-work in workHosts";
            assert nixpkgs.lib.all (x: x) (builtins.attrValues results);
            pkgs.runCommand "check-work-tls-parity" { } ''
              touch "$out"
            '';
          fast = pkgs.runCommand "check-fast" {
            checks = [
              self.checks.${system}.format
              self.checks.${system}.statix
              self.checks.${system}.deadnix
              self.checks.${system}.nix-hygiene
              self.checks.${system}.web-apps-icons
              self.checks.${system}.herdr-mods
              self.checks.${system}.work-tls-parity
              self.checks.${system}.antigravity-skills-parity
            ]
            ++ nixpkgs.lib.optionals (nixpkgs.lib.hasSuffix "-linux" system) [
              self.checks.${system}.drv-isolation
              self.checks.${system}.patch-check-noctalia
              self.checks.${system}.systemd-slices
            ]
            ++ nixpkgs.lib.optionals (system == "x86_64-linux") [
              self.checks.${system}.server-no-private-ssh
              self.checks.${system}.local-llm-model-parity
              self.checks.${system}.local-decision-parity
              self.checks.${system}.t3code-mcp-tunnel
              self.checks.${system}.workstation-display-gpu
              self.checks.${system}.workstation-encrypted-eval
              self.checks.${system}.workstation-encrypt-migrate-guards
              self.checks.${system}.tyler-agent-config-parity
            ];
          } ''touch "$out"'';
          vault = pkgs.runCommand "check-vault" {
            checks = [
              self.checks.${system}.tyler-vault-ext
              self.checks.${system}.pi-extensions
            ]
            ++ nixpkgs.lib.optionals (nixpkgs.lib.hasSuffix "-linux" system) [
              self.checks.${system}.tern-interact-tsp
              self.checks.${system}.tyler-desktop-login
              self.checks.${system}.tyler-config
            ]
            ++ nixpkgs.lib.optionals (system == "x86_64-linux") [
              self.checks.${system}.tyler-agent-config-parity
            ];
          } ''touch "$out"'';
          git-pre-push-guard = self.packages.${system}.git-pre-push-guard;
          web-apps-icons =
            let
              catalogSpecs = map (app: {
                inherit (app) key;
                icon = app.icon or null;
              }) (import ./home/desktop/web-apps-data.nix);
              workstationSpecs =
                if system == "x86_64-linux" then
                  let
                    entries = self.nixosConfigurations.workstation.config.home-manager.users.aragao.xdg.desktopEntries;
                    webNames = builtins.filter (nixpkgs.lib.hasPrefix "web-") (builtins.attrNames entries);
                  in
                  map (name: {
                    key = name;
                    icon = entries.${name}.icon or null;
                  }) webNames
                else
                  [ ];
              iconsJson = builtins.toJSON (catalogSpecs ++ workstationSpecs);
            in
            pkgs.runCommand "check-web-apps-icons"
              {
                nativeBuildInputs = [ pkgs.go ];
                WEB_APP_ICONS_JSON = iconsJson;
                ICONS_DIR = "${self.outPath}/assets/icons";
              }
              ''
                export HOME="$TMPDIR"
                export CGO_ENABLED=0
                export GOCACHE="$TMPDIR/go-cache"
                export GOPATH="$TMPDIR/go"
                go test -v ${self.outPath}/home/desktop/web-apps-icons_test.go
                touch "$out"
              '';
        }
        // nixpkgs.lib.optionalAttrs (nixpkgs.lib.hasSuffix "-linux" system) {
          wayland-screensaver =
            let
              plymouthTheme = pkgs.callPackage ./pkgs/fioragao-plymouth.nix { brand = "fioragao"; };
              weatherFixture = pkgs.writeText "weather-fixture.json" (
                builtins.toJSON {
                  snapshot = {
                    valid = true;
                    fetched_at = 1798565192;
                    location_name = "39.9404, -105.0521";
                    current = {
                      temperature_c = 2.9;
                      apparent_temperature_c = -1.8;
                      weather_code = 1;
                      is_day = true;
                    };
                    forecast_days = [
                      {
                        date_iso = "2026-12-29";
                        temperature_max_c = 8.1;
                        temperature_min_c = -5.1;
                      }
                    ];
                  };
                }
              );
              cityFixture = pkgs.writeText "weather-city.json" (
                builtins.toJSON {
                  snapshot = {
                    valid = true;
                    fetched_at = 1798565192;
                    location_name = "Boulder, CO";
                    current = {
                      temperature_c = 2.9;
                      apparent_temperature_c = -1.8;
                      weather_code = 1;
                      is_day = true;
                    };
                    forecast_days = [
                      {
                        date_iso = "2026-12-29";
                        temperature_max_c = 8.1;
                        temperature_min_c = -5.1;
                      }
                    ];
                  };
                }
              );
              staleFixture = pkgs.writeText "weather-stale.json" (
                builtins.toJSON {
                  snapshot = {
                    valid = true;
                    fetched_at = 1000;
                    current = {
                      temperature_c = 12.0;
                      weather_code = 0;
                      is_day = true;
                    };
                  };
                }
              );
              bin = "${self.packages.${system}.wayland-screensaver}/bin/wayland-screensaver";
              framesDir = "${plymouthTheme}/share/plymouth/themes/fioragao";
            in
            pkgs.runCommandCC "check-wayland-screensaver" { } ''
              ${bin} --help >/dev/null

              mkdir -p "$TMPDIR/rt"
              XDG_RUNTIME_DIR="$TMPDIR/rt" ${bin} --stop
              touch "$TMPDIR/rt/wayland-screensaver.lock"
              XDG_RUNTIME_DIR="$TMPDIR/rt" ${bin} --stop

              out_none="$(${bin} --self-test --frames-dir ${framesDir})"
              echo "$out_none"
              echo "$out_none" | grep -q 'clock_fmt=12h'
              echo "$out_none" | grep -q 'weather=0'

              out_24h="$(${bin} --self-test --clock-format 24h --frames-dir ${framesDir})"
              echo "$out_24h"
              echo "$out_24h" | grep -q 'clock_fmt=24h'

              out_both="$(${bin} --self-test --frames-dir ${framesDir} \
                --weather-file ${weatherFixture} --weather-unit both --weather-max-age-sec 0)"
              echo "$out_both"
              echo "$out_both" | grep -q 'weather=1 temp=3C/37F code=1 cond="Mainly clear" day=1 high=8C/47F low=-5C/23F'
              if echo "$out_both" | grep -q 'loc='; then
                echo "ERROR: raw coordinates leaked as loc=" >&2
                exit 1
              fi

              out_loc="$(${bin} --self-test --frames-dir ${framesDir} \
                --weather-file ${weatherFixture} --weather-unit both --weather-max-age-sec 0 \
                --location 'Denver, CO')"
              echo "$out_loc"
              echo "$out_loc" | grep -q 'loc="Denver, CO"'

              out_city="$(${bin} --self-test --frames-dir ${framesDir} \
                --weather-file ${cityFixture} --weather-unit both --weather-max-age-sec 0)"
              echo "$out_city"
              echo "$out_city" | grep -q 'loc="Boulder, CO"'

              out_metric="$(${bin} --self-test --frames-dir ${framesDir} \
                --weather-file ${weatherFixture} --weather-unit metric --weather-max-age-sec 0)"
              echo "$out_metric"
              echo "$out_metric" | grep -q 'weather=1 temp=3C code=1 cond="Mainly clear" day=1 high=8C low=-5C'

              out_imp="$(${bin} --self-test --frames-dir ${framesDir} \
                --weather-file ${weatherFixture} --weather-unit imperial --weather-max-age-sec 0)"
              echo "$out_imp"
              echo "$out_imp" | grep -q 'weather=1 temp=37F code=1 cond="Mainly clear" day=1 high=47F low=23F'

              out_stale="$(${bin} --self-test --frames-dir ${framesDir} \
                --weather-file ${staleFixture} --weather-max-age-sec 3600)"
              echo "$out_stale"
              echo "$out_stale" | grep -q 'weather=0'

              out_missing="$(${bin} --self-test --frames-dir ${framesDir} \
                --weather-file "$TMPDIR/does-not-exist.json")"
              echo "$out_missing"
              echo "$out_missing" | grep -q 'weather=0'

              ${bin} --frames-dir ${framesDir} \
                --weather-file ${weatherFixture} \
                --weather-unit both \
                --weather-max-age-sec 0 \
                --render-preview "$TMPDIR/preview.png" \
                --preview-size 1920x1080
              test -s "$TMPDIR/preview.png"
              head -c 8 "$TMPDIR/preview.png" | od -An -tx1 | grep -q '89 50 4e 47 0d 0a 1a 0a'

              cat > "$TMPDIR/ps_test.c" <<'EOF'
              #define _GNU_SOURCE
              #include <errno.h>
              #include <fcntl.h>
              #include <stdint.h>
              #include <stdio.h>
              #include <stdlib.h>
              #include <string.h>
              #include <sys/mman.h>
              #include <sys/socket.h>
              #include <sys/un.h>
              #include <time.h>
              #include <unistd.h>

              static uint32_t read_le32(const uint8_t *b) {
                  return (uint32_t)b[0] | ((uint32_t)b[1] << 8U) |
                         ((uint32_t)b[2] << 16U) | ((uint32_t)b[3] << 24U);
              }
              static void write_le32(uint8_t *b, uint32_t v) {
                  b[0] = (uint8_t)(v & 0xFFU);
                  b[1] = (uint8_t)((v >> 8U) & 0xFFU);
                  b[2] = (uint8_t)((v >> 16U) & 0xFFU);
                  b[3] = (uint8_t)((v >> 24U) & 0xFFU);
              }
              static int send_cmd(int fd, uint32_t t, uint32_t arg) {
                  uint8_t m[8];
                  write_le32(m, t);
                  write_le32(m + 4, arg);
                  return send(fd, m, sizeof(m), MSG_NOSIGNAL) == 8 ? 0 : -1;
              }
              static ssize_t recv_msg(int fd, uint8_t *buf, size_t len, int *out_fd) {
                  *out_fd = -1;
                  struct iovec iov = { .iov_base = buf, .iov_len = len };
                  char ctrl[CMSG_SPACE(sizeof(int))];
                  memset(ctrl, 0, sizeof(ctrl));
                  struct msghdr msg;
                  memset(&msg, 0, sizeof(msg));
                  msg.msg_iov = &iov;
                  msg.msg_iovlen = 1;
                  msg.msg_control = ctrl;
                  msg.msg_controllen = sizeof(ctrl);
                  ssize_t n = recvmsg(fd, &msg, MSG_CMSG_CLOEXEC);
                  if (n < 0) return n;
                  for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c; c = CMSG_NXTHDR(&msg, c)) {
                      if (c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS) {
                          memcpy(out_fd, CMSG_DATA(c), sizeof(int));
                          break;
                      }
                  }
                  return n;
              }
              int main(int argc, char **argv) {
                  if (argc != 2) return 2;
                  struct sockaddr_un addr;
                  memset(&addr, 0, sizeof(addr));
                  addr.sun_family = AF_UNIX;
                  if (strlen(argv[1]) >= sizeof(addr.sun_path)) return 2;
                  strcpy(addr.sun_path, argv[1]);

                  int fd = socket(AF_UNIX, SOCK_SEQPACKET | SOCK_CLOEXEC, 0);
                  if (fd < 0) { perror("socket"); return 1; }
                  int connected = 0;
                  for (int i = 0; i < 100; i++) {
                      if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) { connected = 1; break; }
                      struct timespec ts = { 0, 20 * 1000 * 1000 };
                      nanosleep(&ts, NULL);
                  }
                  if (!connected) { perror("connect"); close(fd); return 1; }
                  if (send_cmd(fd, 1, 1) != 0 || send_cmd(fd, 2, 0) != 0) {
                      perror("send HELLO/REQUEST"); close(fd); return 1;
                  }
                  const uint32_t W = 640, H = 360;
                  const size_t bytes = (size_t)W * H * 4U;
                  int fds[2] = { -1, -1 };
                  uint8_t *maps[2] = { NULL, NULL };
                  for (int i = 0; i < 2; i++) {
                      uint8_t msg[32];
                      int mfd = -1;
                      ssize_t n = recv_msg(fd, msg, sizeof(msg), &mfd);
                      if (n != 16 || read_le32(msg) != 1 || read_le32(msg + 4) != (uint32_t)i ||
                          read_le32(msg + 8) != W || read_le32(msg + 12) != H || mfd < 0) {
                          fprintf(stderr, "bad BUFFER %d (n=%zd mfd=%d)\n", i, n, mfd);
                          return 1;
                      }
                      int seals = fcntl(mfd, F_GET_SEALS);
                      if (seals < 0 || (seals & F_SEAL_SHRINK) == 0) {
                          fprintf(stderr, "BUFFER %d missing F_SEAL_SHRINK (seals=%d)\n", i, seals);
                          return 1;
                      }
                      uint8_t *m = mmap(NULL, bytes, PROT_READ, MAP_SHARED, mfd, 0);
                      if (m == MAP_FAILED) { perror("mmap"); return 1; }
                      fds[i] = mfd;
                      maps[i] = m;
                  }
                  int prev_id = -1;
                  for (int frame = 0; frame < 2; frame++) {
                      uint8_t msg[32];
                      int extra_fd = -1;
                      ssize_t n = recv_msg(fd, msg, sizeof(msg), &extra_fd);
                      if (n != 8 || read_le32(msg) != 2 || extra_fd >= 0) {
                          fprintf(stderr, "bad FRAME %d (n=%zd)\n", frame, n);
                          return 1;
                      }
                      uint32_t id = read_le32(msg + 4);
                      if (id >= 2 || (int)id == prev_id) {
                          fprintf(stderr, "unexpected FRAME id=%u prev=%d\n", id, prev_id);
                          return 1;
                      }
                      prev_id = (int)id;
                      const uint8_t *px = maps[id];
                      uint8_t min_luma = 255, max_luma = 0;
                      for (size_t i = 0; i < bytes; i += 4) {
                          if (px[i + 3] != 255) {
                              fprintf(stderr, "non-opaque alpha %u at byte %zu\n", px[i + 3], i + 3);
                              return 1;
                          }
                          uint8_t l = px[i];
                          if (l < min_luma) min_luma = l;
                          if (l > max_luma) max_luma = l;
                      }
                      if (min_luma == max_luma) {
                          fprintf(stderr, "FRAME %d is blank (luma=%u)\n", frame, min_luma);
                          return 1;
                      }
                      if (frame == 0 && send_cmd(fd, 2, 0) != 0) {
                          perror("send second REQUEST"); return 1;
                      }
                  }
                  munmap(maps[0], bytes);
                  munmap(maps[1], bytes);
                  close(fds[0]);
                  close(fds[1]);
                  close(fd);
                  return 0;
              }
              EOF
              $CC -O2 -Wall -Wextra -Werror "$TMPDIR/ps_test.c" -o "$TMPDIR/ps_test"
              mkdir -p "$TMPDIR/ps"
              SOCK="$TMPDIR/ps/test.sock"
              ${bin} --frames-dir ${framesDir} \
                --weather-file ${weatherFixture} \
                --weather-unit both \
                --weather-max-age-sec 0 \
                --fps 30 \
                --stream-socket "$SOCK:640x360" &
              srv_pid=$!
              cleanup_srv() {
                kill -TERM "$srv_pid" 2>/dev/null || true
                wait "$srv_pid" 2>/dev/null || true
              }
              trap cleanup_srv EXIT
              "$TMPDIR/ps_test" "$SOCK"
              trap - EXIT
              kill -TERM "$srv_pid"
              wait "$srv_pid"
              test ! -e "$SOCK"
              touch "$out"
            '';
          patch-check-noctalia =
            pkgs.runCommand "patch-check-noctalia"
              {
                inherit (self.packages.${system}.noctalia) src patches;
                nativeBuildInputs = [
                  pkgs.gnutar
                  pkgs.xz
                  pkgs.gzip
                  pkgs.bzip2
                  pkgs.patch
                ];
              }
              ''
                unpackPhase
                cd "''${sourceRoot:-.}"
                patchPhase
                touch "$out"
              '';
          fulcrum-packaged-runtime = import ./home/services/fulcrum-release-check.nix {
            inherit pkgs home-manager;
            workstationHome = self.nixosConfigurations.workstation.config.home-manager.users.aragao;
            workIntakePkg = self.packages.${system}.fulcrum-work-intake or null;
          };
          vaultctl = self.packages.${system}.vaultctl;
          fulcrum-activate = self.packages.${system}.fulcrum-activate;
          niri-polkit-agent = pkgs.callPackage ./pkgs/niri-polkit-agent.nix { };
          fulcrum-vault-v2 = self.packages.${system}.fulcrum-vault-v2;
          lan-mouse = builtins.head (
            builtins.filter (p: (p.pname or "") == "lan-mouse")
              (
                if system == "x86_64-linux" then
                  self.nixosConfigurations.workstation
                else
                  self.nixosConfigurations.prl-dev-vm
              ).config.home-manager.users.aragao.home.packages
          );
          tyler-userscripts =
            let
              hostHome =
                (
                  if system == "x86_64-linux" then
                    self.nixosConfigurations.workstation
                  else
                    self.nixosConfigurations.prl-dev-vm
                ).config.home-manager.users.aragao;
              configuredScript =
                hostHome.xdg.configFile."tyler/userscripts/google-chat-preview-click.user.js".source;
              upstreamScript = "${
                inputs.tyler.packages.${system}.userscripts
              }/share/tyler/userscripts/google-chat-preview-click.user.js";
            in
            pkgs.runCommand "check-tyler-userscripts"
              {
                nativeBuildInputs = [ pkgs.diffutils ];
              }
              ''
                test -f ${configuredScript}
                test -f ${upstreamScript}
                cmp -s ${configuredScript} ${upstreamScript}
                grep -q '^// ==UserScript==' ${configuredScript}
                version="$(sed -n 's|^// @version[[:space:]]\{1,\}\([^[:space:]]*\)[[:space:]]*$|\1|p' ${configuredScript} | head -n1)"
                test -n "$version"
                grep -Fq "window.__tylerGChatPreviewHooked = \"$version\";" ${configuredScript}
                touch "$out"
              '';
          tyler-desktop-login =
            pkgs.runCommand "check-tyler-desktop-login"
              {
                nativeBuildInputs = [
                  inputs.tyler.packages.${system}.tyler
                  pkgs.dbus
                  pkgs.go
                ];
                # CEF needs fonts even on the isolated, headless loopback fixture.
                FONTCONFIG_FILE = pkgs.makeFontsConf { fontDirectories = [ pkgs.dejavu_fonts ]; };
              }
              ''
                export HOME="$TMPDIR" GOCACHE="$TMPDIR/go-cache" GOPROXY=off CGO_ENABLED=0
                go test -count=1 -v ${./home/cli/tyler-vault-ext/desktop_test.go}
                touch "$out"
              '';
          tyler-config =
            let
              hostHome =
                (
                  if system == "x86_64-linux" then
                    self.nixosConfigurations.workstation
                  else
                    self.nixosConfigurations.prl-dev-vm
                ).config.home-manager.users.aragao;
              configuredToml = hostHome.xdg.configFile."tyler/config.toml".source;
              tylerctl = inputs.tyler.packages.${system}.tylerctl;
              previewDownloads = hostHome.my.tyler.preview.downloads;
              defaultFormats = previewDownloads.formats;
              previewSites = previewDownloads.sites;
              chatFormats = previewSites."https://chat.google.com/*".formats;
              gmailChatFormats = previewSites."https://mail.google.com/chat/*".formats;
              tylerLocal = hostHome.my.tyler.agent.providers.local;
            in
            assert defaultFormats != [ ];
            assert previewSites ? "https://chat.google.com/*";
            assert previewSites ? "https://mail.google.com/chat/*";
            assert chatFormats == null || chatFormats == defaultFormats;
            assert gmailChatFormats == null || gmailChatFormats == defaultFormats;
            assert pkgs.lib.all (rule: rule.formats == null || rule.formats != [ ]) (
              builtins.attrValues previewSites
            );
            assert hostHome.my.tyler.agent.default_provider == "local";
            assert tylerLocal.base_url == "http://127.0.0.1:8080/v1";
            assert tylerLocal.model == "local-default";
            assert tylerLocal.vision;
            assert (hostHome.systemd.user.sockets ? local-llm-forward) == (system != "x86_64-linux");
            pkgs.runCommand "check-tyler-config"
              {
                nativeBuildInputs = [ tylerctl ];
              }
              ''
                test -f ${configuredToml}
                tylerctl check-config ${configuredToml}
                touch "$out"
              '';
          gridshot-config =
            let
              hostHome =
                (
                  if system == "x86_64-linux" then
                    self.nixosConfigurations.workstation
                  else
                    self.nixosConfigurations.prl-dev-vm
                ).config.home-manager.users.aragao;
              configuredToml = hostHome.my.gridshot.renderedSettings;
              gridshotPkg = inputs.gridshot.packages.${system}.default;
              expectedThemes = pkgs.lib.unique [
                hostHome.my.gridshot.settings.appearance.theme
                hostHome.my.gridshot.settings.appearance.dark_theme
                hostHome.my.gridshot.settings.appearance.light_theme
                "gruvbox-dark"
                "gruvbox-light"
                "catppuccin"
                "catppuccin-latte"
              ];
            in
            pkgs.runCommand "check-gridshot-config"
              {
                nativeBuildInputs = [ gridshotPkg ];
              }
              ''
                test -f ${configuredToml}
                gridshot --config ${configuredToml} --print-config > "$TMPDIR/resolved.toml"
                test -s "$TMPDIR/resolved.toml"

                gridshot --list-themes > "$TMPDIR/themes.txt"
                for t in ${pkgs.lib.escapeShellArgs expectedThemes}; do
                  grep -Eq "^$t[[:space:]]" "$TMPDIR/themes.txt" || {
                    echo "gridshot-config: unknown theme '$t'" >&2
                    exit 1
                  }
                done

                mkdir -p "$TMPDIR/cfg"
                cp ${configuredToml} "$TMPDIR/cfg/settings.toml"
                printf '{"mode":"light","theme":"gruvbox-light"}\n' > "$TMPDIR/cfg/theme.json"
                gridshot --config "$TMPDIR/cfg/settings.toml" --print-config > "$TMPDIR/light.toml"
                test -s "$TMPDIR/light.toml"

                gridshot --config "$TMPDIR/init.toml" --init-config >/dev/null
                gridshot --config "$TMPDIR/init.toml" --print-config >/dev/null
                touch "$out"
              '';
          fastfetch-wrapper =
            let
              hostHome =
                (
                  if system == "x86_64-linux" then
                    self.nixosConfigurations.workstation
                  else
                    self.nixosConfigurations.prl-dev-vm
                ).config.home-manager.users.aragao;
              ffPkg = builtins.head (builtins.filter (p: (p.name or "") == "fastfetch") hostHome.home.packages);
              ffCfg = hostHome.xdg.configFile."fastfetch/config.jsonc".source;
              greeting = hostHome.xdg.configFile."fish/functions/fish_greeting.fish".source;
            in
            pkgs.runCommand "check-fastfetch-wrapper"
              {
                nativeBuildInputs = [
                  pkgs.go
                  pkgs.fish
                ];
              }
              ''
                export HOME="$TMPDIR"
                export GOCACHE="$TMPDIR/go-cache"
                export GOPATH="$TMPDIR/go"
                export FASTFETCH_BIN="${ffPkg}/bin/fastfetch"
                export FASTFETCH_CFG="${ffCfg}"
                export FISH_GREETING="${greeting}"
                go test -v ${self.outPath}/home/cli/fastfetch-wrapper_test.go
                touch "$out"
              '';
          agent-browser-viewer =
            let
              hostHome =
                (
                  if system == "x86_64-linux" then
                    self.nixosConfigurations.workstation
                  else
                    self.nixosConfigurations.prl-dev-vm
                ).config.home-manager.users.aragao;
              togglePkg = builtins.head (
                builtins.filter (p: (p.name or "") == "agent-browser-toggle") hostHome.home.packages
              );
              viewerPkg = builtins.head (
                builtins.filter (p: (p.name or "") == "agent-browser-viewer") hostHome.home.packages
              );
              hyprConf = hostHome.xdg.configFile."hypr/hyprland.lua".source;
            in
            pkgs.runCommand "check-agent-browser-viewer"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.coreutils
                  pkgs.go
                  pkgs.jq
                  pkgs.util-linux
                ];
              }
              ''
                export HOME="$TMPDIR"
                export CGO_ENABLED=0
                export GOCACHE="$TMPDIR/go-cache"
                export GOPATH="$TMPDIR/go"
                export AGENT_BROWSER_TOGGLE="${togglePkg}/bin/agent-browser-toggle"
                export AGENT_BROWSER_VIEWER="${viewerPkg}/bin/agent-browser-viewer"
                export HYPRLAND_CONF="${hyprConf}"
                go test -v ${self.outPath}/home/desktop/agent-browsers-viewer_test.go
                touch "$out"
              '';
          web-apps-dropdown =
            let
              hostHome =
                (
                  if system == "x86_64-linux" then
                    self.nixosConfigurations.workstation
                  else
                    self.nixosConfigurations.prl-dev-vm
                ).config.home-manager.users.aragao;
              dropdownApps = builtins.filter (
                app: app ? dropdownKey && hostHome.xdg.desktopEntries ? ${"web-${app.key}"}
              ) (import ./home/desktop/web-apps-data.nix);
              specsJson = builtins.toJSON (
                map (app: {
                  inherit (app) key dropdownKey;
                  separateDropdown = app.separateDropdown or false;
                  startupWMClass = hostHome.xdg.desktopEntries.${"web-${app.key}"}.settings.StartupWMClass or "";
                  inherit (hostHome.xdg.desktopEntries.${"web-${app.key}"}) exec;
                }) dropdownApps
              );
              hyprConf = hostHome.xdg.configFile."hypr/hyprland.lua".source;
              niriConf = hostHome.xdg.configFile."niri/config.kdl".source;
            in
            pkgs.runCommand "check-web-apps-dropdown"
              {
                nativeBuildInputs = [ pkgs.go ];
                WEB_APPS_JSON = specsJson;
              }
              ''
                export HOME="$TMPDIR"
                export CGO_ENABLED=0
                export GOCACHE="$TMPDIR/go-cache"
                export GOPATH="$TMPDIR/go"
                export HYPRLAND_CONF="${hyprConf}"
                export NIRI_CONF="${niriConf}"
                go test -v ${self.outPath}/home/desktop/web-apps-dropdown_test.go
                touch "$out"
              '';
          web-apps-host-scope = import ./home/desktop/web-apps-host-scope-check.nix {
            inherit pkgs;
            catalogApps = import ./home/desktop/web-apps-data.nix;
            workstationHome = self.nixosConfigurations.workstation.config.home-manager.users.aragao;
            vmHome = self.nixosConfigurations.prl-dev-vm.config.home-manager.users.aragao;
            darwinHome = self.darwinConfigurations.mac-work.config.home-manager.users.aragao;
          };
          drv-isolation =
            let
              vaultPkg = self.packages.${system}.fulcrum-vault-v2;
              inc = vaultPkg.includesRelPath;
              wiPkg = self.packages.${system}.fulcrum-work-intake;
              wiInc = wiPkg.includesRelPath;
              fulcrumSource = inputs.${fulcrumInputFor system};
              appA = pkgs.callPackage ./pkgs/fulcrum-app.nix {
                src = fulcrumSource;
                sourceRevision = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
                fulcrumNodeModules = self.packages.${system}.fulcrum-node-modules;
                fulcrumV2WebNodeModules = self.packages.${system}.fulcrum-v2-web-node-modules;
              };
              appB = pkgs.callPackage ./pkgs/fulcrum-app.nix {
                src = fulcrumSource;
                sourceRevision = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
                fulcrumNodeModules = self.packages.${system}.fulcrum-node-modules;
                fulcrumV2WebNodeModules = self.packages.${system}.fulcrum-v2-web-node-modules;
              };
              browserAssistA = pkgs.callPackage ./pkgs/browser-assist.nix {
                browser-task = pkgs.writeShellScriptBin "browser-task" "echo a";
                zig = inputs.nixpkgs-unstable.legacyPackages.${system}.zig_0_17;
              };
              browserAssistB = pkgs.callPackage ./pkgs/browser-assist.nix {
                browser-task = pkgs.writeShellScriptBin "browser-task" "echo b";
                zig = inputs.nixpkgs-unstable.legacyPackages.${system}.zig_0_17;
              };
            in
            assert browserAssistA.unwrapped.drvPath == browserAssistB.unwrapped.drvPath;
            assert browserAssistA.drvPath != browserAssistB.drvPath;
            assert appA.webDist.drvPath == appB.webDist.drvPath;
            assert appA.drvPath != appB.drvPath;
            assert inc "Cargo.toml";
            assert inc "Cargo.lock";
            assert inc "services/shared-vault/src/main.rs";
            assert inc "services/local-extractor/src/lib.rs";
            assert inc "services/vault-v2-contract/src/lib.rs";
            assert inc "services/ai-task-scheduler/src/main.rs";
            assert !(inc "services/work-intake/go.mod");
            assert !(inc "services/work-intake/internal/query/attachments.go");
            assert !(inc "v2/server/src/http/app.ts");
            assert !(inc "v2/web/src/App.tsx");
            assert !(inc "package.json");
            assert wiInc "services/work-intake/go.mod";
            assert wiInc "services/work-intake/cmd/work-intake/main.go";
            assert !(wiInc "v2/web/src/styles.css");
            assert !(wiInc "v2/server/src/http/app.ts");
            assert !(wiInc "package.json");
            assert !(wiInc "services/shared-vault/src/main.rs");
            pkgs.runCommand "check-drv-isolation" { } ''
              test -f ${vaultPkg.rustSrc}/Cargo.toml
              test -f ${vaultPkg.rustSrc}/Cargo.lock
              test -d ${vaultPkg.rustSrc}/services/shared-vault
              test -d ${vaultPkg.rustSrc}/services/local-extractor
              test -d ${vaultPkg.rustSrc}/services/vault-v2-contract
              test -d ${vaultPkg.rustSrc}/services/ai-task-scheduler
              test ! -e ${vaultPkg.rustSrc}/services/work-intake
              test ! -e ${vaultPkg.rustSrc}/v2
              test -f ${wiPkg.filteredSrc}/services/work-intake/go.mod
              test ! -e ${wiPkg.filteredSrc}/v2
              test ! -e ${wiPkg.filteredSrc}/services/shared-vault
              touch "$out"
            '';
        }
        // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
          llm-stability = self.packages.${system}.llm-stability;
          tyler-config-parity = self.packages.${system}.tyler-config-parity;
          workstation-encrypted-eval =
            let
              mkStage =
                stage:
                (self.nixosConfigurations.workstation.extendModules {
                  modules = [
                    (
                      { lib, ... }:
                      {
                        my.workstationStorage = {
                          stage = lib.mkForce stage;
                          uuids = {
                            boot = lib.mkForce "1111-2222";
                            cryptrootLuks = lib.mkForce "11111111-2222-3333-4444-555555555555";
                            rootFs = lib.mkForce "22222222-3333-4444-5555-666666666666";
                            swap = lib.mkForce "33333333-4444-5555-6666-777777777777";
                            cryptdata1Luks = lib.mkForce "44444444-5555-6666-7777-888888888888";
                            cryptdata2Luks = lib.mkForce "55555555-6666-7777-8888-999999999999";
                            mirrorFs = lib.mkForce "66666666-7777-8888-9999-aaaaaaaaaaaa";
                          };
                        };
                      }
                    )
                  ];
                }).config;
              bootCfg = mkStage "encrypted-bootstrap";
              sbCfg = mkStage "encrypted-secureboot";
              fullCfg = mkStage "encrypted-full";
              failedAssertions = cfg: map (a: a.message) (builtins.filter (a: !a.assertion) cfg.assertions);
            in
            assert failedAssertions bootCfg == [ ];
            assert failedAssertions sbCfg == [ ];
            assert failedAssertions fullCfg == [ ];
            assert bootCfg.boot.initrd.systemd.tpm2.enable;
            assert bootCfg.boot.initrd.luks.devices.cryptroot.allowDiscards;
            assert bootCfg.boot.initrd.luks.devices.cryptroot.bypassWorkqueues;
            assert bootCfg.boot.resumeDevice == "/dev/vg0/swap";
            assert !(builtins.elem "nohibernate" bootCfg.boot.kernelParams);
            assert bootCfg.boot.kernel.sysctl."kernel.kexec_load_disabled" == 1;
            assert bootCfg.boot.loader.systemd-boot.enable;
            assert !bootCfg.boot.loader.systemd-boot.editor;
            assert sbCfg.boot.lanzaboote.enable;
            assert !sbCfg.boot.loader.systemd-boot.enable;
            assert fullCfg.boot.lanzaboote.enable;
            assert fullCfg.fileSystems ? "/home";
            assert fullCfg.fileSystems ? "/home/aragao/.cache";
            assert fullCfg.fileSystems ? "/home/aragao/.local/share/llm";
            assert fullCfg.fileSystems ? "/nix";
            assert fullCfg.fileSystems ? "/var/log";
            assert fullCfg.fileSystems ? "/srv/mirror";
            assert fullCfg.systemd.services ? btrbk-home-mirror;
            assert fullCfg.systemd.timers ? btrbk-home-mirror;
            let
              btrbkConf = pkgs.writeText "home-mirror.conf" fullCfg.environment.etc."btrbk/home-mirror.conf".text;
            in
            pkgs.runCommand "check-workstation-encrypted-eval"
              {
                nativeBuildInputs = [ pkgs.btrbk ];
              }
              ''
                btrbk -c ${btrbkConf} config print >/dev/null
                touch "$out"
              '';
          workstation-encrypt-migrate-guards =
            let
              migrateBin = "${
                self.packages.${system}.workstation-encrypt-migrate
              }/bin/workstation-encrypt-migrate";
            in
            pkgs.runCommand "check-workstation-encrypt-migrate-guards"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.gnugrep
                  pkgs.gawk
                ];
              }
              ''
                set -euo pipefail
                bin="${migrateBin}"

                # 1. CLI help and unknown-subcommand exit code
                help_out=$("$bin" --help)
                for sub in status phase2-stage phase3-rebuild phase3-install phase3-finish phase4a-secureboot phase4b-tpm2 phase4c-mirror; do
                  grep -Fq "$sub" <<< "$help_out"
                done
                set +e
                "$bin" nonexistent-cmd >/dev/null 2>&1
                rc=$?
                set -e
                test "$rc" -eq 2

                # 2. All privileged subcommands must refuse non-root execution
                for sub in phase2-stage phase3-rebuild phase3-install phase3-finish phase4a-secureboot phase4b-tpm2 phase4c-mirror; do
                  set +e
                  err=$("$bin" "$sub" 2>&1)
                  rc=$?
                  set -e
                  test "$rc" -eq 1
                  grep -Fq "run this subcommand as root" <<< "$err"
                done

                # 3. Hardware serial pinning (no mutable /dev/nvme[0-9] references)
                grep -Fq 'T700_DEV="/dev/disk/by-id/nvme-CT4000T700SSD3_2431E8BD0F05"' "$bin"
                grep -Fq 'EVO_PLUS_DEV="/dev/disk/by-id/nvme-Samsung_SSD_970_EVO_Plus_1TB_S59ANJ0N315556Z"' "$bin"
                grep -Fq 'EVO_DEV="/dev/disk/by-id/nvme-Samsung_SSD_970_EVO_1TB_S467NX0KA24526F"' "$bin"
                ! grep -Eq '/dev/nvme[0-9]' "$bin"

                # 4. Refusal guards: live T700 root, STAGE_VERIFIED before T700 wipe, Secure Boot before TPM2
                test "$(grep -Fc 'findmnt -n -o SOURCE /' "$bin")" -ge 2
                grep -Fq 'Refusing to touch T700' "$bin"
                stage_line=$(grep -Fn 'if [ ! -f "$mnt_stage/STAGE_VERIFIED" ]' "$bin" | head -n 1 | cut -d: -f1)
                erase_line=$(grep -Fn 'secure_erase_nvme "$T700_DEV"' "$bin" | head -n 1 | cut -d: -f1)
                test -n "$stage_line" && test -n "$erase_line" && test "$stage_line" -lt "$erase_line"
                grep -Fq 'Secure Boot: enabled' "$bin"

                # 5. Cryptography, performance, Secure Boot, TPM2, bootloader, and RAID1 invariants
                grep -Fq -- '--type luks2' "$bin"
                grep -Fq -- '--cipher aes-xts-plain64' "$bin"
                grep -Fq -- '--key-size 512' "$bin"
                grep -Fq -- '--sector-size 4096' "$bin"
                grep -Fq -- '--pbkdf argon2id' "$bin"
                grep -Fq -- '--allow-discards' "$bin"
                grep -Fq -- '--perf-no_read_workqueue' "$bin"
                grep -Fq -- '--perf-no_write_workqueue' "$bin"
                grep -Fq -- '--tpm2-pcrs=7' "$bin"
                grep -Fq -- '--tpm2-with-pin=yes' "$bin"
                grep -Fq -- '--install-bootloader' "$bin"
                grep -Fq -- '--no-reexec' "$bin"
                grep -Fq -- 'HOME=/root' "$bin"
                grep -Fq -- 'sbctl enroll-keys --microsoft' "$bin"
                grep -Fq 'chmod 0400 "$keyfile"' "$bin"
                grep -Fq -- '-d raid1 -m raid1' "$bin"
                grep -Fq 'cryptsetup luksAddKey' "$bin"
                ! grep -Eq 'btrfs[[:space:]]+property[[:space:]]+set.*ro[[:space:]]+false' "$bin"
                ! grep -Eq 'rm[[:space:]]+-rf[[:space:]]+/mnt' "$bin"

                touch "$out"
              '';
          tyler = builtins.head (
            builtins.filter (
              p: (p.pname or "") == "tyler"
            ) self.nixosConfigurations.workstation.config.home-manager.users.aragao.home.packages
          );
          local-llm-model-parity =
            let
              wsHome = self.nixosConfigurations.workstation.config.home-manager.users.${metadata.user.name};
              wsLocal = builtins.head wsHome.services.piModels.providers.llama-cpp.models;
              wsTylerLocal = wsHome.my.tyler.agent.providers.local;
              rawFulcrumStart = wsHome.systemd.user.services.fulcrum.Service.ExecStart;
              wsFulcrumStart =
                if builtins.isList rawFulcrumStart then builtins.head rawFulcrumStart else rawFulcrumStart;
            in
            assert wsTylerLocal.model == wsLocal.id;
            assert wsTylerLocal.max_tokens == wsLocal.maxTokens;
            assert wsTylerLocal.context_window == wsLocal.contextWindow;
            assert wsTylerLocal.vision == builtins.elem "image" wsLocal.input;
            pkgs.runCommand "check-local-llm-model-parity" { } ''
              grep -Eq "^export FULCRUM_LOCAL_LLM_MODEL=['\"]?${wsLocal.id}['\"]?$" ${wsFulcrumStart}
              grep -Eq "^export FULCRUM_LOCAL_LLM_CONTEXT_WINDOW=['\"]?${toString wsLocal.contextWindow}['\"]?$" ${wsFulcrumStart}
              grep -Eq "^export FULCRUM_LOCAL_LLM_MAX_TOKENS=['\"]?${toString wsLocal.maxTokens}['\"]?$" ${wsFulcrumStart}
              touch "$out"
            '';
          local-decision-parity =
            let
              wsHome = self.nixosConfigurations.workstation.config.home-manager.users.${metadata.user.name};
              prlHome = self.nixosConfigurations.prl-dev-vm.config.home-manager.users.${metadata.user.name};
              macCfg = self.darwinConfigurations.mac-work.config;
              macHome = macCfg.home-manager.users.${metadata.user.name};
              hasPkg = home: pname: builtins.any (p: (p.pname or p.name or "") == pname) home.home.packages;
              wsPlugin = wsHome.my.agentHarness.agyLocalDecisionPlugin;
              wsOrchPlugin = wsHome.my.agentHarness.agyLocalDecisionOrchPlugin;
            in
            assert nixpkgs.lib.assertMsg
              (
                wsHome.systemd.user.services ? local-decision
                && wsHome.systemd.user.services ? local-decision-proxy
                && !(wsHome.systemd.user.services ? local-decision-box)
                && (wsHome.home.sessionVariables.LOCAL_DECISION_URL or null) == "http://127.0.0.1:8090/v1/systemone"
                && builtins.elem "LOCAL_DECISION_URL=http://127.0.0.1:8090/v1/systemone" wsHome.systemd.user.services.t3code.Service.Environment
                && wsHome.home.file ? ".gemini/config/plugins/local-decision"
                && hasPkg wsHome "local-decision-ctl"
              )
              "workstation must run local-decision + proxy (no local-decision-box), export LOCAL_DECISION_URL, install local-decision-ctl, and wire the Antigravity plugin.";
            assert nixpkgs.lib.assertMsg
              (
                prlHome.systemd.user.sockets ? local-decision-forward
                && prlHome.systemd.user.services ? local-decision-forward
                && !(prlHome.systemd.user.services ? local-decision)
                && !(prlHome.systemd.user.services ? local-decision-proxy)
                &&
                  (prlHome.home.sessionVariables.LOCAL_DECISION_URL or null) == "http://127.0.0.1:8090/v1/systemone"
                && builtins.elem "LOCAL_DECISION_URL=http://127.0.0.1:8090/v1/systemone" prlHome.systemd.user.services.t3code.Service.Environment
                && !(prlHome.home.file ? ".gemini/config/plugins/local-decision")
                && hasPkg prlHome "local-decision-ctl"
              )
              "prl-dev-vm must forward local-decision via socket proxy, omit local server/proxy and Antigravity plugin, export LOCAL_DECISION_URL, and install local-decision-ctl.";
            assert nixpkgs.lib.assertMsg
              (
                macCfg.launchd.user.agents ? local-decision
                && macCfg.launchd.user.agents ? local-decision-proxy
                &&
                  (macHome.home.sessionVariables.LOCAL_DECISION_URL or null) == "http://127.0.0.1:8090/v1/systemone"
                && macHome.home.file ? ".gemini/config/plugins/local-decision"
                && (
                  !(macHome ? systemd)
                  || ((macHome.systemd.user.services or { }) == { } && (macHome.systemd.user.sockets or { }) == { })
                )
                && hasPkg macHome "local-decision-ctl"
              )
              "mac-work must define local-decision launchd agents, export LOCAL_DECISION_URL, wire the Antigravity plugin, have no systemd units, and install local-decision-ctl.";
            pkgs.runCommand "check-local-decision-parity"
              {
                nativeBuildInputs = [ pkgs.jq ];
              }
              ''
                set -euo pipefail
                jq -e '.name == "local-decision"' ${wsPlugin}/plugin.json >/dev/null
                jq -e '
                  (.["local-decision"].Stop[0].command | contains("hook stop"))
                  and .["local-decision"].PreToolUse[0].matcher == "run_command"
                  and (.["local-decision"].PreToolUse[0].hooks[0].command | contains("hook pre-tool-use"))
                  and (.["local-decision"].PreInvocation[0].command | contains("hook pre-invocation"))
                  and (.["local-decision"].PreInvocation[0].command | contains("LOCAL_DECISION_THIN_DESK=1") | not)
                ' ${wsPlugin}/hooks.json >/dev/null
                jq -e '
                  (.mcpServers["local-decision"].command | endswith("/bin/local-decision-ctl"))
                  and .mcpServers["local-decision"].args == ["mcp"]
                ' ${wsPlugin}/mcp_config.json >/dev/null

                jq -e '.name == "local-decision"' ${wsOrchPlugin}/plugin.json >/dev/null
                jq -e '
                  (.["local-decision"].Stop[0].command | contains("hook stop"))
                  and .["local-decision"].PreToolUse[0].matcher == "run_command"
                  and (.["local-decision"].PreToolUse[0].hooks[0].command | contains("hook pre-tool-use"))
                  and (.["local-decision"].PreInvocation[0].command | contains("hook pre-invocation"))
                  and (.["local-decision"].PreInvocation[0].command | contains("LOCAL_DECISION_THIN_DESK=1"))
                ' ${wsOrchPlugin}/hooks.json >/dev/null
                jq -e '
                  (.mcpServers["local-decision"].command | endswith("/bin/local-decision-ctl"))
                  and .mcpServers["local-decision"].args == ["mcp"]
                ' ${wsOrchPlugin}/mcp_config.json >/dev/null

                touch "$out"
              '';
          t3code-mcp-tunnel =
            let
              inherit (nixpkgs) lib;
              wsCfg = self.nixosConfigurations.workstation.config;
              expectedTunnelId = "2f3ed93f-14ea-48c4-84e1-87d5df29537e";
              expectedTeamName = "assistant-aragao";
              expectedAud = "643c5a50d9566761352333f897050aea8c8a741c305553cfe2d7107cc6916088";
              mkWsModOverrides =
                modules: (self.nixosConfigurations.workstation.extendModules { inherit modules; }).config;
              mkWsCfg = overrides: mkWsModOverrides [ { my.t3codeMcpTunnel = overrides; } ];
              disabledCfg = mkWsCfg { enable = lib.mkForce false; };
              strictNoBypassCfg = mkWsCfg {
                access.allowUnauthenticatedTokenExchange = lib.mkForce false;
                access.allowUnauthenticatedOAuthDiscovery = lib.mkForce false;
              };
              missingTunnelCfg = mkWsCfg { tunnelId = lib.mkForce null; };
              zeroUuidCfg = mkWsCfg {
                tunnelId = lib.mkForce "00000000-0000-0000-0000-000000000000";
              };
              noAccessCfg = mkWsCfg {
                access.required = lib.mkForce false;
              };
              missingCredsCfg = mkWsCfg {
                useSopsCredentials = lib.mkForce false;
                credentialsFile = lib.mkForce null;
              };
              badTeamCfg = mkWsCfg {
                access.teamName = lib.mkForce "assistant-aragao.cloudflareaccess.com";
              };
              badAudCfg = mkWsCfg {
                access.audTags = lib.mkForce [ "not-hex" ];
              };
              badHostCfg = mkWsCfg { hostname = lib.mkForce "bad;host"; };
              reservedHostCfg = mkWsCfg { hostname = lib.mkForce "t3-ws.faragao.net"; };
              trailingSlashUpstreamCfg = mkWsCfg { upstream = lib.mkForce "http://192.168.10.75:3773/"; };
              driftedUpstreamCfg = mkWsCfg { upstream = lib.mkForce "http://127.0.0.1:3773"; };
              exposedPortCfg = mkWsModOverrides [ { networking.firewall.allowedTCPPorts = [ 8444 ]; } ];
              badLocationAclCfg = mkWsModOverrides [
                {
                  services.nginx.virtualHosts."t3-mcp.faragao.net".locations."= /mcp".extraConfig =
                    lib.mkAfter "\nallow all;\n";
                }
              ];
              badCatchAllCfg = mkWsModOverrides [
                {
                  services.nginx.virtualHosts."_t3code-mcp".extraConfig = lib.mkForce "return 200;";
                }
              ];
              wrongHostCfg =
                (self.nixosConfigurations.prl-dev-vm.extendModules {
                  modules = [
                    ./system/t3code-mcp-tunnel.nix
                    {
                      my.t3codeMcpTunnel = {
                        enable = true;
                        tunnelId = expectedTunnelId;
                        useSopsCredentials = true;
                        access = {
                          required = true;
                          teamName = expectedTeamName;
                          audTags = [ expectedAud ];
                        };
                      };
                    }
                  ];
                }).config;
              failedAssertions = cfg: builtins.filter (a: !a.assertion) cfg.assertions;
              wsLocations = wsCfg.services.nginx.virtualHosts."t3-mcp.faragao.net".locations;
              expectedLocationNames = [
                "/"
                "= /.well-known/oauth-authorization-server"
                "= /.well-known/oauth-protected-resource"
                "= /.well-known/oauth-protected-resource/mcp"
                "= /api/auth/session"
                "= /connect-agent"
                "= /mcp"
                "= /oauth/mcp/approval"
                "= /oauth/mcp/authorize"
                "= /oauth/mcp/decision"
                "= /oauth/mcp/register"
                "= /oauth/mcp/revoke"
                "= /oauth/mcp/token"
                "^~ /assets/"
              ];
              proxiedLocations = lib.filterAttrs (name: _: name != "/") wsLocations;
              nonMcpProxiedLocations = lib.filterAttrs (name: _: name != "= /mcp") proxiedLocations;
              hasRequiredProxyHeaders =
                extra:
                lib.all (h: lib.hasInfix h extra) [
                  ''proxy_set_header Cookie "";''
                  ''proxy_set_header Proxy-Authorization "";''
                  ''proxy_set_header CF-Access-Client-Id "";''
                  ''proxy_set_header CF-Access-Client-Secret "";''
                  ''proxy_set_header Cf-Access-Jwt-Assertion "";''
                  ''proxy_set_header Cf-Access-Authenticated-User-Email "";''
                  "proxy_set_header X-Forwarded-Proto https;"
                ];
              enabledNginxUnit = wsCfg.systemd.units."nginx.service".unit;
              enabledCfUnit = wsCfg.systemd.units."cloudflared-t3-mcp.service".unit;
              enabledNginxExec = wsCfg.systemd.services.nginx.serviceConfig.ExecStart;
              enabledCfExec = wsCfg.systemd.services.cloudflared-t3-mcp.serviceConfig.ExecStart;
              strictCfExec = strictNoBypassCfg.systemd.services.cloudflared-t3-mcp.serviceConfig.ExecStart;
            in
            assert lib.assertMsg wsCfg.my.t3codeMcpTunnel.enable
              "my.t3codeMcpTunnel must be enabled on workstation with real tunnel & Access IDs.";
            assert lib.assertMsg (
              wsCfg.my.t3codeMcpTunnel.tunnelId == expectedTunnelId
              && wsCfg.my.t3codeMcpTunnel.useSopsCredentials
              && wsCfg.my.t3codeMcpTunnel.access.required
              && wsCfg.my.t3codeMcpTunnel.access.teamName == expectedTeamName
              && wsCfg.my.t3codeMcpTunnel.access.audTags == [ expectedAud ]
              && wsCfg.my.t3codeMcpTunnel.access.allowUnauthenticatedTokenExchange
              && wsCfg.my.t3codeMcpTunnel.access.allowUnauthenticatedOAuthDiscovery
            ) "my.t3codeMcpTunnel workstation config must match the provisioned tunnel and Access app.";
            assert lib.assertMsg (
              failedAssertions wsCfg == [ ]
            ) "Workstation my.t3codeMcpTunnel config must pass all assertions.";
            assert lib.assertMsg (
              builtins.attrNames wsLocations == expectedLocationNames
            ) "t3-mcp.faragao.net locations must match the exact 14-route allowlist.";
            assert lib.assertMsg (
              lib.trim (wsLocations."/".extraConfig or "") == "return 404;"
              && (wsLocations."/".proxyPass or null) == null
            ) "t3-mcp.faragao.net root location must return 404 without proxying.";
            assert lib.assertMsg (lib.all
              (loc: !(loc.proxyWebsockets or false) && hasRequiredProxyHeaders (loc.extraConfig or ""))
              (lib.attrValues proxiedLocations)
            ) "Every proxied t3-mcp location must disable WebSockets and scrub identity/access headers.";
            assert lib.assertMsg (lib.all
              (loc: lib.hasInfix ''proxy_set_header Authorization "";'' (loc.extraConfig or ""))
              (lib.attrValues nonMcpProxiedLocations)
            ) "Every non-/mcp proxied location must strip Authorization.";
            assert lib.assertMsg (
              !(lib.hasInfix ''proxy_set_header Authorization "";'' (wsLocations."= /mcp".extraConfig or ""))
            ) "= /mcp must forward Authorization bearer tokens.";
            assert lib.assertMsg (
              !(disabledCfg.systemd.services ? cloudflared-t3-mcp)
              && !(disabledCfg.services.nginx.virtualHosts ? "t3-mcp.faragao.net")
              && !(disabledCfg.services.nginx.virtualHosts ? "_t3code-mcp")
              && !(disabledCfg.sops.secrets ? t3_mcp_cloudflared_credentials)
              && !(lib.hasInfix "t3_mcp_" (disabledCfg.services.nginx.appendHttpConfig or ""))
            ) "t3codeMcpTunnel units, vhosts, sops secret, and http config must not exist when disabled.";
            assert lib.assertMsg (
              failedAssertions strictNoBypassCfg == [ ]
            ) "my.t3codeMcpTunnel must pass all assertions when both bypass flags are false.";
            assert lib.assertMsg (
              failedAssertions missingTunnelCfg != [ ]
            ) "my.t3codeMcpTunnel must fail closed when tunnelId is null.";
            assert lib.assertMsg (
              failedAssertions zeroUuidCfg != [ ]
            ) "my.t3codeMcpTunnel must reject the all-zero tunnel UUID.";
            assert lib.assertMsg (
              failedAssertions noAccessCfg != [ ]
            ) "my.t3codeMcpTunnel must fail closed when access.required is false.";
            assert lib.assertMsg (
              failedAssertions missingCredsCfg != [ ]
            ) "my.t3codeMcpTunnel must fail closed when useSopsCredentials = false and credentialsFile = null.";
            assert lib.assertMsg (
              failedAssertions badTeamCfg != [ ]
            ) "my.t3codeMcpTunnel must reject teamName containing .cloudflareaccess.com.";
            assert lib.assertMsg (
              failedAssertions badAudCfg != [ ]
            ) "my.t3codeMcpTunnel must reject non-64-hex AUD tags.";
            assert lib.assertMsg (
              failedAssertions badHostCfg != [ ]
            ) "my.t3codeMcpTunnel must reject invalid hostname characters.";
            assert lib.assertMsg (
              failedAssertions reservedHostCfg != [ ]
            ) "my.t3codeMcpTunnel must reject reserved hostname t3-ws.faragao.net.";
            assert lib.assertMsg (
              failedAssertions trailingSlashUpstreamCfg != [ ]
            ) "my.t3codeMcpTunnel must reject trailing-slash upstream.";
            assert lib.assertMsg (
              failedAssertions driftedUpstreamCfg != [ ]
            ) "my.t3codeMcpTunnel must reject upstream drifting from t3-ws.faragao.net.";
            assert lib.assertMsg (
              failedAssertions exposedPortCfg != [ ]
            ) "my.t3codeMcpTunnel must reject listenPort exposed in networking.firewall.";
            assert lib.assertMsg (
              failedAssertions badLocationAclCfg != [ ]
            ) "my.t3codeMcpTunnel must reject location-level allow/deny overrides.";
            assert lib.assertMsg (
              failedAssertions badCatchAllCfg != [ ]
            ) "my.t3codeMcpTunnel must reject altered _t3code-mcp catch-all vhost.";
            assert lib.assertMsg (
              failedAssertions wrongHostCfg != [ ]
            ) "my.t3codeMcpTunnel must fail closed on non-workstation hosts.";
            pkgs.runCommand "check-t3code-mcp-tunnel"
              {
                nativeBuildInputs = [
                  pkgs.cloudflared
                  pkgs.gnugrep
                  pkgs.gnused
                  pkgs.jq
                  pkgs.openssl
                  wsCfg.services.nginx.package
                ];
              }
              ''
                set -euo pipefail
                test -d ${enabledNginxUnit}
                test -d ${enabledCfUnit}

                cf_cfg="$(printf '%s\n' ${lib.escapeShellArg enabledCfExec} | sed -n 's/.*--config \([^ ]*\).*/\1/p')"
                strict_cf_cfg="$(printf '%s\n' ${lib.escapeShellArg strictCfExec} | sed -n 's/.*--config \([^ ]*\).*/\1/p')"
                nginx_conf="$(printf '%s\n' ${lib.escapeShellArg enabledNginxExec} | sed -n "s/.*-c '\([^']*\)'.*/\1/p")"
                test -s "$cf_cfg"
                test -s "$strict_cf_cfg"
                test -s "$nginx_conf"

                jq -e '
                  (.ingress | length) == 2
                  and .ingress[0].hostname == "t3-mcp.faragao.net"
                  and (.ingress[0].path // null) == null
                  and .ingress[0].originRequest.access.required == true
                  and .ingress[1].service == "http_status:404"
                ' "$strict_cf_cfg" >/dev/null
                cloudflared tunnel --config "$strict_cf_cfg" ingress validate

                jq -e '
                  .tunnel == "${expectedTunnelId}"
                  and .ingress[0].hostname == "t3-mcp.faragao.net"
                  and .ingress[0].path == "^/oauth/mcp/token$"
                  and .ingress[0].service == "http://127.0.0.1:8444"
                  and (.ingress[0].originRequest.access // null) == null
                  and .ingress[1].hostname == "t3-mcp.faragao.net"
                  and .ingress[1].path == "^/\\.well-known/(oauth-protected-resource(/mcp)?|oauth-authorization-server)$"
                  and .ingress[1].service == "http://127.0.0.1:8444"
                  and (.ingress[1].originRequest.access // null) == null
                  and .ingress[2].hostname == "t3-mcp.faragao.net"
                  and (.ingress[2].path // null) == null
                  and .ingress[2].service == "http://127.0.0.1:8444"
                  and .ingress[2].originRequest.access.required == true
                  and .ingress[2].originRequest.access.teamName == "${expectedTeamName}"
                  and .ingress[2].originRequest.access.audTag == ["${expectedAud}"]
                  and .ingress[3].service == "http_status:404"
                ' "$cf_cfg" >/dev/null

                cloudflared tunnel --config "$cf_cfg" ingress validate
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/oauth/mcp/token | grep -q 'Matched rule #0'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net//oauth/mcp/token | grep -qE 'Matched rule #(0|2)'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/%6fauth/mcp/token | grep -qE 'Matched rule #(0|2)'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/mcp/../oauth/mcp/token | grep -qE 'Matched rule #(0|2)'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/.well-known/oauth-protected-resource | grep -q 'Matched rule #1'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/.well-known/oauth-protected-resource/mcp | grep -q 'Matched rule #1'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/.well-known/oauth-authorization-server | grep -q 'Matched rule #1'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/.well-known/oauth-protected-resource/extra | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/.well-known/oauth-protected-resource/mcp/extra | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/.well-known/oauth-authorization-server/extra | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/.well-known/openid-configuration | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/.well-known/t3/environment | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/Xwell-known/oauth-authorization-server | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/oauth/mcp/token/extra | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/mcp | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/oauth/mcp/register | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://t3-mcp.faragao.net/token | grep -q 'Matched rule #2'
                cloudflared tunnel --config "$cf_cfg" ingress rule https://evil.faragao.net/ | grep -q 'Matched rule #3'

                grep -q 'listen 127.0.0.1:8444' "$nginx_conf"
                grep -q 'return 444;' "$nginx_conf"
                grep -q 'return 404;' "$nginx_conf"
                grep -q 'allow 127.0.0.1;' "$nginx_conf"
                grep -q 'deny all;' "$nginx_conf"
                grep -q 'proxy_pass http://192.168.10.75:3773/mcp;' "$nginx_conf"
                grep -q 'proxy_pass http://192.168.10.75:3773/assets/;' "$nginx_conf"
                grep -q '\$request_uri !~ "\^/oauth/mcp/token(\\\.\*)?\$"' "$nginx_conf" || grep -q '\$request_uri !~ "\^/oauth/mcp/token' "$nginx_conf"
                grep -q 'proxy_set_header CF-Access-Client-Secret "";' "$nginx_conf"
                grep -q 'proxy_set_header Cookie "";' "$nginx_conf"
                grep -q 'proxy_set_header Authorization "";' "$nginx_conf"
                grep -q 'proxy_set_header Proxy-Authorization "";' "$nginx_conf"
                grep -q 'proxy_set_header Cf-Access-Authenticated-User-Email "";' "$nginx_conf"
                grep -q 'map \$http_cf_connecting_ip \$t3_mcp_client_ip' "$nginx_conf"
                grep -q 'map \$t3_mcp_client_ip \$t3_mcp_rate_key' "$nginx_conf"
                grep -q 'limit_req_zone \$t3_mcp_rate_key zone=t3_mcp_token:10m rate=10r/m;' "$nginx_conf"
                grep -q 'limit_req zone=t3_mcp_token burst=5 nodelay;' "$nginx_conf"
                grep -q 'limit_req_zone \$t3_mcp_rate_key zone=t3_mcp_discovery:10m rate=30r/m;' "$nginx_conf"
                grep -q 'limit_req zone=t3_mcp_discovery burst=10 nodelay;' "$nginx_conf"
                grep -q 'limit_req_status 429;' "$nginx_conf"
                grep -q 'client_max_body_size 64k;' "$nginx_conf"
                grep -q 'client_max_body_size 16k;' "$nginx_conf"

                nginx_tmp="$(mktemp -d)"
                trap 'rm -rf "$nginx_tmp"' EXIT
                mkdir -p "$nginx_tmp/logs" "$nginx_tmp/run/nginx" "$nginx_tmp/run/tyler-mobile-approve" "$nginx_tmp/acme" "$nginx_tmp/cache"
                touch "$nginx_tmp/run/tyler-mobile-approve/auth.conf"
                openssl req -x509 -newkey rsa:2048 -nodes \
                  -keyout "$nginx_tmp/acme/key.pem" \
                  -out "$nginx_tmp/acme/fullchain.pem" \
                  -subj '/CN=test' -days 1 2>/dev/null
                sed \
                  -e "s|/run/nginx/|$nginx_tmp/run/nginx/|g" \
                  -e "s|/run/tyler-mobile-approve/auth.conf|$nginx_tmp/run/tyler-mobile-approve/auth.conf|g" \
                  -e "s|/var/lib/acme/[^ ;]*/fullchain.pem|$nginx_tmp/acme/fullchain.pem|g" \
                  -e "s|/var/lib/acme/[^ ;]*/chain.pem|$nginx_tmp/acme/fullchain.pem|g" \
                  -e "s|/var/lib/acme/[^ ;]*/key.pem|$nginx_tmp/acme/key.pem|g" \
                  -e "s|/var/cache/nginx|$nginx_tmp/cache|g" \
                  -e "s|/var/spool/nginx|$nginx_tmp/cache|g" \
                  -e "s|/var/log/nginx|$nginx_tmp/logs|g" \
                  -e "s|listen 0\.0\.0\.0:443|listen 127.0.0.1:18443|g" \
                  -e "s|listen 0\.0\.0\.0:8443|listen 127.0.0.1:18445|g" \
                  -e "s|listen 192\.168\.10\.75:8443|listen 127.0.0.1:18445|g" \
                  -e "s|listen 127\.0\.0\.1:8444|listen 127.0.0.1:18444|g" \
                  -e "s|listen 0\.0\.0\.0:80|listen 127.0.0.1:18080|g" \
                  -e "s|listen \[::\]:443|listen [::1]:18443|g" \
                  -e "s|listen \[::\]:80|listen [::1]:18080|g" \
                  -e "s|^http {|http { access_log $nginx_tmp/logs/access.log; client_body_temp_path $nginx_tmp/cache/body; proxy_temp_path $nginx_tmp/cache/proxy; fastcgi_temp_path $nginx_tmp/cache/fastcgi; uwsgi_temp_path $nginx_tmp/cache/uwsgi; scgi_temp_path $nginx_tmp/cache/scgi;|" \
                  "$nginx_conf" > "$nginx_tmp/full.conf"
                nginx -t -p "$nginx_tmp" -c "$nginx_tmp/full.conf" -e "$nginx_tmp/err.log"

                touch "$out"
              '';
          workstation-display-gpu =
            let
              wsHome = self.nixosConfigurations.workstation.config.home-manager.users.${metadata.user.name};
              prlHome = self.nixosConfigurations.prl-dev-vm.config.home-manager.users.${metadata.user.name};
              wsEnvText = wsHome.xdg.configFile."uwsm/env-hyprland".text;
              prlEnvText = prlHome.xdg.configFile."uwsm/env-hyprland".text;
              wsEnvFile = pkgs.writeText "workstation-env-hyprland.sh" wsEnvText;
              wsHyprText = wsHome.xdg.configFile."hypr/hyprland.lua".text;
              wsHyprFile = pkgs.writeText "workstation-hyprland.lua" wsHyprText;
              wsNiriText = wsHome.xdg.configFile."niri/config.kdl".text;
              prlNiriText = prlHome.xdg.configFile."niri/config.kdl".text;
              wsNiriFile = pkgs.writeText "workstation-niri.kdl" wsNiriText;
              wsNoctaliaFile = wsHome.xdg.configFile."noctalia/config.toml".source;
              rawLlmStart = wsHome.systemd.user.services.local-llm.Service.ExecStart;
              # The check only inspects the ExecStart flags; discard string context so
              # llama-cpp-rocm bumps do not force a full ROCm build inside checks.*.fast.
              wsLlmStart = builtins.unsafeDiscardStringContext (
                if builtins.isList rawLlmStart then builtins.head rawLlmStart else rawLlmStart
              );
              niriPkg = unstablePkgsBySystem.${system}.niri;
              wsDisplays = metadata.machines.workstation.displays;
            in
            assert !(nixpkgs.lib.hasInfix "AQ_DRM_DEVICES" prlEnvText);
            assert !(nixpkgs.lib.hasInfix "render-drm-device" prlNiriText);
            assert !(nixpkgs.lib.hasInfix "open-on-output \"${wsDisplays.dp1}\"" prlNiriText);
            pkgs.runCommand "check-workstation-display-gpu"
              {
                nativeBuildInputs = [
                  pkgs.bash
                  pkgs.python3
                  niriPkg
                ];
              }
              ''
                sh -n ${wsEnvFile}
                if grep -Eq 'AQ_DRM_DEVICES=.*(by-path|0000:)' ${wsEnvFile}; then
                  echo "raw PCI by-path colon found in AQ_DRM_DEVICES" >&2
                  exit 1
                fi
                grep -Fq 'readlink -f /dev/dri/by-path/pci-0000:07:00.0-card' ${wsEnvFile}
                grep -Fq 'readlink -f /dev/dri/by-path/pci-0000:03:00.0-card' ${wsEnvFile}

                mkdir -p "$TMPDIR/dri"
                touch "$TMPDIR/dri/card2" "$TMPDIR/dri/card1"
                printf '%s\n' \
                  '#!${pkgs.bash}/bin/bash' \
                  'case "''${*: -1}" in' \
                  '  */pci-0000:07:00.0-card) [ "''${MOCK_PRIMARY:-1}" = 1 ] && printf "%s\n" "$TMPDIR/dri/card2" ;;' \
                  '  */pci-0000:03:00.0-card) [ "''${MOCK_SECONDARY:-1}" = 1 ] && printf "%s\n" "$TMPDIR/dri/card1" ;;' \
                  'esac' > "$TMPDIR/mock-readlink"
                chmod +x "$TMPDIR/mock-readlink"
                sed -e "s|/nix/store/[^[:space:]]*/bin/readlink|$TMPDIR/mock-readlink|g" \
                    -e 's/\[ -c /[ -e /g' ${wsEnvFile} > "$TMPDIR/test-env.sh"
                got_both="$(MOCK_PRIMARY=1 MOCK_SECONDARY=1 sh -c ". \"$TMPDIR/test-env.sh\" && printf '%s' \"\$AQ_DRM_DEVICES\"")"
                test "$got_both" = "$TMPDIR/dri/card2:$TMPDIR/dri/card1"
                got_primary="$(MOCK_PRIMARY=1 MOCK_SECONDARY=0 sh -c ". \"$TMPDIR/test-env.sh\" && printf '%s' \"\$AQ_DRM_DEVICES\"")"
                test "$got_primary" = "$TMPDIR/dri/card2"
                got_secondary="$(MOCK_PRIMARY=0 MOCK_SECONDARY=1 sh -c ". \"$TMPDIR/test-env.sh\" && printf '%s' \"\$AQ_DRM_DEVICES\"")"
                test "$got_secondary" = "$TMPDIR/dri/card1"
                got_none="$(MOCK_PRIMARY=0 MOCK_SECONDARY=0 sh -c ". \"$TMPDIR/test-env.sh\" && printf '%s' \"\''${AQ_DRM_DEVICES:-}\"")"
                test -z "$got_none"

                niri validate -c ${wsNiriFile}
                grep -Fq 'render-drm-device "/dev/dri/by-path/pci-0000:07:00.0-render"' ${wsNiriFile}
                grep -Fq 'open-on-output "${wsDisplays.dp2}"' ${wsNiriFile}
                grep -Fq 'open-on-output "${wsDisplays.dp3}"' ${wsNiriFile}
                grep -Fq 'open-on-output "${wsDisplays.dp1}"' ${wsNiriFile}
                grep -Fq 'output "${wsDisplays.dp3}"' ${wsNiriFile}
                grep -Fq 'output "${wsDisplays.dp2}"' ${wsNiriFile}
                grep -Fq 'output "${wsDisplays.dp1}"' ${wsNiriFile}
                awk '/output "${wsDisplays.dp1}" \{/{in_dp1=1} in_dp1 && /focus-at-startup/{found=1} in_dp1 && /\}/{in_dp1=0} END{exit !found}' ${wsNiriFile}
                grep -Eq 'spawn-at-startup "[^"]*/bin/xrandr" "--output" "${wsDisplays.dp1}" "--primary"' ${wsNiriFile}
                grep -Fq '["output"] = "${wsDisplays.dp3}"' ${wsHyprFile}
                grep -Fq '["output"] = "${wsDisplays.dp2}"' ${wsHyprFile}
                grep -Fq '["output"] = "${wsDisplays.dp1}"' ${wsHyprFile}
                grep -Fq '["monitor"] = "${wsDisplays.dp2}"' ${wsHyprFile}
                grep -Fq '["monitor"] = "${wsDisplays.dp3}"' ${wsHyprFile}
                grep -Fq '["monitor"] = "${wsDisplays.dp1}"' ${wsHyprFile}
                grep -Eq 'hl\.exec_cmd\("[^"]*/bin/xrandr --output ${wsDisplays.dp1} --primary"\)' ${wsHyprFile}
                grep -Fq 'hl.dispatch(hl.dsp.focus({ monitor = "${wsDisplays.dp1}" }))' ${wsHyprFile}
                awk '/^\[notification\]/{sec="notification"; next} /^\[osd\]/{sec="osd"; next} /^\[/{sec=""; next} sec=="notification" && /^monitors = \[.*"${wsDisplays.dp1}".*\]/{n=1} sec=="osd" && /^monitors = \[.*"${wsDisplays.dp1}".*\]/{o=1} END{exit !(n && o)}' ${wsNoctaliaFile}
                PYTHONDONTWRITEBYTECODE=1 python3 ${self.outPath}/home/desktop/niri-workspace.test.py

                printf '%s\n' ${pkgs.lib.escapeShellArg wsLlmStart} | grep -Fq '/bin/llama-server'
                if ! printf '%s\n' ${pkgs.lib.escapeShellArg wsLlmStart} | grep -Fq '/bin/local-llm-launch' &&
                   ! printf '%s\n' ${pkgs.lib.escapeShellArg wsLlmStart} | grep -Eq -- '--device[[:space:]]+ROCm0'; then
                  echo "expected /bin/local-llm-launch or --device ROCm0 in local-llm ExecStart" >&2
                  exit 1
                fi
                if printf '%s\n' ${pkgs.lib.escapeShellArg wsLlmStart} | grep -Eq -- '--device[[:space:]]+Vulkan'; then
                  echo "hardcoded --device Vulkan index found in local-llm ExecStart" >&2
                  exit 1
                fi

                touch "$out"
              '';
          tyler-agent-config-parity =
            let
              wsEval = self.nixosConfigurations.workstation.extendModules {
                modules = [
                  {
                    home-manager.users.${metadata.user.name}.my.tyler.agent = {
                      default_provider = nixpkgs.lib.mkForce "local";
                      dev_inspect_origins = nixpkgs.lib.mkForce [ "https://parity.invalid" ];
                      providers.parity = {
                        kind = "openai_compat";
                        model = "parity-test";
                        base_url = "http://127.0.0.1:9999/v1";
                      };
                    };
                  }
                ];
              };
              wsHome = wsEval.config.home-manager.users.${metadata.user.name};
              nixFieldsJson = pkgs.writeText "tyler-nix-agent-fields.json" (
                builtins.toJSON (builtins.attrNames wsHome.my.tyler.agent)
              );
              renderedConfig = wsHome.xdg.configFile."tyler/config.toml".source;
              agentRs = "${inputs.tyler.outPath}/crates/tyler-ipc/src/agent_types.rs";
            in
            pkgs.runCommand "check-tyler-agent-config-parity"
              {
                nativeBuildInputs = [
                  self.packages.${system}.tyler-config-parity
                  pkgs.toml2json
                ];
              }
              ''
                toml2json < ${renderedConfig} > rendered-config.json
                tyler-config-parity \
                  --agent-rs ${agentRs} \
                  --nix-fields ${nixFieldsJson} \
                  --config-json rendered-config.json
                touch "$out"
              '';
          nix-flake-check = self.packages.${system}.nix-flake-check;
          flake-bump = self.packages.${system}.flake-bump;
          server-no-private-ssh =
            let
              poisonedInputs =
                inputs
                // nixpkgs.lib.genAttrs privateSshInputs (
                  name: throw "server host must not evaluate private SSH flake input '${name}'"
                );
              talaEval = mkLinuxHost poisonedInputs "tala" metadata.machines.tala;
              mauiEval = mkLinuxHost poisonedInputs "maui" metadata.machines.maui;
            in
            assert talaEval.config.systemd.services.systemd-networkd-wait-online.enable;
            assert builtins.elem "network-online.target" talaEval.config.systemd.services.nginx.after;
            assert builtins.elem "network-online.target" talaEval.config.systemd.services.nginx.wants;
            assert builtins.elem "network-online.target"
              talaEval.config.systemd.services."netwatch-unit-alert@".after;
            assert builtins.elem "network-online.target"
              talaEval.config.systemd.services."netwatch-unit-alert@".wants;
            assert builtins.elem "_netdev" talaEval.config.fileSystems."/srv/immich".options;
            assert builtins.elem "x-systemd.after=network-online.target"
              talaEval.config.fileSystems."/srv/immich".options;
            assert talaEval.config.system.autoUpgrade.enable;
            assert builtins.elem "github:NixOS/nixpkgs/nixos-26.11" talaEval.config.system.autoUpgrade.flags;
            assert mauiEval.config.system.autoUpgrade.enable;
            assert builtins.elem "github:NixOS/nixpkgs/nixos-26.11" mauiEval.config.system.autoUpgrade.flags;
            assert talaEval.config.services.forgejo.enable;
            assert builtins.elem "network-online.target" talaEval.config.systemd.services.forgejo.after;
            assert builtins.elem "network-online.target" mauiEval.config.systemd.services.nginx.after;
            builtins.seq talaEval.config.system.build.toplevel.drvPath (
              builtins.seq mauiEval.config.system.build.toplevel.drvPath (
                pkgs.runCommand "check-server-no-private-ssh" { } ''touch "$out"''
              )
            );
        }
        // nixpkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          pi-elevate-askpass = pkgs.callPackage ./pkgs/pi-elevate { };
          tern-interact-tsp = applicationPkgs.${system}.callPackage ./pkgs/tern-interact-tsp/package.nix {
            piElevateAskpass = pkgs.callPackage ./pkgs/pi-elevate { };
          };
          herdr-focus = pkgs.callPackage ./pkgs/herdr-focus.nix { };
          silence-log-martians = pkgs.callPackage ./pkgs/silence-log-martians.nix { };
          tyler-oauth-login = pkgs.callPackage ./pkgs/tyler-oauth-login.nix { };
          tern-desktop-entry =
            let
              ternPkg = self.packages.${system}.tern;
              desktopFile = "${ternPkg}/share/applications/so.stencil.tern.desktop";
              iconFile = "${ternPkg}/share/icons/hicolor/256x256/apps/so.stencil.tern.png";
            in
            pkgs.runCommand "check-tern-desktop-entry" { } ''
              test -f ${desktopFile}
              test -f ${iconFile}
              grep -Fq 'Exec="${ternPkg}/bin/tern"' ${desktopFile}
              if grep -Fq '.tern-wrapped' ${desktopFile}; then
                echo "so.stencil.tern.desktop must invoke wrapped bin/tern, not .tern-wrapped" >&2
                exit 1
              fi
              touch "$out"
            '';
          tern-plugins =
            let
              ternPkg = self.packages.${system}.tern;
            in
            pkgs.runCommand "check-tern-plugins"
              {
                nativeBuildInputs = [
                  pkgs.jq
                  pkgs.luau-lsp
                ];
              }
              ''
                export HOME="$TMPDIR/home"
                export XDG_CONFIG_HOME="$TMPDIR/config"
                export XDG_STATE_HOME="$TMPDIR/state"
                export XDG_CACHE_HOME="$TMPDIR/cache"
                export STENCIL_GPU=cpu
                export VK_ICD_FILENAMES="$(echo ${pkgs.mesa}/share/vulkan/icd.d/lvp_icd.*.json)"
                mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME/tern-hud/panes" "$XDG_CACHE_HOME" "$TMPDIR/luau-types" "$TMPDIR/bin"

                # 1. Static Luau strict typecheck against Tern's generated API definitions.
                ${ternPkg}/bin/tern plugin types "$TMPDIR/luau-types" >/dev/null
                test -s "$TMPDIR/luau-types/tern.d.luau"
                mapfile -t luau_files < <(find "${self.outPath}/home/desktop/tern/plugins" -name '*.luau' | sort)
                test "''${#luau_files[@]}" -gt 0
                luau-lsp analyze \
                  --definitions="$TMPDIR/luau-types/tern.d.luau" \
                  --platform=standard \
                  "''${luau_files[@]}"

                # 2. Mock tyler-vault-ctl so headless runtime checks verify tyler-vault/status widget & card.
                FUTURE_EXP=$(( $(date +%s) + 900 ))
                cat > "$TMPDIR/bin/tyler-vault-ctl" <<EOF
                #!/bin/sh
                profile=""
                while [ \$# -gt 0 ]; do
                  case "\$1" in
                    --profile) profile="\$2"; shift 2 ;;
                    status|list|agents|requests|activity|call) break ;;
                    *) shift ;;
                  esac
                done
                sub="\$1"
                case "\$profile:\$sub" in
                  automation-work:status)
                    printf '{"exists":true,"locked":false,"mode":"auto","profile":"automation-work","screen_locked":false,"unattended_unlocked":true,"blind_fill_ready":true}\n'
                    ;;
                  automation-work:list)
                    printf '{"items":[{"id":"item-1","alias":"work-sudo","kind":"sudo","origins":["sudo://workstation"],"fields":["username","password"]}],"desktop_preferences":{}}\n'
                    ;;
                  automation-work:agents)
                    printf '{"agents":[],"grants":[],"suspended":[],"ttl_seconds":300}\n'
                    ;;
                  automation-work:requests)
                    printf '{"requests":[],"paused":[]}\n'
                    ;;
                  automation-work:activity)
                    printf '{"activity":[]}\n'
                    ;;
                  automation-work:call)
                    if [ "\$2" = "sudo_leases" ]; then
                      printf '{"tasks":[{"task":"task-1","agent":"omp","label":"rebuild","expires_at":$FUTURE_EXP,"scopes":[{"item":"item-1","origin":"sudo://workstation","resource":"nixos-rebuild *"}]}],"grants":[],"pending":[]}\n'
                    else
                      printf '{"ok":true}\n'
                    fi
                    ;;
                  automation-personal:status)
                    printf '{"exists":true,"locked":true,"mode":"unattended","profile":"automation-personal","screen_locked":false,"unattended_unlocked":false,"blind_fill_ready":false}\n'
                    ;;
                  *)
                    printf '{}\n'
                    ;;
                esac
                EOF
                chmod +x "$TMPDIR/bin/tyler-vault-ctl"
                export PATH="$TMPDIR/bin:$PATH"
                NOW_MS=$(( $(date +%s) * 1000 ))
                cat > "$XDG_STATE_HOME/tern-hud/panes/64424509450.json" <<EOF
                {"v":1,"pid":99999,"paneId":"64424509450","updatedAtMs":$NOW_MS,"cwd":"/tmp","model":"gemini-4-neon","provider":"litellm","thinkingLevel":"high","sessionName":"ci","context":{"percent":34.0,"tokens":352000,"window":1048576,"compactions":0},"cache":{"latestHit":99.0,"overallHit":94.3,"read":47000000,"write":0,"uncached":3300000,"savingsUsd":134.34,"recentHits":[99,99]},"throughput":{"streaming":false,"phase":"idle","liveTokPerSec":null,"lastTokPerSec":64.8,"avgTokPerSec":64.8,"peakTokPerSec":64.8,"lastTtftMs":4100,"recentRates":[64.8]},"session":{"costUsd":23.02,"subagentCostUsd":0.82,"input":3300000,"output":254000,"totalTokens":50554000,"turns":227,"toolCalls":363,"toolErrors":0,"activeMs":272000,"activeSinceMs":null,"startedAtMs":$((NOW_MS - 132000000))}}
                EOF

                SOCK="$TMPDIR/tern.sock"
                ${ternPkg}/bin/tern serve --control "$SOCK" >"$TMPDIR/serve.log" 2>&1 &
                SERVE_PID=$!
                trap 'kill "$SERVE_PID" 2>/dev/null || true' EXIT

                for _ in $(seq 1 50); do
                  [ -S "$SOCK" ] && break
                  sleep 0.2
                done
                test -S "$SOCK"

                ${ternPkg}/bin/tern ctl --control "$SOCK" plugins load "${self.outPath}/home/desktop/tern/plugins"
                ${ternPkg}/bin/tern ctl --control "$SOCK" widgets set cwd git hud/context@ring hud/cache@bar hud/throughput@graph hud/session@text tyler-vault/status@text
                ${ternPkg}/bin/tern ctl --control "$SOCK" wait 400

                BAR_JSON=$(${ternPkg}/bin/tern ctl --control "$SOCK" tree '#widgetbar')
                printf '%s\n' "$BAR_JSON" | jq -e '.ok == true and (.nodes[0].text | contains("34% · 352k") and contains("99%") and contains("64.8 tok/s") and contains("$23.02 · 4m 32s") and contains("Vault · P🔒 W✓"))' >/dev/null

                DUMP_JSON=$(${ternPkg}/bin/tern ctl --control "$SOCK" dump '#widgetbar .wg')
                printf '%s\n' "$DUMP_JSON" | jq -e '.ok == true and (.elements[0].rect[0] > 100)' >/dev/null

                for w in hud/context hud/cache hud/throughput hud/session tyler-vault/status; do
                  ${ternPkg}/bin/tern ctl --control "$SOCK" widgets card "$w" >/dev/null
                  CARD_JSON=$(${ternPkg}/bin/tern ctl --control "$SOCK" tree '.wgc')
                  printf '%s\n' "$CARD_JSON" | jq -e '.ok == true and (.count == 1)' >/dev/null
                  if [ "$w" = "tyler-vault/status" ]; then
                    printf '%s\n' "$CARD_JSON" | jq -e '(.nodes[0].text | contains("Unlocked (auto)") and contains("0 / 1") and contains("Revoke Sudo"))' >/dev/null
                  fi
                done
                ${ternPkg}/bin/tern ctl --control "$SOCK" quit >/dev/null || true
                wait "$SERVE_PID" 2>/dev/null || true

                if grep -iE 'plugin (window|host) entry failed|plugin handler failed|left out' "$TMPDIR/serve.log"; then
                  echo "Tern plugin check failed with runtime errors" >&2
                  exit 1
                fi
                touch "$out"
              '';
        }
      );
    };
}
