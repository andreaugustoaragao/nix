{
  lib,
  stdenv,
  fetchurl,
  unzip,
  appimageTools ? null,
  autoPatchelfHook ? null,
  makeWrapper,
  installShellFiles,
  symlinkJoin,
  cloudflared,
  libsecret ? null,
  zlib ? null,
  openssl ? null,
  alsa-lib ? null,
  vulkan-loader ? null,
}:
let
  pname = "t3code";
  version = "0.1.18";
  inherit (stdenv.hostPlatform) isLinux isDarwin;

  sources = {
    x86_64-linux = {
      cliArch = "x64";
      appimageArch = "x86_64";
      appimageHash = "sha256-djVZzTKDLRtku+Kf7s/ayzAKS8UbGieU4XfEWPHB9ow=";
      cliHash = "sha256-8OEXyh/ZMZphYdtDL5nbf1HvJtWeHv213TAB6rl/dbI=";
    };
    aarch64-linux = {
      cliArch = "arm64";
      appimageArch = "arm64";
      appimageHash = "sha256-5mUjbhFOmResS+W2uF7hPMiJtQ4F+l5i3aaw0PNuTeo=";
      cliHash = "sha256-LKcEN/o+WrAdsMn5eo1KjpzV93SBVSKBZTbxum7Qm7U=";
    };
    aarch64-darwin = {
      cliArch = "arm64";
      darwinAppArch = "arm64";
      darwinAppHash = "sha256-Yljsm1Dn58/3aqv/msPMIhM5H3V/BvVBzTMxt7hgFC0=";
      cliHash = "sha256-h/hNL8zm3cO62jNzuzL6whaJIxCmt+iJH28svkCQ8m0=";
    };
  };

  source =
    sources.${stdenv.hostPlatform.system}
      or (throw "t3code: unsupported system ${stdenv.hostPlatform.system}");

  appimageSrc = fetchurl {
    url = "https://github.com/pingdotgg/t3code/releases/download/v${version}/T3-Code-${source.appimageArch}.AppImage";
    hash = source.appimageHash;
  };

  extracted = appimageTools.extract {
    inherit pname version;
    src = appimageSrc;
  };

  desktop =
    if isDarwin then
      stdenv.mkDerivation {
        pname = "${pname}-desktop";
        inherit version;

        src = fetchurl {
          url = "https://github.com/pingdotgg/t3code/releases/download/v${version}/T3-Code-${version}-${source.darwinAppArch}.zip";
          hash = source.darwinAppHash;
        };

        sourceRoot = ".";
        nativeBuildInputs = [ unzip ];

        dontConfigure = true;
        dontBuild = true;
        dontStrip = true;

        installPhase = ''
          runHook preInstall
          mkdir -p "$out/Applications"
          cp -R "T3 Code (Beta).app" "$out/Applications/T3 Code (Beta).app"
          runHook postInstall
        '';
      }
    else
      appimageTools.wrapType2 {
        pname = "${pname}-desktop";
        inherit version;
        src = appimageSrc;

        extraPkgs = pkgs: [
          pkgs.libsecret
        ];

        extraInstallCommands = ''
          install -Dm644 ${extracted}/t3code.desktop \
            "$out/share/applications/t3code.desktop"
          substituteInPlace "$out/share/applications/t3code.desktop" \
            --replace-fail 'Exec=AppRun %U' 'Exec=t3code-desktop %U'

          mkdir -p "$out/share/icons"
          cp -r ${extracted}/usr/share/icons/hicolor "$out/share/icons/"
        '';
      };

  cli = stdenv.mkDerivation {
    pname = "${pname}-cli";
    inherit version;

    src = fetchurl {
      url = "https://github.com/pingdotgg/t3code/releases/download/v${version}/t3-${version}-${
        if isDarwin then "darwin" else "linux"
      }-${source.cliArch}.tar.gz";
      hash = source.cliHash;
    };

    nativeBuildInputs = lib.optionals isLinux [ autoPatchelfHook ] ++ [
      makeWrapper
      installShellFiles
    ];

    buildInputs = lib.optionals isLinux [
      stdenv.cc.cc.lib
      zlib
      openssl
      alsa-lib
      libsecret
      vulkan-loader
    ];

    dontConfigure = true;
    dontBuild = true;
    dontStrip = true;
    # Vendored node_modules may contain foreign-platform or optional native binaries.
    autoPatchelfIgnoreMissingDeps = lib.optionals isLinux [ "*" ];

    installPhase = ''
      runHook preInstall

      mkdir -p "$out/libexec/t3code" "$out/bin"
      cp -r . "$out/libexec/t3code/"

      makeWrapper "$out/libexec/t3code/t3" "$out/bin/t3" \
        --set-default T3CODE_CLOUDFLARED_PATH ${lib.escapeShellArg (lib.getExe cloudflared)} \
        --set-default T3CODE_TELEMETRY_ENABLED false \
        --set-default T3CODE_TELEMETRY_TIER off \
        --set-default DO_NOT_TRACK 1

      runHook postInstall
    '';

    postInstall = lib.optionalString (stdenv.buildPlatform.canExecute stdenv.hostPlatform) ''
      for shell in bash fish zsh; do
        if "$out/bin/t3" --completions "$shell" > "$TMPDIR/t3.$shell" 2>/dev/null && [ -s "$TMPDIR/t3.$shell" ]; then
          installShellCompletion --cmd t3 --"$shell" "$TMPDIR/t3.$shell"
        fi
      done
    '';
  };
in
symlinkJoin {
  inherit pname version;
  paths = [
    desktop
    cli
  ];

  nativeBuildInputs = lib.optionals isLinux [ makeWrapper ];

  postBuild = lib.optionalString isLinux ''
    rm "$out/bin/t3code-desktop"
    makeWrapper "${desktop}/bin/t3code-desktop" "$out/bin/t3code-desktop" \
      --add-flags "--password-store=gnome-libsecret" \
      --set-default T3CODE_CLOUDFLARED_PATH ${lib.escapeShellArg (lib.getExe cloudflared)} \
      --set-default T3CODE_TELEMETRY_ENABLED false \
      --set-default T3CODE_TELEMETRY_TIER off \
      --set-default DO_NOT_TRACK 1
  '';

  passthru = {
    inherit cli desktop;
  };

  meta = {
    description = "Open-source control plane for coding agents";
    homepage = "https://t3.codes";
    downloadPage = "https://t3.codes/download";
    changelog = "https://github.com/pingdotgg/t3code/releases/tag/v${version}";
    license = lib.licenses.mit;
    mainProgram = if isDarwin then "t3" else "t3code-desktop";
    platforms = builtins.attrNames sources;
  };
}
