{
  pkgs,
  lib,
  unstable-pkgs,
  personalOnly,
  appearance,
  hostName,
  isBuildWorker ? false,
  isCloudAgent ? false,
  # Provided via specialArgs in flake.nix; safe to use in `imports`.
  # Reading pkgs.stdenv.hostPlatform inside imports triggers infinite
  # recursion since pkgs comes from _module.args, which depends on
  # config, which depends on imports being resolved.
  isDarwinHost ? false,
  ...
}:

let
  # pkgs.stdenv.hostPlatform.isLinux IS safe inside `config = { ... }`
  # (post-evaluation), so we keep this binding for the home.packages
  # and xdg.desktopEntries gates below.
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  netskopeK8sWrap = pkgs.callPackage ../../pkgs/netskope-k8s-wrap.nix { };
  wrapK8s =
    pkg: bin:
    if !personalOnly then
      netskopeK8sWrap.wrap {
        inherit pkg bin;
      }
    else
      pkg;
in
{
  imports = [
    ./zsh.nix
    ./fish.nix
    ./tmux.nix
    ./starship.nix
    ./zoxide.nix
    ./atuin.nix
    ./carapace.nix
    ./pay-respects.nix
    ./git.nix
    ./fastfetch.nix
    ./btop.nix
    ./nvim-lazyvim.nix
    ./development.nix
    ./rust.nix
    ./agents.nix
    ./yt-summarize.nix
    ./docker.nix
    ./fzf.nix
    # Cross-platform programs.ssh — defines the github-personal /
    # github-work host aliases that point at sops-decrypted identity
    # files. Loaded on Linux and macOS; agent/askpass wiring stays
    # platform-specific (see gpg.nix on Linux).
  ]
  ++ lib.optionals (!isBuildWorker) [ ./k9s.nix ]
  ++ lib.optionals (hostName == "workstation") [ ./android.nix ]
  ++
    lib.optionals
      (
        hostName != "prl-dev-vm"
        && hostName != "workstation"
        && hostName != "mac-work"
        && !isBuildWorker
        && !isCloudAgent
      )
      [
        ./mise.nix
      ]
  ++ lib.optionals (!personalOnly) [ ./ssh-config.nix ]
  ++ lib.optionals (!personalOnly && !isBuildWorker && !isCloudAgent) [ ./gcp-agent.nix ]
  ++ lib.optionals isBuildWorker [ ./worker-git-credentials.nix ]
  ++ lib.optionals personalOnly [ ./personal-identity.nix ]
  ++ lib.optionals (!isDarwinHost) [
    # Google Workspace CLI wrappers backed by the Linux-only browser-task broker.
    ./chat-send.nix
    ./email-send.nix
    ./gws.nix
  ]
  ++ lib.optionals (!isDarwinHost && !isBuildWorker && !isCloudAgent) [
    # gpg/ssh-agent management here is built on systemd-user units +
    # Linux paths (pinentry-qt, gcr-ssh-agent masking). macOS uses
    # launchd + the system keychain; wire that separately if needed.
    # `xdg.desktopEntries` is a Linux-only HM option (the option name
    # itself is undefined on Darwin), so the entire feature lives in a
    # separately-imported module.
    ./desktop-entries.nix
  ]
  ++ lib.optionals (!isDarwinHost && !personalOnly && !isBuildWorker && !isCloudAgent) [
    ./gpg.nix
    ./ssh-add-keys.nix
    ./gpg-add-keys.nix
  ]
  ++ lib.optionals isDarwinHost [
    # AeroSpace tiling-WM config — niri's closest macOS analog. The
    # binary itself is installed via the homebrew cask in
    # darwin/homebrew.nix; this module only owns ~/.config/aerospace.
    ./aerospace.nix
    # SketchyBar status bar config (workspaces, front app, clock, battery,
    # CPU/RAM/network) paired with `services.sketchybar` in darwin/sketchybar.nix.
    ./sketchybar.nix
    # Ghostty config — same font/theme/opacity as the Linux side. The
    # module is platform-aware and skips the nixpkgs ghostty install on
    # Darwin (where the homebrew cask provides it).
    ../desktop/ghostty.nix
    # Kitty config — same palette/font as Linux. The module skips the
    # nixpkgs kitty package on Darwin; the homebrew cask provides the app.
    ../desktop/kitty.nix
    # Tern terminal app + CLI + outline plugin (syncs Tern.app into ~/Applications).
    ../desktop/tern.nix
    # T3 Code desktop client + CLI (syncs T3 Code (Beta).app into ~/Applications;
    # connects to remote t3 serve daemons on prl-dev-vm / workstation without running a local server).
    ../desktop/t3code.nix
    # Wallpaper image derivation. Linux pulls this in via
    # home/desktop/default.nix; on macOS we need it for
    # ./macos-wallpaper.nix to reference.
    ../desktop/wallpapers.nix
    # Apply the macOS desktop wallpaper via AppleScript on every HM
    # activation. Pulls from the wallpapers derivation above.
    ./macos-wallpaper.nix
    # Generate one `.app` bundle per entry in
    # home/desktop/web-apps-data.nix so each web app gets a Spotlight
    # / Raycast / Launchpad / AeroSpace launcher. Ships a Darwin
    # `browser-app` script alongside.
    ../desktop/web-apps-macos.nix
    # Seed Brave's Personal/ and Work/ profile directories so the
    # on-disk dir names line up with the display names referenced by
    # web-apps-data.nix entries. Ships a `brave-profiles-reset` script
    # for the one-shot cleanup. See module header for the workflow.
    # (Linux pulls the same module in via home/desktop/default.nix.)
    ../desktop/brave-profiles.nix
    # GPG for commit signing — installs gnupg + pinentry-mac, writes
    # gpg-agent.conf, imports the personal + work keys from sops. The
    # Linux equivalent lives in ./gpg.nix but it's heavily systemd-
    # wired; this is the Darwin-shaped subset.
    ./gpg-darwin.nix
    # macOS ssh-agent launchd job that preloads the sops-managed keys
    # at login. Mirrors the Linux ssh-agent + ssh-add-keys setup in
    # home/cli/gpg.nix.
    ./ssh-agent-macos.nix
    # alt-s window switcher: aerospace list-windows + mac-menu +
    # aerospace focus. macOS counterpart to home/desktop/window-switcher.nix.
    # User-triggered nix-darwin build + macOS GUI-authorized activation
    # (`darwin-nix-rebuild`, macOS desktop rebuild helper).
    ./darwin-nix-rebuild.nix
    ./aerospace-window-switcher.nix
    # `notes` picker — mac-menu + osascript fallback + Ghostty/nvim.
    # macOS counterpart to home/desktop/notes.nix's wofi flow. Pairs
    # with the notes-sync launchd agent in home/services/notes-sync-darwin.nix.
    ./notes-darwin.nix
    # Rex client wiring: declares `prl-dev-vm` (`ssh://prl-dev-vm`) in
    # `~/.config/rex/init.lua` and defaults bare `rex` commands to the dev VM.
    ./rex-darwin.nix
    # Herdr client wiring: registers `prl-dev-vm` in `herdr-core` (`hc`).
    ./herdr-darwin.nix
    # Native macOS Gridshot menu-bar screenshot & annotation app (`⌥⇧S` / `⌃⌥S`).
    ./gridshot-macos.nix
    # Native macOS Tinycast launcher supervised via LaunchAgent (`KeepAlive = true`).
    ./tinycast-macos.nix
    # Reproducible Gruvbox appearance for Grok Build / Cursor on macOS.
    ./cursor-darwin.nix
  ];

  # On macOS, the sops CLI defaults to looking for its age identity
  # at ~/Library/Application Support/sops/age/keys.txt, but sops-nix
  # (darwin/sops.nix) writes the key to ~/.config/sops/age/keys.txt to
  # match the Linux/XDG layout. Point the CLI at the actual file so
  # plain `sops` (and our `sops-edit` wrapper) can decrypt.
  home.sessionVariables = lib.optionalAttrs isDarwinHost {
    SOPS_AGE_KEY_FILE = "$HOME/.config/sops/age/keys.txt";
  };

  home.packages =
    with pkgs;
    [
      # System utilities
      file
      fzf

      # General tools
      code2prompt # CLI tool with token counting functionality
      curlie
      xh
      wget
      aria2
      rsync
      mosh
      tmux
      htop
      nmap
      tcpdump
      socat
      netcat
      dig
      whois
      mtr
      iperf
      tree
      ncdu
      gdu
      duf
      progress
      pv
      moreutils
      entr
      watchman
      cachix

      # Rust-based coreutils and modern replacements
      ripgrep
      fd
      bat
      eza
      lsd
      dust
      bottom
      delta
      procs
      hyperfine
      bandwhich
      dog
      tokei
      uutils-coreutils
      sd
      choose
      hexyl
      grex
      zoxide
      skim
      tealdeer
      just
      watchexec
      difftastic
      jless
      qsv
      csvlens
      pastel
      ouch
      unzip
      zip

      # Development tools that moved to development.nix:
      # - All language servers, compilers, and dev tools
      # - cargo-*, gitui, jq, httpie moved to development.nix
      # - direnv moved to development.nix as a program
    ]
    ++ lib.optionals (!isBuildWorker) [
      # Cloud / cluster packages (not used inside the isolated build worker)
      azure-cli
      databricks-cli
      (google-cloud-sdk.withExtraComponents [
        google-cloud-sdk.components.gke-gcloud-auth-plugin
      ])
      (wrapK8s kubectl "kubectl")
      kubelogin
      (wrapK8s kubernetes-helm "helm")
      kubectx
      stern
      ansible
      # terraform, terragrunt and packer are deliberately absent. HashiCorp
      # relicensed all three to BSL in 2023, so nixpkgs marks them unfree
      # and cache.nixos.org carries no substitutes on any platform — every
      # bump compiles from source, and packer's module graph (GCP SDK,
      # containerd, syft) makes that a long, network-flaky Go build. Get
      # them per-project through a devShell + direnv instead.

      # Desktop / interactive extras omitted from the worker VM image
      ddgr # DuckDuckGo search from the terminal
      speedtest-cli
      # fastfetch is provided by ./fastfetch.nix (random-logo wrapper on the
      # unstable build); don't add it here or buildEnv sees two copies.
      lolcat
      figlet
      toilet
      cowsay
      fortune
      cmatrix
      onefetch
      viu
      inkscape
      imagemagick # provides convert command
      # Snacks.image inline-render dependency (`gs` for embedded PDF
      # rendering; `mermaid-cli` stays Linux-only below to avoid pulling
      # a nixpkgs Chromium closure onto Darwin).
      ghostscript
    ]
    ++
      lib.optionals
        (hostName != "prl-dev-vm" && hostName != "workstation" && !isBuildWorker && !isCloudAgent)
        [
          screenfetch
          awscli2
          tectonic
          broot
          yazi
          screen
          # zellij 0.44.1 in nixos-25.11 channel needs rustc 1.92 but the
          # channel ships 1.91.1; use unstable until the channel revert
          # (NixOS/nixpkgs#512626) propagates.
          unstable-pkgs.zellij
        ]
    ++
      lib.optionals
        (
          isLinux
          && (hostName != "prl-dev-vm" && hostName != "workstation" && !isBuildWorker && !isCloudAgent)
        )
        [
          # Terminal Winamp — only in unstable for now.
          # Linux-only: cliamp's IPC test binds a unix socket under
          # /nix/var/nix/builds/... which exceeds macOS's sun_path limit
          # (104 bytes) and fails with EINVAL in the Darwin build sandbox.
          unstable-pkgs.cliamp
          podman-compose
          lorri
        ]
    ++ lib.optionals isDarwinHost [
      # GNU coreutils with `g` prefix (gtimeout, gls, gcp, ...). macOS
      # ships BSD userland and has no `timeout` at all, so scripts that
      # need GNU semantics call `gtimeout`. Darwin-only because on Linux
      # `coreutils-prefixed` collides with the base `coreutils` in
      # home-manager-path (both ship libexec/coreutils/libstdbuf.so).
      pkgs.coreutils-prefixed
    ]
    ++ lib.optionals isLinux (
      with pkgs;
      [
        # Linux-only / not built on Darwin in nixpkgs. Anything here
        # either needs procfs, an X server, OpenGL, or a Linux kernel
        # API (inotify, BPF, etc.).
        libnotify # notify-send (uses dbus)
        iotop
        nethogs
        iftop
        dfc
        inotify-tools
        # macOS ships traceroute in /usr/sbin/traceroute; the nixpkgs
        # build is Linux-only.
        traceroute
        # macOS ships Apple-signed OpenSSH in /usr/bin/ssh; an unsigned Nix
        # ssh binary gets blocked by macOS Local Network Privacy (EHOSTUNREACH)
        # when connecting to local VM/LAN IPs.
        openssh
      ]
      ++ lib.optionals (!isBuildWorker) [
        wireshark-cli
        sl
        mesa-demos # glxinfo for OpenGL debugging
        # Bitwarden CLI is Linux-only (mac-work uses Bitwarden Desktop
        # without local CLI credentials).
        (if hostName == "workstation" then unstable-pkgs.bitwarden-cli else bitwarden-cli)
        # Snacks.image Mermaid renderer (`mmdc`, pulls a second Chromium).
        mermaid-cli
      ]
    );

  xdg.configFile."cliamp/config.toml" = lib.mkIf (isLinux && !isBuildWorker && !isCloudAgent) {
    text = ''
      eq_preset = "Custom"

      eq = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0]
      theme = ""

      [ytmusic]
      enabled = true
    '';
  };

  programs.bat = {
    enable = true;
    config.theme = if appearance.isGruvbox then "gruvbox-dark" else "Catppuccin Mocha";
  };
}
