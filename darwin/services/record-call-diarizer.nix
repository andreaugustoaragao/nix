{
  pkgs,
  inputs,
  owner,
  homePrefix,
  ...
}:

let
  server = inputs.call-recorder.packages.${pkgs.stdenv.hostPlatform.system}.default;
  worker = inputs.call-recorder.packages.${pkgs.stdenv.hostPlatform.system}.record-call-diarizer;
  port = 12018;
  bridgePort = 8083;
  proxy = pkgs.writeShellScript "record-call-diarizer-proxy" ''
    exec ${pkgs.socat}/bin/socat \
      TCP-LISTEN:${toString bridgePort},bind=10.211.55.2,reuseaddr,fork \
      TCP:127.0.0.1:${toString port}
  '';
in
{
  environment.systemPackages = [
    worker
    (pkgs.writeShellScriptBin "record-call-diarizer-health" ''
      exec ${pkgs.curl}/bin/curl --fail --silent --show-error \
        http://127.0.0.1:${toString port}/health
    '')
    (pkgs.writeShellScriptBin "record-call-diarizer-logs" ''
      exec ${pkgs.coreutils}/bin/tail -F \
        /tmp/record-call-diarizer.out /tmp/record-call-diarizer.err \
        /tmp/record-call-diarizer-proxy.err
    '')
  ];

  launchd.user.agents = {
    record-call-diarizer.serviceConfig = {
      Label = "net.faragao.record-call-diarizer";
      ProgramArguments = [
        "${server}/bin/call-recorder"
        "serve"
        "--bind"
        "127.0.0.1:${toString port}"
        "--diarizer-worker"
        "${worker}/bin/record-call-diarizer"
      ];
      EnvironmentVariables = {
        RECORD_CALL_DIARIZER_MODEL_DIR = "${homePrefix}/${owner.name}/.cache/record-call-diarizer/models";
        # Use Apple Silicon's dedicated Neural Engine (ANE) + CPU so diarization
        # runs faster while keeping the Metal GPU completely free for Whisper.
        RECORD_CALL_DIARIZER_COMPUTE_UNITS = "cpuAndNeuralEngine";
      };
      RunAtLoad = true;
      KeepAlive = true;
      Nice = 10;
      ProcessType = "Background";
      ThrottleInterval = 30;
      StandardOutPath = "/tmp/record-call-diarizer.out";
      StandardErrorPath = "/tmp/record-call-diarizer.err";
    };
    record-call-diarizer-proxy.serviceConfig = {
      Label = "net.faragao.record-call-diarizer-proxy";
      ProgramArguments = [ "${proxy}" ];
      RunAtLoad = true;
      KeepAlive = true;
      ProcessType = "Background";
      ThrottleInterval = 30;
      StandardOutPath = "/tmp/record-call-diarizer-proxy.out";
      StandardErrorPath = "/tmp/record-call-diarizer-proxy.err";
    };
  };
}
