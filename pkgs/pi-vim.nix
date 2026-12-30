{ stdenvNoCC, fetchurl }:
stdenvNoCC.mkDerivation {
  pname = "pi-vim";
  version = "1.8.1";
  src = fetchurl {
    url = "https://registry.npmjs.org/@burneikis/pi-vim/-/pi-vim-1.8.1.tgz";
    hash = "sha512-eS26wsvqo7Bqr7U125JiEOP0602feKfCPU1btrElckUrOKufRnSbucZp8swhzx0vzDA3YPZmaUEFd8ZY1YFMAQ==";
  };
  dontBuild = true;
  installPhase = ''
    mkdir -p "$out/share/pi-vim"
    cp -R . "$out/share/pi-vim/"
  '';
}
