{ pkgs }:
pkgs.writeShellScript "retire-hm-backups" ''
  set -eu
  umask 077
  root_dir=$1
  archive_root=$2
  [ -d "$root_dir" ] || exit 0
  for old in "$root_dir"/*.hm-backup; do
    [ -e "$old" ] || [ -L "$old" ] || continue
    canonical=''${old%.hm-backup}
    name=$(${pkgs.coreutils}/bin/basename -- "$canonical")
    retire=0
    if [ -L "$canonical" ]; then
      case "$(${pkgs.coreutils}/bin/readlink -f "$canonical")" in
        /nix/store/*) retire=1 ;;
      esac
    elif [ ! -e "$canonical" ]; then
      retire=1
    fi
    if [ "$retire" -eq 1 ]; then
      parent="$archive_root/$name"
      ${pkgs.coreutils}/bin/install -d -m 0700 "$parent"
      archived=$(${pkgs.coreutils}/bin/mktemp -d "$parent/backup.XXXXXX")
      ${pkgs.coreutils}/bin/mv -- "$old" "$archived/backup"
    fi
  done
''
