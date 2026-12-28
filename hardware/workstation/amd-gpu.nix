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

  # ROCm HIP library symbolic link and R9700 sustained power cap (220W within [210W, 330W]).
  # Cuts decode junction spikes while keeping local VLM throughput high and fans quiet.
  systemd = {
    tmpfiles.rules = [
      "L+ /opt/rocm/hip - - - - ${pkgs.rocmPackages.clr}"
    ];
    services.r9700-power-cap = {
      description = "Set Radeon AI PRO R9700 (0000:03:00.0) power cap to 220W";
      wantedBy = [ "multi-user.target" ];
      after = [ "multi-user.target" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = pkgs.writeShellScript "r9700-power-cap" ''
          set -eu
          for f in /sys/bus/pci/devices/0000:03:00.0/hwmon/hwmon*/power1_cap; do
            if [ -w "$f" ]; then
              echo 220000000 > "$f"
            fi
          done
        '';
      };
    };
  };

  # Environment variables for RDNA4 / ROCm optimization
  environment = {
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
