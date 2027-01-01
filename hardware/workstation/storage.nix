# Workstation declarative storage, LUKS2 encryption, hibernation, and RAID1 mirror.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.my.workstationStorage;
  isEncrypted = cfg.stage != "legacy";
  isSecureBoot = builtins.elem cfg.stage [
    "encrypted-secureboot"
    "encrypted-full"
  ];
  isFull = cfg.stage == "encrypted-full";
  btrfsOpts = [
    "compress=zstd:1"
    "noatime"
    "discard=async"
  ];
  rocmQuiescePre = pkgs.writeShellApplication {
    name = "workstation-rocm-quiesce-pre";
    runtimeInputs = with pkgs; [
      coreutils
      psmisc
      systemd
    ];
    text = ''
      set -euo pipefail
      state="/run/workstation-rocm-quiesce.state"
      : > "$state"
      chmod 0600 "$state"

      for unit in local-llm.service local-decision.service local-decision-box.service pua-embedding.service; do
        if systemctl --machine=aragao@.host --user is-active --quiet "$unit" 2>/dev/null; then
          echo "$unit" >> "$state"
          systemctl --machine=aragao@.host --user stop "$unit"
        fi
      done

      # Wait up to 15s for all /dev/kfd holders to release pinned VRAM so amdgpu
      # can cleanly freeze during hibernation.
      if [ -e /dev/kfd ]; then
        for _ in $(seq 1 30); do
          if ! fuser /dev/kfd >/dev/null 2>&1; then
            break
          fi
          sleep 0.5
        done
      fi
    '';
  };
  rocmQuiescePost = pkgs.writeShellApplication {
    name = "workstation-rocm-quiesce-post";
    runtimeInputs = with pkgs; [
      coreutils
      systemd
    ];
    text = ''
      set -euo pipefail
      state="/run/workstation-rocm-quiesce.state"
      [ -f "$state" ] || exit 0

      while IFS= read -r unit; do
        [ -n "$unit" ] || continue
        systemctl --machine=aragao@.host --user start --no-block "$unit" || true
      done < "$state"
      rm -f "$state"
    '';
  };
in
{
  options.my.workstationStorage = {
    stage = lib.mkOption {
      type = lib.types.enum [
        "legacy"
        "encrypted-bootstrap"
        "encrypted-secureboot"
        "encrypted-full"
      ];
      default = "legacy";
      description = "Current workstation disk encryption & storage rollout stage.";
    };

    uuids = {
      boot = lib.mkOption {
        type = lib.types.str;
        default = "79B2-0CFC";
        description = "FAT32 EFI System Partition (/boot) UUID.";
      };
      cryptrootLuks = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = "LUKS2 UUID of nvme0n1p2 (cryptroot).";
      };
      rootFs = lib.mkOption {
        type = lib.types.str;
        default = "f557ae50-374c-4c65-934a-d71356d119db";
        description = "Btrfs filesystem UUID of root (/dev/vg0/root or legacy nvme0n1p4).";
      };
      swap = lib.mkOption {
        type = lib.types.str;
        default = "5bc24bc4-4f67-4c21-8d4d-e15a9eeef8f7";
        description = "Swap UUID (used in legacy mode; encrypted mode uses /dev/vg0/swap).";
      };
      cryptdata1Luks = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = "LUKS2 UUID of nvme1n1p1 (cryptdata1, secondary RAID1 member 1).";
      };
      cryptdata2Luks = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = "LUKS2 UUID of nvme2n1p1 (cryptdata2, secondary RAID1 member 2).";
      };
      mirrorFs = lib.mkOption {
        type = lib.types.str;
        default = "";
        description = "Btrfs RAID1 filesystem UUID mounted at /srv/mirror.";
      };
    };
  };

  config = lib.mkMerge [
    # Common tooling useful during and after migration.
    {
      environment.systemPackages = with pkgs; [
        lvm2
        sbctl
        efibootmgr
        (pkgs.callPackage ../../pkgs/workstation-encrypt-migrate.nix { })
      ];

      # Monthly scrub catches silent bitrot before it propagates into store paths
      # or snapshots. In encrypted-full mode, covers both / and /srv/mirror.
      services.btrfs.autoScrub = {
        enable = true;
        interval = "monthly";
        fileSystems = [ "/" ] ++ lib.optional isFull "/srv/mirror";
      };
    }

    # Legacy unencrypted nvme0n1p4 layout (before Phase 3 cutover).
    (lib.mkIf (!isEncrypted) {
      # Prevent accidentally activating a legacy GRUB/unencrypted checkout on an
      # already-encrypted workstation.
      system.preSwitchChecks.workstation-no-legacy-on-encrypted = ''
        if [ -e /dev/mapper/cryptroot ]; then
          echo "ERROR: refusing to activate legacy unencrypted workstation config while /dev/mapper/cryptroot is active!" >&2
          exit 1
        fi
      '';

      fileSystems = {
        "/" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [
            "subvol=@"
            "compress=zstd:1"
            "noatime"
          ];
        };

        "/boot" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.boot}";
          fsType = "vfat";
          options = [
            "fmask=0077"
            "dmask=0077"
          ];
        };

        "/nix" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [
            "subvol=@nix"
            "compress=zstd:1"
            "noatime"
          ];
        };
      };

      swapDevices = [
        { device = "/dev/disk/by-uuid/${cfg.uuids.swap}"; }
      ];
    })

    # Encrypted nvme0n1 layout (LUKS2 + LVM vg0 + Btrfs subvolumes + 200 GiB hibernation swap).
    (lib.mkIf isEncrypted {
      assertions = [
        {
          assertion = cfg.uuids.cryptrootLuks != "";
          message = "my.workstationStorage.uuids.cryptrootLuks must be set in encrypted stages.";
        }
        {
          assertion = cfg.uuids.rootFs != "";
          message = "my.workstationStorage.uuids.rootFs must be set in encrypted stages.";
        }
        {
          assertion = cfg.uuids.boot != "";
          message = "my.workstationStorage.uuids.boot must be set in encrypted stages.";
        }
      ];

      # Validate that all configured encrypted root/boot UUIDs actually exist
      # before writing bootloader entries or switching.
      system.preSwitchChecks.workstation-encrypted-uuids-present = ''
        for u in "${cfg.uuids.cryptrootLuks}" "${cfg.uuids.rootFs}" "${cfg.uuids.boot}"; do
          if [ ! -e "/dev/disk/by-uuid/$u" ]; then
            echo "ERROR: required workstation disk UUID not found at /dev/disk/by-uuid/$u — refusing switch!" >&2
            exit 1
          fi
        done
      '';

      # security.protectKernelImage (enabled in system/security.nix) injects
      # `nohibernate` into kernelParams, which blocks hibernation outright.
      # Disable protectKernelImage here and retain kexec protection explicitly.
      security.protectKernelImage = lib.mkForce false;

      boot = {
        kernel.sysctl."kernel.kexec_load_disabled" = 1;
        initrd = {
          systemd.tpm2.enable = true;
          availableKernelModules = [
            "tpm_tis"
            "tpm_crb"
            "dm_mod"
            "dm_crypt"
            "aesni_intel"
            "cryptd"
          ];
          luks.devices.cryptroot = {
            device = "/dev/disk/by-uuid/${cfg.uuids.cryptrootLuks}";
            allowDiscards = true;
            bypassWorkqueues = true;
            # Automatically attempt TPM2 (+ PIN encoded in LUKS2 token metadata),
            # falling back seamlessly to the Slot 0 recovery passphrase.
            crypttabExtraOpts = [ "tpm2-device=auto" ];
          };
        };

        # Full hibernation onto the encrypted 200 GiB LVM swap LV inside cryptroot.
        resumeDevice = "/dev/vg0/swap";
      };

      fileSystems = {
        "/" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvol=@" ] ++ btrfsOpts;
        };

        "/home" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvol=@home" ] ++ btrfsOpts;
        };

        # Separate non-snapshotted subvolumes on the Gen5 T700 so disposable
        # caches (131 GiB) and re-downloadable LLM weights (222 GiB) stay at
        # full Gen5 speed without bloating @home snapshots or /srv/mirror.
        "/home/aragao/.cache" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvol=@cache" ] ++ btrfsOpts;
        };

        "/home/aragao/.local/share/llm" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvol=@llm-models" ] ++ btrfsOpts;
        };

        "/nix" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvol=@nix" ] ++ btrfsOpts;
        };

        "/var/log" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvol=@log" ] ++ btrfsOpts;
          neededForBoot = true;
        };

        "/var/lib/workstation-kubernetes" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvol=@vm-kubernetes" ] ++ btrfsOpts;
        };

        "/var/lib/workstation-worker" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvol=@vm-worker" ] ++ btrfsOpts;
        };

        "/boot" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.boot}";
          fsType = "vfat";
          options = [
            "fmask=0077"
            "dmask=0077"
          ];
        };
      };

      # Disable Btrfs CoW per-directory on VM image subvolumes so qcow2/raw guest
      # disks avoid CoW fragmentation without disabling zstd compression FS-wide.
      systemd.tmpfiles.rules = [
        "h /var/lib/workstation-kubernetes - - - - +C"
        "h /var/lib/workstation-worker - - - - +C"
      ];

      swapDevices = [
        { device = "/dev/vg0/swap"; }
      ];

      # Use ACPI S5 shutdown after writing the encrypted hibernation image to
      # /dev/vg0/swap (more reliable than ACPI S4 platform mode on AM5/X870E).
      systemd.sleep.settings.Sleep.HibernateMode = "shutdown";

      # Stop ROCm/KFD services BEFORE user.slice is frozen so amdgpu does not
      # hang trying to evict pinned /dev/kfd VRAM during hibernation, and
      # restart them automatically after wake.
      systemd.services.workstation-hibernate-rocm-quiesce = {
        description = "Release /dev/kfd ROCm services before sleep/hibernation";
        wantedBy = [ "sleep.target" ];
        before = [ "sleep.target" ];
        serviceConfig = {
          Type = "oneshot";
          ExecStart = "${rocmQuiescePre}/bin/workstation-rocm-quiesce-pre";
        };
      };

      systemd.services.workstation-hibernate-rocm-resume = {
        description = "Restart ROCm services after sleep/hibernation wake";
        wantedBy = [
          "hibernate.target"
          "hybrid-sleep.target"
          "suspend-then-hibernate.target"
          "suspend.target"
        ];
        after = [
          "systemd-hibernate.service"
          "systemd-hybrid-sleep.service"
          "systemd-suspend-then-hibernate.service"
          "systemd-suspend.service"
        ];
        serviceConfig = {
          Type = "oneshot";
          ExecStart = "${rocmQuiescePost}/bin/workstation-rocm-quiesce-post";
        };
      };
    })

    # Secure Boot via lanzaboote (Phase 4+). autoEnrollKeys stays false so key
    # enrollment explicitly includes `--microsoft` for the AMD GPU Option ROM.
    (lib.mkIf isSecureBoot {
      boot.lanzaboote = {
        enable = true;
        pkiBundle = "/var/lib/sbctl";
        configurationLimit = 20;
        autoGenerateKeys.enable = false;
        autoEnrollKeys.enable = false;
      };
    })

    # Secondary encrypted Btrfs RAID1 mirror (/srv/mirror on nvme1n1 + nvme2n1)
    # plus automated hourly/daily @home btrfs send/receive snapshots via btrbk.
    (lib.mkIf isFull {
      assertions = [
        {
          assertion = cfg.uuids.cryptdata1Luks != "" && cfg.uuids.cryptdata2Luks != "";
          message = "my.workstationStorage.uuids.cryptdata{1,2}Luks must be set in encrypted-full stage.";
        }
        {
          assertion = cfg.uuids.mirrorFs != "";
          message = "my.workstationStorage.uuids.mirrorFs must be set in encrypted-full stage.";
        }
      ];

      # Auto-unlock secondary RAID1 members using a 0400 keyfile inside encrypted /.
      # `nofail` ensures a failed/removed secondary drive never blocks booting /.
      environment.etc.crypttab.text = ''
        cryptdata1 UUID=${cfg.uuids.cryptdata1Luks} /etc/cryptsetup-keys.d/secondary.key luks,discard,no-read-workqueue,no-write-workqueue,nofail
        cryptdata2 UUID=${cfg.uuids.cryptdata2Luks} /etc/cryptsetup-keys.d/secondary.key luks,discard,no-read-workqueue,no-write-workqueue,nofail
      '';

      fileSystems = {
        "/mnt/btrfs-root" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.rootFs}";
          fsType = "btrfs";
          options = [ "subvolid=5" ] ++ btrfsOpts;
        };

        "/srv/mirror" = {
          device = "/dev/disk/by-uuid/${cfg.uuids.mirrorFs}";
          fsType = "btrfs";
          options = btrfsOpts ++ [
            "nofail"
            "x-systemd.after=systemd-cryptsetup@cryptdata1.service"
            "x-systemd.after=systemd-cryptsetup@cryptdata2.service"
          ];
        };
      };

      systemd.tmpfiles.rules = [
        "d /mnt/btrfs-root 0700 root root -"
        "d /srv/mirror/snapshots 0700 root root -"
        "d /srv/mirror/archives 0700 aragao users -"
      ];

      environment.systemPackages = [ pkgs.btrbk ];

      # Run btrbk directly as a hardened root systemd unit (`backend btrfs-progs`)
      # instead of NixOS's services.btrbk wrapper, which injects NOPASSWD sudo rules
      # prohibited by system/workstation-security.nix.
      environment.etc."btrbk/home-mirror.conf".text = ''
        backend                 btrfs-progs
        timestamp_format        long
        snapshot_preserve_min   2d
        snapshot_preserve       24h 7d 4w
        target_preserve_min     7d
        target_preserve         24h 14d 8w 6m

        volume /mnt/btrfs-root
          snapshot_dir @snapshots
          subvolume @home
            target /srv/mirror/snapshots
      '';

      systemd.services.btrbk-home-mirror = {
        description = "Replicate @home Btrfs snapshots to encrypted RAID1 /srv/mirror";
        after = [
          "mnt-btrfs\\x2droot.mount"
          "srv-mirror.mount"
        ];
        unitConfig = {
          ConditionPathIsMountPoint = [
            "/mnt/btrfs-root"
            "/srv/mirror"
          ];
        };
        serviceConfig = {
          Type = "oneshot";
          ExecStart = "${pkgs.btrbk}/bin/btrbk -c /etc/btrbk/home-mirror.conf run";
          Nice = 10;
          IOSchedulingClass = "idle";
          PrivateNetwork = true;
          NoNewPrivileges = true;
          LockPersonality = true;
        };
      };

      systemd.timers.btrbk-home-mirror = {
        description = "Hourly @home Btrfs snapshot replication to /srv/mirror";
        wantedBy = [ "timers.target" ];
        timerConfig = {
          OnCalendar = "hourly";
          Persistent = true;
          RandomizedDelaySec = "5m";
        };
      };
    })
  ];
}
