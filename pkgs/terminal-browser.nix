{
  lib,
  stdenv,
  fetchurl,
  autoPatchelfHook,
  makeShellWrapper,
  wrapGAppsHook3,
  alsa-lib,
  at-spi2-atk,
  at-spi2-core,
  atk,
  cairo,
  cups,
  dbus,
  expat,
  fontconfig,
  freetype,
  gdk-pixbuf,
  glib,
  gtk3,
  libdrm,
  libgbm,
  libGL,
  libglvnd,
  libnotify,
  libpulseaudio,
  libsecret,
  libuuid,
  libx11,
  libxcb,
  libxcomposite,
  libxcursor,
  libxdamage,
  libxext,
  libxfixes,
  libxi,
  libxkbcommon,
  libxrandr,
  libxrender,
  libxscrnsaver,
  libxshmfence,
  libxtst,
  nspr,
  nss,
  pango,
  procps,
  systemd,
  vulkan-loader,
  wayland,
  xdg-utils,
}:

let
  inherit (stdenv.hostPlatform) system;
  version = "0.20.1";

  archTag = {
    x86_64-linux = "x64";
    aarch64-linux = "arm64";
  };

  hashes = {
    x86_64-linux = "sha256-4MX9yjzK5/PucLzwSydS9Ruyg73xgHq68gKhM9BdoZM=";
    aarch64-linux = "sha256-eyAv1E3RkpmHkvxO4dax6xIJ7AZ/HVjComRsiSDndws=";
  };

  runtimeLibs = [
    libglvnd
    libGL
    libgbm
    libdrm
    vulkan-loader
    wayland
    libxkbcommon
    libpulseaudio
    libsecret
    libnotify
    (lib.getLib systemd)
  ];
in
stdenv.mkDerivation {
  pname = "terminal-browser";
  inherit version;

  src = fetchurl {
    url = "https://terminal-browser.sh/install/dl/stable/v${version}/terminal-browser-linux-${archTag.${system}}.tar.gz";
    hash = hashes.${system} or (throw "terminal-browser: unsupported system ${system}");
  };

  sourceRoot = "terminal-browser";

  nativeBuildInputs = [
    autoPatchelfHook
    makeShellWrapper
    wrapGAppsHook3
  ];

  buildInputs = [
    alsa-lib
    at-spi2-atk
    at-spi2-core
    atk
    cairo
    cups
    dbus
    expat
    fontconfig
    freetype
    gdk-pixbuf
    glib
    gtk3
    libuuid
    nspr
    nss
    pango
    stdenv.cc.cc.lib
    libx11
    libxcb
    libxcomposite
    libxcursor
    libxdamage
    libxext
    libxfixes
    libxi
    libxkbcommon
    libxrandr
    libxrender
    libxscrnsaver
    libxshmfence
    libxtst
  ]
  ++ runtimeLibs;

  runtimeDependencies = runtimeLibs;
  appendRunpaths = [ "${lib.getLib libGL}/lib" ];

  dontStrip = true;
  dontConfigure = true;
  dontBuild = true;
  dontWrapGApps = true;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/libexec/terminal-browser"
    cp -a . "$out/libexec/terminal-browser/"

    # chrome-sandbox requires setuid root, which the Nix store cannot provide;
    # Chromium falls back to the user-namespace sandbox.
    rm -f "$out/libexec/terminal-browser/electron/chrome-sandbox"

    # Keep ensureSetup() from symlinking skills into Home-Manager-managed dirs.
    rm -rf "$out/libexec/terminal-browser/skills"

    runHook postInstall
  '';

  preFixup = ''
    addAutoPatchelfSearchPath "$out/libexec/terminal-browser/electron"

    makeShellWrapper "$out/libexec/terminal-browser/bin/terminal-browser" "$out/bin/terminal-browser" \
      "''${gappsWrapperArgs[@]}" \
      --suffix PATH : ${
        lib.makeBinPath [
          procps
          xdg-utils
        ]
      }
  '';

  meta = {
    description = "Real Chromium browser rendered inside terminals via the Kitty graphics protocol";
    homepage = "https://terminal-browser.com/";
    license = lib.licenses.mit;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [
      "x86_64-linux"
      "aarch64-linux"
    ];
    mainProgram = "terminal-browser";
  };
}
