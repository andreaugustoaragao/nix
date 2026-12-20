package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"time"
)

func powerdown(sockPath string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	conn, err := net.DialTimeout("unix", sockPath, timeout)
	if err != nil {
		return err
	}
	defer conn.Close()

	reader := bufio.NewReader(conn)
	receive := func() (map[string]any, error) {
		_ = conn.SetReadDeadline(deadline)
		line, err := reader.ReadBytes('\n')
		if err != nil {
			if len(line) == 0 {
				return nil, nil
			}
			return nil, err
		}
		var msg map[string]any
		if err := json.Unmarshal(line, &msg); err != nil {
			return nil, err
		}
		return msg, nil
	}

	command := func(name string) error {
		payload, err := json.Marshal(map[string]string{"execute": name, "id": name})
		if err != nil {
			return err
		}
		_ = conn.SetWriteDeadline(deadline)
		if _, err := conn.Write(append(payload, '\n')); err != nil {
			return err
		}
		for {
			reply, err := receive()
			if err != nil {
				return err
			}
			if reply == nil {
				return fmt.Errorf("QEMU disconnected before accepting shutdown")
			}
			if id, _ := reply["id"].(string); id == name {
				if errVal, ok := reply["error"]; ok {
					return fmt.Errorf("%v", errVal)
				}
				return nil
			}
		}
	}

	if _, err := receive(); err != nil {
		return err
	}
	if err := command("qmp_capabilities"); err != nil {
		return err
	}
	if err := command("system_powerdown"); err != nil {
		return err
	}
	for {
		msg, err := receive()
		if err != nil {
			return err
		}
		if msg == nil {
			return nil
		}
	}
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: qemu-powerdown <qmp.sock>")
		os.Exit(2)
	}
	if err := powerdown(os.Args[1], 120*time.Second); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
