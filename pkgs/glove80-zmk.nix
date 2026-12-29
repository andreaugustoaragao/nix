{
  lib,
  runCommand,
  buildKeyboard,
}:

let
  src = ./glove80-zmk;
  zephyrDepsHash = "sha256-9PSg0/+XBlTk+wFyi6B9r7zHp3un0jnFyvyfrXwj9JU=";

  mkTarget =
    attrs:
    buildKeyboard (
      {
        inherit src zephyrDepsHash;
        postInstall = ''
          cp zephyr/.config "$out/config"
          cp zephyr/zephyr.dts "$out/zephyr.dts"
        '';
      }
      // attrs
    );

  dongle = mkTarget {
    name = "glove80-dongle-xiao-ble";
    board = "xiao_ble//zmk";
    shield = "glove80_dongle";
  };

  inherit (dongle) westDeps;

  left = mkTarget {
    name = "glove80-left-peripheral";
    board = "glove80_lh";
    shield = "glove80_peripheral";
    extraCmakeFlags = [
      "-DCONFIG_ZMK_SPLIT=y"
      "-DCONFIG_ZMK_SPLIT_ROLE_CENTRAL=n"
    ];
    inherit westDeps;
  };

  right = mkTarget {
    name = "glove80-right-peripheral";
    board = "glove80_rh";
    shield = "glove80_peripheral";
    extraCmakeFlags = [
      "-DCONFIG_ZMK_SPLIT=y"
      "-DCONFIG_ZMK_SPLIT_ROLE_CENTRAL=n"
    ];
    inherit westDeps;
  };

  glove80LhReset = mkTarget {
    name = "glove80-lh-settings-reset";
    board = "glove80_lh";
    shield = "settings_reset";
    inherit westDeps;
  };

  glove80RhReset = mkTarget {
    name = "glove80-rh-settings-reset";
    board = "glove80_rh";
    shield = "settings_reset";
    inherit westDeps;
  };

  xiaoReset = mkTarget {
    name = "xiao-ble-settings-reset";
    board = "xiao_ble//zmk";
    shield = "settings_reset";
    inherit westDeps;
  };
in
runCommand "glove80-zmk-firmware"
  {
    passthru = {
      inherit
        dongle
        left
        right
        glove80LhReset
        glove80RhReset
        xiaoReset
        ;
    };
    meta = {
      description = "ZMK firmware for MoErgo Glove80 with Seeed Studio XIAO nRF52840 central dongle";
      license = lib.licenses.mit;
      platforms = lib.platforms.unix;
    };
  }
  ''
    set -euo pipefail

    mkdir -p "$out"

    # Copy regular files (not symlinks) so drag-and-drop onto FAT16 bootloaders works directly.
    cp "${dongle}/zmk.uf2" "$out/glove80_dongle_xiao_ble.uf2"
    cp "${left}/zmk.uf2" "$out/glove80_left_peripheral.uf2"
    cp "${right}/zmk.uf2" "$out/glove80_right_peripheral.uf2"
    # Concatenate LH (0x9807B007) and RH (0x9808B007) reset UF2s, matching MoErgo's combine_uf2.
    cat "${glove80LhReset}/zmk.uf2" "${glove80RhReset}/zmk.uf2" > "$out/glove80_settings_reset.uf2"
    cp "${xiaoReset}/zmk.uf2" "$out/xiao_ble_settings_reset.uf2"

    assert_has() {
      local file="$1" line="$2"
      if ! grep -Fxq "$line" "$file"; then
        echo "ERROR: expected '$line' in $file" >&2
        exit 1
      fi
    }

    assert_not() {
      local file="$1" line="$2"
      if grep -Fxq "$line" "$file"; then
        echo "ERROR: unexpected '$line' in $file" >&2
        exit 1
      fi
    }

    # --- Central dongle Kconfig invariants ---
    assert_has "${dongle}/config" 'CONFIG_ZMK_SPLIT=y'
    assert_has "${dongle}/config" 'CONFIG_ZMK_SPLIT_BLE=y'
    assert_has "${dongle}/config" 'CONFIG_ZMK_SPLIT_ROLE_CENTRAL=y'
    assert_has "${dongle}/config" 'CONFIG_ZMK_SPLIT_BLE_CENTRAL_PERIPHERALS=2'
    assert_has "${dongle}/config" 'CONFIG_BT_MAX_CONN=7'
    assert_has "${dongle}/config" 'CONFIG_BT_MAX_PAIRED=7'
    assert_has "${dongle}/config" 'CONFIG_ZMK_USB=y'
    assert_has "${dongle}/config" 'CONFIG_ZMK_USB_BOOT=y'
    assert_has "${dongle}/config" 'CONFIG_USB_HID_BOOT_PROTOCOL=y'
    assert_has "${dongle}/config" 'CONFIG_ZMK_HID_REPORT_TYPE_HKRO=y'
    assert_has "${dongle}/config" 'CONFIG_ZMK_HID_KEYBOARD_REPORT_SIZE=6'
    assert_has "${dongle}/config" 'CONFIG_ZMK_HID_CONSUMER_REPORT_USAGES_BASIC=y'
    assert_not "${dongle}/config" 'CONFIG_USB_CDC_ACM=y'
    assert_not "${dongle}/config" 'CONFIG_ZMK_USB_LOGGING=y'
    assert_not "${dongle}/config" 'CONFIG_ZMK_STUDIO=y'

    # --- Central dongle devicetree matrix transform invariants ---
    grep -Fq 'zmk,kscan = &mock_kscan;' "${dongle}/zephyr.dts" || {
      echo "ERROR: dongle zephyr.dts missing zmk,kscan = &mock_kscan;" >&2
      exit 1
    }

    transform_block="$(awk '
      /keymap_transform_0/ { in_block = 1 }
      in_block { print }
      in_block && /\};/ { exit }
    ' "${dongle}/zephyr.dts")"

    for pat in 'columns = < 0xe >;' 'rows = < 0x6 >;' '0x0' '0x4' '0x405' '0x506' '0xd' '0x40d' '0x507' '0x50d'; do
      printf '%s\n' "$transform_block" | grep -Eq "(^|[^0-9a-fx])''${pat}([^0-9a-fx]|$)" || {
        echo "ERROR: dongle keymap_transform_0 missing '$pat'" >&2
        exit 1
      }
    done

    map_count="$(printf '%s\n' "$transform_block" | awk '
      /map = </ {
        sub(/.*map = </, "")
        in_map = 1
      }
      in_map {
        n = split($0, toks, /[ \t]+/)
        for (i = 1; i <= n; i++) {
          t = toks[i]
          sub(/>;.*/, "", t)
          if (t ~ /^0x[0-9a-f]+$/) count++
        }
        if ($0 ~ />;/ ) exit
      }
      END { print count + 0 }
    ')"
    if [ "$map_count" -ne 80 ]; then
      echo "ERROR: expected 80 entries in dongle keymap_transform_0 map, got $map_count" >&2
      exit 1
    fi

    # --- Left & right peripheral Kconfig and devicetree invariants ---
    for cfg in "${left}/config" "${right}/config"; do
      assert_has "$cfg" 'CONFIG_ZMK_SPLIT=y'
      assert_has "$cfg" 'CONFIG_ZMK_SLEEP=y'
      assert_has "$cfg" 'CONFIG_ZMK_BATTERY_REPORTING=y'
      assert_not "$cfg" 'CONFIG_ZMK_SPLIT_ROLE_CENTRAL=y'
      assert_not "$cfg" 'CONFIG_ZMK_USB=y'
      assert_not "$cfg" 'CONFIG_ZMK_RGB_UNDERGLOW=y'
      assert_not "$cfg" 'CONFIG_ZMK_EXT_POWER=y'
      assert_not "$cfg" 'CONFIG_ZMK_BACKLIGHT=y'
    done

    grep -Fq 'col-offset = < 0x7 >;' "${right}/zephyr.dts" || {
      echo "ERROR: right peripheral zephyr.dts missing col-offset = < 0x7 >;" >&2
      exit 1
    }

    # --- settings_reset Kconfig invariants ---
    for cfg in "${glove80LhReset}/config" "${glove80RhReset}/config" "${xiaoReset}/config"; do
      assert_has "$cfg" 'CONFIG_ZMK_SETTINGS_RESET_ON_START=y'
    done

    # --- UF2 block structure & family ID invariants ---
    uf2_families() {
      local file="$1" size
      size="$(wc -c < "$file")"
      if [ "$size" -eq 0 ] || [ $((size % 512)) -ne 0 ]; then
        echo "ERROR: $file size $size is empty or not divisible by 512" >&2
        exit 1
      fi
      od -An -v -tx4 -w32 "$file" | awk '
        (NR - 1) % 16 == 0 {
          if ($1 != "0a324655" || $2 != "9e5d5157") {
            printf "ERROR: invalid UF2 magic at block %d: %s %s\n", (NR - 1) / 16, $1, $2 > "/dev/stderr"
            bad = 1
            exit 1
          }
          fams[$8] = 1
        }
        END {
          if (bad) exit 1
          for (f in fams) print f
        }
      ' | sort
    }

    check_families() {
      local file="$1" expected="$2" got
      got="$(uf2_families "$file" | tr '\n' ' ' | sed 's/ $//')"
      if [ "$got" != "$expected" ]; then
        echo "ERROR: $file family IDs = '$got', expected '$expected'" >&2
        exit 1
      fi
      echo "Verified $file: family IDs = $got"
    }

    check_families "$out/glove80_left_peripheral.uf2" "9807b007"
    check_families "$out/glove80_right_peripheral.uf2" "9808b007"
    check_families "$out/glove80_settings_reset.uf2" "9807b007 9808b007"
    check_families "$out/glove80_dongle_xiao_ble.uf2" "ada52840"
    check_families "$out/xiao_ble_settings_reset.uf2" "ada52840"
  ''
