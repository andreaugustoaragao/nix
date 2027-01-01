{ config, pkgs, ... }:

let
  androidComposition = pkgs.androidenv.composeAndroidPackages {
    cmdLineToolsVersion = "13.0";
    includeEmulator = true;
    includeSystemImages = true;
    systemImageTypes = [ "google_apis_playstore" ];
    abiVersions = [ "x86_64" ];
    platformVersions = [ "35" ];
    buildToolsVersions = [ "35.0.0" ];
    includeNDK = true;
    includeCmake = true;
    cmakeVersions = [
      "3.22.1"
      "4.1.2"
    ];
    includeExtras = [ "extras;google;gcm" ];
  };

  androidSdk = androidComposition.androidsdk;
  androidSdkRoot = "${androidSdk}/libexec/android-sdk";
  ndkVersion = androidComposition.ndk-bundle.version;
  aapt2Path = "${androidSdkRoot}/build-tools/35.0.0/aapt2";

  # Expose aapt2 on PATH without colliding with androidsdk/bin (which omits it).
  aapt2Bin = pkgs.runCommand "android-aapt2-bin" { } ''
    mkdir -p "$out/bin"
    ln -s ${aapt2Path} "$out/bin/aapt2"
  '';

  androidEmu = pkgs.writeShellApplication {
    name = "android-emu";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.gnugrep
      pkgs.gnused
      androidSdk
    ];
    text = ''
      usage() {
        cat <<'EOF'
      Usage: android-emu [options] [-- <emulator-args>...]

      Options:
        --avd <name>       AVD name (default: ''${ANDROID_EMU_AVD:-mimikoban-api35})
        --device <id>      Hardware device profile (default: pixel_7)
        --gpu <mode>       Emulator GPU mode (default: host)
        --ram <mb>         AVD RAM in MB (default: 4096)
        --cores <n>        AVD CPU cores (default: 8)
        --create-only      Create/update AVD config.ini and exit without launching
        --list             List available AVDs and exit
        --cold             Pass -no-snapshot-load to emulator
        --wipe             Pass -wipe-data to emulator
        --headless         Pass -no-window -no-audio to emulator
        -h, --help         Show this help and exit
      EOF
      }

      avd="''${ANDROID_EMU_AVD:-mimikoban-api35}"
      device="pixel_7"
      gpu_mode="host"
      ram="4096"
      cores="8"
      create_only=0
      list_only=0
      cold=0
      wipe=0
      headless=0
      extra_args=()

      while [[ $# -gt 0 ]]; do
        case "$1" in
          --avd)
            if [[ $# -lt 2 ]]; then
              echo "android-emu: missing value for --avd" >&2
              exit 2
            fi
            avd="$2"
            shift 2
            ;;
          --device)
            if [[ $# -lt 2 ]]; then
              echo "android-emu: missing value for --device" >&2
              exit 2
            fi
            device="$2"
            shift 2
            ;;
          --gpu)
            if [[ $# -lt 2 ]]; then
              echo "android-emu: missing value for --gpu" >&2
              exit 2
            fi
            gpu_mode="$2"
            shift 2
            ;;
          --ram)
            if [[ $# -lt 2 ]]; then
              echo "android-emu: missing value for --ram" >&2
              exit 2
            fi
            ram="$2"
            shift 2
            ;;
          --cores)
            if [[ $# -lt 2 ]]; then
              echo "android-emu: missing value for --cores" >&2
              exit 2
            fi
            cores="$2"
            shift 2
            ;;
          --create-only)
            create_only=1
            shift
            ;;
          --list)
            list_only=1
            shift
            ;;
          --cold)
            cold=1
            shift
            ;;
          --wipe)
            wipe=1
            shift
            ;;
          --headless)
            headless=1
            shift
            ;;
          -h|--help)
            usage
            exit 0
            ;;
          --)
            shift
            extra_args+=("$@")
            break
            ;;
          *)
            echo "android-emu: unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
        esac
      done

      export ANDROID_HOME="${androidSdkRoot}"
      export ANDROID_SDK_ROOT="${androidSdkRoot}"
      export ANDROID_USER_HOME="''${ANDROID_USER_HOME:-''${XDG_CONFIG_HOME:-$HOME/.config}/.android}"
      export ANDROID_AVD_HOME="''${ANDROID_AVD_HOME:-$ANDROID_USER_HOME/avd}"
      export JAVA_HOME="${pkgs.openjdk21.home}"
      export QT_QPA_PLATFORM="''${QT_QPA_PLATFORM:-xcb}"

      if (( list_only )); then
        exec emulator -list-avds
      fi

      avd_home="$ANDROID_AVD_HOME"
      avd_dir="''${avd_home}/''${avd}.avd"

      if [[ ! -d "$avd_dir" ]]; then
        available_devices="$(avdmanager list device -c)"
        if ! printf '%s\n' "$available_devices" | grep -Fxq "$device"; then
          fallback_device="$(printf '%s\n' "$available_devices" | grep -E '^pixel(_|$)' | head -n 1 || true)"
          if [[ -n "$fallback_device" ]]; then
            echo "android-emu: device '$device' not found; falling back to '$fallback_device'" >&2
            device="$fallback_device"
          else
            echo "android-emu: device '$device' not found and no Pixel fallback available" >&2
            exit 1
          fi
        fi

        avdmanager create avd \
          --force \
          -n "$avd" \
          -k "system-images;android-35;google_apis_playstore;x86_64" \
          -d "$device" </dev/null
      fi

      config_ini="''${avd_dir}/config.ini"
      set_ini_key() {
        local key="$1"
        local val="$2"
        if grep -q "^''${key}=" "$config_ini" 2>/dev/null; then
          sed -i "s|^''${key}=.*|''${key}=''${val}|" "$config_ini"
        else
          printf '%s=%s\n' "$key" "$val" >> "$config_ini"
        fi
      }

      set_ini_key "hw.ramSize" "$ram"
      set_ini_key "hw.cpu.ncore" "$cores"
      set_ini_key "hw.gpu.enabled" "yes"
      set_ini_key "hw.gpu.mode" "$gpu_mode"
      set_ini_key "hw.keyboard" "yes"
      set_ini_key "disk.dataPartition.size" "8192M"
      set_ini_key "fastboot.forceFastBoot" "yes"

      if (( create_only )); then
        exit 0
      fi

      emu_args=(
        -avd "$avd"
        -gpu "$gpu_mode"
        -accel on
      )
      if (( cold )); then
        emu_args+=(-no-snapshot-load)
      fi
      if (( wipe )); then
        emu_args+=(-wipe-data)
      fi
      if (( headless )); then
        emu_args+=(-no-window -no-audio)
      fi
      if (( ''${#extra_args[@]} > 0 )); then
        emu_args+=("''${extra_args[@]}")
      fi

      exec emulator "''${emu_args[@]}"
    '';
  };
in
{
  home = {
    packages = [
      androidSdk
      aapt2Bin
      pkgs.cargo-ndk
      pkgs.wasm-bindgen-cli
      pkgs.kotlin
      pkgs.kotlin-language-server
      pkgs.ktlint
      pkgs.bundletool
      pkgs.scrcpy
      pkgs.ninja
      # NDK's bundled lldb links against libpython3.11.so.1.0 which is missing
      # on NixOS; nixpkgs lldb works cleanly without colliding with gcc-wrapper.
      pkgs.lldb
      androidEmu
    ];

    sessionVariables = {
      ANDROID_HOME = androidSdkRoot;
      ANDROID_SDK_ROOT = androidSdkRoot;
      ANDROID_NDK_HOME = "${androidSdkRoot}/ndk/${ndkVersion}";
      ANDROID_NDK_ROOT = "${androidSdkRoot}/ndk/${ndkVersion}";
      ANDROID_USER_HOME = "${config.xdg.configHome}/.android";
      ANDROID_AVD_HOME = "${config.xdg.configHome}/.android/avd";
      JAVA_HOME = "${pkgs.openjdk21.home}";
      GRADLE_OPTS = "-Dorg.gradle.project.android.aapt2FromMavenOverride=${aapt2Path}";
    };

    file.".gradle/gradle.properties".text = ''
      # Nix-patched aapt2 override for Android Gradle Plugin (AGP 8.x reads this
      # via providers.gradleProperty, which Gradle populates from gradle.properties
      # / GRADLE_OPTS / -P before init scripts run; Gradle 8.14+'s
      # startParameter.projectProperties map is unmodifiable).
      android.aapt2FromMavenOverride=${aapt2Path}
    '';
  };
}
