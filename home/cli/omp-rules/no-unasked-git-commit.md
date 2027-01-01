---
description: Do not run or propose git commit or git push unless the user asked
scope:
  - tool:bash
  - text
question: "Does this command or output run or propose running `git commit` or `git push` when the user has not asked to commit or push?"
interruptMode: never
repeatMode: after-gap
---
Do not run or propose `git commit` or `git push` unless the user explicitly asked to commit or push changes.
