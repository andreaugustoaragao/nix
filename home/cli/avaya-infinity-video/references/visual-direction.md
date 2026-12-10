# Visual direction

This is a reusable production style, not an official brand-guideline document. Use newer supplied assets when the user provides them.

| Role | Value |
|---|---|
| Stage / primary text | `#FFFFFF` / `#111111` |
| Secondary text | `#707176` |
| Cyan / pale cyan | `#58D5F8` / `#DEF6FC` |
| Purple / lavender | `#7138A2` / `#D7B9E9` |
| Navy / Avaya red | `#122D50` / `#E5231B` |
| Dots | RGB `89,112,133`, alpha `0.14–0.32` |

Use bundled Oxygen 300 for large titles, 400 for body/labels, 700 sparingly. At 1920×1080: title 64–88 px; body 28–36 px; chapter label 17–20 px. Give titles generous whitespace. Add locally licensed fonts for scripts absent from this Latin subset; verify shaping and RTL direction.

Keep approximately 76–90 px side margins. Default logo: x76/y42, width116, natural height, above content and outside scene transitions. Reserve the lower caption area. Keep content upright, opaque and undistorted. Partner marks require relevant factual claims for the current video; never inherit partnerships from a previous project.

## Background

`../assets/starter/wave.js` provides `window.AvayaWave.draw(context, seconds)` on a logical 1920×1080 stage. The caller scales for output resolution. It caches a white base with cyan/lavender radial glows and recomputes dots from absolute film time.

The 36 perspective rows use depth `r/35`, projection `150/(4−2.9×depth)`, baseline `535+540×depth^1.34`, and dot radius 0.8–1.85 logical pixels. Two low-frequency sine/cosine height fields form the cloth-like wave. Camera, horizon and foreground stay fixed. Global time keeps the surface continuous through cuts.

Inspect an exposed background patch at times several seconds apart. The surface should visibly deform without sparkling or strobing. A still does not prove movement. Do not reduce opacity until the effect disappears; place content to leave some wave visible.

## Composition and motion

Alternate a clean opener, large evidence panel, purposeful comparison, progressive diagram and succinct closing only as the story needs them. Full-screen evidence may cover much of the wave temporarily.

Reveal components with short fades and at most 6–12 px local movement. Hold reading content still. Mostly use 0.7-second stationary dissolves while the wave continues. Avoid persistent transformations on screenshots or long sideways travel.

Use `AvayaKit.infinity(t, cx, cy, rx, ry, opts)` for the signature Infinity loop: a sculpted 3D cyan-to-lavender ribbon with a true depth-sorted over/under crossing, soft stage shadow, and a restrained, continuously flowing luminous sheen that draws on smoothly and stays gently alive without overdoing it. Avoid noisy particles or endless orbiting ornaments. Use the supplied Avaya image; do not recreate it with typed text.

`../assets/style-reference.png` shows the generic starter's spacing, palette and surface. Its content is explicitly illustrative, not product evidence.
