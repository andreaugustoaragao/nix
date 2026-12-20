package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
	"time"
)

func run() error {
	host, _ := os.Hostname()
	if os.Getuid() != 0 || host != "workstation" {
		return fmt.Errorf("Authenticate locally on workstation to read worker identities")
	}
	conn, err := net.DialTimeout("unix", "/run/workstation-worker/guest-agent.sock", 10*time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))
	r := bufio.NewReader(conn)

	request := func(cmd string, args map[string]any) (map[string]any, error) {
		msg := map[string]any{"execute": cmd}
		if args != nil {
			msg["arguments"] = args
		}
		b, err := json.Marshal(msg)
		if err != nil {
			return nil, err
		}
		if _, err := conn.Write(append(b, '\n')); err != nil {
			return nil, err
		}
		line, err := r.ReadBytes('\n')
		if err != nil {
			return nil, err
		}
		var resp struct {
			Return map[string]any `json:"return"`
			Error  any            `json:"error"`
		}
		if err := json.Unmarshal(line, &resp); err != nil {
			return nil, err
		}
		if resp.Error != nil {
			return nil, fmt.Errorf("%v", resp.Error)
		}
		return resp.Return, nil
	}

	if _, err := request("guest-sync", map[string]any{"id": 7632}); err != nil {
		return err
	}
	proc, err := request("guest-exec", map[string]any{
		"path":           "/run/current-system/sw/bin/cat",
		"arg":            []string{"/etc/workstation-worker/public-identities.json"},
		"capture-output": true,
	})
	if err != nil {
		return err
	}
	pid := proc["pid"]
	deadline := time.Now().Add(30 * time.Second)
	for {
		status, err := request("guest-exec-status", map[string]any{"pid": pid})
		if err != nil {
			return err
		}
		if exited, _ := status["exited"].(bool); exited {
			code, _ := status["exitcode"].(float64)
			if int(code) != 0 {
				return fmt.Errorf("Guest identity setup has not finished")
			}
			outB64, _ := status["out-data"].(string)
			raw, err := base64.StdEncoding.DecodeString(outB64)
			if err != nil {
				return err
			}
			var value map[string]string
			if err := json.Unmarshal(raw, &value); err != nil {
				return err
			}
			if len(value) != 3 || value["ssh"] == "" || value["age"] == "" || value["cache"] == "" {
				return fmt.Errorf("Invalid public identity response")
			}
			if !strings.HasPrefix(value["ssh"], "ssh-ed25519 ") || !strings.HasPrefix(value["age"], "age1") || !strings.HasPrefix(value["cache"], "workstation-worker-1:") {
				return fmt.Errorf("Unexpected worker public key format")
			}
			out, _ := json.MarshalIndent(value, "", "  ")
			fmt.Println(string(out))
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("Guest identity query timed out")
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
