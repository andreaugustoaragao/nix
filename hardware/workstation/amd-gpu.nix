# AMD Radeon AI PRO R9700 (gfx1201) GPU Configuration for Workstation
{
  pkgs,
  lib,
  owner,
  displays ? {
    dp1 = "DP-3";
    dp2 = "DP-5";
    dp3 = "DP-4";
  },
  ...
}:
let
  # Declarative LACT v7 config for the R9700 Track A tuning (Default profile).
  # Written via pkgs.writeText instead of services.lact.settings because
  # pkgs.formats.yaml quotes integer map keys ('0', '45'), which lact-0.10.1's
  # serde_yaml rejects.
  lactConfigFile = pkgs.writeText "lact-config.yaml" ''
    version: 7
    daemon:
      log_level: info
      admin_group: wheel
      disable_clocks_cleanup: false
    apply_settings_timer: 5
    gpus:
      1002:7551-1458:242F-0000:03:00.0:
        fan_control_enabled: true
        fan_control_settings:
          mode: curve
          static_speed: 0.5
          temperature_key: junction
          interval_ms: 500
          curve:
            45: 0.3
            60: 0.42
            75: 0.55
            88: 0.68
            98: 0.85
        power_cap: 210.0
        gpu_clock_offsets:
          0: -300
        voltage_offset: -40
    current_profile: null
    auto_switch_profiles: false
  '';
in
{
  # AMD GPU kernel and boot configuration
  boot = {
    # Load amdgpu in initrd (early KMS) so Plymouth LUKS PIN prompts and the
    # boot splash render at native 4K on all displays instead of low-res EFI simpledrm.
    initrd.kernelModules = [ "amdgpu" ];
    kernelModules = [ "amdgpu" ];
    kernelParams = [
      # Enable all AMD GPU power features for RDNA4
      "amdgpu.ppfeaturemask=0xffffffff"
      # Match physical portrait orientation of the side Dell 4K displays
      # (dp2 left, dp3 right; Hyprland transform=3 / 270 deg) derived from
      # machines.toml so Plymouth renders right-side-up without clamping
      # refresh rates or affecting Hyprland/Aquamarine.
      "video=${displays.dp2}:panel_orientation=right_side_up"
      "video=${displays.dp3}:panel_orientation=right_side_up"
    ];
  };

  # Graphics drivers
  services.xserver.videoDrivers = [ "amdgpu" ];

  # Enhanced hardware acceleration for Radeon AI PRO R9700
  hardware.graphics = {
    enable = lib.mkForce true;
    enable32Bit = lib.mkForce true;
    extraPackages = with pkgs; [
      # Video acceleration
      libvdpau-va-gl # VDPAU to VA-API translation
      libva-vdpau-driver # VA-API VDPAU driver

      # ROCm and OpenCL for compute workloads
      rocmPackages.clr.icd # OpenCL support
      rocmPackages.rocminfo # ROCm system info
      rocmPackages.rocm-smi # System management interface
    ];
    extraPackages32 = with pkgs.driversi686Linux; [
      libvdpau-va-gl
      #libva-vdpau-driver
    ];
  };

  # ROCm HIP library symbolic link and lactd reload trigger for the declarative
  # R9700 Track A tuning (210W / -40 mV / -300 MHz + PMFW fan curve in
  # /etc/lact/config.yaml; replaces the former 220W r9700-power-cap oneshot).
  systemd = {
    tmpfiles.rules = [
      "L+ /opt/rocm/hip - - - - ${pkgs.rocmPackages.clr}"
    ];
    services.lactd.restartTriggers = [ lactConfigFile ];
  };

  # Environment variables for RDNA4 / ROCm optimization
  environment = {
    etc."lact/config.yaml".source = lactConfigFile;

    variables = {
      # ROCm support
      ROC_ENABLE_PRE_VEGA = "1";
      # Prefer Mesa RADV Vulkan driver (better performance than AMDVLK)
      AMD_VULKAN_ICD = "RADV";
    };

    systemPackages = with pkgs; [
      # GPU monitoring and control
      lact # Linux AMD Control Tool - modern GPU control
      radeontop # GPU activity monitor
      amdgpu_top # Tool to display AMDGPU usage

      # Graphics and compute verification tools
      clinfo # OpenCL information utility
      vulkan-tools # vulkaninfo, vkcube for Vulkan testing
      mesa-demos # glxinfo, glxgears for OpenGL testing

      # Video tools with GPU acceleration
      ffmpeg-full # Full FFmpeg build with hardware acceleration

      # ROCm utilities for workstation compute tasks
      rocmPackages.rocm-smi # GPU monitoring CLI
      rocmPackages.rocminfo # ROCm platform info
    ];
  };

  services = {
    # GPU control service for fan curves, overclocking, etc.
    lact.enable = true;

    # Device permissions for GPU access
    udev.extraRules = ''
      # DRM devices for graphics
      SUBSYSTEM=="drm", TAG+="uaccess", GROUP="video", MODE="0664"
      # ROCm/OpenCL devices for compute workloads
      SUBSYSTEM=="kfd", KERNEL=="kfd", TAG+="uaccess", GROUP="video"
    '';
  };

  # Add user to video group for GPU access
  users.users.${owner.name}.extraGroups = [ "video" ];

  # Allow Strata (local-llm.service) to lock the 20.3 GiB PLE-Q8_0 lookup table
  # and pinned expert buffers in RAM (workstation has 186 GiB DDR5).
  security.pam.loginLimits = [
    {
      domain = owner.name;
      type = "soft";
      item = "memlock";
      value = "unlimited";
    }
    {
      domain = owner.name;
      type = "hard";
      item = "memlock";
      value = "unlimited";
    }
  ];
  systemd.user.settings.Manager.DefaultLimitMEMLOCK = "infinity";
}
