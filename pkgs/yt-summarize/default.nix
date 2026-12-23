{
  lib,
  buildGoModule,
  makeWrapper,
  yt-dlp,
  ffmpeg,
  whisper-cpp,
}:

buildGoModule {
  pname = "yt-summarize";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  doCheck = true;
  nativeBuildInputs = [ makeWrapper ];
  postInstall = ''
    wrapProgram "$out/bin/yt-summarize" \
      --prefix PATH : ${
        lib.makeBinPath [
          yt-dlp
          ffmpeg
          whisper-cpp
        ]
      }
  '';
  meta = {
    description = "Summarize YouTube and local videos using local llama-server (video_url / keyframes + transcript)";
    mainProgram = "yt-summarize";
    platforms = lib.platforms.linux;
  };
}
