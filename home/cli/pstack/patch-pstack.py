#!/usr/bin/env python3
"""Patch upstream pstack skills to use Nix-managed harness adapters authoritatively.

Replaces conflicting upstream model defaults (`claude-opus-5-5-*`,
`claude-fable-5-2-*`), `~/.cursor/rules/pstack-models.mdc` instructions, and
Cursor-only vendor/family parsing with authoritative routing to:

  - docs/harness/omp.md         (Gemini + OpenAI)
  - docs/harness/cursor.md      (Gemini + Grok)
  - docs/harness/codex.md       (OpenAI only, explicit family-diversity boundary)
  - docs/harness/antigravity.md (T3 Code Personal Pool: Gemini + Claude; standalone agy: Gemini only)
"""

import argparse
import json
import re
import sys
from pathlib import Path

HARNESS_BANNER = (
    "\n> **Harness adapter (authoritative):** Read the guide matching your active harness before choosing models or spawning subagents:\n"
    "> - **OMP:** [docs/harness/omp.md](../../docs/harness/omp.md) (Gemini + OpenAI)\n"
    "> - **Cursor:** [docs/harness/cursor.md](../../docs/harness/cursor.md) (Gemini + Grok)\n"
    "> - **Codex:** [docs/harness/codex.md](../../docs/harness/codex.md) (OpenAI only)\n"
    "> - **Antigravity:** [docs/harness/antigravity.md](../../docs/harness/antigravity.md) (T3 Code Personal Pool: Gemini + Claude; standalone agy: Gemini only)\n"
)

CONTRACT_KEYS = (
    "adapters",
    "bannerSkills",
    "antigravityRequiredTokens",
    "antigravityForbiddenTokens",
)


def load_contract(path: Path) -> dict[str, list[str]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise SystemExit(f"Contract at {path} must be a JSON object")
    contract: dict[str, list[str]] = {}
    for key in CONTRACT_KEYS:
        value = data.get(key)
        if not isinstance(value, list) or not value or not all(isinstance(item, str) for item in value):
            raise SystemExit(f"Contract key {key!r} in {path} must be a non-empty list of strings")
        contract[key] = value
    return contract


def replace_exact(path: Path, old: str, new: str) -> None:
    text = path.read_text(encoding="utf-8")
    if old not in text:
        raise SystemExit(f"Expected anchor not found in {path}:\n{old[:200]}")
    path.write_text(text.replace(old, new, 1), encoding="utf-8")


def replace_regex(
    path: Path, pattern: str, repl: str, expected: int = 1, flags: int = re.MULTILINE
) -> None:
    text = path.read_text(encoding="utf-8")
    updated, count = re.subn(pattern, repl, text, flags=flags)
    if count != expected:
        raise SystemExit(f"Expected {expected} match(es) for {pattern!r} in {path}, got {count}")
    path.write_text(updated, encoding="utf-8")


def prepend_banner(path: Path) -> None:
    text = path.read_text(encoding="utf-8")
    match = re.match(r"\A---\n.*?\n---\n", text, re.DOTALL)
    if not match:
        raise SystemExit(f"Missing frontmatter in {path}")
    path.write_text(text[: match.end()] + HARNESS_BANNER + text[match.end() :], encoding="utf-8")


def patch_poteto_agent(root: Path) -> None:
    path = root / "agents/poteto-agent.md"
    replace_exact(path, "model: claude-opus-5-5-xhigh-fast\n", "")


def patch_poteto_mode(root: Path) -> None:
    path = root / "skills/poteto-mode/SKILL.md"
    replace_regex(
        path,
        r"^\*\*Defaults for every `Task` call\.\*\*.*?\*\*Match the model to the job\.\*\*[^\n]*",
        "**Defaults for every `Task` call.** Use your active harness adapter (`docs/harness/{omp,cursor,codex,antigravity}.md`) for the subagent tool, agent type, and per-role model table. Keep file pointers instead of inlined context, and run independent spawns concurrently. Each code playbook uses its named role (`feature, refactoring`, `bug-fix`, `perf-issue`, `hillclimb`), prose and judgment use `judgment and prose`, and trivial mechanical edits or verification use `swarm workers`. A role set to `inherit-parent` or `auto` runs on the parent model (omit `model`).\n\n"
        "**Match the model to the job.** Start from the active harness adapter's role mapping and budget (`large` by default). Raise effort one step, up to xhigh, for the hardest or subtlest work and lower it for routine tasks, staying within valid slugs for the active harness. Verification always runs on the `swarm workers` role. Keep the family the role names so diverse panels stay diverse, and never treat a same-family model as a cross-family judge. If the harness rejects a slug, never pass it again; fall back per the active harness adapter and report it.",
        flags=re.MULTILINE | re.DOTALL,
    )


def patch_setup_pstack(root: Path) -> None:
    path = root / "skills/setup-pstack/SKILL.md"
    text = path.read_text(encoding="utf-8")
    match = re.match(r"\A(---\n.*?\n---\n)", text, re.DOTALL)
    if not match:
        raise SystemExit(f"Missing frontmatter in {path}")
    new_body = f"""{HARNESS_BANNER}
# Setup pstack

pstack model routing on this machine is declaratively managed in Nix, per harness, rather than in an always-applied `~/.cursor/rules/pstack-models.mdc` file (which would leak pstack instructions into non-pstack turns).

## Steps

### 1. Identify the active harness and current mapping

Read the active harness adapter:

- **OMP:** `docs/harness/omp.md` (source: `~/projects/personal/nix/home/cli/pstack/harness-omp.md` + `home/cli/omp.nix`)
- **Cursor:** `docs/harness/cursor.md` (source: `~/projects/personal/nix/home/cli/pstack/harness-cursor.md`)
- **Codex:** `docs/harness/codex.md` (source: `~/projects/personal/nix/home/cli/pstack/harness-codex.md`)
- **Antigravity:** `docs/harness/antigravity.md` (source: `~/projects/personal/nix/home/cli/pstack/harness-antigravity.md` + `home/cli/antigravity-skills.nix`)

### 2. Verify available models

Detect the models actually available in the active harness before proposing any change:

- **OMP:** configured `modelRoles` in `~/.omp/agent/config.yml` (per-call models require operator `modelRoles` grants with `task.perCallModel = "on"`).
- **Cursor:** `cursor-agent --list-models`.
- **Codex:** `codex debug models` (and the `codex-openai` vs `codex-webai` split).
- **Antigravity:** `orchestrator_capabilities` inside T3 Code Personal Pool, or the `invoke_subagent` `Model` enum in standalone `agy`.

Never write a model slug that has not been verified in the active harness. `inherit-parent` and `auto` are always valid.

### 3. Budget, map, and confirm

Offer `unlimited` (`max`), `large` (`xhigh`), `medium` (`high`), or `small` (`medium`). These are reasoning presets, not spending caps. Show the complete proposed role table for the target harness and confirm with the user before editing Nix source.

Respect model families when configuring `arena runners`, `interrogate reviewers`, and `arena cross-judge pool`. On single-family harnesses (OpenAI-only Codex, or standalone Gemini-only `agy`), do not configure a same-family model as a cross-family judge.

### 4. Persist declaratively

Edit the corresponding Nix source file under `~/projects/personal/nix/home/cli/pstack/harness-<harness>.md` (and `home/cli/omp.nix` if an OMP role grant is added). Do not write `~/.cursor/rules/pstack-models.mdc` or edit `/nix/store`. Validate the Nix flake and report activation as pending until rebuild/switch runs.

### 5. Offer optional project verification skills

If the current repository lacks a `verify-*` app-driving skill or a formal verification skill, offer once to generate one with `/create-verification-skill` or `/create-formal-verification-skill`.
"""
    path.write_text(match.group(1) + new_body, encoding="utf-8")

def patch_arena(root: Path) -> None:
    path = root / "skills/arena/SKILL.md"
    replace_regex(
        path,
        r"^3\. Pick the runners from the `arena runners` line.*$",
        "3. Pick the runners from the `arena runners` role in the active harness adapter (`docs/harness/{omp,cursor,codex,antigravity}.md`). An `auto` or `inherit-parent` entry runs on the parent model (omit `model`) only when the parent belongs to that harness's allowed families. Classify model families after stripping any `provider/` prefix and `:effort` suffix: `openai` (`gpt-*`, `o1-*`, `o3-*`, `o4-*`, `codex-*`), `gemini` (`gemini-*`, `pro`, `flash`, `flash_lite`), `grok` (`grok-*`, `cursor-grok-*`), `composer` (`composer-*`), and `claude` (`claude-*`). If the harness rejects a configured entry, fall back to the closest valid slug of the same family per the active harness adapter and say so, or drop the seat when none exists. If dropped seats leave fewer than two runners, add runners on a remaining runner's model (or omit `model` only when the parent belongs to that harness's allowed families; otherwise stop and report the shortfall). Note explicitly when a harness's runners share one family (e.g. Codex OpenAI Astra + Sol = model diversity, or standalone `agy` `pro` = same-model contexts — neither provides cross-family diversity). Spawn more for multiple design directions, and repeat one model when the work is generation-bound, not judgment-sensitive. Pick reasoning effort per the Subagents section of **poteto-mode**.",
    )
    replace_regex(
        path,
        r"^After all Phase B candidates complete, spawn one readonly judge from the `arena cross-judge pool`.*$",
        "After all Phase B candidates complete, choose one model from the `arena cross-judge pool` role in the active harness adapter (`docs/harness/{omp,cursor,codex,antigravity}.md`). Spawn one readonly judge subagent whose model family (per Phase A step 3) differs strictly from the parent's family. Try only pool entries from another family, in pool order; `auto` and `inherit-parent` never judge, and a same-family model (such as `gpt-6-astra` judging a `gpt-6.1-sol` parent) never qualifies as a cross-family judge. If the pool is empty or has no qualifying non-parent family (including OpenAI-only Codex routes and standalone Gemini-only `agy`), skip Phase C, pick the base alone in Phase D, and report that no cross-family judge was available. If the parent's model is unknown, try the pool's real slugs in order and state that the family check did not run. The judge sees the rubric and the candidates by path label, scores each criterion, and recommends a base with rationale. It runs in parallel with your reading in Phase D. Don't spawn it while candidates are still writing.",
    )


def patch_how(root: Path) -> None:
    path = root / "skills/how/SKILL.md"
    replace_regex(
        path,
        r"^Spawn one Task subagent with `subagent_type: generalPurpose` and `readonly: true`.*$",
        "Spawn one readonly subagent per the active harness adapter (`docs/harness/{omp,cursor,codex,antigravity}.md`) using the `how` role (leave `model` unset for `auto` or `inherit-parent`) that explores and explains in one pass. If a slug is rejected, follow the active harness adapter's fallback and report it. Pick reasoning effort per the Subagents section of **poteto-mode**. Give it the user's question and this brief:",
    )


def patch_swarm(root: Path) -> None:
    path = root / "skills/swarm/SKILL.md"
    replace_regex(
        path,
        r"^3\. Pick the worker model from the `swarm workers` line.*$",
        "3. Pick the worker model from the `swarm workers` role in the active harness adapter (`docs/harness/{omp,cursor,codex,antigravity}.md`). For `auto` or `inherit-parent`, omit `model`. If a slug is rejected, follow the active harness adapter's fallback and report it. For a model race, name each arm's model up front. Pick reasoning effort per the Subagents section of **poteto-mode**.",
    )


def patch_poteto_help(root: Path) -> None:
    path = root / "skills/poteto-help/SKILL.md"
    replace_exact(
        path,
        "- No `~/.cursor/rules/pstack-models.mdc` means `/setup-pstack` hasn't run for this user, so every role uses its default model.",
        "- Model routing is Nix-managed per harness in `docs/harness/{omp,cursor,codex,antigravity}.md` (not `~/.cursor/rules/pstack-models.mdc`).",
    )
    replace_exact(
        path,
        "Other tools can read the skills, because they use the Agent Skills format. But most workflow skills, including `/poteto-mode`, `/how`, and `/teach`, spawn Cursor subagents, some with per-role models, and Custom Modes and `/loop` are Cursor features, so those parts may not work there.",
        "This Nix installation ships authoritative harness adapters in `docs/harness/omp.md` (Gemini + OpenAI), `docs/harness/cursor.md` (Gemini + Grok), `docs/harness/codex.md` (OpenAI only), and `docs/harness/antigravity.md` (T3 Code Personal Pool: Gemini + Claude; standalone agy: Gemini only).",
    )


def patch_playbooks(root: Path) -> None:
    playbooks = root / "skills/poteto-mode/playbooks"
    for name in (
        "bug-fix.md",
        "feature.md",
        "hillclimb.md",
        "perf-issue.md",
        "refactoring.md",
    ):
        replace_exact(
            playbooks / name,
            "(default `claude-opus-5-5-xhigh-fast`)",
            "(per the active harness adapter)",
        )
    replace_exact(
        playbooks / "eval.md",
        "An agent that only dispatches, polls, or packs results runs on `claude-opus-5-5-medium-fast`.",
        "An agent that only dispatches, polls, or packs results runs on the `swarm workers` role (or lower effort per the active harness adapter).",
    )


def verify_clean(root: Path, contract: dict[str, list[str]]) -> None:
    leaks = []
    for name in contract["adapters"]:
        adapter = root / "docs" / "harness" / f"{name}.md"
        if not adapter.is_file():
            leaks.append(f"missing harness adapter {adapter.relative_to(root)}")
    agy_adapter = root / "docs" / "harness" / "antigravity.md"
    if agy_adapter.is_file():
        agy_text = agy_adapter.read_text(encoding="utf-8")
        for required in contract["antigravityRequiredTokens"]:
            if required not in agy_text:
                leaks.append(f"missing required token {required!r} in {agy_adapter.relative_to(root)}")
        for forbidden in contract["antigravityForbiddenTokens"]:
            if forbidden in agy_text:
                leaks.append(f"{forbidden} remained in {agy_adapter.relative_to(root)}")
    for skill in contract["bannerSkills"]:
        skill_md = root / "skills" / skill / "SKILL.md"
        if "docs/harness/antigravity.md" not in skill_md.read_text(encoding="utf-8"):
            leaks.append(f"docs/harness/antigravity.md missing from {skill_md.relative_to(root)}")
    arena_md = root / "skills" / "arena" / "SKILL.md"
    if arena_md.is_file():
        arena_text = arena_md.read_text(encoding="utf-8")
        for stale in ("Orchestrator (", "Gemini Neon", "Gemini Carbon", "Gemini Helium", "Gemini Hydrogen"):
            if stale in arena_text:
                leaks.append(f"{stale} remained in {arena_md.relative_to(root)}")
    for subdir in ("skills", "agents"):
        for md in sorted((root / subdir).rglob("*.md")):
            text = md.read_text(encoding="utf-8")
            for forbidden in ("claude-opus-5-5", "claude-fable-5-2"):
                if forbidden in text:
                    leaks.append(f"{forbidden} remained in {md.relative_to(root)}")
            if "pstack-models.mdc" in text and md.relative_to(root).as_posix() not in (
                "skills/setup-pstack/SKILL.md",
                "skills/poteto-help/SKILL.md",
            ):
                leaks.append(f"pstack-models.mdc remained in {md.relative_to(root)}")
    if leaks:
        raise SystemExit("Upstream pstack model/rule leaks remain:\n" + "\n".join(leaks))


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--contract",
        type=Path,
        required=True,
        help="Path to shared harness-contract.json",
    )
    parser.add_argument("pstack_root", type=Path, help="Path to unpacked pstack bundle")
    args = parser.parse_args(argv)

    contract = load_contract(args.contract)
    root = args.pstack_root

    patch_poteto_agent(root)
    patch_poteto_mode(root)
    patch_setup_pstack(root)
    patch_arena(root)
    patch_how(root)
    patch_swarm(root)
    patch_poteto_help(root)
    patch_playbooks(root)

    for skill in contract["bannerSkills"]:
        if skill != "setup-pstack":
            prepend_banner(root / "skills" / skill / "SKILL.md")

    verify_clean(root, contract)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
