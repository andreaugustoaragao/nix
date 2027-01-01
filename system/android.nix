_:

{
  # Systemd's 70-uaccess.rules already tags standard ADB/Fastboot USB devices
  # (ID_USB_INTERFACES *:dc0201:*|*:ff4201:*|*:ff4203:*) with uaccess for the
  # active local seat. These rules additionally grant GROUP="adbusers",
  # MODE="0660" on the usb_device node (/dev/bus/usb/...) for headless/SSH
  # access and cover common Android OEM vendor IDs in bootloader/fastboot
  # modes.
  services.udev.extraRules = ''
    # Generic ADB DbC (dc/02/01), ADB (ff/42/01), and Fastboot (ff/42/03)
    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ENV{ID_USB_INTERFACES}=="*:dc0201:*|*:ff4201:*|*:ff4203:*", MODE="0660", GROUP="adbusers", TAG+="uaccess"

    # Common Android vendor IDs (Google, Samsung, OnePlus, Motorola, Xiaomi, Nothing, Sony)
    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="18d1", MODE="0660", GROUP="adbusers", TAG+="uaccess"
    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="04e8", MODE="0660", GROUP="adbusers", TAG+="uaccess"
    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="2a70", MODE="0660", GROUP="adbusers", TAG+="uaccess"
    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="22b8", MODE="0660", GROUP="adbusers", TAG+="uaccess"
    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="2717", MODE="0660", GROUP="adbusers", TAG+="uaccess"
    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="2b4c", MODE="0660", GROUP="adbusers", TAG+="uaccess"
    SUBSYSTEM=="usb", ENV{DEVTYPE}=="usb_device", ATTR{idVendor}=="0fce", MODE="0660", GROUP="adbusers", TAG+="uaccess"
  '';
}
