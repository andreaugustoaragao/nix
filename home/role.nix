{
  config,
  lib,
  role ? "work",
  ...
}:

let
  ctx = config.my.role.context;
in
{
  options.my.role = {
    context = lib.mkOption {
      type = lib.types.enum [
        "personal"
        "work"
        "personal-server"
        "work-server"
      ];
      default = if role == "workstation-dual" then "personal" else role;
      description = "Security and credential domain governing this Home Manager user context.";
    };
    isWork = lib.mkOption {
      type = lib.types.bool;
      readOnly = true;
      default = ctx == "work" || ctx == "work-server";
    };
    isPersonal = lib.mkOption {
      type = lib.types.bool;
      readOnly = true;
      default = ctx == "personal" || ctx == "personal-server";
    };
    isServer = lib.mkOption {
      type = lib.types.bool;
      readOnly = true;
      default = ctx == "personal-server" || ctx == "work-server";
    };
    isWorkDesktop = lib.mkOption {
      type = lib.types.bool;
      readOnly = true;
      default = ctx == "work";
    };
    isPersonalDesktop = lib.mkOption {
      type = lib.types.bool;
      readOnly = true;
      default = ctx == "personal";
    };
  };
}
