{
  config,
  hostName,
  lib,
  pkgs,
  ...
}:
let
  dump = pkgs.writeShellScript "immich-database-dump" ''
    exec ${config.services.postgresql.package}/bin/pg_dump --format=custom --compress=0 --no-password --dbname=immich
  '';
  inventory = pkgs.writeShellScript "immich-backup-inventory" ''
    exec ${config.services.postgresql.package}/bin/psql -XAtq -v ON_ERROR_STOP=1 -d immich -c \
      "SELECT json_build_object('immich_version', '${config.services.immich.package.version}',
        'postgres_version', current_setting('server_version'), 'observed_at', now(),
        'active_assets', (SELECT count(*) FROM asset WHERE \"deletedAt\" IS NULL),
        'albums', (SELECT count(*) FROM album))"
  '';
  account = "immich-dump";
  key = lib.fileContents ./immich-dump.pub;
  forced = pkgs.writeShellScript "immich-backup-export" ''
    case "''${SSH_ORIGINAL_COMMAND-}" in
      dump) exec /run/wrappers/bin/sudo -n -u postgres -- ${dump} ;;
      inventory) exec /run/wrappers/bin/sudo -n -u postgres -- ${inventory} ;;
      *) exit 64 ;;
    esac
  '';
in
{
  config = lib.mkIf (hostName == "tala") {
    users.groups.${account} = { };
    users.users.${account} = {
      isSystemUser = true;
      group = account;
      shell = pkgs.bashInteractive;
      openssh.authorizedKeys.keys = [ ''from="192.168.40.3",restrict,command="${forced}" ${key}'' ];
    };
    services.openssh.settings.AllowUsers = [ "${account}@192.168.40.3" ];
    services.openssh.extraConfig = lib.mkAfter ''
      Match User ${account}
        AuthorizedKeysFile /etc/ssh/authorized_keys.d/%u
        ForceCommand ${forced}
        DisableForwarding yes
        PermitTTY no
      Match all
    '';
    security.sudo.extraRules = [
      {
        users = [ account ];
        runAs = "postgres";
        commands =
          map
            (cmd: {
              command = ''${cmd} ""'';
              options = [ "NOPASSWD" ];
            })
            [
              dump
              inventory
            ];
      }
    ];
  };
}
