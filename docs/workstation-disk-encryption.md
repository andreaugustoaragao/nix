# Workstation Disk Encryption & Storage Runbook

Reference & recovery guide for `workstation`'s full-disk LUKS2 encryption, `lanzaboote` Secure Boot, TPM2 + PIN unlock, 200 GiB encrypted hibernation swap, and secondary Btrfs RAID1 mirror.

Related configs:
- [hardware-configuration.nix](../hardware/workstation/hardware-configuration.nix)
- [storage.nix](../hardware/workstation/storage.nix)
- [disk-layout.nix](../hardware/workstation/disk-layout.nix)
- [boot.nix](../system/boot.nix)
- [workstation-security.nix](../system/workstation-security.nix)
- [workstation-encrypt-migrate.nix](../pkgs/workstation-encrypt-migrate.nix)

## 1. Hardware Serial Mapping

All migration commands pin drives by immutable `/dev/disk/by-id/` serial paths so NVMe renumbering across reboots cannot target the wrong disk:

| Role | Drive | `/dev/disk/by-id/` Path | Layout |
| --- | --- | --- | --- |
| Primary OS + Hibernation | Crucial T700 4 TB (PCIe 5.0 x4) | `/dev/disk/by-id/nvme-CT4000T700SSD3_2431E8BD0F05` | 2 GiB ESP (`/boot`) + LUKS2 (`cryptroot`) → LVM `vg0` (`200 GiB` `lv_swap` + `~3.44 TiB` `lv_root` Btrfs: `@`, `@home`, `@nix`, `@log`, `@vm-kubernetes`, `@vm-worker`, `@snapshots`) |
| Mirror Member 1 | Samsung 970 EVO Plus 1 TB (PCIe 3.0 x4) | `/dev/disk/by-id/nvme-Samsung_SSD_970_EVO_Plus_1TB_S59ANJ0N315556Z` | LUKS2 (`cryptdata1`) → Btrfs RAID1 `/srv/mirror` |
| Mirror Member 2 | Samsung 970 EVO 1 TB (PCIe 3.0 x4) | `/dev/disk/by-id/nvme-Samsung_SSD_970_EVO_1TB_S467NX0KA24526F` | LUKS2 (`cryptdata2`) → Btrfs RAID1 `/srv/mirror` |

## 2. Migration Procedure

### Flash the Custom Migration ISO (from current workstation)
```sh
nix build .#workstation-migration-iso -o /tmp/workstation-iso
# Replace /dev/sdX with the verified USB flash drive from `lsblk -d -o NAME,SIZE,TRAN,MODEL`:
sudo dd if=/tmp/workstation-iso/iso/*.iso of=/dev/sdX bs=4M status=progress oflag=sync
```

### Phase 2 — Quiesced Verified Staging Copy (from Live USB)
Boot the USB stick via UEFI boot menu (`F11` on ASRock X870E Taichi):
```sh
sudo workstation-encrypt-migrate status
sudo workstation-encrypt-migrate phase2-stage
```
This snapshots `@` and `@nix` on the T700, streams them via `btrfs send | receive` to the 1 TB 970 EVO Plus, and runs a full `btrfs scrub` to verify 100% checksum integrity before touching the T700.

### Phase 3 — Secure-Erase & Rebuild Encrypted T700 (from Live USB)
```sh
sudo workstation-encrypt-migrate phase3-rebuild
sudo workstation-encrypt-migrate phase3-install
sudo workstation-encrypt-migrate phase3-finish
sudo reboot
```
Unplug the USB stick as it restarts, then boot into the encrypted T700 using your **Slot 0 recovery passphrase**. Keep the 970 EVO Plus untouched until Phase 4a + 4b + hibernation succeed.

### Phase 4a — Enable `lanzaboote` Secure Boot (on booted encrypted workstation)
```sh
sudo workstation-encrypt-migrate phase4a-secureboot
```
1. Prune old legacy GRUB-era generations so they don't clutter the boot menu:
   ```sh
   sudo nix-env -p /nix/var/nix/profiles/system --delete-generations old
   ```
2. Activate the NixOS config (using the `nix-apply` workflow) so `lanzaboote` generates and signs UKIs under `/boot`.
3. Remove any stale non-UKI loader entries left from bootstrap:
   ```sh
   sudo rm -f /boot/loader/entries/nixos-generation-*.conf
   ```
4. Verify signatures (note: unsigned `*bzImage.efi` entries are normal for `lanzaboote`): `sudo sbctl verify`
5. Enroll keys **with `--microsoft`** (required so the discrete AMD Radeon AI PRO R9700 GPU Option ROM initializes cleanly at boot):
   ```sh
   sudo sbctl enroll-keys --microsoft
   ```
6. Reboot into UEFI firmware (`systemctl reboot --firmware-setup`), enable **Secure Boot** (**do NOT click "Restore Factory Keys"**), save, and boot back into Linux.
7. Verify `bootctl status` reports `Secure Boot: enabled (user)`.

### Phase 4b — Enroll TPM2 + Short PIN & Verify Hibernation
```sh
sudo workstation-encrypt-migrate phase4b-tpm2
```
1. Reboot and confirm Plymouth unlocks `cryptroot` using your short PIN.
2. Verify full hibernation and resume with AMD GPU + Wayland:
   ```sh
   systemctl hibernate
   ```

### Phase 4c — Build Encrypted Btrfs RAID1 Mirror (`/srv/mirror`)
Only run once encrypted `nvme0n1`, Secure Boot, TPM2+PIN, and hibernation are all verified:
```sh
sudo workstation-encrypt-migrate phase4c-mirror
```
1. Activate the NixOS config (`nix-apply`) to mount `/srv/mirror` and start hourly `btrbk` `@home` snapshot replication.
2. Move archived files onto the mirrored volume:
   ```sh
   mv ~/archives/* /srv/mirror/archives/
   ```
3. Optionally prune stale Windows/GRUB UEFI NVRAM boot entries (`efibootmgr` → `sudo efibootmgr -b <ID> -B`).

## 3. Recovery Procedures

### Re-enrolling TPM2 + PIN After a BIOS Update, `fwupd` dbx Update, or GPU Swap
If a BIOS flash, UEFI Secure Boot revocation (`dbx`) update, or GPU Option ROM CA change alters PCR 7:
1. At boot, `systemd-cryptsetup` automatically falls back to prompting for your **Slot 0 recovery passphrase**.
2. Once logged in, re-seal TPM2 + PIN against the new PCR 7 state:
   ```sh
   sudo systemd-cryptenroll \
     --wipe-slot=tpm2 \
     --tpm2-device=auto \
     --tpm2-pcrs=7 \
     --tpm2-with-pin=yes \
     /dev/disk/by-id/nvme-CT4000T700SSD3_2431E8BD0F05-part2
   ```

### Unlocking Any Drive on Another Linux Machine
All three LUKS2 volumes (`cryptroot`, `cryptdata1`, `cryptdata2`) retain your recovery passphrase in a keyslot:
```sh
sudo cryptsetup open /dev/nvmeXn1pY recovered
```
For `cryptroot`, activate LVM afterwards with `sudo vgchange -ay vg0` and mount `/dev/vg0/root` (`-o subvol=@home` etc.).

### Single-Drive Failure on `/srv/mirror`
Because `/srv/mirror` is Btrfs RAID1 across two physical drives (`nofail`), `workstation` still boots normally if one drive fails. Mount the surviving member degraded to inspect/replace:
```sh
sudo mount -o degraded,ro /dev/mapper/cryptdata1 /srv/mirror
```

### Restoring Files from `/srv/mirror/snapshots`
Hourly/daily read-only snapshots of `@home` live under `/srv/mirror/snapshots/` (and local fast rollbacks under `/mnt/btrfs-root/@snapshots/`). Copy individual files back directly with `cp -a` or `rsync -a`.
