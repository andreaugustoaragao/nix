{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "herdr-focus";
  version = "0.1.0";
  src = ./herdr-focus;
  vendorHash = null;
  doCheck = true;

  meta = {
    description = "Focus Herdr Desktop in its current workspace and return to the previous window";
    mainProgram = "herdr-focus";
    platforms = lib.platforms.linux;
  };
}
