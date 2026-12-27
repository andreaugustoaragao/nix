{
  pkgs,
  appearance,
  cursorDataDir,
}:
pkgs.writeText "gruvbox-cursor-settings.json" (
  builtins.toJSON {
    "${cursorDataDir}/User/settings.json" = {
      format = "json";
      set = {
        "editor.fontFamily" = "'${appearance.fonts.mono}', monospace";
        "editor.fontLigatures" = true;
        "terminal.integrated.fontFamily" = appearance.fonts.mono;
        "window.autoDetectColorScheme" = true;
        "workbench.colorTheme" = "Gruvbox Dark Medium";
        "workbench.preferredDarkColorTheme" = "Gruvbox Dark Medium";
        "workbench.preferredLightColorTheme" = "Gruvbox Light Medium";
      };
    };
    "${cursorDataDir}/User/globalStorage/state.vscdb" = {
      format = "sqlite-kv";
      lockPidFile = "${cursorDataDir}/code.lock";
      table = "ItemTable";
      set = {
        "glass.theme.detectColorScheme" = "true";
        "glass.theme.customTintHue" = "43";
        "glass.theme.customTintIntensity" = "15";
      };
      jsonMerge = {
        "glass.display.settings" = {
          uiFontFamily = appearance.fonts.sans;
          codeFontFamily = appearance.fonts.mono;
        };
      };
    };
  }
)
