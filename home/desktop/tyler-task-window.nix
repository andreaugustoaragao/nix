{ pkgs }:
pkgs.runCommand "tyler-task-window"
  {
    nativeBuildInputs = [
      pkgs.go
      pkgs.makeWrapper
    ];
  }
  ''
    export GOCACHE="$TMPDIR/go-cache"
    cp ${./tyler-task-window.go} window.go
    cp ${./tyler-task-window_test.go} window_test.go
    go test window.go window_test.go
    mkdir -p "$out/bin"
    go build -trimpath -o "$out/bin/tyler-task-window" window.go
    wrapProgram "$out/bin/tyler-task-window" \
      --prefix PATH : ${
        pkgs.lib.makeBinPath [
          pkgs.hyprland
          pkgs.fuzzel
        ]
      }
  ''
