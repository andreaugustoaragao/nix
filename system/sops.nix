{
  config,
  pkgs,
  lib,
  owner,
  isServer,
  isWorkMachine ? false,
  wirelessInterface ? null,
  hostName,
  ...
}:
let
  workOnlySecretNames = [
    "open_ai_key"
    "litellm_api_key"
    "litellm_base_url"
    "gpg_key_work"
    "gpg_passphrase_work"
    "git_email_work"
  ];
  isWorkSecretName =
    name:
    builtins.elem name workOnlySecretNames
    || lib.hasInfix "litellm" (lib.toLower name)
    || lib.hasInfix "webai" (lib.toLower name);
  usesWorkSopsFile = path: lib.hasSuffix "/secrets/work.yaml" (toString path);
in

{
  # Install sops package system-wide
  environment.systemPackages = with pkgs; [ sops ];

  # sops-nix configuration
  sops = {
    # Scope tala strictly to secrets/tala.yaml so it never accesses shared work/personal secrets.
    defaultSopsFile = if hostName == "tala" then ../secrets/tala.yaml else ../secrets/secrets.yaml;

    # Validate sops files at build time
    validateSopsFiles = true; # Set to true once you have secrets file

    # Age key configuration
    age = {
      # Path to age key for decryption - use metadata owner name
      keyFile = "/var/lib/sops-nix/key.txt";
      # Generate host key automatically if it doesn't exist
      generateKey = true;
    };

    # Secret definitions
    secrets = {
      # User passwords (commented out for initial setup)
      "user_password" = {
        owner = "root";
        group = "root";
        mode = "0400";
        neededForUsers = true;
      }
      // lib.optionalAttrs (hostName == "tala") {
        sopsFile = ../secrets/tala.yaml;
      };

      "root_password" = {
        owner = "root";
        group = "root";
        mode = "0400";
        neededForUsers = true;
      }
      // lib.optionalAttrs (hostName == "tala") {
        sopsFile = ../secrets/tala.yaml;
      };

      # Matrix bot credentials — used by system/matrix-alert.nix and
      # system/auto-upgrade.nix to post failure alerts and upgrade
      # diffs to the alert room on matrix.faragao.net (homeserver
      # runs on maui). Loaded into units via systemd LoadCredential.
      "matrix/bot_token" = {
        owner = owner.name;
        group = "users";
        mode = "0400";
      }
      // lib.optionalAttrs (hostName == "tala") {
        sopsFile = ../secrets/tala.yaml;
      };
      "matrix/alert_room_id" = {
        owner = "root";
        group = "root";
        mode = "0400";
      }
      // lib.optionalAttrs (hostName == "tala") {
        sopsFile = ../secrets/tala.yaml;
      };
    }
    // lib.optionalAttrs (hostName != "tala") {
      # SSH keys for GitHub
      "ssh_key_github_work" = {
        owner = owner.name;
        group = "users";
        mode = "0400";
        path = "/home/${owner.name}/.ssh/id_rsa_work";
      };

      "ssh_key_github_personal" = {
        owner = owner.name;
        group = "users";
        mode = "0400";
        path = "/home/${owner.name}/.ssh/id_rsa_personal";
      };

      # SSH public keys (for reference/automation)
      "ssh_pubkey_github_work" = {
        owner = owner.name;
        group = "users";
        mode = "0444";
        path = "/home/${owner.name}/.ssh/id_rsa_work.pub";
      };

      "ssh_pubkey_github_personal" = {
        owner = owner.name;
        group = "users";
        mode = "0444";
        path = "/home/${owner.name}/.ssh/id_rsa_personal.pub";
      };

      # GPG keys for signing/encryption
      "gpg_key_personal" = {
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      # SSH key passphrases for automatic loading
      "ssh_passphrase_personal" = {
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      "ssh_passphrase_work" = {
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      # GPG key passphrases for automatic unlocking
      "gpg_passphrase_personal" = {
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      # WiFi environment file for wpa_supplicant
      "wifi_env" = {
        owner = if config.networking.wireless.enable then "wpa_supplicant" else "root";
        group = if config.networking.wireless.enable then "wpa_supplicant" else "root";
        mode = "0400";
        path = "/run/secrets/wifi_env";
        restartUnits = lib.mkIf config.networking.wireless.enable (
          map (i: "wpa_supplicant-${i}.service") config.networking.wireless.interfaces
        );
      };
    }
    // lib.optionalAttrs (!isServer && hostName != "workstation") {
      # Legacy graphical bw-query hosts. The workstation uses a separately unlocked broker.
      "bitwarden/master_password" = {
        sopsFile = ../secrets/bitwarden.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };
      "bitwarden/server_url" = {
        sopsFile = ../secrets/bitwarden.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };
      "bitwarden/email" = {
        sopsFile = ../secrets/bitwarden.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };
    }
    // lib.optionalAttrs isWorkMachine {
      # Corporate credentials restricted strictly to work hosts via secrets/work.yaml
      # (encrypted only to *admin_key, *mac_work_key, and *prl_dev_vm_key).
      "open_ai_key" = {
        sopsFile = ../secrets/work.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      # Corporate LiteLLM gateway bearer token — exported as
      # LITELLM_API_KEY by home/cli/fish.nix / zsh.nix and consumed by codex.
      "litellm_api_key" = {
        sopsFile = ../secrets/work.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      # Corporate LiteLLM gateway base URL — split from the API key
      # so the hostname (which encodes the employer DNS) stays out of
      # the public Nix sources. Rendered into ~/.codex/config.toml at
      # home-manager activation time by home/cli/codex.nix.
      "litellm_base_url" = {
        sopsFile = ../secrets/work.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      # Work git/GPG email — same employer-disclosure rationale as
      # litellm_base_url. Consumed by:
      #   - home/cli/git.nix       (includeIf for projects/work/)
      #   - home/cli/gpg.nix       (key import + passphrase preset)
      # Stored as the raw email string with no trailing newline.
      "git_email_work" = {
        sopsFile = ../secrets/work.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      "gpg_key_work" = {
        sopsFile = ../secrets/work.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };

      "gpg_passphrase_work" = {
        sopsFile = ../secrets/work.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };
    }
    //
      lib.optionalAttrs
        (builtins.elem hostName [
          "workstation"
          "prl-dev-vm"
        ])
        {
          # Shared pointer bridge (prl-dev-vm <-> workstation) — pinned
          # certificate and PKCS#8 private key loaded by cursor-bridge via
          # systemd LoadCredential. Scoped strictly to the two participating hosts.
          "cursor-bridge/cert" = {
            owner = owner.name;
            group = "users";
            mode = "0400";
          };
          "cursor-bridge/key" = {
            owner = owner.name;
            group = "users";
            mode = "0400";
          };
        }
    // lib.optionalAttrs (hostName == "prl-dev-vm") {
      # WireGuard mobile tunnel credentials for prl-dev-vm (encrypted strictly
      # to *admin_key and *prl_dev_vm_key in secrets/prl-dev-vm.yaml).
      "wg_private_key" = {
        sopsFile = ../secrets/prl-dev-vm.yaml;
        owner = "root";
        group = "root";
        mode = "0400";
      };
      "wg_psk" = {
        sopsFile = ../secrets/prl-dev-vm.yaml;
        owner = "root";
        group = "root";
        mode = "0400";
      };
      # ACME — Cloudflare API token for DNS-01 certificate issuance (fulcrum.faragao.net).
      # File contents: CLOUDFLARE_DNS_API_TOKEN=<token>
      "acme_cloudflare_env" = {
        sopsFile = ../secrets/prl-dev-vm.yaml;
        owner = "acme";
        group = "acme";
        mode = "0400";
        restartUnits = [
          "acme-order-renew-fulcrum.faragao.net.service"
          "acme-order-renew-t3-work.faragao.net.service"
        ];
      };
    }
    // lib.optionalAttrs (isServer && hostName != "tala") {
      # ACME — Cloudflare API token for DNS-01 challenge.
      # File contents: CLOUDFLARE_DNS_API_TOKEN=<token>
      "cloudflare_dns_token" = {
        owner = "root";
        group = "root";
        mode = "0400";
        restartUnits = [ "acme-faragao.net.service" ];
      };

      # LLDAP admin password. Read directly by lldap (via
      # services.lldap.settings.ldap_user_pass_file) and by Authelia
      # (via AUTHELIA_AUTHENTICATION_BACKEND_LDAP_PASSWORD_FILE). Must
      # contain exactly the password bytes (no trailing newline).
      "lldap/admin_password" = {
        owner = "root";
        group = "root";
        mode = "0400";
        restartUnits = [
          "lldap.service"
          "authelia-main.service"
        ];
      };

      # Authelia secrets — all consumed via LoadCredential by the
      # authelia-main systemd unit, so root ownership is fine.
      "authelia/jwt_secret" = {
        owner = "root";
        group = "root";
        mode = "0400";
        restartUnits = [ "authelia-main.service" ];
      };
      "authelia/storage_encryption_key" = {
        owner = "root";
        group = "root";
        mode = "0400";
        restartUnits = [ "authelia-main.service" ];
      };
      "authelia/session_secret" = {
        owner = "root";
        group = "root";
        mode = "0400";
        restartUnits = [ "authelia-main.service" ];
      };
      "authelia/hmac_secret" = {
        owner = "root";
        group = "root";
        mode = "0400";
        restartUnits = [ "authelia-main.service" ];
      };
      # OIDC issuer private key — RSA PEM. Generate with:
      #   openssl genrsa -out issuer.pem 4096
      "authelia/jwt_private_key" = {
        owner = "root";
        group = "root";
        mode = "0400";
        restartUnits = [ "authelia-main.service" ];
      };
    }
    // lib.optionalAttrs (hostName == "workstation") {
      # Dedicated network admin SSH key (~/.ssh/id_ed25519_netadmin) encrypted
      # strictly to *admin_key and *workstation_key; passphrase stays with the user.
      "ssh_key_netadmin" = {
        sopsFile = ../secrets/netadmin.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
        path = "/home/${owner.name}/.ssh/id_ed25519_netadmin";
      };
      "ssh_pubkey_netadmin" = {
        sopsFile = ../secrets/netadmin.yaml;
        owner = owner.name;
        group = "users";
        mode = "0444";
        path = "/home/${owner.name}/.ssh/id_ed25519_netadmin.pub";
      };
      "wifi_mgmt_env" = {
        sopsFile = ../secrets/netadmin.yaml;
        owner = "root";
        group = "root";
        mode = "0400";
      };
      "inference_token" = {
        sopsFile = ../secrets/netadmin.yaml;
        owner = owner.name;
        group = "users";
        mode = "0400";
      };
      # ACME — Cloudflare API token for DNS-01 certificate issuance (tyler-approve.faragao.net).
      # Reuses secrets/maui.yaml which is already encrypted to *workstation_key.
      "acme_cloudflare_env" = {
        sopsFile = ../secrets/maui.yaml;
        owner = "acme";
        group = "acme";
        mode = "0400";
        restartUnits = [
          "acme-order-renew-tyler-approve.faragao.net.service"
          "acme-order-renew-t3-ws.faragao.net.service"
        ];
      };
    };
    templates = lib.mkIf (hostName == "workstation" && wirelessInterface != null) {
      "wifi_env_workstation" = {
        owner = "wpa_supplicant";
        group = "wpa_supplicant";
        mode = "0400";
        path = "/run/secrets/wifi_env_workstation";
        restartUnits = [ "wpa_supplicant-${wirelessInterface}.service" ];
        content = ''
          ${config.sops.placeholder."wifi_env"}
          ${config.sops.placeholder."wifi_mgmt_env"}
        '';
      };
    };
  };

  # Account passwords are sourced from sops-managed files. `neededForUsers
  # = true` on the corresponding secrets (see above) ensures sops-nix
  # decrypts them in an early activation step that runs before the `users`
  # step, so these paths are guaranteed to exist by the time NixOS creates
  # the accounts.
  #
  # Do NOT guard these with `builtins.pathExists` — that runs at Nix
  # evaluation time on the builder, where /run/secrets-for-users/ does not
  # exist yet, so the override silently falls back to `initialPassword`.
  # For genuine first-boot installs (host age key not yet provisioned),
  # handle bootstrap out-of-band (installer-set password, `passwd` on first
  # login, or a dedicated bootstrap flag).
  # Declarative /etc/shadow for tala so sops-managed password rotations in
  # secrets/tala.yaml are applied to existing accounts on switch (NixOS
  # skips updating /etc/shadow for existing users when mutableUsers = true).
  assertions = [
    {
      assertion = isWorkMachine || !(lib.any isWorkSecretName (builtins.attrNames config.sops.secrets));
      message = "Non-work host ${hostName} must not provision corporate LiteLLM/WebAI/OpenAI/work-GPG sops secrets.";
    }
    {
      assertion =
        isWorkMachine
        || (
          !(usesWorkSopsFile config.sops.defaultSopsFile)
          && !(lib.any (s: usesWorkSopsFile s.sopsFile) (builtins.attrValues config.sops.secrets))
        );
      message = "Non-work host ${hostName} must not reference secrets/work.yaml.";
    }
    {
      assertion =
        !isWorkMachine
        || lib.all (
          name: !(config.sops.secrets ? ${name}) || usesWorkSopsFile config.sops.secrets.${name}.sopsFile
        ) workOnlySecretNames;
      message = "Work host ${hostName} must source corporate secrets exclusively from secrets/work.yaml.";
    }
    {
      assertion =
        !(lib.any (
          name: lib.hasInfix "anthropic" (lib.toLower name) || lib.hasInfix "claude" (lib.toLower name)
        ) (builtins.attrNames config.sops.secrets));
      message = "Host ${hostName} must not provision any Anthropic or Claude sops secret.";
    }
  ];

  users.mutableUsers = lib.mkIf (hostName == "tala") false;

  users.users.${owner.name}.hashedPasswordFile = config.sops.secrets.user_password.path;
  users.users.root.hashedPasswordFile = config.sops.secrets.root_password.path;

  # Ensure SSH directory exists with proper permissions
  system.activationScripts.sops-ssh-setup = lib.stringAfter [ "users" ] ''
    # Create .ssh directory for ${owner.name} if it doesn't exist
    mkdir -p /home/${owner.name}/.ssh
    chown ${owner.name}:users /home/${owner.name}/.ssh
    chmod 700 /home/${owner.name}/.ssh
  '';
}
