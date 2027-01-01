{
  lib,
  pkgs,
  ...
}:

let
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  inherit (explicitSkill) python;
  pstackSource = pkgs.fetchFromGitHub {
    owner = "cursor";
    repo = "plugins";
    rev = "aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb";
    hash = "sha256-6wOkJsopuLqWx6L+3lY41EQVU7k956MBTOnxwnrr1kg=";
  };

  # Keep relative links to the guide, agents, and sibling skills intact.
  # Upstream's dormant Benny automations are Cursor-only and must not be
  # picked up as standalone skills by the clients' recursive discovery.
  pstackSkills = pkgs.runCommand "pstack-skills-0.15.51" { } ''
    mkdir -p "$out/.cursor-plugin"
    cp -r ${pstackSource}/pstack/{skills,agents,assets,docs,README.md,LICENSE,plugin.json} "$out/"
    chmod -R u+w "$out"
    ${pkgs.patch}/bin/patch --batch --fuzz=0 -d "$out" -p1 < ${./pstack-testing.patch}

    # Provide Cursor plugin manifest location for `cursor-agent --plugin-dir`.
    cp "$out/plugin.json" "$out/.cursor-plugin/plugin.json"

    # Install Nix-managed harness adapters and replace conflicting upstream
    # model defaults, Cursor rule-file writes, and Claude/Grok-only family checks.
    mkdir -p "$out/docs/harness"
    cp ${./pstack/harness-omp.md} "$out/docs/harness/omp.md"
    cp ${./pstack/harness-cursor.md} "$out/docs/harness/cursor.md"
    cp ${./pstack/harness-codex.md} "$out/docs/harness/codex.md"
    cp ${./pstack/harness-antigravity.md} "$out/docs/harness/antigravity.md"
    ${lib.getExe python} ${./pstack/patch-pstack.py} --contract ${./pstack/harness-contract.json} "$out"
    # Enforce explicit-only invocation across all pstack skills (including setup-pstack)
    # for OMP, Cursor, Codex, and Antigravity.
    ${explicitSkill.enforceCmd} "$out"/skills/*

    # Pi also discovers ordinary Markdown in nested skill directories.
    # Keep supporting documents readable without registering them as skills.
    cat > "$out/.gitignore" <<'EOF'
    /agents/
    /assets/
    /docs/
    /README.md
    EOF
  '';
in
{
  my.agentHarness.pstackPackage = pstackSkills;

  # Codex and Pi discover this global Agent Skills directory recursively;
  # OMP loads skills/ via skills.customDirectories in omp.nix;
  # Antigravity loads skills/ (excluding swarm) via antigravity-skills.nix;
  # Cursor loads this bundle via --plugin-dir in cursor.nix.
  home.file.".agents/skills/pstack".source = pstackSkills;
}
