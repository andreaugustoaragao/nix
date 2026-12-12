{
  config,
  useTyler ? false,
  pkgs,
  ...
}:
{
  home.packages = [
    (pkgs.writeShellScriptBin "browser-default" (
      if useTyler then
        ''
          #!/usr/bin/env bash
          set -euo pipefail

          # Usage:
          #   browser-default                    # new window / default session, personal profile
          #   browser-default <url>              # tab at url, personal profile
          #   browser-default <profile> <url>    # explicit profile (personal/work)
          if [[ $# -ge 2 ]]; then
            profile="''${1,,}"
            url="$2"
            exec tyler --profile="$profile" "$url"
          elif [[ $# -eq 1 ]]; then
            exec tyler --profile=${if config.my.role.isWork then "work" else "personal"} "$1"
          else
            exec tyler --profile=${if config.my.role.isWork then "work" else "personal"}
          fi
        ''
      else
        ''
          #!/usr/bin/env bash
          set -euo pipefail

          # Usage:
          #   browser-default                    # new tab, Personal profile
          #   browser-default <url>              # tab at url, Personal profile
          #   browser-default <profile> <url>    # explicit profile (Personal/Work)
          if [[ $# -ge 2 ]]; then
            profile="$1"
            url="$2"
            exec brave --profile-directory="$profile" "$url"
          elif [[ $# -eq 1 ]]; then
            exec brave --profile-directory=${if config.my.role.isWork then "Work" else "Personal"} "$1"
          else
            exec brave --profile-directory=${
              if config.my.role.isWork then "Work" else "Personal"
            } brave://newtab/
          fi
        ''
    ))
  ];
}
