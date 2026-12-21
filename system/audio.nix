{
  lib,
  unstable-pkgs,
  hostName,
  ...
}:

{
  security.rtkit.enable = true;
  services.pipewire = {
    enable = true;
    package = unstable-pkgs.pipewire;
    alsa.enable = true;
    alsa.support32Bit = true;
    pulse.enable = true;
    wireplumber.enable = true;
    wireplumber.package = unstable-pkgs.wireplumber;

    # Jabra USB audio xruns at the default 1024-sample quantum (21ms @ 48kHz),
    # showing up as nonstop `snd_pcm_avail after recover: Broken pipe` and
    # audible stuttering. Raise the buffer to 2048 (43ms) to give USB audio
    # more headroom without making latency noticeable on calls.
    extraConfig.pipewire."99-workstation-quantum" = lib.mkIf (hostName == "workstation") {
      "context.properties" = {
        "default.clock.quantum" = 2048;
        "default.clock.min-quantum" = 1024;
        "default.clock.max-quantum" = 4096;
      };
    };

    # Long VM recordings with Brave/PipeWire underruns lose sample-clock
    # time while capture remains active. Give the VM one quantum of buffer
    # headroom without exceeding its current 2048-sample maximum. This is
    # a mitigation; the recorder still reports unproven audio coverage.
    extraConfig.pipewire."99-vm-capture-quantum" = lib.mkIf (hostName == "prl-dev-vm") {
      "context.properties" = {
        "default.clock.quantum" = 2048;
        "default.clock.min-quantum" = 1024;
        "default.clock.max-quantum" = 2048;
      };
    };

    # Prefer analog speakerphone + mono mic over IEC958 on Jabra USB speakerphones,
    # HiFi on the onboard ALC4082, and raise Jabra Speak2 40 UC session priority
    # so defaults survive WirePlumber state wipes and KVM hotplugs.
    wireplumber.extraConfig."99-workstation-audio-profiles" = lib.mkIf (hostName == "workstation") {
      "device.profile.priority.rules" = [
        {
          matches = [
            {
              "device.name" = "~alsa_card\\.usb-(QTIL_Jabra_Speak2_40_UC|0b0e_Jabra_SPEAK_510_USB)_.*";
            }
          ];
          actions = {
            update-props = {
              priorities = [ "output:analog-stereo+input:mono-fallback" ];
            };
          };
        }
        {
          matches = [
            {
              "device.name" = "alsa_card.usb-Generic_USB_Audio-00";
            }
          ];
          actions = {
            update-props = {
              priorities = [ "HiFi" ];
            };
          };
        }
      ];
      "monitor.alsa.rules" = [
        {
          matches = [
            {
              "node.name" = "~alsa_(output|input)\\.usb-QTIL_Jabra_Speak2_40_UC_.*";
            }
          ];
          actions = {
            update-props = {
              "priority.session" = 3000;
            };
          };
        }
      ];
    };
  };
  services.pulseaudio.enable = false;

  # A configuration switch restarts these user services when their store
  # paths change. Brave keeps its audio process alive across the restart,
  # but both call playback and capture then stop until Brave is relaunched.
  # Apply audio stack updates at the next login on the Parallels VM instead.
  systemd.user.services.pipewire.restartIfChanged = lib.mkIf (hostName == "prl-dev-vm") false;
  systemd.user.services.pipewire-pulse.restartIfChanged = lib.mkIf (hostName == "prl-dev-vm") false;
  systemd.user.services.wireplumber.restartIfChanged = lib.mkIf (hostName == "prl-dev-vm") false;
}
