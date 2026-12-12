{
  lib,
  buildGoModule,
  makeWrapper,
  sops,
  age,
}:

buildGoModule {
  pname = "sops-role-split";
  version = "0.1.0";

  src = builtins.path {
    name = "sops-role-split-src";
    path = ./sops-role-split;
  };
  vendorHash = null;
  nativeBuildInputs = [ makeWrapper ];
  nativeCheckInputs = [
    sops
    age
  ];
  doCheck = true;

  postFixup = ''
    wrapProgram "$out/bin/sops-role-split" \
      --prefix PATH : ${
        lib.makeBinPath [
          sops
          age
        ]
      }
  '';

  meta = {
    description = "Split monolithic SOPS secret bundle into role- and host-scoped bundles";
    license = lib.licenses.mit;
    mainProgram = "sops-role-split";
    platforms = lib.platforms.unix;
  };
}
