{
  config,
  lib,
  pkgs,
  isServer,
  hostName,
  stateVersion,
  personalOnly,
  ...
}:

{
  imports = [
    ./boot.nix
    ./nix.nix
    ./packages.nix
    ./users.nix
    ./personal-isolation.nix
    ./networking.nix
    ./security.nix # Security hardening configuration
    ./env.nix
    ./nvim.nix
  ]
  ++ lib.optionals (hostName == "workstation") [
    ./workstation-security.nix
    ./vaultctl.nix
    {
      # Personal Agent Maintenance folder on the workstation broker.
      my.vaultctl.enrollment = {
        ServerURL = "https://vw.faragao.net";
        AccountID = "4225fab0-6411-4f19-8ecb-37013a17e011";
        FolderID = "6bcdf0d8-56dc-4abc-ae24-e16ec04633c6";
      };
    }
    ./workstation-kubernetes.nix
    ./workstation-worker.nix
    ./howdy.nix
    ./tyler-mobile-approve.nix
    ./sunshine.nix
    ./android.nix
    ./t3code-mcp-tunnel.nix
    {
      my.t3codeMcpTunnel = {
        enable = true;
        tunnelId = "2f3ed93f-14ea-48c4-84e1-87d5df29537e";
        access = {
          required = true;
          teamName = "assistant-aragao";
          audTags = [ "643c5a50d9566761352333f897050aea8c8a741c305553cfe2d7107cc6916088" ];
          allowUnauthenticatedTokenExchange = true;
          allowUnauthenticatedOAuthDiscovery = true;
        };
      };
    }
  ]
  ++
    lib.optionals
      (builtins.elem hostName [
        "workstation"
        "prl-dev-vm"
      ])
      [
        ./workstation-build-client.nix
        ./t3code-https.nix
      ]
  ++ lib.optionals (hostName == "prl-dev-vm") [ ./prl-linux-builder.nix ]
  ++ lib.optionals (!personalOnly) [
    ./auto-upgrade.nix
    ./matrix-alert.nix
    ./flake-update.nix
    ./ssh.nix
    ./sops.nix
  ]
  ++ lib.optionals (!isServer) [
    ./desktop.nix
    ./desktop-responsiveness.nix
    ./virtualization.nix
    ./audio.nix
    ./display-manager.nix
    ./bluetooth.nix
    ./lockscreen.nix
    ./browsers.nix
    ./printing.nix
    ./fonts.nix
    ./searx.nix
  ]
  ++ lib.optionals (!isServer && (hostName != "prl-dev-vm" && hostName != "workstation")) [
    ./accounts.nix
    ./kmscon.nix
  ]
  ++ lib.optionals (!personalOnly && hostName != "workstation" && !isServer) [
    ./loki.nix
    ./grafana.nix
  ]
  ++
    lib.optionals (!personalOnly && !isServer && hostName != "workstation" && hostName != "prl-dev-vm")
      [
        ./caddy.nix
      ]
  ++ lib.optionals (!personalOnly && !isServer && hostName != "workstation") [
    # Workstation runs Chroma in its rootless Docker user service.
    # Other source-mode Fulcrum hosts use the system service.
    ./chroma.nix
  ]
  ++ lib.optionals isServer [
    ./server
  ];

  config =
    let
      isAmdHost =
        config.hardware.cpu.amd.updateMicrocode || builtins.elem "kvm-amd" config.boot.kernelModules;
      lines = lib.splitString "\n" config.hardware.fancontrol.config;
      extractTokens =
        prefix:
        lib.concatMap (
          line:
          let
            m = builtins.match "^[[:space:]]*${prefix}=(.*)$" line;
          in
          if m == null then [ ] else builtins.filter (s: s != "") (lib.splitString " " (lib.head m))
        ) lines;
      devnamePairs = map (tok: lib.splitString "=" tok) (extractTokens "DEVNAME");
      nct6799Aliases = map builtins.head (
        builtins.filter (
          pair: builtins.length pair == 2 && builtins.elemAt pair 1 == "nct6799"
        ) devnamePairs
      );
      fctempsPairs = map (tok: lib.splitString "=" tok) (extractTokens "FCTEMPS");
      cpuPwmUsesSameNctCputin =
        hostName == "workstation"
        && config.hardware.fancontrol.enable
        && builtins.any (
          alias:
          let
            esc = lib.escapeRegex alias;
          in
          builtins.any (
            pair:
            builtins.length pair == 2
            && builtins.match "^(.*/)?${esc}(/device)?/pwm2$" (builtins.head pair) != null
            && builtins.match "^(.*/)?${esc}(/device)?/temp2_input$" (builtins.elemAt pair 1) != null
          ) fctempsPairs
        ) nct6799Aliases;
    in
    {
      # Set hostname and state version from metadata
      networking.hostName = hostName;
      system.stateVersion = stateVersion;

      # Common configuration
      time.timeZone = "America/Denver";
      i18n.defaultLocale = "en_US.UTF-8";

      assertions = [
        {
          assertion = !(isAmdHost && config.services.thermald.enable);
          message = "services.thermald is an Intel thermal/DPTF daemon and a no-op on AMD hosts; disable services.thermald.enable.";
        }
        {
          assertion = !cpuPwmUsesSameNctCputin;
          message = "workstation hardware.fancontrol must not map nct6799 CPU_FAN1 (pwm2) to temp2_input (CPUTIN) on the same nct6799 device; use k10temp Tctl, TSI0_TEMP, or BIOS SmartFan.";
        }
      ];
      # Corporate internal CAs + the MITM TLS-intercepting proxy root.
      # Required for curl/git/openssl to validate connections that go
      # through the corporate egress proxy or hit internal services.
      security.pki.certificateFiles = lib.optionals (!personalOnly) (
        (import ../certs/corp.nix)
        ++ lib.optionals (hostName == "prl-dev-vm") [ ../certs/tracker-local-ca.pem ]
      );

      environment.sessionVariables = lib.mkIf (!personalOnly) {
        SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
        CURL_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
        REQUESTS_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
        PYTHONPATH = "${pkgs.callPackage ../pkgs/python-netskope-ssl.nix { }}";
      };

      # Sandboxed FODs (fetchgit, fetchurl, fetchFromGitHub, cargoLock) use
      # pkgs.cacert rather than /etc/ssl/certs/ca-certificates.crt. Scope the
      # Netskope/corporate CA bundle strictly to FOD fetchers so non-FOD binary
      # cache paths are not invalidated.
      nixpkgs.overlays = lib.optionals (!personalOnly) [
        (_final: prev: {
          fetchgit = prev.fetchgit.override {
            cacert = prev.cacert.override {
              extraCertificateFiles = import ../certs/corp.nix;
            };
          };
          fetchurl = prev.fetchurl.override {
            cacert = prev.cacert.override {
              extraCertificateFiles = import ../certs/corp.nix;
            };
          };
        })
      ];
    };
}
