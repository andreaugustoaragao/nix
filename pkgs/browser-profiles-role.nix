{
  isDualWorkstation ? false,
  isWork ? true,
}:
let
  base = import ./browser-profiles.nix;
in
if isDualWorkstation && isWork then
  base
  // {
    development = base.development // {
      port = 9334;
    };
  }
else if !isWork then
  {
    inherit (base) development;
  }
else
  base
