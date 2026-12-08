{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "hm-activation-stamp";
  version = "0.1.0";
  src = ./hm-activation-stamp;
  vendorHash = null;
  doCheck = true;

  meta = {
    description = "Content-addressed skip guard for idempotent Home Manager activation hooks";
    mainProgram = "hm-activation-stamp";
    platforms = lib.platforms.unix;
  };
}
