# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY-MAP.md`** at the repo root: lists the three contexts (`system/GLOSSARY.md`, `home/desktop/GLOSSARY.md`, `home/cli/GLOSSARY.md`) and how they relate. Read each `GLOSSARY.md` relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. Check context-scoped `<context>/docs/adr/` too if present.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates or updates them lazily when terms or decisions crystallise.

## File structure

Multi-context repo (`GLOSSARY-MAP.md` at the root):

```text
/
├── GLOSSARY-MAP.md
├── docs/adr/                  ← system-wide architectural decisions
├── system/
│   └── GLOSSARY.md            ← Fleet & Host Infrastructure
├── home/
│   ├── desktop/
│   │   └── GLOSSARY.md        ← Wayland Desktop & UX
│   └── cli/
│       └── GLOSSARY.md        ← Agent Harness & Workflows
```

## Use the glossary's vocabulary

When your output names a domain concept (in a ticket title, a refactor proposal, a hypothesis, a test name), use the term as defined in the relevant `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0005 (hidepid + logind polkit fallback), but worth reopening because…_
