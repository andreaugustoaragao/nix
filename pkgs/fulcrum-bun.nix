# Pinned Bun runtime matching Fulcrum's package.json `packageManager` declaration
# so Nix-built web assets and runtime execution match certified development builds
# byte-for-byte.
{
  stdenvNoCC,
  fetchurl,
  autoPatchelfHook,
  unzip,
  openssl,
}:
let
  # `fulcrum-src` (aarch64-linux) and `fulcrum-workstation-src` (x86_64-linux) release independently.
  # Update x86_64-linux to 1.4.5 (sha256-lFWbO1KJlaSUUvnyQEzsdPLv19BuCgAKjNIUsCw2Zus=) together with
  # fulcrum-workstation-src and the x86_64-linux FOD hashes.
  sources = {
    aarch64-linux = {
      version = "1.4.5";
      asset = "bun-linux-aarch64";
      hash = "sha256-GGVqO/DqVkH1eWrkITt1JVV5pwoP3tLzN5M3hVaM34Q=";
    };
    x86_64-linux = {
      version = "1.4.2";
      asset = "bun-linux-x64";
      hash = "sha256-NjaPrvdSeHXV/6UuU81IAhdB8qg+tiCKjdZAaNQiqRM=";
    };
  };
  source =
    sources.${stdenvNoCC.hostPlatform.system}
      or (throw "Unsupported system for fulcrum-bun: ${stdenvNoCC.hostPlatform.system}");
  inherit (source) version;
in
stdenvNoCC.mkDerivation {
  pname = "fulcrum-bun";
  inherit version;

  src = fetchurl {
    url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/${source.asset}.zip";
    inherit (source) hash;
  };

  strictDeps = true;
  nativeBuildInputs = [
    unzip
    autoPatchelfHook
  ];
  buildInputs = [ openssl ];

  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    install -Dm 755 ./bun "$out/bin/bun"
    ln -s "$out/bin/bun" "$out/bin/bunx"
    runHook postInstall
  '';

  meta = {
    description = "Bun ${version} pinned to match Fulcrum packageManager";
    mainProgram = "bun";
    platforms = [
      "aarch64-linux"
      "x86_64-linux"
    ];
  };
}
