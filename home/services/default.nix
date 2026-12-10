{
  lib,
  hostName,
  personalOnly,
  useFulcrumV2 ? false,
  isDarwinHost ? false,
  isServer ? false,
  ...
}:

# Platform-gated user services. The Linux entries below are all
# systemd-user-flavored (notes-sync, fulcrum, darkman, local-llm) and
# would error at evaluation on Darwin where `systemd.user.services` is
# undefined. The Darwin notes-sync is a structurally separate launchd
# agent in notes-sync-darwin.nix.
#
# fulcrum is additionally gated to non-server hosts: its systemd unit
# unconditionally reads the LiteLLM API key and base URL secrets, which
# are declared only for interactive workstation/VM profiles.
{
  imports = [
    # Pi models aggregator. Materializes ~/.pi/agent/models.json from
    # the merged services.piModels.providers attrset across all
    # contributing modules, with activation-time substitution for
    # secret base URLs. Universal: degrades to a no-op if no provider
    # contributes (e.g., a host without local-llm.nix and without the
    # litellm secrets provisioned).
    ./pi-models.nix

    # LiteLLM gateway provider (gpt-5.5, gpt-5.4, gemini-2.5-pro,
    # gemini-2.5-flash). Anthropic traffic deliberately stays off this
    # provider — see home/cli/pi.nix for the cycle composition
    # rationale. Degrades gracefully if /run/secrets/litellm_*
    # is missing.
  ]
  ++ lib.optionals (!personalOnly && !isServer) [ ./litellm.nix ]
  ++ lib.optionals (!isDarwinHost && !isServer) [
    ./darkman.nix
    ./vault-v2.nix
  ]
  ++ lib.optionals (!personalOnly && !isDarwinHost && !isServer) [
    ./vault-checkpoint.nix
    ./fulcrum.nix
  ]
  ++ lib.optionals (!personalOnly && !isDarwinHost && !isServer && hostName == "prl-dev-vm") [
    ./vault-confidential-backup.nix
  ]
  ++ lib.optionals (hostName == "prl-dev-vm") [
    ./registry-forward.nix
  ]
  ++ lib.optionals (hostName == "prl-dev-vm" || hostName == "workstation") [
    ./cursor-bridge.nix
    ./voxtype.nix
  ]
  ++ lib.optionals (!personalOnly && !isDarwinHost && !isServer && useFulcrumV2) [
    ./fulcrum-v2.nix
  ]
  ++ lib.optionals (!personalOnly && isDarwinHost) [
    ./vault-checkpoint-darwin.nix
  ]
  # local-llm.nix runs in three modes: workstation server (llama.cpp +
  # ROCm + systemd), mac-work local client (its LaunchAgent), and VM
  # client (mac-work's LaunchAgent over mDNS). The gate keeps it off
  # hosts where none apply (hp-laptop, tala).
  ++
    lib.optionals
      (
        hostName == "workstation"
        || hostName == "mac-work"
        || hostName == "prl-dev-vm"
        || hostName == "vmw-dev-vm"
      )
      [
        ./local-llm.nix
      ];
}
