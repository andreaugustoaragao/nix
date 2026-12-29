{
  lib,
  pkgs,
  isServer ? false,
  isBuildWorker ? false,
  ...
}:

let
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  mixAudio = pkgs.callPackage ../../pkgs/avaya-infinity-video-mix-audio.nix { };

  skillSrc = builtins.path {
    name = "avaya-infinity-video-skill-src";
    path = ./avaya-infinity-video;
  };

  avayaInfinityVideoSkill = explicitSkill.build {
    name = "avaya-infinity-video";
    src = skillSrc;
    extraInstall = ''ln -s ${lib.getExe mixAudio} "$out/scripts/mix-audio"'';
  };

  installRuntime = !isBuildWorker && !isServer;

  chromiumExecutable =
    if pkgs.stdenv.hostPlatform.isLinux then
      "${pkgs.chromium}/bin/chromium"
    else
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

  mixAudioBin = pkgs.writeShellApplication {
    name = "avaya-infinity-video-mix-audio";
    runtimeInputs = [
      pkgs.ffmpeg
      pkgs.whisper-cpp
    ];
    text = ''
      export FFMPEG="''${FFMPEG:-${pkgs.ffmpeg}/bin/ffmpeg}"
      export FFPROBE="''${FFPROBE:-${pkgs.ffmpeg}/bin/ffprobe}"
      export WHISPER_CLI="''${WHISPER_CLI:-${pkgs.whisper-cpp}/bin/whisper-cli}"
      export AVAYA_VIDEO_DEFAULT_MUSIC="''${AVAYA_VIDEO_DEFAULT_MUSIC:-${avayaInfinityVideoSkill}/assets/audio/default-instrumental-v2-5.mp3}"
      exec ${lib.getExe mixAudio} "$@"
    '';
  };

  mkNodeScript =
    name: script:
    pkgs.writeShellApplication {
      inherit name;
      runtimeInputs = [
        pkgs.nodejs_22
        pkgs.ffmpeg
      ];
      text = ''
        export PLAYWRIGHT_MODULE="''${PLAYWRIGHT_MODULE:-${pkgs.playwright-driver}/index.mjs}"
        export CHROMIUM_EXECUTABLE="''${CHROMIUM_EXECUTABLE:-${chromiumExecutable}}"
        export FFMPEG="''${FFMPEG:-${pkgs.ffmpeg}/bin/ffmpeg}"
        export FFPROBE="''${FFPROBE:-${pkgs.ffmpeg}/bin/ffprobe}"
        exec ${pkgs.nodejs_22}/bin/node "${avayaInfinityVideoSkill}/scripts/${script}" "$@"
      '';
    };

  preflightBin = mkNodeScript "avaya-infinity-video-preflight" "preflight_qa.mjs";
  renderBin = mkNodeScript "avaya-infinity-video-render" "render.mjs";
  renderFastBin = mkNodeScript "avaya-infinity-video-render-fast" "render_fast.mjs";
in
{
  home.packages = lib.optionals installRuntime [
    mixAudioBin
    preflightBin
    renderBin
    renderFastBin
  ];

  home.sessionVariables = lib.optionalAttrs installRuntime {
    PLAYWRIGHT_MODULE = lib.mkDefault "${pkgs.playwright-driver}/index.mjs";
    CHROMIUM_EXECUTABLE = lib.mkDefault chromiumExecutable;
    AVAYA_VIDEO_DEFAULT_MUSIC = lib.mkDefault "${avayaInfinityVideoSkill}/assets/audio/default-instrumental-v2-5.mp3";
  };

  # Explicit-only across OMP, Codex, Pi (.agents/skills) and Cursor (.cursor/skills).
  # Gated with `installRuntime` so build-worker and server hosts do not advertise
  # a skill whose FFmpeg/Chromium runtime wrappers are intentionally omitted.
  home.file = lib.optionalAttrs installRuntime (
    explicitSkill.files "avaya-infinity-video" avayaInfinityVideoSkill { }
  );
}
