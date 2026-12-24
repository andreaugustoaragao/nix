{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeWrapper,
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
}:

let
  version = "1.0.3";
  buildId = "20261223-151650-8055aad";
  sources = {
    x86_64-linux = {
      target = "linux-x86_64";
      hash = "sha256-dzBIZretuffQHTKmGrN5k0pw3ziRYZDDbu/PblOnBJ0=";
    };
    aarch64-linux = {
      target = "linux-arm64";
      hash = "sha256-uoF2olvohb0JIOE/cltRLBO82X0b4YcJA4q4q1zt2ic=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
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
  ];
in
stdenv.mkDerivation {
  pname = "tern";
  inherit version;

  src = fetchurl {
    url = "https://dl.stencil.so/builds/tern/${buildId}/Tern-${version}-${source.target}.tar.gz";
    inherit (source) hash;
  };

  nativeBuildInputs = [
    autoPatchelfHook
    makeWrapper
  ];
  buildInputs = [ stdenv.cc.cc.lib ];

  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm755 tern "$out/bin/tern"
    install -Dm644 LICENSE "$out/share/licenses/tern/LICENSE"
    install -Dm644 THIRD-PARTY-NOTICES.txt "$out/share/licenses/tern/THIRD-PARTY-NOTICES.txt"
    runHook postInstall
  '';

  postFixup = ''
    wrapProgram "$out/bin/tern" \
      --prefix LD_LIBRARY_PATH : "/run/opengl-driver/lib:${lib.makeLibraryPath libraries}"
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
