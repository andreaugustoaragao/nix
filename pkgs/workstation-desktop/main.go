package main

import (
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"time"
)

func run() int {
	viewOnly := flag.Bool("view-only", false, "view-only VNC session")
	flag.Parse()

	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		fmt.Fprintln(os.Stderr, "Run this command in your local desktop session")
		return 2
	}
	if err := exec.Command("ssh", "-o", "BatchMode=yes", "workstation-worker",
		"systemctl --user is-active --quiet worker-desktop-view.service").Run(); err != nil {
		fmt.Fprintf(os.Stderr, "worker-desktop-view.service is not active: %v\n", err)
		return 1
	}

	tmpDir, err := os.MkdirTemp(runtime, "worker-desktop-*")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer os.RemoveAll(tmpDir)

	sock := filepath.Join(tmpDir, "view.sock")
	tunnel := exec.Command("ssh", "-T", "-N",
		"-o", "BatchMode=yes",
		"-o", "ExitOnForwardFailure=yes",
		"-o", "ControlMaster=no",
		"-o", "ControlPath=none",
		"-L", sock+":127.0.0.1:5900",
		"workstation-worker",
	)
	if err := tunnel.Start(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer func() {
		_ = tunnel.Process.Signal(os.Interrupt)
		done := make(chan error, 1)
		go func() { done <- tunnel.Wait() }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			_ = tunnel.Process.Kill()
			<-done
		}
	}()

	deadline := time.Now().Add(20 * time.Second)
	for {
		if _, err := os.Stat(sock); err == nil {
			break
		}
		if time.Now().After(deadline) {
			fmt.Fprintln(os.Stderr, "The SSH desktop tunnel did not become ready")
			return 1
		}
		time.Sleep(100 * time.Millisecond)
	}

	vo := 0
	if *viewOnly {
		vo = 1
	}
	vnc := exec.Command("vncviewer",
		"-AcceptClipboard=0",
		"-SendClipboard=0",
		"-SendPrimary=0",
		"-SetPrimary=0",
		"-ViewOnly="+strconv.Itoa(vo),
		sock,
	)
	vnc.Stdin = os.Stdin
	vnc.Stdout = os.Stdout
	vnc.Stderr = os.Stderr
	if err := vnc.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return ee.ExitCode()
		}
		return 1
	}
	return 0
}

func main() {
	os.Exit(run())
}
