{
  pkgs,
  lib,
  hostName,
  owner,
  personalOnly,
  ...
}:

let
  rootlessDocker =
    builtins.elem hostName [
      "prl-dev-vm"
      "workstation"
    ]
    || personalOnly;
  enableRootlessDocker = rootlessDocker || hostName == "workstation";
  rootlessRunc = pkgs.callPackage ../pkgs/rootless-runc.nix { };
  enableLocalK3s =
    !personalOnly
    && !(builtins.elem hostName [
      "workstation"
      "hp-laptop"
      "prl-dev-vm"
    ]);
in
{
  virtualisation.docker = {
    enable = !rootlessDocker;
    # Default `docker` was bumped to docker_28, which is now marked insecure
    # (unmaintained since 2025-11). Pin to docker_29 per the upstream notice.
    package = pkgs.docker_29;
    rootless = lib.mkIf enableRootlessDocker {
      enable = true;
      package = pkgs.docker_29;
      setSocketVariable = true;
      extraPackages = [ pkgs.systemd ];
      daemon.settings = {
        log-driver = "local";
        # Preserve systemd resource limits with the desktop's /proc privacy.
        default-runtime = "runc-rootless";
        runtimes.runc-rootless.path = "${rootlessRunc}/bin/runc";
      };
    };
  };

  # Keep the unprivileged daemon and Chroma available across logouts.
  users.users = lib.mkIf enableRootlessDocker {
    ${owner.name}.linger = true;
  };

  systemd = {
    # Cap any stuck unit's stop phase so a single hung service can't
    # block shutdown long enough to trigger the watchdog hang we hit
    # with k3s+docker (orphaned containerd-shims holding CNI netns
    # mounts open until SIGKILL).
    settings.Manager.DefaultTimeoutStopSec = "30s";

    services = {
      # Lazy-load Docker: removed from the boot transaction via
      # `wantedBy = mkForce [ ]`, then explicitly started ~15s after
      # graphical.target by docker-lazy.service below.
      #
      # We deliberately do NOT add `after = [ "graphical.target" ]` here:
      # combined with silence-log-martians.service (After=docker.service,
      # WantedBy=multi-user.target) and the standard multi-user→graphical
      # ordering, that creates a cycle systemd resolves by dropping
      # docker.service/start from the boot transaction. The socket then
      # comes up without the daemon, and any oci-container pulled in by
      # multi-user.target (e.g. docker-chroma.service) hard-fails before
      # docker-lazy can rescue it.
      docker = lib.mkIf (!rootlessDocker) {
        wantedBy = lib.mkForce [ ]; # Remove from multi-user.target dependency
        # network-online via wants+after, not requisite: requisite only
        # succeeds if the target is ALREADY active and never pulls it up, so
        # with systemd-networkd-wait-online disabled and dockerd started
        # imperatively by docker-lazy, a bare requisite could hard-fail the
        # unit. wants+after pulls the target in and just orders against it.
        wants = [ "network-online.target" ];
        after = [ "network-online.target" ];
        serviceConfig = {
          # Default is KillMode=process which only kills dockerd itself,
          # leaving containerd-shim and container processes orphaned —
          # they then survive into systemd-shutdown's final phase and
          # block CNI netns unmounts. mixed: SIGTERM the main process,
          # then SIGKILL the rest of the cgroup after the timeout.
          KillMode = lib.mkForce "mixed";
          TimeoutStopSec = lib.mkForce "30s";
        };
      };

      # Create a delayed Docker startup service
      docker-lazy = lib.mkIf (!rootlessDocker) {
        description = "Lazy-load Docker after graphical session";
        after = [ "graphical.target" ];
        wantedBy = [ "graphical.target" ];
        serviceConfig = {
          Type = "oneshot";
          TimeoutStartSec = "60s";
        };
        # Add a delay to not interfere with desktop startup
        script = ''
          echo "Starting Docker lazy-load in 15 seconds..."
          sleep 15  # Wait 15 seconds after graphical.target
          echo "Starting Docker service..."
          ${pkgs.systemd}/bin/systemctl start docker.service
        '';
      };

      # Lazy-load K3s: Remove from critical boot path and start after graphical session
      k3s = lib.mkIf enableLocalK3s {
        # The workstation cluster stays running until its VM cutover.
        restartIfChanged = hostName != "workstation";
        wantedBy = lib.mkForce [ ]; # Remove from multi-user.target dependency
        after = [ "graphical-session.target" ]; # Start after graphical session
        # network-online requisite dropped: the upstream k3s module already
        # orders k3s after (and wants) network-online.target, and requisite
        # only risked a hard-fail since it never pulls the target up.
        serviceConfig = {
          # Same pattern as docker — kill the whole cgroup, not just the
          # main process. Without this, containerd-shim, tini, and pod
          # processes survive k3s.service stop and hold /run/netns/cni-*
          # mounts open through systemd-shutdown's umount phase.
          KillMode = lib.mkForce "mixed";
          TimeoutStopSec = lib.mkForce "30s";
          # Best-effort cleanup before SIGKILL: drop containerd-shim
          # processes and unmount the CNI netns paths that block shutdown.
          # `+` prefix runs as root regardless of unit User=.
          # Workstation Docker has its own containerd shims. KillMode=mixed
          # stops only this unit; the legacy global pkill would kill both.
          ExecStop = lib.optionals (hostName != "workstation") [
            "+${pkgs.writeShellScript "k3s-shutdown-cleanup" ''
              set +e
              ${pkgs.procps}/bin/pkill -TERM -f containerd-shim 2>/dev/null
              sleep 1
              ${pkgs.procps}/bin/pkill -KILL -f containerd-shim 2>/dev/null
              for ns in /run/netns/cni-*; do
                [ -e "$ns" ] || continue
                ${pkgs.util-linux}/bin/umount "$ns" 2>/dev/null
                rm -f "$ns" 2>/dev/null
              done
              ${pkgs.util-linux}/bin/umount -R /var/lib/kubelet/pods 2>/dev/null
              ${pkgs.util-linux}/bin/umount -R /run/k3s 2>/dev/null
              exit 0
            ''}"
          ];
        };
      };

      # Create a delayed K3s startup service
      k3s-lazy = lib.mkIf enableLocalK3s {
        description = "Lazy-load K3s after graphical session";
        after = [ "graphical.target" ];
        wantedBy = [ "graphical.target" ];
        serviceConfig = {
          Type = "oneshot";
          TimeoutStartSec = "60s";
        };
        # Add a delay to not interfere with desktop startup.
        # --no-block: enqueue the start and return immediately. k3s
        # takes longer to activate than this wrapper's TimeoutStartSec,
        # so blocking here would make the wrapper time out even though
        # k3s itself starts fine. k3s.service tracks its own status.
        script = ''
          echo "Starting K3s lazy-load in 30 seconds..."
          sleep 30  # Wait 30 seconds after graphical.target
          echo "Starting K3s service..."
          ${pkgs.systemd}/bin/systemctl start --no-block k3s.service
        '';
      };
    };

    # Rootless dockerd installs a global user unit wanted by default.target;
    # skip system accounts (e.g. greetd's greeter, which has no subuid range).
    user.services.docker = lib.mkIf enableRootlessDocker {
      unitConfig.ConditionUser = lib.mkForce "!@system";
    };
  };

  # prl-dev-vm uses the separate prl-k8s-vm; hp-laptop has no local cluster.
  services.k3s = lib.mkIf enableLocalK3s (
    let
      nodeIp =
        if hostName == "prl-dev-vm" then
          "10.211.55.4"
        else if hostName == "workstation" then
          "192.168.10.75"
        else
          null;
      ipFlags = lib.optionalString (nodeIp != null) " --node-ip ${nodeIp} --tls-san ${nodeIp}";
      # mDNS-published name (see system/mdns.nix). Adding it as a SAN
      # lets remote clients reach kube-apiserver via `https://<host>.local:6443`
      # without TLS verification errors — the form `nix run .#peers-kube-fetch`
      # produces. The short name is included for parity with how the
      # SSH client config refers to the host.
      hostSan = " --tls-san ${hostName}.local --tls-san ${hostName}";
      # The VM also runs the desktop. Reserve RAM from pod scheduling and
      # evict pods before they exhaust host memory and swap. K3s currently
      # sets only the two 5% disk eviction thresholds, so keep them here.
      desktopReserve = lib.optionalString (hostName == "prl-dev-vm") (
        " --kubelet-arg=system-reserved=memory=8Gi"
        + " --kubelet-arg='eviction-hard=memory.available<4Gi,imagefs.available<5%,nodefs.available<5%'"
      );
      kubeconfigMode = if hostName == "workstation" then "0600" else "0644";
    in
    {
      enable = true;
      role = "server";
      extraFlags = "--disable traefik --write-kubeconfig-mode ${kubeconfigMode}${ipFlags}${hostSan}${desktopReserve}";
    }
  );
}
