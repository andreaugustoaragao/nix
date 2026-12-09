{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "tyler-config-parity";
  version = "0.1.0";

  src = builtins.path {
    name = "tyler-config-parity-src";
    path = ./tyler-config-parity;
  };

  vendorHash = null;

  subPackages = [
    "cmd/tyler-config-parity"
  ];

  doCheck = true;

  meta = {
    description = "Verify parity between Tyler Rust AgentConfig, Nix options, and rendered TOML (Go)";
    license = lib.licenses.mit;
    mainProgram = "tyler-config-parity";
    platforms = lib.platforms.unix;
  };
}
