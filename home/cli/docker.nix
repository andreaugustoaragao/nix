{
  config,
  lib,
  pkgs,
  osConfig,
  isDarwinHost ? false,
  ...
}:
{
  home.activation.rootlessDockerContext =
    lib.mkIf (!isDarwinHost && osConfig.virtualisation.docker.rootless.enable)
      (
        lib.hm.dag.entryAfter [ "writeBoundary" ] ''
          docker=${lib.getExe pkgs.docker_29}
          jq=${lib.getExe pkgs.jq}
          uid=$(${pkgs.coreutils}/bin/id -u)
          socket="unix:///run/user/$uid/docker.sock"
          docker_dir="${config.home.homeDirectory}/.docker"
          context_ok=0
          for meta in "$docker_dir/contexts/meta/"*/meta.json; do
            [ -f "$meta" ] || continue
            if "$jq" -e --arg s "$socket" '.Name == "rootless" and .Endpoints.docker.Host == $s' "$meta" >/dev/null 2>&1; then
              context_ok=1
              break
            fi
          done
          if [ "$context_ok" -eq 0 ]; then
            if ! "$docker" context inspect rootless >/dev/null 2>&1; then
              run "$docker" context create rootless --docker "host=$socket"
            else
              run "$docker" context update rootless --docker "host=$socket" >/dev/null
            fi
          fi
          # Existing shells also use the user daemon. Keep explicitly chosen remote contexts.
          current_context=$("$jq" -r '.currentContext // empty' "$docker_dir/config.json" 2>/dev/null || true)
          if [ -z "$current_context" ] || [ "$current_context" = default ]; then
            current_context=$("$docker" context show)
            if [ "$current_context" = default ] || [ "$current_context" = rootless ]; then
              run "$docker" context use rootless >/dev/null
            fi
          fi
        ''
      );
}
