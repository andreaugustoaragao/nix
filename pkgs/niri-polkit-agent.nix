{
  lib,
  buildGoModule,
}:

buildGoModule {
  pname = "niri-polkit-agent";
  version = "0.1.0";
  src = ./niri-polkit-agent;
  vendorHash = null;
  doCheck = true;

  meta = {
    description = "Supervise hyprpolkitagent inside Niri's logind session cgroup with bounded backoff";
    mainProgram = "niri-polkit-agent";
    platforms = lib.platforms.linux;
  };
}
