# Workstation storage migration stage & block device UUIDs.
# Updated by workstation-encrypt-migrate.
{
  my.workstationStorage = {
    stage = "encrypted-full";
    uuids = {
      boot = "39C7-CE42";
      cryptrootLuks = "f8822932-b58e-4a65-b0f7-ded15e9286e6";
      rootFs = "910c8ed9-135b-4d67-bba7-1c974cf6f85b";
      swap = "f91cdeaf-8fce-4db5-9500-772babefd9b3";
      cryptdata1Luks = "abe75c36-b3dc-4fe6-8d34-13a465ca4be0";
      cryptdata2Luks = "da55ed60-d9af-4776-91a7-f90071930dd7";
      mirrorFs = "656dc579-ce79-485d-8197-09da03419915";
    };
  };
}
