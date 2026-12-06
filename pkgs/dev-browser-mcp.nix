{
  lib,
  browser-task,
  writeShellApplication,
}:

writeShellApplication {
  name = "dev-browser-mcp";
  text = ''
    exec ${lib.getExe browser-task} "$@" mcp
  '';
  passthru.tests = browser-task.tests;
  meta.description = "Native browser-task MCP server";
}
