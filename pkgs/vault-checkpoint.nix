{
  lib,
  buildGoModule,
  git,
}:

buildGoModule {
  pname = "vault-checkpoint";
  version = "0.1.0";

  src = builtins.path {
    name = "vault-checkpoint-src";
    path = ./vault-checkpoint;
  };

  vendorHash = null;

  subPackages = [
    "cmd/vault-checkpoint"
  ];

  nativeCheckInputs = [ git ];
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    go test -v ./...
    runHook postCheck
  '';

  meta = {
    description = "ADR-0024 causal, fail-closed Vault Directory Git checkpoint and pull-only sync CLI (Go)";
    license = lib.licenses.mit;
    mainProgram = "vault-checkpoint";
    platforms = lib.platforms.unix;
  };
}
