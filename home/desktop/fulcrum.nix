{
  config,
  lib,
  pkgs,
  hostName,
  ...
}:
let
  pin = builtins.fromJSON (builtins.readFile ./fulcrum-source.json);
  # Use builtins.fetchTarball instead of pkgs.fetchzip so calling
  # `${source}/desktop/package.nix` does not require IFD during evaluation.
  source = builtins.fetchTarball {
    name = "fulcrum-desktop-source";
    url = "https://github.com/andrearagao/fulcrum/archive/${pin.revision}.tar.gz";
    sha256 = pin.hash;
  };
  cfg = config.my.fulcrum.desktop;
in
{
  options.my.fulcrum.desktop.package = lib.mkOption {
    type = lib.types.nullOr lib.types.package;
    default = null;
    description = "Revision-pinned Fulcrum desktop; null disables installation.";
  };
  config = lib.mkIf (config.my.role.isWork or true) {
    my.fulcrum.desktop.package = lib.mkIf (hostName == "prl-dev-vm") (
      lib.mkDefault (pkgs.callPackage "${source}/desktop/package.nix" { localMode = true; })
    );
    assertions = [
      {
        assertion = cfg.package == null || hostName == "prl-dev-vm";
        message = "Local Fulcrum Desktop is currently verified only for prl-dev-vm.";
      }
    ];
    home.packages = lib.mkIf (cfg.package != null) [ cfg.package ];
  };
}
