{ lib, buildGoModule }:

buildGoModule {
  pname = "pi-elevate-askpass";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  doCheck = true;
  postInstall = ''
    mv "$out/bin/pi-elevate" "$out/bin/pi-elevate-askpass"
  '';
  meta = {
    description = "One-shot AF_UNIX SUDO_ASKPASS helper for in-Pi Linux privilege elevation";
    mainProgram = "pi-elevate-askpass";
    platforms = lib.platforms.linux;
  };
}
