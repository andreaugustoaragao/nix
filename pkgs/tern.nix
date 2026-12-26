{
  lib,
  stdenv,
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
}:

let
  version = "1.0.3";
  buildId = "20261223-151650-8055aad";
  sources = {
    x86_64-linux = {
      target = "linux-x86_64";
      ext = "tar.gz";
      hash = "sha256-dzBIZretuffQHTKmGrN5k0pw3ziRYZDDbu/PblOnBJ0=";
    };
    aarch64-linux = {
      target = "linux-arm64";
      ext = "tar.gz";
      hash = "sha256-uoF2olvohb0JIOE/cltRLBO82X0b4YcJA4q4q1zt2ic=";
    };
    aarch64-darwin = {
      target = "macos-arm64";
      ext = "zip";
      hash = "sha256-e+s0STUxgl/w3JrCJEa/gRKz8Q5Kyzyz/gmyM9mJvks=";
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

  src = fetchurl {
    url = "https://dl.stencil.so/builds/tern/${buildId}/Tern-${version}-${source.target}.${source.ext}";
    inherit (source) hash;
  };

  sourceRoot = lib.optionalString isDarwin ".";

  nativeBuildInputs =
    lib.optionals isLinux [
      autoPatchelfHook
      makeWrapper
    ]
    ++ lib.optionals isDarwin [ unzip ];
  buildInputs = lib.optionals isLinux [ stdenv.cc.cc.lib ];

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
    else
      ''
        runHook preInstall
        install -Dm755 tern "$out/bin/tern"
        install -Dm644 LICENSE "$out/share/licenses/tern/LICENSE"
        install -Dm644 THIRD-PARTY-NOTICES.txt "$out/share/licenses/tern/THIRD-PARTY-NOTICES.txt"
        runHook postInstall
      '';

  postFixup = lib.optionalString isLinux ''
    autoPatchelf "$out/bin/tern"
    wrapProgram "$out/bin/tern" \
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
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = builtins.attrNames sources;
    mainProgram = "tern";
  };
}
