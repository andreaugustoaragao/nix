{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "silence-log-martians";
  version = "0.1.0";
  src = ./silence-log-martians;
  vendorHash = null;
  doCheck = true;

  meta = {
    description = "Disable log_martians across host and container network namespaces";
    mainProgram = "silence-log-martians";
    platforms = lib.platforms.linux;
  };
}
