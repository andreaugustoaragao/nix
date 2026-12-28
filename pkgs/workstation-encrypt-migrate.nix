{
  pkgs,
}:
pkgs.writeShellApplication {
  name = "workstation-encrypt-migrate";
  runtimeInputs = with pkgs; [
    btrfs-progs
    coreutils
    cryptsetup
    dosfstools
    e2fsprogs
    efibootmgr
    findutils
    gawk
    gnugrep
    gptfdisk
    lvm2
    nixos-install-tools
    nvme-cli
    parted
    rsync
    sbctl
    systemd
    util-linux
  ];
  text = ''
    set -euo pipefail

    # Immutable hardware /dev/disk/by-id paths so NVMe renumbering across
    # reboots can never target the wrong drive.
    T700_DEV="/dev/disk/by-id/nvme-CT4000T700SSD3_2431E8BD0F05"
    EVO_PLUS_DEV="/dev/disk/by-id/nvme-Samsung_SSD_970_EVO_Plus_1TB_S59ANJ0N315556Z"
    EVO_DEV="/dev/disk/by-id/nvme-Samsung_SSD_970_EVO_1TB_S467NX0KA24526F"
    LEGACY_ROOT_UUID="f557ae50-374c-4c65-934a-d71356d119db"
    DEFAULT_LIVE_REPO="/mnt/target/home/aragao/.t3/worktrees/nix/t3-8e715e06-e1144ecc3a42328f"
    DEFAULT_BOOTED_REPO="/home/aragao/.t3/worktrees/nix/t3-8e715e06-e1144ecc3a42328f"

    usage() {
      cat <<'EOF'
    workstation-encrypt-migrate — serial-pinned LUKS2 + Secure Boot + RAID1 helper

    Usage (on Live USB):
      workstation-encrypt-migrate status
      workstation-encrypt-migrate phase2-stage
      workstation-encrypt-migrate phase3-rebuild [repo]
      workstation-encrypt-migrate phase3-install [repo-inside-target]
      workstation-encrypt-migrate phase3-finish

    Usage (after booting into encrypted workstation):
      workstation-encrypt-migrate phase4a-secureboot [repo]
      workstation-encrypt-migrate phase4b-tpm2
      workstation-encrypt-migrate phase4c-mirror [repo]

    Drives pinned by hardware serial:
      Primary 4 TB Gen5 (T700):     /dev/disk/by-id/nvme-CT4000T700SSD3_2431E8BD0F05
      Secondary 1 TB (970 EVO+):    /dev/disk/by-id/nvme-Samsung_SSD_970_EVO_Plus_1TB_S59ANJ0N315556Z
      Secondary 1 TB (970 EVO):     /dev/disk/by-id/nvme-Samsung_SSD_970_EVO_1TB_S467NX0KA24526F
    EOF
    }

    require_root() {
      if [ "$(id -u)" -ne 0 ]; then
        echo "ERROR: run this subcommand as root." >&2
        exit 1
      fi
    }

    require_drives() {
      for dev in "$@"; do
        if [ ! -b "$dev" ]; then
          echo "ERROR: expected block device missing: $dev" >&2
          exit 1
        fi
      done
    }

    confirm_phrase() {
      local prompt="$1"
      local expected="$2"
      local reply=""
      echo ""
      echo ">>> $prompt"
      read -r -p "Type '$expected' to continue: " reply
      if [ "$reply" != "$expected" ]; then
        echo "Aborted." >&2
        exit 1
      fi
    }

    wait_for_block() {
      local dev="$1"
      local tries=0
      # Always settle pending udev REMOVE/ADD events first so we never race
      # against a stale -partN symlink from a wiped partition table.
      udevadm settle
      while [ ! -b "$dev" ] && [ "$tries" -lt 20 ]; do
        sleep 0.5
        udevadm settle
        tries=$((tries + 1))
      done
      if [ ! -b "$dev" ]; then
        echo "ERROR: timed out waiting for block device $dev" >&2
        exit 1
      fi
    }

    aligned_end_sector() {
      local dev="$1"
      local total_sectors
      total_sectors=$(blockdev --getsz "$(readlink -f "$dev")")
      # Leave >= 1 MiB at end for backup GPT and guarantee exact 1 MiB (and 4 KiB) alignment.
      echo $(( ((total_sectors - 2048) / 2048) * 2048 - 1 ))
    }

    secure_erase_nvme() {
      local dev="$1"
      local real_dev
      real_dev=$(readlink -f "$dev")
      echo "Preparing $dev ($real_dev) for secure erase..."
      # Release any active swap or lingering mounts on this drive first.
      while read -r sw_dev; do
        [ -n "$sw_dev" ] && swapoff "$sw_dev" 2>/dev/null || true
      done < <(awk -v d="$real_dev" 'NR>1 && index($1, d)==1 {print $1}' /proc/swaps)
      while read -r mp; do
        [ -n "$mp" ] && umount "$mp" 2>/dev/null || true
      done < <(lsblk -nr -o MOUNTPOINT "$real_dev" | awk 'NF && $0 != "[SWAP]"' | sort -r)
      udevadm settle

      echo "Secure-erasing $dev ($real_dev)..."
      wipefs -a "$real_dev"
      local nvme_err=""
      if nvme_err=$(nvme format "$real_dev" --ses=1 --force 2>&1); then
        echo "  nvme format --ses=1 succeeded."
      else
        echo "  nvme format --ses=1 unavailable ($nvme_err); falling back to blkdiscard..."
        blkdiscard -f "$real_dev"
      fi
      udevadm settle
    }

    write_disk_layout() {
      local repo="$1"
      local stage="$2"
      local boot_uuid="$3"
      local cryptroot_uuid="$4"
      local root_fs_uuid="$5"
      local swap_uuid="$6"
      local c1_uuid="$7"
      local c2_uuid="$8"
      local mirror_uuid="$9"

      cat > "$repo/hardware/workstation/disk-layout.nix" <<EOF
    # Workstation storage migration stage & block device UUIDs.
    # Updated by workstation-encrypt-migrate.
    {
      my.workstationStorage = {
        stage = "$stage";
        uuids = {
          boot = "$boot_uuid";
          cryptrootLuks = "$cryptroot_uuid";
          rootFs = "$root_fs_uuid";
          swap = "$swap_uuid";
          cryptdata1Luks = "$c1_uuid";
          cryptdata2Luks = "$c2_uuid";
          mirrorFs = "$mirror_uuid";
        };
      };
    }
    EOF
      echo "Updated $repo/hardware/workstation/disk-layout.nix (stage = $stage)."
    }

    cmd_status() {
      echo "=== Serial-Pinned NVMe Drives ==="
      for pair in \
        "T700-4TB:$T700_DEV" \
        "EVO-Plus-1TB:$EVO_PLUS_DEV" \
        "EVO-1TB:$EVO_DEV"; do
        label="''${pair%%:*}"
        dev="''${pair#*:}"
        if [ -b "$dev" ]; then
          printf "  %-14s -> %s (%s)\n" "$label" "$(readlink -f "$dev")" "$dev"
        else
          printf "  %-14s -> MISSING (%s)\n" "$label" "$dev"
        fi
      done
      echo ""
      echo "=== Block Devices ==="
      lsblk -f -o NAME,SIZE,TYPE,FSTYPE,LABEL,UUID,MOUNTPOINTS
      echo ""
      echo "=== Boot / Secure Boot / TPM2 ==="
      bootctl status 2>/dev/null | grep -E 'Secure Boot|TPM2|Measured|ESP' || true
      ls -la /dev/tpm* 2>/dev/null || echo "No /dev/tpm* present"
    }

    cmd_phase2_stage() {
      require_root
      require_drives "$T700_DEV" "$EVO_PLUS_DEV"

      if findmnt -n -o SOURCE / | grep -q "$(readlink -f "$T700_DEV")"; then
        echo "ERROR: $T700_DEV is currently mounted as /. Run phase2-stage from the NixOS Live USB!" >&2
        exit 1
      fi

      local legacy_part
      legacy_part="/dev/disk/by-uuid/$LEGACY_ROOT_UUID"
      if [ ! -b "$legacy_part" ]; then
        echo "ERROR: legacy root partition UUID $LEGACY_ROOT_UUID not found." >&2
        exit 1
      fi

      echo "This will:"
      echo "  1. WIPE Samsung 970 EVO Plus 1TB ($EVO_PLUS_DEV)"
      echo "  2. Create a temporary Btrfs staging volume on it"
      echo "  3. Snapshot @ and @nix from T700 ($legacy_part) and btrfs send|receive to 970 EVO Plus"
      echo "  4. Run a full btrfs scrub on 970 EVO Plus to verify 100% checksum integrity"
      echo ""
      echo "T700 ($T700_DEV) is NOT wiped in this step."
      confirm_phrase "Confirm wiping 970 EVO Plus ($EVO_PLUS_DEV) for staging?" "WIPE-EVO-PLUS"

      local mnt_src="/mnt/migrate-src"
      local mnt_dst="/mnt/migrate-stage"
      mkdir -p "$mnt_src" "$mnt_dst"
      cleanup_p2() {
        mountpoint -q /mnt/migrate-src 2>/dev/null && umount /mnt/migrate-src || true
        mountpoint -q /mnt/migrate-stage 2>/dev/null && umount /mnt/migrate-stage || true
      }
      trap cleanup_p2 EXIT

      wipefs -a "$EVO_PLUS_DEV"
      udevadm settle
      parted -s "$EVO_PLUS_DEV" mklabel gpt mkpart primary btrfs 1MiB 100%
      partprobe "$EVO_PLUS_DEV"
      local stage_part="''${EVO_PLUS_DEV}-part1"
      wait_for_block "$stage_part"
      mkfs.btrfs -f -L "migrate-stage" "$stage_part"
      udevadm settle

      mount -o subvolid=5,compress=zstd:1,noatime "$legacy_part" "$mnt_src"
      mount -o compress=zstd:1,noatime "$stage_part" "$mnt_dst"

      mkdir -p "$mnt_src/.migrate-snaps" "$mnt_dst/snapshots"
      for old in "$mnt_src/.migrate-snaps/@-ro" "$mnt_src/.migrate-snaps/@nix-ro"; do
        [ -d "$old" ] && btrfs subvolume delete "$old"
      done

      echo "Creating read-only snapshots of @ and @nix on T700..."
      btrfs subvolume snapshot -r "$mnt_src/@" "$mnt_src/.migrate-snaps/@-ro"
      btrfs subvolume snapshot -r "$mnt_src/@nix" "$mnt_src/.migrate-snaps/@nix-ro"
      sync

      echo "Streaming @ to 970 EVO Plus staging drive..."
      btrfs send "$mnt_src/.migrate-snaps/@-ro" | btrfs receive "$mnt_dst/snapshots"
      echo "Streaming @nix to 970 EVO Plus staging drive..."
      btrfs send "$mnt_src/.migrate-snaps/@nix-ro" | btrfs receive "$mnt_dst/snapshots"
      sync

      echo "Running full btrfs scrub on staging drive to verify 100% integrity..."
      btrfs scrub start -B "$mnt_dst"
      btrfs scrub status -d "$mnt_dst"

      echo "STAGE_VERIFIED=$(date -Is)" > "$mnt_dst/STAGE_VERIFIED"
      sync
      cleanup_p2
      trap - EXIT
      echo "Phase 2 COMPLETE! Verified staging copy is on $stage_part."
      echo "Next: sudo workstation-encrypt-migrate phase3-rebuild"
    }

    cmd_phase3_rebuild() {
      require_root
      local repo="''${1:-$DEFAULT_LIVE_REPO}"
      require_drives "$T700_DEV" "$EVO_PLUS_DEV"

      if findmnt -n -o SOURCE / | grep -q "$(readlink -f "$T700_DEV")"; then
        echo "ERROR: $T700_DEV is currently mounted as /. Run phase3-rebuild from the NixOS Live USB!" >&2
        exit 1
      fi

      local stage_part="''${EVO_PLUS_DEV}-part1"
      if [ ! -b "$stage_part" ]; then
        echo "ERROR: staging partition $stage_part not found. Run phase2-stage first." >&2
        exit 1
      fi

      local mnt_stage="/mnt/migrate-stage"
      local mnt_btrfs="/mnt/new-btrfs"
      local mnt_target="/mnt/target"
      mkdir -p "$mnt_stage" "$mnt_btrfs" "$mnt_target"

      mountpoint -q "$mnt_stage" || mount -o ro,compress=zstd:1,noatime "$stage_part" "$mnt_stage"
      if [ ! -f "$mnt_stage/STAGE_VERIFIED" ] || [ ! -d "$mnt_stage/snapshots/@-ro" ] || [ ! -d "$mnt_stage/snapshots/@nix-ro" ]; then
        umount "$mnt_stage"
        echo "ERROR: staging verification marker or snapshots missing on $stage_part. Refusing to touch T700!" >&2
        exit 1
      fi
      local staged_repo="$mnt_stage/snapshots/@-ro''${repo#"$mnt_target"}"
      if [ ! -f "$staged_repo/flake.nix" ] || [ ! -f "$staged_repo/hardware/workstation/disk-layout.nix" ]; then
        umount "$mnt_stage"
        echo "ERROR: expected flake repo not found in staging snapshot at $staged_repo. Refusing to touch T700!" >&2
        exit 1
      fi
      echo "Verified staging copy found on $stage_part: $(cat "$mnt_stage/STAGE_VERIFIED")"
      echo "Verified staged flake repo: $staged_repo"

      echo ""
      echo "This will:"
      echo "  1. SECURE-ERASE Crucial T700 4TB ($T700_DEV)"
      echo "  2. Create 2 GiB FAT32 ESP + LUKS2 cryptroot (prompts for uppercase YES + Slot 0 recovery passphrase!)"
      echo "  3. Create LVM vg0: 200 GiB lv_swap (hibernation) + ~3.44 TiB lv_root (Btrfs)"
      echo "  4. Create subvolumes (@, @home, @nix, @log, @vm-kubernetes, @vm-worker, @snapshots)"
      echo "  5. Restore all data from verified staging drive ($stage_part)"
      echo "  6. Update $repo/hardware/workstation/disk-layout.nix (stage = encrypted-bootstrap)"
      confirm_phrase "Confirm SECURE-ERASING T700 ($T700_DEV) and building encrypted root?" "ENCRYPT-T700"

      # Clean up any partial state from an earlier aborted Phase 3 attempt.
      mountpoint -q "$mnt_target" 2>/dev/null && umount -R "$mnt_target" || true
      mountpoint -q "$mnt_btrfs" 2>/dev/null && umount "$mnt_btrfs" || true
      if [ -e /dev/vg0/root ] || [ -e /dev/vg0/swap ]; then
        vgchange -an vg0 || true
      fi
      if [ -e /dev/mapper/cryptroot ]; then
        cryptsetup close cryptroot || true
      fi
      udevadm settle

      secure_erase_nvme "$T700_DEV"

      echo "Partitioning $T700_DEV (2 GiB ESP + 1 MiB-aligned LUKS2 remainder)..."
      local t700_end
      t700_end=$(aligned_end_sector "$T700_DEV")
      sgdisk --zap-all "$T700_DEV"
      sgdisk -n 1:2048:+2G -t 1:ef00 -c 1:BOOT "$T700_DEV"
      sgdisk -n "2:0:''${t700_end}" -t 2:8309 -c 2:cryptroot "$T700_DEV"
      partprobe "$T700_DEV"

      local esp_part="''${T700_DEV}-part1"
      local luks_part="''${T700_DEV}-part2"
      wait_for_block "$esp_part"
      wait_for_block "$luks_part"

      mkfs.vfat -F 32 -n BOOT "$esp_part"

      echo ""
      echo ">>> cryptsetup will first ask you to type uppercase YES, then enter your STRONG Slot 0 recovery passphrase:"
      cryptsetup luksFormat \
        --type luks2 \
        --cipher aes-xts-plain64 \
        --key-size 512 \
        --hash sha512 \
        --pbkdf argon2id \
        --sector-size 4096 \
        --label cryptroot \
        "$luks_part"

      echo ">>> Re-enter the recovery passphrase to open cryptroot:"
      cryptsetup open \
        --allow-discards \
        --perf-no_read_workqueue \
        --perf-no_write_workqueue \
        --persistent \
        "$luks_part" cryptroot

      pvcreate -ff -y /dev/mapper/cryptroot
      vgcreate vg0 /dev/mapper/cryptroot
      lvcreate -y -L 200G -n swap vg0
      lvcreate -y -l 100%FREE -n root vg0

      mkswap -L nixswap /dev/vg0/swap
      mkfs.btrfs -L root /dev/vg0/root
      udevadm settle

      mount -o subvolid=5,compress=zstd:1,noatime,discard=async /dev/vg0/root "$mnt_btrfs"
      for sv in @ @home @log @vm-kubernetes @vm-worker @snapshots; do
        btrfs subvolume create "$mnt_btrfs/$sv"
      done
      chattr +C "$mnt_btrfs/@vm-kubernetes" "$mnt_btrfs/@vm-worker"

      echo "Restoring @nix via btrfs send|receive..."
      btrfs send "$mnt_stage/snapshots/@nix-ro" | btrfs receive "$mnt_btrfs"
      # Create a clean writable @nix snapshot (btrfs-progs 7.3 refuses flipping
      # ro->rw directly on a received subvolume with received_uuid set).
      btrfs subvolume snapshot "$mnt_btrfs/@nix-ro" "$mnt_btrfs/@nix"
      btrfs subvolume delete "$mnt_btrfs/@nix-ro"

      echo "Restoring / (@), splitting /home -> @home, /var/log -> @log, VM state -> @vm-*..."
      rsync -aHAXS --numeric-ids \
        --exclude='/home/*' \
        --exclude='/nix/*' \
        --exclude='/boot/*' \
        --exclude='/var/log/*' \
        --exclude='/var/lib/workstation-kubernetes/*' \
        --exclude='/var/lib/workstation-worker/*' \
        --exclude='/tmp/*' \
        --exclude='/var/tmp/*' \
        "$mnt_stage/snapshots/@-ro/" "$mnt_btrfs/@/"

      echo "Restoring @home (progress shown)..."
      rsync -aHAXS --numeric-ids --info=progress2 "$mnt_stage/snapshots/@-ro/home/" "$mnt_btrfs/@home/"
      if [ -d "$mnt_stage/snapshots/@-ro/var/log" ]; then
        rsync -aHAXS --numeric-ids "$mnt_stage/snapshots/@-ro/var/log/" "$mnt_btrfs/@log/"
      fi
      if [ -d "$mnt_stage/snapshots/@-ro/var/lib/workstation-kubernetes" ]; then
        rsync -aHAXS --numeric-ids \
          "$mnt_stage/snapshots/@-ro/var/lib/workstation-kubernetes/" \
          "$mnt_btrfs/@vm-kubernetes/"
      fi
      if [ -d "$mnt_stage/snapshots/@-ro/var/lib/workstation-worker" ]; then
        rsync -aHAXS --numeric-ids \
          "$mnt_stage/snapshots/@-ro/var/lib/workstation-worker/" \
          "$mnt_btrfs/@vm-worker/"
      fi

      sync
      umount "$mnt_btrfs"
      umount "$mnt_stage"

      echo "Mounting new encrypted target tree at $mnt_target..."
      mount -o subvol=@,compress=zstd:1,noatime,discard=async /dev/vg0/root "$mnt_target"
      mkdir -p "$mnt_target"/{home,nix,boot,var/log,var/lib/workstation-kubernetes,var/lib/workstation-worker}
      mount -o subvol=@home,compress=zstd:1,noatime,discard=async /dev/vg0/root "$mnt_target/home"
      mount -o subvol=@nix,compress=zstd:1,noatime,discard=async /dev/vg0/root "$mnt_target/nix"
      mount -o subvol=@log,compress=zstd:1,noatime,discard=async /dev/vg0/root "$mnt_target/var/log"
      mount -o subvol=@vm-kubernetes,compress=zstd:1,noatime,discard=async /dev/vg0/root "$mnt_target/var/lib/workstation-kubernetes"
      mount -o subvol=@vm-worker,compress=zstd:1,noatime,discard=async /dev/vg0/root "$mnt_target/var/lib/workstation-worker"
      mount -o fmask=0077,dmask=0077 "$esp_part" "$mnt_target/boot"

      local boot_uuid cryptroot_uuid root_fs_uuid swap_uuid
      boot_uuid=$(blkid -p -s UUID -o value "$esp_part")
      cryptroot_uuid=$(cryptsetup luksUUID "$luks_part")
      root_fs_uuid=$(blkid -p -s UUID -o value /dev/vg0/root)
      swap_uuid=$(blkid -p -s UUID -o value /dev/vg0/swap)

      if [ ! -f "$repo/flake.nix" ]; then
        echo "ERROR: flake repo not found at $repo — pass the writable restored repo path." >&2
        echo "  Hint: check /mnt/target/home/aragao/projects/personal/nix" >&2
        exit 1
      fi
      if [ ! -w "$repo/hardware/workstation/disk-layout.nix" ]; then
        echo "ERROR: $repo/hardware/workstation/disk-layout.nix is not writable (mounted read-only?)." >&2
        exit 1
      fi

      write_disk_layout "$repo" "encrypted-bootstrap" \
        "$boot_uuid" "$cryptroot_uuid" "$root_fs_uuid" "$swap_uuid" "" "" ""

      echo ""
      echo "=== Phase 3 disk rebuild & restore COMPLETE ==="
      echo "  BOOT UUID:      $boot_uuid"
      echo "  cryptroot UUID: $cryptroot_uuid"
      echo "  root Btrfs:     $root_fs_uuid"
      echo "  swap LV:        $swap_uuid"
      echo ""
      echo "Next step (run from this Live USB):"
      echo "  sudo workstation-encrypt-migrate phase3-install"
      echo ""
      echo "Keep 970 EVO Plus ($stage_part) UNTOUCHED until encrypted T700 boots cleanly!"
    }

    cmd_phase3_install() {
      require_root
      local repo_in_target="''${1:-$DEFAULT_BOOTED_REPO}"
      local mnt_target="/mnt/target"

      if ! mountpoint -q "$mnt_target" || ! mountpoint -q "$mnt_target/boot"; then
        echo "ERROR: $mnt_target and $mnt_target/boot must be mounted (run phase3-rebuild first)." >&2
        exit 1
      fi
      if [ ! -f "$mnt_target$repo_in_target/flake.nix" ]; then
        echo "ERROR: flake repo not found at $mnt_target$repo_in_target" >&2
        exit 1
      fi

      echo "Installing encrypted-bootstrap NixOS generation & systemd-boot offline via nixos-enter..."
      nixos-enter --root "$mnt_target" -- \
        /usr/bin/env \
          HOME=/root \
          XDG_CACHE_HOME=/root/.cache \
          NIX_REMOTE=local \
          PATH=/nix/var/nix/profiles/system/sw/bin:/run/current-system/sw/bin \
        /nix/var/nix/profiles/system/sw/bin/nixos-rebuild boot \
          --install-bootloader \
          --no-reexec \
          --offline \
          --no-write-lock-file \
          --option builders "" \
          --flake "path:$repo_in_target#workstation"

      echo ""
      echo "=== Bootloader Verification ==="
      ls -la "$mnt_target/boot/loader/entries"
      efibootmgr | grep -iE 'BootOrder|Linux Boot Manager' || true
      echo ""
      echo "Phase 3 install COMPLETE!"
      echo "Next: sudo workstation-encrypt-migrate phase3-finish"
    }

    cmd_phase3_finish() {
      require_root
      local mnt_target="/mnt/target"
      echo "Syncing and unmounting $mnt_target..."
      sync
      if mountpoint -q "$mnt_target"; then
        umount -R "$mnt_target"
      fi
      if [ -e /dev/vg0/root ] || [ -e /dev/vg0/swap ]; then
        vgchange -an vg0
      fi
      if [ -e /dev/mapper/cryptroot ]; then
        cryptsetup close cryptroot
      fi
      echo ""
      echo "Encrypted T700 cleanly closed!"
      echo "Now unplug the USB drive and run: sudo reboot"
    }

    cmd_phase4a_secureboot() {
      require_root
      local repo="''${1:-$DEFAULT_BOOTED_REPO}"
      if [ -z "$repo" ] || [ ! -f "$repo/flake.nix" ]; then
        echo "ERROR: provide the path to your nix flake repo." >&2
        exit 1
      fi
      if [ ! -e /dev/mapper/cryptroot ]; then
        echo "ERROR: /dev/mapper/cryptroot not active. Run this after booting into encrypted T700." >&2
        exit 1
      fi

      if [ ! -f /var/lib/sbctl/keys/db/db.key ] || [ ! -f /var/lib/sbctl/GUID ]; then
        echo "Creating Secure Boot signing keys in /var/lib/sbctl..."
        sbctl create-keys
        if [ ! -f /var/lib/sbctl/keys/db/db.key ] || [ ! -f /var/lib/sbctl/GUID ]; then
          echo "ERROR: sbctl create-keys did not produce keys/db/db.key and GUID." >&2
          exit 1
        fi
      else
        echo "Existing Secure Boot keys found in /var/lib/sbctl."
      fi

      sed -i 's/stage = "encrypted-bootstrap";/stage = "encrypted-secureboot";/' \
        "$repo/hardware/workstation/disk-layout.nix"
      if ! grep -Fq 'stage = "encrypted-secureboot";' "$repo/hardware/workstation/disk-layout.nix"; then
        echo "ERROR: failed to advance disk-layout.nix to encrypted-secureboot." >&2
        exit 1
      fi

      echo ""
      echo "Updated $repo/hardware/workstation/disk-layout.nix -> stage = encrypted-secureboot."
      echo "Next steps:"
      echo "  1. Prune old legacy GRUB-era generations:"
      echo "       sudo nix-env -p /nix/var/nix/profiles/system --delete-generations old"
      echo "  2. Activate the NixOS config (via nix-apply) so lanzaboote signs /boot UKIs."
      echo "  3. Remove stale non-UKI loader entries (if any):"
      echo "       sudo rm -f /boot/loader/entries/nixos-generation-*.conf"
      echo "  4. Verify signatures (unsigned *bzImage.efi entries are normal for lanzaboote):"
      echo "       sudo sbctl verify"
      echo "  5. Enroll keys WITH --microsoft (required for AMD GPU Option ROM):"
      echo "       sudo sbctl enroll-keys --microsoft"
      echo "  6. Reboot into BIOS (systemctl reboot --firmware-setup), enable Secure Boot"
      echo "     (do NOT click 'Restore Factory Keys'!), save, and boot back in."
      echo "  7. Run: sudo workstation-encrypt-migrate phase4b-tpm2"
    }

    cmd_phase4b_tpm2() {
      require_root
      require_drives "$T700_DEV"

      local sb_status
      sb_status=$(bootctl status 2>/dev/null || true)
      if ! grep -q "Secure Boot: enabled" <<< "$sb_status"; then
        echo "ERROR: Secure Boot is not enabled yet! Complete phase4a-secureboot and enable Secure Boot in BIOS first." >&2
        exit 1
      fi

      local luks_part="''${T700_DEV}-part2"
      echo "Secure Boot is enabled! Enrolling TPM2 (PCR 7) + short PIN on $luks_part..."
      echo ">>> You will be prompted for your Slot 0 recovery passphrase, then asked to choose a short PIN:"
      systemd-cryptenroll \
        --wipe-slot=tpm2 \
        --tpm2-device=auto \
        --tpm2-pcrs=7 \
        --tpm2-with-pin=yes \
        "$luks_part"

      echo ""
      echo "TPM2 + PIN enrolled! LUKS2 keyslots:"
      cryptsetup luksDump "$luks_part" | grep -E 'Keyslots:|Tokens:|tpm2' -A 3 || true
      echo ""
      echo "Next steps:"
      echo "  1. Reboot and verify Plymouth unlocks cryptroot with your short PIN."
      echo "  2. Test full hibernation:  systemctl hibernate  (then wake and verify Wayland + GPU resume)."
      echo "  3. Once verified, run:  sudo workstation-encrypt-migrate phase4c-mirror <repo>"
    }

    cmd_phase4c_mirror() {
      require_root
      local repo="''${1:-$DEFAULT_BOOTED_REPO}"
      if [ -z "$repo" ] || [ ! -f "$repo/flake.nix" ]; then
        echo "ERROR: provide the path to your nix flake repo." >&2
        exit 1
      fi
      require_drives "$T700_DEV" "$EVO_PLUS_DEV" "$EVO_DEV"

      if [ ! -e /dev/mapper/cryptroot ]; then
        echo "ERROR: /dev/mapper/cryptroot not active." >&2
        exit 1
      fi

      echo "This will:"
      echo "  1. SECURE-ERASE BOTH 1 TB Samsung drives:"
      echo "       - 970 EVO Plus ($EVO_PLUS_DEV)"
      echo "       - 970 EVO      ($EVO_DEV)"
      echo "  2. Generate /etc/cryptsetup-keys.d/secondary.key (0400 root, inside encrypted /)"
      echo "  3. Format both with LUKS2 (Slot 0: keyfile, Slot 1: recovery passphrase)"
      echo "  4. Build Btrfs RAID1 mirror (~931 GiB usable, self-healing) for /srv/mirror"
      echo "  5. Update $repo/hardware/workstation/disk-layout.nix -> stage = encrypted-full"
      confirm_phrase "Confirm SECURE-ERASING both 1 TB Samsung drives to create encrypted RAID1 mirror?" "BUILD-RAID1-MIRROR"

      install -d -m 0700 /etc/cryptsetup-keys.d
      local keyfile="/etc/cryptsetup-keys.d/secondary.key"
      if [ ! -f "$keyfile" ]; then
        dd if=/dev/urandom of="$keyfile" bs=4096 count=1 status=none
        chmod 0400 "$keyfile"
      fi

      secure_erase_nvme "$EVO_PLUS_DEV"
      secure_erase_nvme "$EVO_DEV"

      local evo_plus_end evo_end
      evo_plus_end=$(aligned_end_sector "$EVO_PLUS_DEV")
      evo_end=$(aligned_end_sector "$EVO_DEV")
      sgdisk --zap-all "$EVO_PLUS_DEV"
      sgdisk -n "1:2048:''${evo_plus_end}" -t 1:8309 -c 1:cryptdata1 "$EVO_PLUS_DEV"
      sgdisk --zap-all "$EVO_DEV"
      sgdisk -n "1:2048:''${evo_end}" -t 1:8309 -c 1:cryptdata2 "$EVO_DEV"
      partprobe "$EVO_PLUS_DEV" "$EVO_DEV"

      local p1="''${EVO_PLUS_DEV}-part1"
      local p2="''${EVO_DEV}-part1"
      wait_for_block "$p1"
      wait_for_block "$p2"

      cryptsetup luksFormat --type luks2 --cipher aes-xts-plain64 --key-size 512 \
        --hash sha512 --sector-size 4096 --label cryptdata1 --batch-mode "$p1" "$keyfile"
      cryptsetup luksFormat --type luks2 --cipher aes-xts-plain64 --key-size 512 \
        --hash sha512 --sector-size 4096 --label cryptdata2 --batch-mode "$p2" "$keyfile"

      echo ""
      echo ">>> Adding backup recovery passphrase (Slot 1) to cryptdata1 ($p1):"
      cryptsetup luksAddKey --key-file "$keyfile" "$p1"
      echo ">>> Adding backup recovery passphrase (Slot 1) to cryptdata2 ($p2):"
      cryptsetup luksAddKey --key-file "$keyfile" "$p2"

      cryptsetup open --key-file "$keyfile" --allow-discards \
        --perf-no_read_workqueue --perf-no_write_workqueue --persistent "$p1" cryptdata1
      cryptsetup open --key-file "$keyfile" --allow-discards \
        --perf-no_read_workqueue --perf-no_write_workqueue --persistent "$p2" cryptdata2

      mkfs.btrfs -f -L mirror -d raid1 -m raid1 /dev/mapper/cryptdata1 /dev/mapper/cryptdata2
      udevadm settle

      # Pre-create snapshots/ and archives/ inside the actual RAID1 filesystem so
      # btrbk finds /srv/mirror/snapshots even if tmpfiles runs before mount.
      local mnt_mirror
      mnt_mirror=$(mktemp -d /tmp/mirror-init.XXXXXX)
      mount -o compress=zstd:1,noatime,discard=async /dev/mapper/cryptdata1 "$mnt_mirror"
      install -d -m 0700 -o root -g root "$mnt_mirror/snapshots"
      install -d -m 0700 -o aragao -g users "$mnt_mirror/archives"
      sync
      umount "$mnt_mirror"
      rmdir "$mnt_mirror"

      local boot_uuid cryptroot_uuid root_fs_uuid swap_uuid c1_uuid c2_uuid mirror_uuid
      boot_uuid=$(blkid -p -s UUID -o value "''${T700_DEV}-part1")
      cryptroot_uuid=$(cryptsetup luksUUID "''${T700_DEV}-part2")
      root_fs_uuid=$(blkid -p -s UUID -o value /dev/vg0/root)
      swap_uuid=$(blkid -p -s UUID -o value /dev/vg0/swap)
      c1_uuid=$(cryptsetup luksUUID "$p1")
      c2_uuid=$(cryptsetup luksUUID "$p2")
      mirror_uuid=$(blkid -p -s UUID -o value /dev/mapper/cryptdata1)

      write_disk_layout "$repo" "encrypted-full" \
        "$boot_uuid" "$cryptroot_uuid" "$root_fs_uuid" "$swap_uuid" \
        "$c1_uuid" "$c2_uuid" "$mirror_uuid"

      echo ""
      echo "=== Phase 4c RAID1 mirror COMPLETE ==="
      echo "  cryptdata1 UUID: $c1_uuid"
      echo "  cryptdata2 UUID: $c2_uuid"
      echo "  mirror Btrfs:    $mirror_uuid"
      echo ""
      echo "Next steps:"
      echo "  1. Activate the NixOS config (nix-apply) to mount /srv/mirror and start hourly btrbk snapshots."
      echo "  2. Move ~/archives to /srv/mirror/archives/ so archives live on the mirrored pool."
      echo "  3. Optionally clean stale Windows/GRUB EFI boot entries with efibootmgr."
    }

    case "''${1:-}" in
      status)             cmd_status ;;
      phase2-stage)       cmd_phase2_stage ;;
      phase3-rebuild)     shift; cmd_phase3_rebuild "$@" ;;
      phase3-install)     shift; cmd_phase3_install "$@" ;;
      phase3-finish)      cmd_phase3_finish ;;
      phase4a-secureboot) shift; cmd_phase4a_secureboot "$@" ;;
      phase4b-tpm2)       cmd_phase4b_tpm2 ;;
      phase4c-mirror)     shift; cmd_phase4c_mirror "$@" ;;
      -h|--help|"")       usage ;;
      *)                  echo "Unknown subcommand: $1" >&2; usage; exit 2 ;;
    esac
  '';
}
