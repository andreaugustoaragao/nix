{
  buildGoModule,
}:

buildGoModule {
  pname = "tyler-vault-hook-guard";
  version = "0.1.0";
  src = ./tyler-vault-hook-guard;
  vendorHash = null;
  doCheck = true;
  meta.mainProgram = "tyler-vault-hook-guard";
}
