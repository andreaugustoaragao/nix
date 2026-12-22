{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "tyler-oauth-login";
  version = "0.1.0";

  src = builtins.path {
    name = "tyler-oauth-login-src";
    path = ./tyler-oauth-login;
  };

  vendorHash = null;
  doCheck = true;

  meta = {
    description = "Deterministic loopback OAuth browser launcher and Tyler Agent Vault login driver (Go)";
    license = lib.licenses.mit;
    mainProgram = "tyler-oauth-login";
    platforms = lib.platforms.linux;
  };
}
