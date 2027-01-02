{
  pkgs,
  home-manager,
  workstationHome,
  workIntakePkg ? null,
}:
let
  inherit (pkgs) lib;
  workIntakeCanaryFixture = import ./fulcrum-canary-fixture.nix { inherit pkgs; };
  fixtureHome = "/home/fulcrum-release-fixture";
  vaultPkg = pkgs.runCommand "fulcrum-inert-vault-fixture" { } "mkdir -p $out/bin";
  appPkg =
    pkgs.runCommand "fulcrum-inert-app-fixture" { }
      "mkdir -p $out/bin $out/share/vault-services";
  tylerFixturePkg = pkgs.runCommand "fulcrum-inert-tyler-fixture" { } "mkdir -p $out/bin";
  evaluate =
    mode:
    (home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
      extraSpecialArgs = {
        hostName = "fulcrum-fixture";
        isWorkstation = false;
        unstable-pkgs = pkgs;
        inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.tyler = tylerFixturePkg;
        osConfig.sops.secrets = {
          litellm_api_key.path = "/run/secrets/fixture-api-key";
          litellm_base_url.path = "/run/secrets/fixture-base-url";
          "matrix/bot_token".path = "/run/secrets/fixture-matrix-token";
        };
      };
      modules = [
        ./fulcrum.nix
        {
          options.my.vaultV2 = lib.mkOption {
            type = lib.types.attrs;
            default = {
              enable = false;
            };
          };
          config = {
            home.username = "fulcrum-release-fixture";
            home.homeDirectory = fixtureHome;
            home.stateVersion = "26.05";
            my.vaultV2 = {
              enable = mode == "v2";
              package = vaultPkg;
              fulcrumRelease = if mode == "v2" then appPkg else null;
              # Same layout as my.vaultV2.stateRoot in vault-v2.nix.
              stateRoot = "${fixtureHome}/.local/share/fulcrum-v2";
            };
          };
        }
      ];
    }).config;
  fixtureV2 = evaluate "v2";
  packagedV2 = fixtureV2.systemd.user.services.fulcrum;
  source = (evaluate "source").systemd.user.services.fulcrum;
  workstationV2 = workstationHome.systemd.user.services.fulcrum;
  workstationPromotion = workstationHome.home.activation.fulcrumActiveRelease;
  shortcutPort = builtins.head (
    builtins.match ''.*"https://localhost:([0-9]+)"'' workstationHome.xdg.desktopEntries.web-fulcrum.exec
  );
  runtimeRoot = "${appPkg}/share/vault-services";
in
assert builtins.elem "FULCRUM_HOST=127.0.0.1" workstationV2.Service.Environment;
assert builtins.elem "FULCRUM_LOCAL_PORT=${shortcutPort}" workstationV2.Service.Environment;
assert builtins.elem
  "FULCRUM_WORK_INTAKE_STATE_DIR=${fixtureHome}/.local/share/fulcrum-v2/work-intake"
  packagedV2.Service.Environment;
assert builtins.elem "reloadSystemd" workstationPromotion.after;
assert lib.hasInfix " apply " workstationPromotion.data;
assert lib.hasInfix "--verify-port ${shortcutPort}" workstationPromotion.data;
assert !(workstationHome.home.activation ? fulcrumActiveReleaseSeed);
assert fixtureV2.home.activation ? fulcrumActiveReleaseSeed;
assert !(fixtureV2.home.activation ? fulcrumActiveRelease);
assert packagedV2.Service.WorkingDirectory == fixtureHome;
assert !(packagedV2.Unit ? ConditionPathExists);
assert source.Service.WorkingDirectory == "${fixtureHome}/projects/work/fulcrum";
assert source.Unit.ConditionPathExists == source.Service.WorkingDirectory;
assert builtins.elem "FULCRUM_V2_STATE_DIR=${fixtureHome}/.local/share/fulcrum-v2/app"
  packagedV2.Service.Environment;
assert builtins.elem "FULCRUM_VAULT_DIR=${fixtureHome}/projects/work/notes"
  packagedV2.Service.Environment;
assert builtins.elem "FULCRUM_VAULT_V2_SOCKET=%t/shared-vault-v2/api.sock"
  packagedV2.Service.Environment;
assert builtins.elem "FULCRUM_SCHEDULER_SOCKET=%t/ai-task-scheduler/api.sock"
  packagedV2.Service.Environment;
assert builtins.elem "FULCRUM_CALLBACK_SOCKET=%t/fulcrum-v2/callback.sock"
  packagedV2.Service.Environment;
assert builtins.elem "FULCRUM_BWRAP_EXEC=${pkgs.bubblewrap}/bin/bwrap"
  packagedV2.Service.Environment;
assert builtins.elem "FULCRUM_TYLER_BIN=${tylerFixturePkg}/bin/tyler"
  packagedV2.Service.Environment;
assert builtins.elem "FULCRUM_TYLER_MCP_BIN=${tylerFixturePkg}/bin/tyler-mcp"
  packagedV2.Service.Environment;
assert builtins.any (lib.hasPrefix "FULCRUM_BWRAP_EXEC=") workstationV2.Service.Environment;
assert builtins.any (lib.hasPrefix "FULCRUM_TYLER_BIN=") workstationV2.Service.Environment;
assert builtins.any (lib.hasPrefix "FULCRUM_TYLER_MCP_BIN=") workstationV2.Service.Environment;
assert
  !(builtins.elem "FULCRUM_DATA_DIR=${fixtureHome}/projects/work/notes/.fulcrum" packagedV2.Service.Environment);
assert !(builtins.elem "CHROMA_BASE_URL=http://localhost:8000" packagedV2.Service.Environment);
assert builtins.elem "CHROMA_BASE_URL=http://localhost:8000" source.Service.Environment;
assert
  !(builtins.elem "FULCRUM_VAULT_V2_SOCKET=%t/shared-vault-v2/api.sock" source.Service.Environment);
assert builtins.elem "file://${runtimeRoot}/docs/README.md" packagedV2.Unit.Documentation;
pkgs.runCommand "check-fulcrum-packaged-runtime" { } ''
  execStart=${builtins.head packagedV2.Service.ExecStart}
  grep -F -- ${lib.escapeShellArg "${appPkg}"} "$execStart"
  grep -F -- 'v2/server/src/main.ts' "$execStart"
  grep -F -- 'active-release' "$execStart"
  grep -F -- ${lib.escapeShellArg "${fixtureHome}/.local/share/fulcrum-v2/app/.env"} "$execStart"
  if grep -F -- ${lib.escapeShellArg "${fixtureHome}/projects/work/fulcrum"} "$execStart"; then
    echo 'Packaged service still depends on a development checkout' >&2
    exit 1
  fi
  grep -F -- 'run start' ${builtins.head source.Service.ExecStart}
  wsExecStart=${builtins.head workstationV2.Service.ExecStart}
  if grep -qiE 'litellm|OPENAI_API_KEY|OPENAI_BASE_URL' "$wsExecStart"; then
    echo 'Workstation fulcrum-start still references LiteLLM or OpenAI secret env vars' >&2
    exit 1
  fi
  ${lib.optionalString (workIntakePkg != null) ''
    # Verify the promotion-canary transcript fixture passes the pinned work-intake recordings canary.
    canary_dir="$TMPDIR/work-intake-canary"
    mkdir -p "$canary_dir"
    ${workIntakeCanaryFixture} "$canary_dir"
    ${workIntakePkg}/bin/work-intake --vault-dir "$canary_dir/vault" --state-dir "$canary_dir/state" \
      canary --recordings-dir "$canary_dir/recordings" --adapters recordings \
      --run-id "00000000-0000-4000-8000-000000000001" >/dev/null
  ''}
  touch "$out"
''
