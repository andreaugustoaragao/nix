{
  config,
  inputs,
  lib,
  pkgs,
  unstable-pkgs,
  stateVersion,
  ...
}:

let
  inherit (lib) mkOption types;
  cfg = config.my.vaultctl;
  agent = "vault-agent";
  broker = "vault-broker";
  access = "vault-access";
  appPkgs = inputs.self.packages.${pkgs.stdenv.hostPlatform.system};
  bw = unstable-pkgs.bitwarden-cli;
  cliDir = "/var/lib/vault-broker/cli";
  enrolled = cfg.enrollment != null;
  policy = pkgs.writeText "vaultctl-policy.json" (
    builtins.toJSON (
      {
        AgentUID = config.users.users.${agent}.uid;
        AppData = cliDir;
        BW = lib.getExe bw;
        Socket = "/run/vaultctl/agent.sock";
        inherit (cfg.enrollment)
          AccountID
          FolderID
          ServerURL
          IdleTimeoutSeconds
          ;
      }
      // lib.optionalAttrs (cfg.enrollment.CACert != null) { inherit (cfg.enrollment) CACert; }
      // lib.optionalAttrs (cfg.enrollment.SSH != null) { inherit (cfg.enrollment) SSH; }
    )
  );
  id = types.strMatching "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
in
{
  options.my.vaultctl.enrollment = mkOption {
    default = null;
    description = "Public enrollment metadata for the interactive workstation broker. Null provisions the identities without enrolling any vault.";
    type = types.nullOr (
      types.submodule {
        options = {
          AccountID = mkOption { type = id; };
          FolderID = mkOption { type = id; };
          ServerURL = mkOption { type = types.strMatching "https://.+"; };
          IdleTimeoutSeconds = mkOption {
            type = types.ints.between 1 86400;
            default = 900;
          };
          CACert = mkOption {
            type = types.nullOr types.str;
            default = null;
          };
          SSH = mkOption {
            default = null;
            type = types.nullOr (
              types.submodule {
                options = {
                  ItemID = mkOption { type = id; };
                  Address = mkOption { type = types.str; };
                  User = mkOption { type = types.str; };
                  HostKey = mkOption { type = types.str; };
                  PaneTTY = mkOption { type = types.strMatching "/dev/pts/[0-9]+"; };
                };
              }
            );
          };
        };
      }
    );
  };
  config = {
    # Only explicit per-peer public keys can use these forced commands. Never
    # inherit the workstation owner's authorized_keys for either broker identity.
    users.groups.vault-request = { };
    users.users.vault-request = {
      isSystemUser = true;
      uid = 22841;
      group = "vault-request";
      shell = pkgs.bashInteractive;
    };
    services.openssh = lib.mkIf enrolled {
      settings.AllowUsers = lib.mkAfter [
        "vault-request@192.168.60.3"
        "vault-broker@192.168.60.4"
        "vault-broker@192.168.60.2"
      ];
      extraConfig = lib.mkAfter ''
        Match User vault-broker,vault-request
          AuthorizedKeysFile /etc/vaultctl/%u.pub
          DisableForwarding yes
          PermitUserRC no
          AuthenticationMethods publickey
        Match User vault-broker
          ForceCommand ${lib.getExe appPkgs.vaultctl} fleet-operator
        Match User vault-request
          PermitTTY no
          ForceCommand ${lib.getExe appPkgs.vaultctl} fleet-forward
        Match all
      '';
    };
    systemd.services.vault-fleet = lib.mkIf enrolled {
      description = "Network maintenance broker";
      wantedBy = [ "multi-user.target" ];
      unitConfig.ConditionPathExists = "/var/lib/vault-broker/fleet.json";
      environment.HOME = "/var/lib/vault-broker";
      serviceConfig = {
        ExecStart = "${lib.getExe appPkgs.vaultctl} fleet-serve ${policy} /var/lib/vault-broker/fleet.json";
        User = broker;
        Group = broker;
        RuntimeDirectory = "vault-fleet";
        RuntimeDirectoryMode = "0755";
        UMask = "0077";
        Restart = "on-failure";
        RestartSec = 10;
        NoNewPrivileges = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        ReadWritePaths = [ "/var/lib/vault-broker" ];
        LimitCORE = 0;
      };
    };
    users.groups = {
      ${agent} = { };
      ${broker} = { };
      ${access} = { };
    };
    users.users.${agent} = {
      uid = 22840;
      isSystemUser = true;
      group = agent;
      extraGroups = [ access ];
      home = "/var/lib/vault-agent";
      createHome = true;
      homeMode = "0700";
      shell = pkgs.bashInteractive;
    };
    users.users.${broker} = {
      isSystemUser = true;
      group = broker;
      extraGroups = [ access ];
      home = "/var/lib/vault-broker";
      createHome = true;
      homeMode = "0700";
      shell = pkgs.bashInteractive;
      packages = [
        bw
        appPkgs.vaultctl
      ]
      ++ lib.optional enrolled (
        pkgs.writeShellApplication {
          name = "vaultctl-serve";
          text = ''
            exec ${lib.getExe appPkgs.vaultctl} serve ${policy}
          '';
        }
      );
    };
    home-manager.users.${agent} = {
      imports = [ ../home/cli/vaultctl.nix ];
      home.stateVersion = stateVersion;
      home.packages = [
        appPkgs.codex
        appPkgs.herdr-core
      ];
    };
    systemd.tmpfiles.rules = [
      "d /run/vaultctl 2750 ${broker} ${access} -"
      "d ${cliDir} 0700 ${broker} ${broker} -"
    ];
    environment.etc = lib.optionalAttrs enrolled {
      "vaultctl/policy.json".source = policy;
    };
    assertions = [
      {
        assertion =
          lib.all
            (
              name:
              config.users.users.${name}.extraGroups == [ access ]
              && config.users.users.${name}.group == name
              && lib.all (group: !(builtins.elem name group.members)) (
                builtins.attrValues (removeAttrs config.users.groups [ access ])
              )
            )
            [
              agent
              broker
            ]
          && lib.all (
            u:
            builtins.elem u [
              agent
              broker
            ]
          ) config.users.groups.${access}.members;
        message = "Vault identities require private primary groups and only the vault-access supplementary group.";
      }
      {
        assertion = lib.all (key: !(builtins.hasAttr "bitwarden/${key}" config.sops.secrets)) [
          "master_password"
          "email"
          "server_url"
        ];
        message = "The vaultctl workstation must not materialize legacy Bitwarden login secrets.";
      }
    ];
  };
}
