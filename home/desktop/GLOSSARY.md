# Wayland Desktop & UX

The graphical Linux and macOS user environment: compositors, desktop shells, theming, browsers, voice dictation, Herdr Desktop, and GUI-authenticated rebuilds.

## Shell & Compositor

**Desktop Shell**:
The Wayland bar, launcher, notification, and lockscreen layer — either **Noctalia** (`useNoctalia`) or **DMS** (DankMaterialShell, `useDms`).
_Avoid_: bar, panel, greeter

**Greeter**:
The `greetd` login surface (`tuigreet` via `desktop-greeter` or `dms-greeter`) running as `SessionClass::Greeter` before a user compositor session starts.
_Avoid_: lockscreen, display manager

**Display Slot**:
A logical monitor position (`dp1`, `dp2`) defined in `machines.toml` and resolved across Niri and Hyprland display layouts.
_Avoid_: monitor index, output number

## Appearance & Browser

**Appearance**:
The host's active `colorScheme` (`gruvbox` or `catppuccin`) paired with a runtime dark/light `mode` synchronized across Noctalia, GTK, Qt, terminals, editors, and browsers via `desktop-colors` and `darkman`.
_Avoid_: theme (when ambiguous between palette and mode)

**System Theme**:
The browser window chrome and `prefers-color-scheme` signal synchronized to GTK3/gsettings (as distinct from web page recoloring).
_Avoid_: browser theme, page theme

**Page Theme**:
Live web-page recoloring applied by Omareader from `~/.local/state/omareader/current/theme/colors.toml`.
_Avoid_: dark mode, browser theme

**Browser Profile**:
A named everyday Brave profile directory (`Personal` or `Work`) seeded to match `--profile-directory` launchers — distinct from isolated Agent Browser profiles.
_Avoid_: browser session, user profile

## Input & Desktop Apps

**Herdr Desktop**:
The GUI terminal/workspace host (`herdr-app`) running on top of `herdr-core` (`hc`), organized into Spaces, Tabs (`lead` + worker tabs), and Splits with declarative layouts and mods.
_Avoid_: terminal app, tmux

**Dictation**:
Wayland voice-to-text input via **Voxtype** (compositor `F9` toggle, `wtype` output, silence auto-stop, scanner indicator, and conditional bare-`Escape` cancel).
_Avoid_: speech-to-text, whisper

**Desktop Rebuild**:
The unprivileged-build, interactively authenticated activation flow (`elevate` / `/nix-apply` on NixOS, `darwin-nix-rebuild` on macOS) that applies an exact built closure without terminal `sudo`.
_Avoid_: nix switch, system update
