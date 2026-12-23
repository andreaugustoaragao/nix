{
  lib,
  buildGoModule,
  makeWrapper,
  runtimePath ? [ ],
}:

buildGoModule {
  pname = "tyler-vault-pair";
  version = "0.1.0";
  src = ./tyler-vault-pair;
  vendorHash = null;
  doCheck = true;
  nativeBuildInputs = lib.optionals (runtimePath != [ ]) [ makeWrapper ];
  postFixup = lib.optionalString (runtimePath != [ ]) ''
    wrapProgram "$out/bin/tyler-vault-pair" \
      --prefix PATH : ${lib.makeBinPath runtimePath}
  '';
  meta.mainProgram = "tyler-vault-pair";
}
