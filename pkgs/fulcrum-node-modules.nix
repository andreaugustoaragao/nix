# Two-stage production node_modules package for Fulcrum:
#   1. Fixed-Output Derivation (depsFod): runs `bun install --production --frozen-lockfile`,
#      verifies installed production dependencies and maintained patches, and strips
#      caches. Keyed only on package.json dependency/patch fields (without `version`
#      or `scripts`), bun.lock, and patches/ so normal Fulcrum code/version releases
#      hit the Nix store cache in 0s.
#   2. Normal derivation: prunes foreign-architecture and musl ELFs and runs
#      autoPatchelfHook on the retained glibc native addons.
{
  lib,
  stdenv,
  writeText,
  callPackage,
  autoPatchelfHook,
  cacert,
  nodejs,
  binutils,
  openssl,
  zlib,
  libxcb,
  src,
  fulcrumBun ? null,
  fodHashes ? builtins.fromJSON (builtins.readFile ./fulcrum-node-modules-hash.json),
}:
let
  pkg = builtins.fromJSON (builtins.readFile "${src}/package.json");
  resolvedFulcrumBun =
    if fulcrumBun != null then
      fulcrumBun
    else
      callPackage ./fulcrum-bun.nix {
        version = lib.removePrefix "bun@" (pkg.packageManager or "bun@1.4.2");
      };
  # Omit `version` and `scripts` so routine releases do not invalidate the FOD.
  depsManifest = writeText "fulcrum-deps-package.json" (
    builtins.toJSON (
      builtins.removeAttrs pkg [
        "version"
        "scripts"
      ]
    )
  );
  srcRoot = toString src;
  depsSrc = builtins.path {
    name = "fulcrum-deps-src";
    path = src;
    filter =
      path: _type:
      let
        rel = lib.removePrefix "${srcRoot}/" path;
      in
      rel == "bun.lock"
      || rel == "patches"
      || lib.hasPrefix "patches/" rel
      || rel == "scripts"
      || rel == "scripts/verify-installed-dependencies.ts"
      || rel == "scripts/verify-installed-patches.ts";
  };
  elfMachine =
    {
      x86_64-linux = 62;
      aarch64-linux = 183;
    }
    .${stdenv.hostPlatform.system} or null;
  outputHash =
    fodHashes.${stdenv.hostPlatform.system}
      or (throw "Unsupported system for fulcrum-node-modules: ${stdenv.hostPlatform.system}");

  depsFod = stdenv.mkDerivation {
    pname = "fulcrum-node-modules-fod";
    version = "1";
    src = depsSrc;

    nativeBuildInputs = [
      resolvedFulcrumBun
      cacert
    ];

    outputHashMode = "recursive";
    outputHashAlgo = "sha256";
    inherit outputHash;

    dontConfigure = true;
    dontFixup = true;

    buildPhase = ''
      runHook preBuild
      cp ${depsManifest} package.json
      export HOME="$TMPDIR/home"
      export BUN_INSTALL_CACHE_DIR="$TMPDIR/bun-cache"
      export SSL_CERT_FILE="${cacert}/etc/ssl/certs/ca-bundle.crt"
      mkdir -p "$HOME" "$BUN_INSTALL_CACHE_DIR"

      bun install --production --frozen-lockfile --no-progress
      bun --no-env-file scripts/verify-installed-dependencies.ts --production

      # Verify every maintained patch installed in production node_modules.
      bun --no-env-file --eval '
        import { existsSync, readFileSync } from "node:fs";
        import { join } from "node:path";
        import { patchHunks, verifyHunks } from "./scripts/verify-installed-patches.ts";
        const manifest = JSON.parse(readFileSync("package.json", "utf8"));
        let checked = 0;
        for (const [spec, patchPath] of Object.entries(manifest.patchedDependencies ?? {})) {
          const sep = spec.lastIndexOf("@");
          const name = spec.slice(0, sep), version = spec.slice(sep + 1);
          const pkgRoot = join("node_modules", name);
          if (!existsSync(join(pkgRoot, "package.json"))) {
            if (Object.hasOwn(manifest.dependencies ?? {}, name)) {
              throw new Error("Missing required production patched package: " + spec);
            }
            continue;
          }
          const meta = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
          if (meta.name !== name || meta.version !== version) {
            throw new Error("Installed patch version mismatch: " + spec);
          }
          verifyHunks(patchHunks(readFileSync(String(patchPath), "utf8")), f => readFileSync(join(pkgRoot, f), "utf8"));
          checked++;
        }
        if (!checked) throw new Error("No production patches verified");
        console.log("Verified production patches: " + checked);
      '

      rm -rf node_modules/.cache
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -a node_modules "$out/node_modules"
      runHook postInstall
    '';
  };
in
assert stdenv.hostPlatform.isLinux;
assert elfMachine != null;
stdenv.mkDerivation {
  pname = "fulcrum-node-modules";
  version = "1";
  dontUnpack = true;
  strictDeps = true;

  nativeBuildInputs = [
    autoPatchelfHook
    nodejs
    binutils
  ];
  buildInputs = [
    stdenv.cc.cc.lib
    openssl
    zlib
    libxcb
  ];

  dontConfigure = true;
  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out"
    cp -a "${depsFod}/node_modules" "$out/node_modules"
    chmod -R u+w "$out/node_modules"

    # Remove foreign-architecture or musl ELF objects before autoPatchelf checks
    # the retained glibc native addon closure.
    node --input-type=module - "$out/node_modules" ${toString elfMachine} <<'JS'
    import { execFileSync } from "node:child_process";
    import fs from "node:fs";
    import path from "node:path";

    const root = process.argv[2];
    const target = Number(process.argv[3]);
    let retained = 0;
    let pruned = 0;

    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const fd = fs.openSync(full, "r");
        const header = Buffer.alloc(20);
        const n = fs.readSync(fd, header, 0, 20, 0);
        fs.closeSync(fd);
        if (n < 20 || header.subarray(0, 4).toString("latin1") !== "\x7fELF") continue;
        if (header[5] !== 1 && header[5] !== 2) {
          throw new Error(`Unsupported ELF byte order: ''${full}`);
        }
        const machine = header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
        if (machine !== target) {
          fs.unlinkSync(full);
          pruned += 1;
          continue;
        }
        const dynamic = execFileSync("readelf", ["-d", full]);
        const program = execFileSync("readelf", ["-l", full]);
        const isMusl =
          dynamic.includes("libc.musl-") ||
          dynamic.includes("Shared library: [libc.so]") ||
          program.includes("ld-musl-") ||
          full.split(path.sep).some((part) => part.includes("musl"));
        if (isMusl) {
          fs.unlinkSync(full);
          pruned += 1;
        } else {
          retained += 1;
        }
      }
    }

    walk(root);
    console.log(`fulcrum-node-modules ELF selection: retained=''${retained} pruned=''${pruned}`);
    JS
    runHook postInstall
  '';

  passthru = {
    inherit depsFod;
  };

  meta = {
    description = "Production node_modules closure for Fulcrum";
    platforms = [
      "aarch64-linux"
      "x86_64-linux"
    ];
  };
}
