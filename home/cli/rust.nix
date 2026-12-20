{
  config,
  lib,
  pkgs,
  hostName,
  isWorkstation ? false,
  isVm ? false,
  isDarwinHost ? false,
  ...
}:

let
  mrBoxington = pkgs.callPackage ../../pkgs/mr-boxington.nix { };
  rustcTarget = pkgs.stdenv.hostPlatform.rust.rustcTarget;
  enableMbx = isWorkstation || isVm || isDarwinHost;

  # Use target.<triple>.linker instead of target.<triple>.rustflags because
  # Cargo treats target-level rustflags and project [build].rustflags as
  # mutually exclusive (suppressing project flags like Vitals' -L path).
  moldCc = pkgs.writeShellApplication {
    name = "mold-cc";
    text = ''
      exec ${pkgs.stdenv.cc}/bin/cc -B${pkgs.mold}/bin -fuse-ld=mold "$@"
    '';
  };
in
{
  config = lib.mkMerge [
    (lib.mkIf enableMbx {
      home = {
        packages = [ mrBoxington ];

        # Prepend mbx's Cargo shim directory so plain `cargo` commands (interactive
        # shells, Pi bash tool, and parallel subagents) transparently use mbx.
        sessionPath = [ "${config.xdg.dataHome}/mbx/bin" ];

        # Refresh mbx's Cargo shim and rust-analyzer check override on every
        # activation so mbx-target never points at a garbage-collected store path.
        activation.mbxSetup = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
          XDG_DATA_HOME="${config.xdg.dataHome}" \
          XDG_CONFIG_HOME="${config.xdg.configHome}" \
          XDG_CACHE_HOME="${config.xdg.cacheHome}" \
            ${lib.getExe mrBoxington} setup --yes >/dev/null
        '';
      };
    })

    (lib.mkIf (hostName == "prl-dev-vm") {
      home = {
        packages = [
          pkgs.mold
          pkgs.cargo-sweep
          pkgs.cargo-cache
        ];

        # Do not set build.rustc-wrapper = sccache here: mr-boxington manages
        # compilation caching + per-worktree target directories natively.
        file.".cargo/config.toml".text = ''
          [target.${rustcTarget}]
          linker = "${lib.getExe moldCc}"
        '';
      };

      systemd.user = {
        services.rust-storage-gc = {
          Unit = {
            Description = "Enforce mr-boxington disk budget and prune stale Cargo targets";
          };
          Service = {
            Type = "oneshot";
            ExecStart = "${lib.getExe mrBoxington} gc";
            Nice = 19;
            IOSchedulingClass = "idle";
            CPUWeight = 10;
            IOWeight = 10;
          };
        };

        timers.rust-storage-gc = {
          Unit = {
            Description = "Weekly mr-boxington cache and managed target GC";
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
