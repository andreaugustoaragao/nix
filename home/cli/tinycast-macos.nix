{ config, ... }:

# Keep Tinycast (installed via Homebrew cask in machines.toml) running across
# logins, crashes, and Homebrew cask upgrades. Mirrors gridshot-macos.nix.
let
  homeDir = config.home.homeDirectory;
in
{
  launchd.agents.tinycast = {
    enable = true;
    config = {
      Label = "org.nix-home.tinycast";
      ProgramArguments = [ "/Applications/Tinycast.app/Contents/MacOS/Tinycast" ];
      RunAtLoad = true;
      KeepAlive = true;
      ThrottleInterval = 5;
      ProcessType = "Interactive";
      LimitLoadToSessionType = "Aqua";
      StandardOutPath = "${homeDir}/Library/Logs/tinycast.log";
      StandardErrorPath = "${homeDir}/Library/Logs/tinycast.log";
    };
  };
}
