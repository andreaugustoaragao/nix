---
description: Do not claim builds, tests, or checks passed without running them
scope:
  - text
question: "Does this output claim or imply that a build, test suite, linter, or verification check passed or succeeded without citing an actual command run and observed result?"
interruptMode: never
repeatMode: after-gap
---
Do not claim that builds, tests, checks, or deployments passed unless you actually ran them and observed their exit status and output in this session. If a check was not run, explicitly state that it was not run.
