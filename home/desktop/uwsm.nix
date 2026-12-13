{
  lib,
  pkgs,
  hostName,
  ...
}:
{
  # UWSM desktop entries — NoDisplay so the display manager picks them
  # up but launchers (fuzzel) skip them. No point launching a fresh
  # compositor session from inside the current one.
  xdg = {
    desktopEntries = {
      hyprland-uwsm = {
        name = "Hyprland (UWSM)";
        comment = "Hyprland compositor managed by UWSM";
        exec = "uwsm start hyprland";
        type = "Application";
        noDisplay = true;
      };
    };

    # UWSM environment configurations
    configFile = {
      "uwsm/env-hyprland".text = ''
        export XDG_CURRENT_DESKTOP=Hyprland
        export XDG_SESSION_TYPE=wayland
        export XDG_SESSION_DESKTOP=Hyprland
      ''
      + lib.optionalString (hostName == "workstation") ''
        # Pin Hyprland/Aquamarine to the discrete GPUs (7900 GRE primary,
        # R9700 secondary) so the 2-CU Radeon 610M iGPU (boot_vga=1) is
        # excluded from compositing. Resolve PCI by-path symlinks first
        # because Aquamarine 0.16.0 splits AQ_DRM_DEVICES on ':' before
        # canonicalizing.
        _aq_primary="$(${pkgs.coreutils}/bin/readlink -f /dev/dri/by-path/pci-0000:07:00.0-card 2>/dev/null || true)"
        _aq_secondary="$(${pkgs.coreutils}/bin/readlink -f /dev/dri/by-path/pci-0000:03:00.0-card 2>/dev/null || true)"
        if [ -c "$_aq_primary" ] && [ -c "$_aq_secondary" ]; then
          export AQ_DRM_DEVICES="''${_aq_primary}:''${_aq_secondary}"
        elif [ -c "$_aq_primary" ]; then
          export AQ_DRM_DEVICES="$_aq_primary"
        elif [ -c "$_aq_secondary" ]; then
          export AQ_DRM_DEVICES="$_aq_secondary"
        fi
        unset _aq_primary _aq_secondary
      '';

      "uwsm/env-niri".text = ''
        export XDG_CURRENT_DESKTOP=niri
        export XDG_SESSION_TYPE=wayland
        export XDG_SESSION_DESKTOP=niri
      '';
    };
  };
}
