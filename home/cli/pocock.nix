{
  lib,
  pkgs,
  ...
}:

let
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  upstream = pkgs.fetchFromGitHub {
    owner = "mattpocock";
    repo = "skills";
    rev = "26fa27ad68141638ee4bc87a99b37dbca79a13da";
    hash = "sha256-RPcdUwGU7SzAYaHYAIeFCTlageKF7TOx17rVgL659bE=";
  };

  # All engineering + productivity skills, with `tdd` and `teach` renamed to
  # `pocock-tdd` and `pocock-teach` to avoid colliding with `pstack`.
  skillNames = [
    "ask-matt"
    "code-review"
    "codebase-design"
    "diagnosing-bugs"
    "domain-modeling"
    "grill-me"
    "grill-with-docs"
    "grilling"
    "handoff"
    "implement"
    "implement-spec"
    "improve-codebase-architecture"
    "pocock-tdd"
    "pocock-teach"
    "pr"
    "prototype"
    "research"
    "retro"
    "setup-matt-pocock-skills"
    "to-questionnaire"
    "to-spec"
    "to-tickets"
    "triage"
    "wait-what"
    "wayfinder"
    "wizard"
    "writing-for-agents"
  ];

  pocockSkills = pkgs.runCommand "mattpocock-skills" { } ''
    mkdir -p "$out"
    for group in engineering productivity; do
      for dir in "${upstream}/skills/$group"/*; do
        [ -d "$dir" ] || continue
        name="$(basename "$dir")"
        case "$name" in
          tdd) target="pocock-tdd" ;;
          teach) target="pocock-teach" ;;
          *) target="$name" ;;
        esac
        cp -r "$dir" "$out/$target"
      done
    done
    chmod -R u+w "$out"

    ${lib.getExe pkgs.nodejs_26} --input-type=module - "$out" <<'JS'
    import fs from "node:fs";
    import path from "node:path";

    const root = process.argv[2];

    for (const [oldName, newName] of [["tdd", "pocock-tdd"], ["teach", "pocock-teach"]]) {
      const skillMd = path.join(root, newName, "SKILL.md");
      const text = fs.readFileSync(skillMd, "utf8");
      const re = new RegExp(`^name:\\s*''${oldName}\\s*$`, "m");
      if (!re.test(text)) {
        throw new Error(`Expected name: ''${oldName} in ''${skillMd}`);
      }
      fs.writeFileSync(skillMd, text.replace(re, `name: ''${newName}`), "utf8");
    }

    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const skillMd = path.join(root, entry.name, "SKILL.md");
      if (!fs.existsSync(skillMd)) continue;
      let text = fs.readFileSync(skillMd, "utf8");
      text = text.replace(/(?<![\w-])\/(tdd)\b/g, "/pocock-tdd");
      text = text.replace(/(?<![\w-])\/(teach)\b/g, "/pocock-teach");
      text = text.replaceAll('Skill tool with "tdd"', 'Skill tool with "pocock-tdd"');
      text = text.replaceAll("Skill tool with `tdd`", "Skill tool with `pocock-tdd`");
      text = text.replaceAll('Skill tool with "teach"', 'Skill tool with "pocock-teach"');
      text = text.replaceAll("Skill tool with `teach`", "Skill tool with `pocock-teach`");
      fs.writeFileSync(skillMd, text, "utf8");
    }

    const retroMd = path.join(root, "retro", "SKILL.md");
    const retroText = fs.readFileSync(retroMd, "utf8");
    const anchor = "- **Information access**:";
    const determinismBullet =
      "- **Non-deterministic to deterministic conversion** _(required every retro)_: " +
      "audit every non-deterministic step, manual multi-command ritual, or recurring agent " +
      "judgement call from the session and convert each viable one into a deterministic " +
      "lint rule, static validator, or helper script. Prefer mechanical enforcement " +
      "(ESLint/Clippy/schema/config validator or a one-command script) over prose rules " +
      "whenever the invariant can be checked or executed deterministically.\n";
    if (!retroText.includes(anchor)) {
      throw new Error(`Expected anchor ''${JSON.stringify(anchor)} in ''${retroMd}`);
    }
    fs.writeFileSync(retroMd, retroText.replace(anchor, determinismBullet + anchor), "utf8");
    JS
    # Enforce explicit-only invocation across every Pocock skill for OMP, Cursor, and Codex.
    ${explicitSkill.enforceCmd} "$out"/*

    # Verify the built set matches our declared static skill list exactly.
    built="$(cd "$out" && printf '%s\n' * | LC_ALL=C sort)"
    expected="$(printf '%s\n' ${lib.escapeShellArgs skillNames} | LC_ALL=C sort)"
    if [ "$built" != "$expected" ]; then
      echo "Pocock skill list mismatch!" >&2
      diff -u <(printf '%s\n' "$expected") <(printf '%s\n' "$built") >&2
      exit 1
    fi
  '';
in
{
  # Codex and Pi discover ~/.agents/skills recursively; OMP loads this subtree
  # via skills.customDirectories in omp.nix. Cursor scans ~/.cursor/skills one
  # level deep, so mirror each skill directly there.
  home.file = {
    ".agents/skills/pocock".source = pocockSkills;
  }
  // lib.listToAttrs (
    map (name: {
      name = ".cursor/skills/${name}";
      value = {
        source = "${pocockSkills}/${name}";
        force = true;
      };
    }) skillNames
  );
}
