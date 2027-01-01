{
  config,
  lib,
  pkgs,
  hostName,
  ...
}:

let
  rustToolchain = pkgs.callPackage ../../pkgs/rust-toolchain.nix { };
  rustcTarget = pkgs.stdenv.hostPlatform.rust.rustcTarget;
  # Full pkgs.clang (even under lib.lowPrio) collides with gcc-wrapper's
  # bin/c++ in home-manager-path (pkgs.buildEnv). Expose only bin/clang and
  # bin/clang++ so gcc-wrapper keeps cc/c++/binutils (enforced by
  # nix-hygiene [no-home-pkgs-clang]).
  clangOnly = pkgs.runCommand "clang-only" { } ''
    mkdir -p "$out/bin"
    ln -s ${pkgs.clang}/bin/clang "$out/bin/clang"
    ln -s ${pkgs.clang}/bin/clang++ "$out/bin/clang++"
  '';
  mbxLinkerHeader = "# Managed by Nix (home/cli/rust.nix) — [linker] and [linker.*] tables are overwritten on nix-apply";
  mbxLinkerBlock = ''
    ${mbxLinkerHeader}
    [linker]
    default = "system"

    [linker.profiles.dev]
    ${rustcTarget} = "path:${lib.getExe pkgs.mold}"
  '';
  mbxLinkerFilter = pkgs.writeText "mbx-linker-filter.awk" ''
    /^[[:space:]]*# (BEGIN|END) nix-managed mbx linker[[:space:]]*$/ { next }
    /^[[:space:]]*# Managed by Nix \(home\/cli\/rust\.nix\)/ { next }
    /^[[:space:]]*\[+[[:space:]]*["']?linker["']?([[:space:]]*\]|[[:space:]]*\.)/ {
      in_table = 1
      skip = 1
      next
    }
    /^[[:space:]]*\[/ {
      in_table = 1
      skip = 0
    }
    !in_table && /^[[:space:]]*["']?linker["']?([[:space:]]*=|[[:space:]]*\.)/ { next }
    !skip {
      if ($0 ~ /^[[:space:]]*$/) {
        if (printed) blanks++
      } else {
        for (i = 0; i < blanks; i++) print ""
        blanks = 0
        print
        printed = 1
      }
    }
  '';
  rustStorageGc = pkgs.writeShellApplication {
    name = "rust-storage-gc";
    runtimeInputs = [
      rustToolchain
      pkgs.cargo-cache
      pkgs.duperemove
      pkgs.coreutils
    ];
    text = ''
      set -euo pipefail

      # /home/aragao is mounted noatime, so `cargo sweep --time` cannot tell
      # recently read fingerprints from stale ones. Keep the automated job
      # safe: prune re-extractable Cargo checkouts and deduplicate identical
      # Btrfs extents across worktrees.
      projects_dir="${config.home.homeDirectory}/projects"
      cache_dir="${config.xdg.cacheHome}"
      mkdir -p "$cache_dir"

      cargo cache --autoclean || true

      if [[ -d "$projects_dir" ]]; then
        duperemove -rdh --hashfile="$cache_dir/duperemove-projects.hash" "$projects_dir" || true
      fi
    '';
  };
in
{
  config = lib.mkMerge [
    (lib.mkIf (hostName == "prl-dev-vm" || hostName == "workstation") {
      # Do not override target.<triple>.linker with a custom mold-cc wrapper in
      # ~/.cargo/config.toml: Rust 1.90+ appends -fuse-ld=lld inside "$@"
      # (overriding an earlier -fuse-ld=mold), an unrecognized wrapper path
      # forces mbx unportable-native-link bypasses on every native link, and
      # target.<triple>.rustflags suppresses project [build].rustflags (such as
      # Vitals' -L path). Instead, provide clangOnly (clang/clang++ only) + pkgs.mold and configure
      # mbx's managed linker in a writable ~/.config/mbx/config.toml so
      # release/perf builds use rust-lld ("system") while dev builds use
      # Nix-pinned mold via clang with full mbx link caching — and
      # `mbx settings set` continues to work without a read-only symlink.
      home = {
        packages = [
          clangOnly
          pkgs.mold
        ];

        activation.configureMbxLinker = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
          if [[ -z "''${DRY_RUN:-}" ]]; then
            (
              mbx_dir="${config.xdg.configHome}/mbx"
              mbx_config="$mbx_dir/config.toml"
              ${pkgs.coreutils}/bin/mkdir -p "$mbx_dir"
              tmp="$(${pkgs.coreutils}/bin/mktemp "$mbx_dir/.config.toml.XXXXXX")"
              trap '${pkgs.coreutils}/bin/rm -f "$tmp"' EXIT
              if [[ -e "$mbx_config" || -L "$mbx_config" ]]; then
                if [[ -r "$mbx_config" ]]; then
                  ${pkgs.gawk}/bin/awk -f ${mbxLinkerFilter} "$mbx_config" > "$tmp"
                fi
              fi
              if [[ -s "$tmp" ]]; then
                printf '\n' >> "$tmp"
              fi
              printf '%s' ${lib.escapeShellArg mbxLinkerBlock} >> "$tmp"
              ${pkgs.coreutils}/bin/chmod 0644 "$tmp"
              ${pkgs.coreutils}/bin/mv -fT "$tmp" "$mbx_config"
              trap - EXIT
            )
          fi
        '';
      };
    })
    (lib.mkIf (hostName == "prl-dev-vm") {
      home.packages = [
        pkgs.cargo-sweep
        pkgs.cargo-cache
        pkgs.duperemove
        rustStorageGc
      ];

      systemd.user = {
        services.rust-storage-gc = {
          Unit = {
            Description = "Clean Cargo checkouts and deduplicate Btrfs project extents";
          };
          Service = {
            Type = "oneshot";
            ExecStart = lib.getExe rustStorageGc;
            Nice = 19;
            IOSchedulingClass = "idle";
            CPUWeight = 10;
            IOWeight = 10;
          };
        };

        timers.rust-storage-gc = {
          Unit = {
            Description = "Weekly Cargo checkout cleanup and Btrfs deduplication";
          };
          Timer = {
            OnCalendar = "weekly";
            Persistent = true;
            RandomizedDelaySec = "30m";
          };
          Install = {
            WantedBy = [ "timers.target" ];
          };
        };
      };
    })
  ];
}
