# Agent Harness & Workflows

The shared coding-agent stack, skill distribution, parity contracts, automated browser profiles, Shared Vault, and Fulcrum/work-intake tooling.

## Agent Stack

**Agent Harness**:
The coding-agent runtimes, pinned binaries, model routing, hooks, and managed instructions shared across `prl-dev-vm`, `workstation`, and `workstation-worker`. The workstation and dev VM run Grok Build for `grok`, `agent`, and `cursor-agent`. The worker uses the Cursor CLI.
_Avoid_: AI tools, CLI agents

**Parity Contract**:
The flake evaluation check (`agent-desktop-parity`) verifies shared skills, instructions, model defaults, settings, and versions for the shared runtimes. It also verifies Grok Build parity across the two desktops and the worker's Cursor CLI.
_Avoid_: sync check, config match

**Portable Skill**:
A repo-authored skill under `home/cli/portable-skills/<name>/SKILL.md` transformed to explicit-only (`disable-model-invocation: true`, `allow_implicit_invocation: false`) and installed into both `~/.agents/skills/` and `~/.cursor/skills/` on every host.
_Avoid_: custom skill, agent prompt

**Pocock Skill**:
An upstream skill fetched from `mattpocock/skills` in `home/cli/pocock.nix` (with `tdd`/`teach` renamed to `pocock-tdd`/`pocock-teach`) and exposed explicit-only alongside Portable Skills.
_Avoid_: Matt skill, grill skill

**Agent Profile**:
A reusable role definition specifying a subagent's system prompt, tool allowlist, and optional model/thinking defaults.
_Avoid_: subagent template, agent preset, persona

**Subagent Run**:
A single isolated execution of a delegated task—either from an **Agent Profile** or an ad-hoc invocation—with its own context window, live activity stream, and return payload.
_Avoid_: child agent (for Pi subagent runs; distinct from Herdr Desktop worker-tab agent sessions), sub-task, worker process

## Automated Browsers

**Tyler**:
The default automated browser engine (`tyler_help` / `tyler_call` MCP) running isolated `automation-work` and `automation-personal` shared desktop tasks (`desktop_task`) with private **Agent Vault** sign-in (`request_vault_login`).
_Avoid_: default browser, automated Chrome

**Agent Browser**:
A dedicated headless Chromium user service (e.g., `accounts` for Google Workspace `gws`/`email-send`/`chat-send`) controlled via `browser-task` with separate cookies/storage — never the user's everyday Brave browser.
_Avoid_: headless Chrome, dev browser

**Browser Assistance**:
Interactive human sign-in or CAPTCHA handoff (`desktop_task` handoff in Tyler, or `browser-task assist` / `Mod+F10` for the managed `accounts` browser) that pauses agent actions while a human signs in without passing credentials through chat or tool arguments.
_Avoid_: manual browser mode, visible browser

## Knowledge & Work Tooling

**Shared Vault**:
The `vault-v2` semantic/graph knowledge store and MCP server (`my.vaultV2`) shared across agents on Work Machines, separate from legacy notes sync.
_Avoid_: notes repo, obsidian vault

**Fulcrum**:
The work-machine application suite (`fulcrum-src` flake input) providing `fulcrum-app`, `fulcrum-vault-v2`, and the `work-intake` Go CLI + Herdr mod.
_Avoid_: work app, intake dashboard

**Local Scratch**:
The gitignored `.scratch/` directory at the repo root holding private local markdown specs, tickets, and wayfinder maps for this public repository.
_Avoid_: issue dir, notes folder

**Safety Net**:
The tool-call guardrail that intercepts destructive commands, sensitive credential reads, and linked-worktree write escapes before execution.
_Avoid_: blocker, hook filter

**Safety Grant**:
A narrowly scoped, user-approved exception to a **Safety Net** rule—bound to a specific repository and target scope, never applicable to catastrophic system-wiping rules—that lives either for the current session or persistently across sessions.
_Avoid_: whitelist, bypass, blanket permission

## Orchestrator

**Orchestrator**:
The intra-turn virtual model (`pi/orchestrator`) that routes each LLM request between **Planner** and **Executor** within a single agent run.
_Avoid_: router model, dual-model wrapper

**Planner**:
The reasoning role of the **Orchestrator** that inspects context, handles surgical 1–2 file edits or one-shot commands directly under soft delegation (strictly read-only only in `/plan` and final `review`), initiates an **Execution Brief** via a **Handoff** for multi-turn/broad work, and verifies completed work during final review.
_Avoid_: architect phase, review mode

**Executor**:
The write-capable implementation role of the **Orchestrator** that carries out an **Execution Brief**, runs verification checks, and returns control via a **Handoff**.
_Avoid_: worker model, coder phase

**Handoff**:
A solo `model-only` tool transition (`orchestrator_handoff`) between **Planner** and **Executor** (`execute`, `replan`, or `review`) rendered as a single-line timeline receipt with optional inline inspection.
_Avoid_: handoff JSON, plan block

**Execution Brief**:
The structured payload of an `execute` **Handoff** (one-line summary, concrete steps, verification checks, and optional replan triggers) that stays collapsed behind its receipt unless inspected.
_Avoid_: JSON plan, handoff payload
