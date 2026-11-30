# Isolate automated browsing into dedicated Agent Browsers with Rune handoff

Automated web tasks run against dedicated headless Chromium user services (`accounts` and `development` Agent Browsers controlled via `browser-task`) rather than attaching to everyday Brave Browser Profiles. When human sign-in or CAPTCHA resolution is needed, Browser Assistance (`browser-task assist`) pauses agent actions and delivers credentials strictly over local pipes without writing secrets into transcripts or command arguments.

## Consequences

- Everyday Brave and Chrome stay free of remote debugging flags; agents must never fall back to the user's everyday browser when an Agent Browser service is down.
