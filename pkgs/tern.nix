{
  lib,
  stdenv,
  callPackage,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
  unzip,
  wayland,
  libxkbcommon,
  vulkan-loader,
  libGL,
  libglvnd,
  libx11,
  libxcursor,
  libxi,
  libxrandr,
  fontconfig,
  freetype,
  webkitgtk_4_1,
  pipewire,
  libpulseaudio,
  alsa-lib,
  linux-pam,
  virgl ? false,
}:

let
  version = "1.0.8";
  buildId = "20261231-034035-17a8e81";
  sources = {
    x86_64-linux = {
      target = "linux-x86_64";
      ext = "tar.gz";
      hash = "sha256-Vce5h/6IUZBqWdirbR0cimftcWKtSJkk11W2PCggNvM=";
    };
    aarch64-linux = {
      target = "linux-arm64";
      ext = "tar.gz";
      hash = "sha256-S+mM4T734QCYkBh4B2gm8VPcm3QIpnsrQsSxiurk+w8=";
    };
    aarch64-darwin = {
      target = "macos-arm64";
      ext = "zip";
      hash = "sha256-z7OmpS5RyW2p+r+BZanDhoa82xNZsnwEYduWHDCWp0o=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
  isLinux = stdenv.hostPlatform.isLinux;
  isDarwin = stdenv.hostPlatform.isDarwin;
  libraries = [
    wayland
    libxkbcommon
    vulkan-loader
    libGL
    libglvnd
    libx11
    libxcursor
    libxi
    libxrandr
    fontconfig
    freetype
    webkitgtk_4_1
    pipewire
    libpulseaudio
    alsa-lib
    linux-pam
  ];
in
stdenv.mkDerivation {
  pname = "tern";
  inherit version;

  src =
    if virgl then
      callPackage ./tern-virgl.nix { inherit version; }
    else
      fetchurl {
        url = "https://dl.stencil.so/builds/tern/${buildId}/Tern-${version}-${source.target}.${source.ext}";
        inherit (source) hash;
      };

  dontUnpack = virgl;
  sourceRoot = lib.optionalString isDarwin ".";

  nativeBuildInputs =
    lib.optionals (isLinux && !virgl) [ autoPatchelfHook ]
    ++ lib.optionals isLinux [ makeWrapper ]
    ++ lib.optionals isDarwin [ unzip ];
  buildInputs = lib.optionals (isLinux && !virgl) [ stdenv.cc.cc.lib ];

  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;

  installPhase =
    if isDarwin then
      ''
        runHook preInstall
        mkdir -p "$out/Applications" "$out/bin"
        cp -R Tern.app "$out/Applications/Tern.app"
        ln -s "$out/Applications/Tern.app/Contents/MacOS/tern" "$out/bin/tern"
        runHook postInstall
      ''
    else if virgl then
      ''
        runHook preInstall
        install -Dm755 "$src/bin/tern" "$out/bin/tern"
        cp -r "$src/share" "$out/share"
        runHook postInstall
      ''
    else
      ''
        runHook preInstall
        install -Dm755 tern "$out/bin/tern"
        install -Dm644 LICENSE "$out/share/licenses/tern/LICENSE"
        install -Dm644 THIRD-PARTY-NOTICES.txt "$out/share/licenses/tern/THIRD-PARTY-NOTICES.txt"
        runHook postInstall
      '';

  postFixup = lib.optionalString isLinux ''
    ${lib.optionalString (!virgl) ''autoPatchelf "$out/bin/tern"''}
    wrapProgram "$out/bin/tern" \
      ${lib.optionalString virgl "--set-default STENCIL_GL texture2d --set-default LP_NUM_THREADS 2"} \
      --prefix LD_LIBRARY_PATH : "/run/opengl-driver/lib:${lib.makeLibraryPath libraries}"

    reg_tmp="$TMPDIR/tern-register"
    mkdir -p "$reg_tmp/share" "$reg_tmp/config"
    HOME="$reg_tmp" XDG_CONFIG_HOME="$reg_tmp/config" XDG_DATA_HOME="$reg_tmp/share" \
      "$out/bin/tern" register
    mkdir -p "$out/share/applications" "$out/share/icons"
    cp -r "$reg_tmp/share/icons/hicolor" "$out/share/icons/"
    cp "$reg_tmp"/share/applications/so.stencil.tern*.desktop "$out/share/applications/"
    for f in "$out"/share/applications/so.stencil.tern*.desktop; do
      substituteInPlace "$f" --replace-fail "$out/bin/.tern-wrapped" "$out/bin/tern"
    done
  '';

  meta = {
    description = "Open-source native terminal workspace from Stencil Labs";
    homepage = "https://stencil.so/tern";
    license = lib.licenses.mit;
    sourceProvenance = [
      (if virgl then lib.sourceTypes.fromSource else lib.sourceTypes.binaryNativeCode)
    ];
    platforms = builtins.attrNames sources;
    mainProgram = "tern";
  };
}
