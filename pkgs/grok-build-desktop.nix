{
  appimageTools,
  code-cursor,
  fetchurl,
  lib,
  stdenv,
}:

let
  pname = "grok-build-desktop";
  version = "3.36.19";
  sources = {
    x86_64-linux = {
      arch = "x64";
      filenameArch = "x86_64";
      hash = "sha256-bKm8tkyY1FGAZkjw/AToOjiwGbEmIWAeR/BHKQGhjyE=";
    };
    aarch64-linux = {
      arch = "arm64";
      filenameArch = "aarch64";
      hash = "sha256-grDDtJ+5FzEOQkrBwuZNmqU2UXw9cICh97P1UdNC24c=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
  src = fetchurl {
    url = "https://downloads.cursor.com/production/f95ea8356c851019b59cc1c68184dccdb45b10a9/linux/${source.arch}/Cursor-${version}-${source.filenameArch}.AppImage";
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
