{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "avaya-infinity-video-mix-audio";
  version = "2026.12.04";

  src = builtins.path {
    name = "avaya-infinity-video-mix-audio-src";
    path = ./avaya-infinity-video-mix-audio;
  };

  vendorHash = null;

  doCheck = true;

  meta = {
    description = "Broadcast audio mixer for the avaya-infinity-video Agent Skill (Go)";
    license = lib.licenses.mit;
    mainProgram = "avaya-infinity-video-mix-audio";
    platforms = lib.platforms.unix;
  };
}
