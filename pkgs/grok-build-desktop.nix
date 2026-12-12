{
  appimageTools,
  code-cursor,
  fetchurl,
  lib,
  stdenv,
}:

let
  pname = "grok-build-desktop";
  version = "3.34.14";
  sources = {
    x86_64-linux = {
      arch = "x64";
      filenameArch = "x86_64";
      hash = "sha256-ZCq1rtAbZUQUbthNllly/4x9Mj+FskNsL0QeXfCxVXE=";
    };
    aarch64-linux = {
      arch = "arm64";
      filenameArch = "aarch64";
      hash = "sha256-iLbiuAuxsxGaZ/2xtXhaIVNUOjPzm2tK5vC4JKqo3As=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
  src = fetchurl {
    url = "https://downloads.cursor.com/production/7150af14776f93fecc5aa6e07b0ad37930f6e921/linux/${source.arch}/Cursor-${version}-${source.filenameArch}.AppImage";
    inherit (source) hash;
  };
in
code-cursor.overrideAttrs (old: {
  inherit pname version;
  src = appimageTools.extract { inherit pname version src; };

  # The upstream Linux build still uses Cursor's executable and data paths.
  sourceRoot = "${pname}-${version}-extracted/usr/share/cursor";
  postPatch =
    builtins.replaceStrings
      [ "resources/app/node_modules/@vscode/ripgrep/bin/rg" ]
      [ "resources/app/node_modules/@cursor/ripgrep-linux-${source.arch}/bin/rg" ]
      (old.postPatch or "");
  postInstall = (old.postInstall or "") + ''
    ln -s cursor "$out/bin/grok-build"
  '';
  preFixup = (old.preFixup or "") + ''
    substituteInPlace "$out/share/applications/cursor.desktop" \
      --replace-fail 'Name=Cursor' 'Name=Grok Build' \
      --replace-fail 'Exec=cursor ' 'Exec=grok-build ' \
      --replace-fail 'Keywords=vscode' 'Keywords=grok;cursor'
    substituteInPlace "$out/share/applications/cursor-url-handler.desktop" \
      --replace-fail 'Name=Cursor - URL Handler' 'Name=Grok Build - URL Handler' \
      --replace-fail 'Exec=cursor ' 'Exec=grok-build '
  '';

  meta = old.meta // {
    description = "Grok Build AI code editor";
    homepage = "https://grok.com/product/build";
    platforms = builtins.attrNames sources;
    mainProgram = "grok-build";
    license = lib.licenses.unfree;
  };
})
