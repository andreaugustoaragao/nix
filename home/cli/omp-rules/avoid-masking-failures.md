---
description: Fix root causes instead of swallowing errors, mocking around failures, or skipping tests
scope:
  - text
  - tool:edit
  - tool:write
question: "Does this edit or response mask a failure by swallowing or ignoring errors, adding fake stubs or mocks to work around a real bug, or skipping, disabling, or weakening tests instead of fixing the root cause?"
interruptMode: never
repeatMode: after-gap
---
Do not mask failures by swallowing errors, stubbing or mocking around broken behavior, or skipping/weakening tests. Diagnose and fix the underlying root cause, or report the blocker clearly.
