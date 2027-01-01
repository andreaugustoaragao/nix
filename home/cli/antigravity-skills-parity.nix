{
  pkgs,
  vmHome,
  workstationHome,
  workerHome,
  darwinHome,
}:
let
  inherit (pkgs) lib;
  nativePstackHome =
    if pkgs.stdenv.hostPlatform.system == "x86_64-linux" then
      workstationHome
    else if pkgs.stdenv.hostPlatform.system == "aarch64-linux" then
      vmHome
    else
      darwinHome;
  nativePstack = nativePstackHome.my.agentHarness.pstackPackage;
  contract = builtins.fromJSON (builtins.readFile ./pstack/harness-contract.json);
  unmanagedRootExcludes = [ "aragao-mode" ];
  workOnlySkills = workstationHome.my.agentHarness.workOnlySkills;
  installedAgentSkills =
    home:
    lib.unique (
      map (path: builtins.head (lib.splitString "/" (lib.removePrefix ".agents/skills/" path))) (
        builtins.filter (lib.hasPrefix ".agents/skills/") (builtins.attrNames home.home.file)
      )
    );
  wsInstalledWorkOnly = builtins.filter (s: builtins.elem s workOnlySkills) (
    installedAgentSkills workstationHome
  );
  wsRootExclude =
    (builtins.elemAt
      (builtins.fromJSON workstationHome.home.file.".gemini/config/skills.json".text).entries
      0
    ).exclude or [ ];
  pstackExcludes =
    (builtins.elemAt workstationHome.my.agentHarness.agySkillsConfig.entries 2).exclude or [ ];

  checkAgySkills =
    label: home: expectedRootExcludes:
    let
      homeDir = home.home.homeDirectory;
      expectedPaths = [
        "${homeDir}/.agents/skills"
        "${homeDir}/.agents/skills/pocock"
        "${homeDir}/.agents/skills/pstack/skills"
      ];
      fileAttr = home.home.file.".gemini/config/skills.json" or null;
      cfg = home.my.agentHarness.agySkillsConfig or null;
      parsed =
        if fileAttr != null && fileAttr.text != null then builtins.fromJSON fileAttr.text else null;
      entries = if parsed != null then parsed.entries or [ ] else [ ];
      entryPaths = map (entry: entry.path or null) entries;
      rootEntry = if builtins.length entries >= 1 then builtins.elemAt entries 0 else { };
      pocockEntry = if builtins.length entries >= 2 then builtins.elemAt entries 1 else { };
      pstackEntry = if builtins.length entries >= 3 then builtins.elemAt entries 2 else { };
      managedRootExcludes = builtins.filter (name: !(builtins.elem name unmanagedRootExcludes)) (
        rootEntry.exclude or [ ]
      );
      missingManagedExcludes = builtins.filter (
        name: !(home.home.file ? ".agents/skills/${name}")
      ) managedRootExcludes;
    in
    assert lib.assertMsg (
      fileAttr != null && fileAttr.text != null && cfg != null
    ) "${label}: must define .gemini/config/skills.json and non-null my.agentHarness.agySkillsConfig.";
    assert lib.assertMsg (
      parsed == cfg
    ) "${label}: parsed .gemini/config/skills.json must match my.agentHarness.agySkillsConfig.";
    assert lib.assertMsg (entryPaths == expectedPaths)
      "${label}: .gemini/config/skills.json entries must be ${builtins.toJSON expectedPaths}, got ${builtins.toJSON entryPaths}.";
    assert lib.assertMsg (builtins.tail entryPaths == home.my.agentHarness.ompSkillCustomDirs)
      "${label}: Antigravity pocock and pstack/skills roots must match my.agentHarness.ompSkillCustomDirs.";
    assert lib.assertMsg ((rootEntry.exclude or null) == expectedRootExcludes)
      "${label}: root entry exclude must be ${builtins.toJSON expectedRootExcludes}, got ${
        builtins.toJSON (rootEntry.exclude or null)
      }.";
    assert lib.assertMsg (missingManagedExcludes == [ ])
      "${label}: root entry exclude contains stale managed skill(s) not installed under .agents/skills/: ${builtins.toJSON missingManagedExcludes}.";
    assert lib.assertMsg (!(pocockEntry ? exclude)) "${label}: pocock entry must not define exclude.";
    assert lib.assertMsg ((pstackEntry.exclude or null) == [ "swarm" ])
      "${label}: pstack/skills entry must exclude [\"swarm\"], got ${
        builtins.toJSON (pstackEntry.exclude or null)
      }.";
    true;

  assertValid =
    assert lib.assertMsg (
      workOnlySkills != [ ]
      && lib.all (home: home.my.agentHarness.workOnlySkills == workOnlySkills) [
        workstationHome
        vmHome
        workerHome
        darwinHome
      ]
    ) "All hosts must expose the same non-empty my.agentHarness.workOnlySkills list.";
    assert lib.assertMsg (wsInstalledWorkOnly != [ ])
      "workstation must actually install at least one skill from my.agentHarness.workOnlySkills so the exclusion check is non-vacuous.";
    assert lib.assertMsg
      (builtins.filter (s: !(builtins.elem s wsRootExclude)) wsInstalledWorkOnly == [ ])
      "workstation: installed workOnlySkills must all be excluded in .gemini/config/skills.json (workstation skills ∩ workOnlySkills ⊆ exclude).";
    assert checkAgySkills "workstation" workstationHome (
      lib.sort builtins.lessThan ([ "aragao-mode" ] ++ wsInstalledWorkOnly)
    );
    assert checkAgySkills "mac-work" darwinHome [ "aragao-mode" ];
    assert lib.assertMsg (
      !(vmHome.home.file ? ".gemini/config/skills.json")
      && (vmHome.my.agentHarness.agySkillsConfig or null) == null
    ) "prl-dev-vm must omit .gemini/config/skills.json and set agySkillsConfig to null.";
    assert lib.assertMsg (
      !(workerHome.home.file ? ".gemini/config/skills.json")
      && (workerHome.my.agentHarness.agySkillsConfig or null) == null
    ) "workstation-worker must omit .gemini/config/skills.json and set agySkillsConfig to null.";
    true;

  checkScript = ''
        pstack_dir=${lib.escapeShellArg (toString nativePstack)}
        agy_doc="$pstack_dir/docs/harness/antigravity.md"
        orch_personal=${../desktop/t3code/orchestrator-personal.md}
        test -s "$agy_doc"
        test -s "$orch_personal"

        for tok in ${lib.escapeShellArgs contract.antigravityRequiredTokens}; do
          if ! grep -Fq -- "$tok" "$agy_doc"; then
            echo "Missing required token in docs/harness/antigravity.md: $tok" >&2
            exit 1
          fi
        done

        for tok in ${lib.escapeShellArgs contract.antigravityForbiddenTokens}; do
          if grep -Fq -- "$tok" "$agy_doc"; then
            echo "Forbidden upstream/work token remained in docs/harness/antigravity.md: $tok" >&2
            exit 1
          fi
        done

        # Assert every antigravity model slug referenced in harness-antigravity.md
        # is listed in home/desktop/t3code/orchestrator-personal.md.
        agy_slugs="$(
          {
            grep -oE '`(gemini|claude)-[a-z0-9.-]+`' "$agy_doc" || true
            grep -oE '`antigravity` / `[^`]+`' "$agy_doc" | sed -E 's/^`antigravity` \/ `([^`]+)`$/`\1`/' || true
          } | tr -d '`' | sort -u
        )"
        if [ -z "$agy_slugs" ]; then
          echo "No antigravity model slugs extracted from $agy_doc" >&2
          exit 1
        fi
        while IFS= read -r slug; do
          if ! grep -Fq -- "\`$slug\`" "$orch_personal"; then
            echo "Antigravity model slug '$slug' in docs/harness/antigravity.md is missing from orchestrator-personal.md" >&2
            exit 1
          fi
        done <<EOF
    $agy_slugs
    EOF

        for skill in ${lib.escapeShellArgs contract.bannerSkills}; do
          skill_md="$pstack_dir/skills/$skill/SKILL.md"
          if ! grep -Fq -- "docs/harness/antigravity.md" "$skill_md"; then
            echo "Missing docs/harness/antigravity.md reference in $skill_md" >&2
            exit 1
          fi
        done

        for excluded in ${lib.escapeShellArgs pstackExcludes}; do
          if [ ! -f "$pstack_dir/skills/$excluded/SKILL.md" ]; then
            echo "Stale pstack/skills exclude '$excluded': missing $pstack_dir/skills/$excluded/SKILL.md" >&2
            exit 1
          fi
        done

        cp ${./pstack/patch-pstack.py} "$TMPDIR/patch-pstack.py"
        PYTHONDONTWRITEBYTECODE=1 ${lib.getExe pkgs.python3} -m py_compile "$TMPDIR/patch-pstack.py"
  '';
in
{
  inherit assertValid checkScript;
  check =
    assert assertValid;
    pkgs.runCommand "check-antigravity-skills-parity" { } ''
      ${checkScript}
      touch "$out"
    '';
}
