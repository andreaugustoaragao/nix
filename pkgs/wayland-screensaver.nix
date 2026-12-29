{
  lib,
  stdenv,
  pkg-config,
  wrapGAppsHook3,
  gtk3,
  gtk-layer-shell,
  cairo,
  pango,
  json-glib,
  libepoxy,
}:

stdenv.mkDerivation {
  pname = "wayland-screensaver";
  version = "0.3.1";

  src = ./wayland-screensaver;

  nativeBuildInputs = [
    pkg-config
    wrapGAppsHook3
  ];

  buildInputs = [
    gtk3
    gtk-layer-shell
    cairo
    pango
    json-glib
    libepoxy
  ];

  buildPhase = ''
    runHook preBuild
    $CC -std=gnu11 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
      $(pkg-config --cflags gtk+-3.0 gtk-layer-shell-0 pangocairo json-glib-1.0 epoxy) \
      main.c \
      $(pkg-config --libs gtk+-3.0 gtk-layer-shell-0 pangocairo json-glib-1.0 epoxy) \
      -lm -o wayland-screensaver
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -Dm755 wayland-screensaver "$out/bin/wayland-screensaver"
    runHook postInstall
  '';

  meta = {
    description = "Hardware-accelerated Wayland wlr-layer-shell screensaver with embossed wordmark, AM/PM clock, and dual-unit weather";
    license = lib.licenses.mit;
    mainProgram = "wayland-screensaver";
    platforms = lib.platforms.linux;
  };
}
