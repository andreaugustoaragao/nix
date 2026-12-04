{
  stdenv,
  pkg-config,
  sdbus-cpp_2,
  systemd,
  dbus,
  src,
  patches,
}:
stdenv.mkDerivation {
  pname = "hyprpolkitagent-logind-session-test";
  version = "2";
  inherit src patches;

  nativeBuildInputs = [
    pkg-config
    dbus
  ];
  buildInputs = [
    sdbus-cpp_2
    systemd
  ];

  buildPhase = ''
    runHook preBuild
    $CXX -std=c++23 -fPIC -I. ${./hyprpolkitagent-logind-session.test.cpp} \
      -o logind-session-test $(pkg-config --cflags --libs sdbus-c++ libsystemd)
    runHook postBuild
  '';

  doCheck = true;
  checkPhase = ''
    runHook preCheck
    dbus-run-session --config-file=${dbus}/share/dbus-1/session.conf -- sh -c \
      'export DBUS_SYSTEM_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS"; exec ./logind-session-test'
    runHook postCheck
  '';

  installPhase = ''
    touch "$out"
  '';
}
