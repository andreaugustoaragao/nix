{
  lib,
  rustPlatform,
  symlinkJoin,
  pkg-config,
  makeWrapper,
  zig,
  browser-task,
  wayland,
  libxkbcommon,
  vulkan-loader,
  libGL,
  libx11,
  libxcursor,
  libxi,
  libxrandr,
}:
let
  libraries = [
    wayland
    libxkbcommon
    vulkan-loader
    libGL
    libx11
    libxcursor
    libxi
    libxrandr
  ];
  unwrapped = rustPlatform.buildRustPackage {
    pname = "browser-assist-unwrapped";
    version = "0.1.0";
    src = builtins.path {
      name = "browser-assist-source";
      path = ../home/desktop/browser-assist;
      filter = path: type: !(type == "directory" && builtins.baseNameOf path == "target");
    };
    cargoLock = {
      lockFile = ../home/desktop/browser-assist/Cargo.lock;
      outputHashes."rune-0.0.1" = "sha256-e6f1kr0qvTT13YKZIGhiFee33RwydeVX60Yz23j/cQA=";
    };
    buildType = "debug";
    dontUseZigConfigure = true;
    dontUseZigBuild = true;
    dontUseZigCheck = true;
    dontUseZigInstall = true;
    nativeBuildInputs = [
      pkg-config
      zig
      rustPlatform.bindgenHook
    ];
    buildInputs = libraries;
    meta = {
      description = "Native browser assistance with private inputs and screenshots (unwrapped binary)";
      license = lib.licenses.mit;
      platforms = lib.platforms.linux;
      mainProgram = "browser-assist";
    };
  };
in
symlinkJoin {
  name = "browser-assist-${unwrapped.version}";
  paths = [ unwrapped ];
  nativeBuildInputs = [ makeWrapper ];
  postBuild = ''
    rm -f "$out/bin/browser-assist"
    makeWrapper "${unwrapped}/bin/browser-assist" "$out/bin/browser-assist" \
      --prefix LD_LIBRARY_PATH : "${lib.makeLibraryPath libraries}" \
      --set BROWSER_TASK_BIN "${lib.getExe browser-task}"
  '';
  passthru = {
    inherit unwrapped;
  };
  meta = unwrapped.meta // {
    description = "Native browser assistance with private inputs and screenshots";
  };
}
