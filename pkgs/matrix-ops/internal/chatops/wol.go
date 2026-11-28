package chatops

import (
	"fmt"
	"net"

	"faragao.net/matrix-ops/internal/config"
)

// BuildMagicPacket constructs a 102-byte Wake-on-LAN frame (6x 0xFF followed by 16x MAC).
func BuildMagicPacket(macStr string) ([]byte, error) {
	hw, err := net.ParseMAC(macStr)
	if err != nil {
		return nil, fmt.Errorf("invalid MAC %q: %w", macStr, err)
	}
	if len(hw) != 6 {
		return nil, fmt.Errorf("MAC %q is %d bytes, want 6-byte Ethernet MAC", macStr, len(hw))
	}
	pkt := make([]byte, 102)
	for i := 0; i < 6; i++ {
		pkt[i] = 0xff
	}
	for i := 0; i < 16; i++ {
		copy(pkt[6+i*6:], hw)
	}
	return pkt, nil
}

// SendWoL sends the UDP magic packet to all configured broadcast addresses for target.
func SendWoL(target config.WoLTarget) ([]string, error) {
	pkt, err := BuildMagicPacket(target.MAC)
	if err != nil {
		return nil, err
	}
	var sent []string
	var lastErr error
	for _, dst := range target.Broadcasts {
		conn, err := net.Dial("udp4", dst)
		if err != nil {
			lastErr = err
			continue
		}
		_, wErr := conn.Write(pkt)
		_ = conn.Close()
		if wErr != nil {
			lastErr = wErr
			continue
		}
		sent = append(sent, dst)
	}
	if len(sent) == 0 {
		if lastErr == nil {
			lastErr = fmt.Errorf("no broadcast addresses configured for %s", target.Name)
		}
		return nil, lastErr
	}
	return sent, nil
}
