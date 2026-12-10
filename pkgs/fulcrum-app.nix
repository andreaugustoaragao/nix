# Nix package derivation for the Fulcrum v2 Bun + React/@ui-sdk/react application:
#   - Builds React SPA (fulcrum-web-dist) in a separate derivation keyed ONLY on web inputs
#     (NOT sourceRevision or packageVersion), so post-merge fulcrum-app stamps hit the Vite
#     cache in 0s and server/script-only changes never re-run Vite.
#   - Stages Fulcrum v2 server, importer, prebuilt web SPA, config, scripts, docs/README.md
#   - Links cached production node_modules (fulcrum-node-modules) for server runtime
#   - Emits release.json bound to the pinned flake input revision
#   - Verifies the installed dependencies, release identity, and built web assets
{
  lib,
  stdenvNoCC,
  callPackage,
  jq,
  src,
  sourceRevision,
  fulcrumNodeModules ? callPackage ./fulcrum-node-modules.nix { inherit src; },
  fulcrumV2WebNodeModules ? callPackage ./fulcrum-v2-web-node-modules.nix { inherit src; },
  fulcrumBun ? null,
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
  packageVersion = pkg.version;
  srcRoot = toString src;

  webIncludesRelPath =
    rel:
    (
      rel == "packages"
      || rel == "packages/design"
      || rel == "packages/design/package.json"
      || rel == "packages/design/tsconfig.json"
      || rel == "packages/design/src"
      || lib.hasPrefix "packages/design/src/" rel
      || rel == "v2"
      || rel == "v2/web"
      || lib.hasPrefix "v2/web/" rel
      || rel == "v2/server"
      || rel == "v2/server/src"
      || rel == "v2/server/src/shared"
      || rel == "v2/server/src/shared/human-time.ts"
      || rel == "v2/server/src/shared/schedule-human.ts"
      || rel == "v2/server/src/vault-dashboards"
      || rel == "v2/server/src/vault-dashboards/revision-bounds.ts"
      || rel == "v2/server/src/cards"
      || rel == "v2/server/src/cards/prompt-pattern-safety.ts"
    )
    && !(lib.hasPrefix "v2/web/node_modules" rel)
    && !(lib.hasPrefix "v2/web/dist" rel)
    && !(lib.hasPrefix "v2/web/tests" rel);
  webSrc = builtins.path {
    name = "fulcrum-web-src";
    path = src;
    filter =
      path: _type:
      let
        rel = lib.removePrefix "${srcRoot}/" path;
      in
      webIncludesRelPath rel;
  };

  webDist = stdenvNoCC.mkDerivation {
    pname = "fulcrum-web-dist";
    # Keep independent of package.json version and sourceRevision so merge-commit
    # stamps and server-only patches reuse the cached Vite bundle in 0s.
    version = "0.1.0";
    src = webSrc;
    strictDeps = true;

    nativeBuildInputs = [
      resolvedFulcrumBun
    ];

    buildPhase = ''
      runHook preBuild
      ln -s "${fulcrumV2WebNodeModules}/node_modules" v2/web/node_modules
      (cd v2/web && FULCRUM_VITE_MANIFEST_OUT="$TMPDIR/vite-manifest.json" bun node_modules/vite/bin/vite.js build)
      rm v2/web/node_modules
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp -a v2/web/dist "$out/dist"
      if [ -f "$TMPDIR/vite-manifest.json" ]; then
        cp "$TMPDIR/vite-manifest.json" "$out/vite-manifest.json"
      fi
      runHook postInstall
    '';
  };

  appSrc = builtins.path {
    name = "fulcrum-app-src";
    path = src;
    filter =
      path: _type:
      let
        rel = lib.removePrefix "${srcRoot}/" path;
      in
      (
        rel == "package.json"
        || rel == "bun.lock"
        || rel == "v2"
        || lib.hasPrefix "v2/" rel
        || rel == "config"
        || lib.hasPrefix "config/" rel
        || rel == "scripts"
        || rel == "scripts/verify-live-v2.ts"
        || rel == "docs"
        || rel == "docs/README.md"
      )
      && !(lib.hasPrefix "v2/web/node_modules" rel)
      && !(lib.hasPrefix "v2/web/dist" rel);
  };
  releaseManifest = builtins.toJSON {
    inherit packageVersion;
    source = {
      kind = "artifact";
      revision = sourceRevision;
    };
  };
in
assert builtins.match "[a-f0-9]{40}" sourceRevision != null;
assert (pkg.packageManager or null) == "bun@${resolvedFulcrumBun.version}";
stdenvNoCC.mkDerivation {
  pname = "fulcrum-app";
  version = packageVersion;
  src = appSrc;
  strictDeps = true;

  nativeBuildInputs = [
    resolvedFulcrumBun
    jq
  ];

  dontBuild = true;
  installPhase = ''
    runHook preInstall
    mkdir -p "$out/bin" "$out/share/vault-services"
    cp -a . "$out/share/vault-services/"
    chmod -R u+w "$out/share/vault-services"
    rm -rf "$out/share/vault-services/v2/web/dist"
    cp -a "${webDist}/dist" "$out/share/vault-services/v2/web/dist"
    if [ -f "${webDist}/vite-manifest.json" ]; then
      cp "${webDist}/vite-manifest.json" "$out/share/vault-services/v2/web/.vite-manifest.json"
    fi
    ln -s "${fulcrumNodeModules}/node_modules" "$out/share/vault-services/node_modules"
    printf '%s\n' ${lib.escapeShellArg releaseManifest} > "$out/share/vault-services/release.json"
    ln -s "${resolvedFulcrumBun}/bin/bun" "$out/bin/bun"
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    # A cached fixed-output dependency build can bypass its own validation.
    # Check the linked node_modules against the lockfile in this release.
    (
      cd "$out/share/vault-services"
      bun --no-env-file "${src}/scripts/verify-installed-dependencies.ts" --production
    )
    test -s "$out/share/vault-services/v2/server/src/main.ts"
    test -s "$out/share/vault-services/v2/importer/src/cli.ts"
    test -s "$out/share/vault-services/v2/web/dist/index.html"
    test ! -e "$out/share/vault-services/v2/web/dist/.vite"
    jq -e --arg version ${lib.escapeShellArg packageVersion} \
      --arg revision ${lib.escapeShellArg sourceRevision} '
        type == "object" and (keys == ["packageVersion", "source"])
        and .packageVersion == $version
        and (.source | type == "object"
          and (keys == ["kind", "revision"])
          and .kind == "artifact" and .revision == $revision)
      ' "$out/share/vault-services/release.json" >/dev/null
    FULCRUM_PACKAGE_ROOT="$out/share/vault-services" "$out/bin/bun" --no-env-file --eval '
      const root = process.env.FULCRUM_PACKAGE_ROOT;
      const { resolveReleaseIdentity } = await import(root + "/v2/server/src/http/version.ts");
      const id = resolveReleaseIdentity({ packageRoot: root, webDistDir: root + "/v2/web/dist" });
      if (id.version !== ${builtins.toJSON packageVersion}) throw new Error("version mismatch: " + id.version);
      if (id.revision !== ${builtins.toJSON sourceRevision}) throw new Error("revision mismatch: " + id.revision);
      if (!id.webAssetsSha256 || id.webAssetCount < 2) throw new Error("missing built v2 web assets");
      console.log("Verified packaged Fulcrum v2 " + id.version + " (" + id.revision.slice(0, 8) + "): " + id.webAssetCount + " web assets, sha256=" + id.webAssetsSha256);
    '
    runHook postInstallCheck
  '';

  passthru = {
    inherit
      sourceRevision
      packageVersion
      webDist
      webIncludesRelPath
      ;
    nodeModules = fulcrumNodeModules;
    webNodeModules = fulcrumV2WebNodeModules;
  };

  meta = {
    description = "Fulcrum v2 application (idiomatic pi-durable + React/@ui-sdk/react) built from pinned source";
    platforms = [
      "aarch64-linux"
      "x86_64-linux"
    ];
  };
}
