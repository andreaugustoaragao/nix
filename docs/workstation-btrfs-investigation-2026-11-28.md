# Workstation Btrfs Checksum Investigation & Resume Checklist (2026-11-28)

## Status

- **Root cause confirmed & resolved:** Switching 4×48 GiB Crucial Pro DDR5 (`CP48G56C46U5.C16B`, 4×2R non-ECC) from **4400 MT/s → 3600 MT/s @ 1.1 V** in BIOS `v4.20` eliminated silent RAM bit-flips.
- **Post-reboot verification (2026-11-28 15:19–15:40 MST):**
  - **Step 1 (DRAM speed):** Confirmed all 4 DIMMs at `Configured Memory Speed: 3600 MT/s`, `1.1 V` via `dmidecode`. `/run/booted-system` is now on `system-1015-link` (`p3vn59y9isn0gj4v33cdxldr0zhkdici`).
  - **Step 2 (RAM stability):** `stress-ng --vm 16 --vm-bytes 96G --verify --timeout 10m --metrics-brief` passed **16/16 (0 failed, 465.3M bogo ops)** with **0** kernel/Btrfs/NVMe/MCE/EDAC errors. Inner DIMMs peaked at `55.2–56.2°C` under load (vs 85°C crit).
  - **Step 3 (Full Btrfs scrub):** Scrubbed **1.59 TiB** on `/dev/nvme1n1p4` (Crucial T700 `CT4000T700SSD3`) in **5m 48s @ 4.67 GiB/s**. SMART stayed completely clean (`Media and Data Integrity Errors: 0`, `Error Information Log Entries: 0`, `Warning/Critical Comp. Temp Time: 0`, `72°C` peak).
  - **`@nix` (`root 263`):** **0 errors** (entire `/nix/store` and OS are clean).
  - **Previously-flagged `x1` files passed the scrub:** `~/projects/work/notes/.fulcrum/vault.db` (`ino 75666461`, `sqlite3 PRAGMA integrity_check` = `ok`), `Collection.borg/data/0/315` (`ino 76939774`), `staging/macbookpro2013.sparsebundle/bands/{58d1,f49}`, and `recovery-2013.7KE67s15/.../bands/{1016,7a21,a9e}` all passed Btrfs checksums intact (confirming those earlier `x1` errors were transient read-path RAM flips at 4400 MT/s).
  - **Exact on-disk corruption inventory (only 6 × 4 KiB blocks on the entire 1.59 TiB filesystem, `btrfs device stats` = `117`):**
    1. `~/projects/personal/network/backups/mac-consolidation/staging/macbookpro2013.sparsebundle/bands/23a7` (`ino 76908215`, `off 6529024`) — clean copy exists in `recovery-2013.7KE67s15/.../bands/23a7` (`ino 77100494`) + Teka NAS
    2. `~/projects/personal/network/backups/mac-consolidation/staging/macbookpro2013.sparsebundle/bands/3e2f` (`ino 76915850`, `off 5488640`) — clean copy exists in `recovery-2013.7KE67s15/.../bands/3e2f` (`ino 77100497`) + Teka NAS
    3. `~/projects/personal/network/backups/mac-consolidation/staging/2015-drive/Andre Aragao MB PRO.sparsebundle/bands/353b` (`ino 77269383`, `off 4763648`) — partial download; Teka NAS original retained
    4. `~/projects/personal/network/backups/mac-consolidation/staging/2015-drive/Andre Aragao MB PRO.sparsebundle/bands/137e` (`ino 77253530`, `off 868352`) — partial download; Teka NAS original retained
    5. `~/projects/personal/network/backups/mac-consolidation/staging/macbookpro2017old.backupbundle/bands/a353` (`ino 77029861`, `off 7581696`) — Teka NAS original retained
    6. `~/.local/share/llm/models/Inkling-2-Mini-16GB-96K.gguf` (`ino 77061706`, `off 6261653504`, written `Nov 28 12:41` at 4400 MT/s) — remove and re-download if needed
- **Final Remediation & Verification (2026-11-28 16:10–16:18 MST):**
  - `t37` (`network / teka storage analysis`) removed the 5 damaged Mac band files without reading them, re-fetched all 5 from read-only Teka mounts with fresh SHA-256 verification (0 errors), and confirmed `recovery-2013.7KE67s15/Collection.borg` passed both `borg check --verify-data` (870,062 chunks, 22 archives, 0 errors) and the independent CRC/SHA-256 verifier (369 segments / 148.5 GB, 870,061 records, exit 0).
  - Removed `~/.local/share/llm/models/Inkling-2-Mini-16GB-96K.gguf` (13 GiB).
  - Pruned old NixOS generations (`1013`, `1014`) and ran `nix-collect-garbage`: **6,804 store paths deleted, 30.5 GiB freed** (0 `workstation-worker-image` copies left in `/nix/store`).
  - **Final clean Btrfs verification scrub (`16:12:45`–`16:18:11`):** Scrubbed **1.55 TiB** in **5m 26s @ 4.86 GiB/s** — **`no errors found`** (`exit 0`).
  - **Zeroed `btrfs device stats -z /`:** all counters (`write_io_errs`, `read_io_errs`, `flush_io_errs`, `corruption_errs`, `generation_errs`) are now **`0`**.
  - **Host `/` (`/dev/nvme1n1p4`):** **1.6 TiB used / 1.9 TiB available (46%)**.
- **Resolved:** Hardware and filesystem are verified clean at **3600 MT/s**. Only optional follow-ups remain (`workstation-worker-update` to rebuild the worker VM onto the trimmed daily-`fstrim` image, and committing/reviewing pending Git changes).

### Status Before Reboot (Historical)

- **Goal:** Switch DRAM speed in ASRock X870E Taichi BIOS (`v4.20`) from **4400 MT/s → 3600 MT/s** (AMD's official Ryzen 9 9950X spec for 4×2R DDR5), verify RAM stability, scrub Btrfs on `/dev/nvme0n1p4`, and repair/replace any corrupted files.
- **Safe to reboot:** `teka-mac-rebuild-2013.service` already exited at `14:39:35` (`status=2`, `Mem peak: 118.1G`), so no active Borg write job will be interrupted.
- **Workstation system generation:** `system-1015-link` (`/nix/store/p3vn59y9isn0gj4v33cdxldr0zhkdici-nixos-system-workstation-26.05.20261122.0dc498b`) is already activated; rebooting will boot directly into it and unpin `/run/booted-system` from the last 25 GiB `workstation-worker-image`.

---

## Hardware & System Snapshot

| Component | Details |
| --- | --- |
| **Host / CPU** | `workstation` — AMD Ryzen 9 9950X, ASRock X870E Taichi, BIOS `4.20` (`04/16/2026`) |
| **Kernel** | `Linux 7.3.5` (previous boots `boot -1`..`-5` ran `Linux 7.2.9`) |
| **RAM (Top Suspect)** | **4×48 GiB (192 GiB)** Crucial Pro DDR5 (`CP48G56C46U5.C16B`, dual-rank, **non-ECC**, `Error Correction Type: None`), running at **`4400 MT/s` @ `1.1 V`** (800 MT/s above AMD's official `3600 MT/s` 4×2R spec). DIMM temps (`spd5118-i2c-18-50..53`): **45.5°C–51.8°C** under load (high threshold 55°C). |
| **Main NVMe (`/`, `/nix`)** | `/dev/nvme0n1` — **Crucial T700 4 TB (`CT4000T700SSD3`)**, serial `2431E8BD0F05`, firmware `PACR5103`, PCI `0000:04:00.0` (`nvme-pci-0400`). Partition `nvme0n1p4` (3.4 TiB Btrfs, `compress=zstd:1,noatime`, subvolumes `@` and `@nix`). |
| **Other Drives** | `/dev/nvme1n1`: Samsung 970 EVO Plus 1 TB (`S59ANJ0N31555`, unmounted btrfs); `/dev/nvme2n1`: Samsung 970 EVO 1 TB (`S467NX0KA2452`, Windows NTFS). |

### NVMe SMART Health (`/dev/nvme0n1` at `15:01:34`)

- **SMART overall-health:** `PASSED`
- **Critical Warning:** `0x00`
- **Media and Data Integrity Errors:** `0`
- **Error Information Log Entries:** `0`
- **Temperature:** `59°C` (`Warning Comp. Temp. Time`: `0`, `Critical Comp. Temp. Time`: `0`)
- **Available Spare:** `100%` | **Percentage Used:** `2%` (`65.5 TB` written / `13.4 TB` read, `6,571` power-on hours, `60` unsafe shutdowns)

---

## Btrfs Corruption Evidence

### Device Stats & Scrub History

- **`btrfs device stats /`** (as of `15:01:34`):
  - `write_io_errs: 0`, `read_io_errs: 0`, `flush_io_errs: 0`, `generation_errs: 0`
  - **`corruption_errs: 111`** (no new errors between `13:45` and `15:01`)
- **Last `btrfs scrub`:** `Wed Nov 11 15:11:02 2026` (`870.88 GiB` in `4m59s` @ `2.91 GiB/s`) — **0 errors found**.

### Timeline Across Boots

| Boot | Kernel | Corrupt Counter / New Events |
| --- | --- | --- |
| `boot -5`..`-2` (Nov 14–21) | `7.2.9` | Flat at `corrupt 10` (0 new errors during normal desktop usage) |
| `boot -1` (Nov 25–27) | `7.2.9` | **3 new blocks** in `@nix` (`root 263`, 8–17 GB offsets during VM builds) → `corrupt 15` |
| `boot 0` (Nov 27–28) | `7.3.5` | **18 new unique blocks** (96 read-error events) between `02:23` and `13:45` → `corrupt 111` |

- Occurred on **both `Linux 7.2.9` and `7.3.5`** (rules out a 7.3-only regression).
- Repeated reads of the same corrupted blocks hours apart returned the **exact same bad checksum** (e.g., `ino 76908215` returned `0x5b6537df` vs expected `0x5a3e10a0` **39 times**) with **0 NVMe/IO errors**. This proves the bad bytes were written cleanly to disk—classic silent RAM bit-flips occurring between Btrfs CRC32C/Zstd processing and NVMe DMA during heavy memory+I/O workloads (`118.1 GiB` peak memory during Borg + 25 GiB VM builds).

### Known Corrupted Files (Boot 0, `root 256` = `@`, `root 263` = `@nix`)

- **`/home/aragao/projects/work/notes/.fulcrum/vault.db`** — `root 256 ino 75666461 off 26243072` (`11:25:37`)
- **`/home/aragao/projects/personal/network/backups/mac-consolidation/Collection.borg/data/0/315`** — `root 256 ino 76939774 off 372658176` (`06:17:46`)
- **`/home/aragao/projects/personal/network/backups/mac-consolidation/staging/macbookpro2013.sparsebundle/bands/*`**:
  - `23a7` (`ino 76908215`), `3e2f` (`ino 76915850`), `58d1` (`ino 76923663`), `f49` (`ino 76938063`), plus 8 additional inodes (`76907480`, `76914071`, `76915514`, `76916699`, `76919728`, `76920389`, `76925392`, `76938090`)
- **`/home/aragao/projects/personal/network/backups/mac-consolidation/recovery-2013.7KE67s15/staging/macbookpro2013.sparsebundle/bands/*`**:
  - `1016` (`ino 77067404`, `13:24:01`), `7a21` (`ino 77095635`, `13:45:48`), `a9e` (`ino 77098445`, `13:41:12`)
- **`@nix` build temp (`nixos.raw`)** — `root 263 ino 86786874 off 6108344320` (`13:04:03`, transient build output, already gone)

---

## Resume Checklist (After Rebooting at 3600 MT/s)

### 1. Confirm DRAM Speed & Baseline Counters
```sh
sudo dmidecode -t memory | grep -E "Size:|Configured Memory Speed:|Configured Voltage:"
sudo btrfs device stats /
sensors | grep -A 4 -E "spd5118|nvme-pci-0400"
```
Verify all 4 DIMMs report `Configured Memory Speed: 3600 MT/s`.

### 2. Verify RAM Stability Under Load
Run `stress-ng` verification (already installed) — and/or MemTest86+ if any error appears:
```sh
stress-ng --vm 16 --vm-bytes 64G --verify --timeout 10m --metrics-brief
```
Check `journalctl -k -b 0 | grep -iE "btrfs|csum|mce|edac|segfault"` afterward—must be completely clean.

### 3. Run a Full Btrfs Scrub & Inventory Every Damaged File
At ~2.9 GiB/s, scrubbing ~1.6 TiB takes ~9–10 minutes:
```sh
sudo btrfs scrub start -B /
sudo btrfs scrub status -d /
```
List every uncorrectable file path logged by the scrub:
```sh
journalctl -k -b 0 --no-pager | grep -E "checksum error at|csum failed"
```
For any unresolved inode numbers:
```sh
sudo btrfs inspect-internal inode-resolve <INO> /      # for root 256 (@)
sudo btrfs inspect-internal inode-resolve <INO> /nix   # for root 263 (@nix)
```

### 4. Repair / Replace Corrupted Files
- **Nix store paths (if any in `root 263`):** run `sudo nix-store --verify --check-contents --repair` (or delete and rebuild).
- **`~/projects/work/notes/.fulcrum/vault.db`:** check SQLite integrity (`sqlite3 ~/projects/work/notes/.fulcrum/vault.db "PRAGMA integrity_check;"`) and restore/rebuild from source or backup.
- **`~/projects/personal/network/backups/mac-consolidation`:**
  - Re-copy any corrupted `macbookpro2013.sparsebundle/bands/*` files from the original source drive.
  - Run `borg check --verify-data` on `Collection.borg` (segment `data/0/315` is known corrupt—repair/rebuild that archive from the clean source).
- **Zero the Btrfs stats counter** once all damaged files are removed/replaced and a follow-up scrub passes cleanly:
  ```sh
  sudo btrfs device stats -z /
  ```

### 5. Finish Remaining Workstation Cleanup (Once Hardware Is Confirmed Stable)
- **Reclaim the last 25 GiB `workstation-worker-image`** in `/nix/store` (now that `/run/booted-system` is on `system-1015-link`):
  ```sh
  sudo nix-env --profile /nix/var/nix/profiles/system --delete-generations +1
  sudo nix-collect-garbage
  ```
- **Rebuild the worker VM onto the trimmed, compressed, daily-`fstrim` image** (14.3 GiB closure + `qcow2-compressed` + `services.fstrim.interval = "daily"`):
  ```sh
  workstation-worker-update
  ```
- **Commit (or review) pending Git changes** in `/home/aragao/projects/personal/nix` (including `system/build-worker/default.nix`, `system/workstation-worker.nix`, `hardware/workstation-worker/hardware-configuration.nix`, `home/worker.nix`, `home/cli/*`, `home/desktop/gtk.nix`, `docs/workstation-build-server.md`).
- *(Optional follow-up)* Switch `hyprpolkitagent` in `home/desktop/hyprland.nix` from `uwsm app` to a restarting user unit (`Restart=always`) so a mistyped Polkit password never kills the auth agent.

---

## Disk Cleanup Completed This Session (For Context)

- Host `/dev/nvme0n1p4`: **2.8 TiB (80%) → 1.6 TiB (46%)** (**~1.2 TiB reclaimed**)
  - Host `/nix/store`: 29 copies (665 GiB) → 1 copy (25 GiB) of `workstation-worker-image`
  - Live worker VM disks: `jobs.raw` **369.2 GiB → 65 GiB**, `root.qcow2` **39.6 GiB → 25 GiB** (online guest Nix GC + `guest-fstrim`)
  - `~/.local/share/Trash`: **311 GiB → 0 B**
  - `~/projects/work/infinity-core/.claude/worktrees` (88 locked worktrees) + `~/.claude`: **36.4 GiB → 632 KiB**
