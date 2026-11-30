package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Exercise the real client and broker executables as distinct kernel UIDs,
// including no-echo operator entry. The namespace maps the invoking user's
// subordinate UIDs and needs neither root nor permanent workstation accounts.
func TestIsolatedIdentities(t *testing.T) {
	if os.Getenv("VAULTCTL_TEST_IDENTITIES") != "1" {
		t.Skip("opt-in subordinate UID test")
	}
	bw, folder, masterPassword := disposableVault(t)
	ns := []string{"--user", "--map-root-user", "--map-auto"}
	mappings, e := exec.Command("unshare", append(ns, "cat", "/proc/self/uid_map")...).Output()
	if e != nil {
		t.Fatal("subordinate user namespace unavailable")
	}
	var agentUID int
	for line := range strings.SplitSeq(string(mappings), "\n") {
		var first, outer, count int
		if _, e = fmt.Sscan(line, &first, &outer, &count); e == nil && first == 1 && count > 0 {
			agentUID = outer
		}
	}
	if agentUID == 0 {
		t.Fatal("subordinate UID unavailable")
	}
	public, e := os.MkdirTemp("", "vaultctl-agent-test-")
	if e != nil {
		t.Fatal(e)
	}
	defer os.RemoveAll(public)
	if e = os.Chmod(public, 0750); e != nil {
		t.Fatal(e)
	}
	binary := filepath.Join(public, "vaultctl")
	build := exec.Command("go", "build", "-o", binary, ".")
	if e = build.Run(); e != nil {
		t.Fatal("test binary build", e)
	}
	out, e := bw.run(nil, "status")
	var status struct{ UserID, ServerURL string }
	if e != nil || json.Unmarshal(out, &status) != nil {
		t.Fatal("test account status unavailable")
	}
	if _, e = bw.run(nil, "lock"); e != nil {
		t.Fatal("lock test vault")
	}
	p := policy{AgentUID: uint32(agentUID), Socket: filepath.Join(public, "agent.sock"), BW: bw.path, AppData: bw.data, FolderID: folder, AccountID: status.UserID, CACert: bw.caCert, IdleTimeoutSeconds: 45, ServerURL: status.ServerURL}
	policyPath := filepath.Join(bw.home, "policy.json")
	data, _ := json.Marshal(p)
	if e = os.WriteFile(policyPath, data, 0600); e != nil {
		t.Fatal(e)
	}
	tty, path, master := testTTY(t)
	if e = os.Chmod(path, 0600); e != nil {
		t.Fatal(e)
	}
	broker := exec.Command(binary, "serve", policyPath)
	broker.Stdin = tty
	broker.Stdout = tty
	broker.Stderr = tty
	broker.Env = []string{"HOME=" + bw.home}
	broker.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	if e = broker.Start(); e != nil {
		t.Fatal(e)
	}
	defer func() { broker.Process.Kill(); broker.Wait() }()
	secret := rand.Text()
	// Never echo the terminal transcript on a failure, even in the test harness.
	expect := func(marker string) {
		t.Helper()
		var transcript bytes.Buffer
		buf := make([]byte, 256)
		deadline := time.Now().Add(55 * time.Second)
		for !bytes.Contains(transcript.Bytes(), []byte(marker)) {
			fd := int(master.Fd())
			fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
			n, err := unix.Poll(fds, int(time.Until(deadline).Milliseconds()))
			if err != nil || n < 1 || time.Now().After(deadline) {
				t.Fatalf("expected private-terminal prompt %q", marker)
			}
			n, err = unix.Read(fd, buf)
			if err != nil || n < 1 {
				t.Fatal("private terminal closed")
			}
			transcript.Write(buf[:n])
		}
		if bytes.Contains(transcript.Bytes(), []byte(secret)) || bytes.Contains(transcript.Bytes(), []byte(masterPassword)) {
			t.Fatal("private input was echoed")
		}
	}
	expect("Password (hidden): ")
	fmt.Fprintln(master, masterPassword)
	expect("Vault broker ready")
	launch := func(args ...string) *exec.Cmd {
		params := append([]string{}, ns...)
		params = append(params, "setpriv", "--reuid", "1", "--regid", "0", "--clear-groups", "--no-new-privs", "--bounding-set=-all", binary, "-socket", p.Socket)
		return exec.Command("unshare", append(params, args...)...)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	wrong := exec.CommandContext(ctx, binary, "-socket", p.Socket, "search")
	if e = wrong.Run(); e == nil {
		t.Fatal("broker accepted its own UID as agent")
	}
	create := launch("create", "-name", "identity fixture", "-password", "private")
	var response bytes.Buffer
	create.Stdout = &response
	if e = create.Start(); e != nil {
		t.Fatal(e)
	}
	defer create.Process.Kill()
	expect("Type yes to approve: ")
	fmt.Fprintln(master, "yes")
	expect("Password (hidden): ")
	fmt.Fprintln(master, secret)
	if e = create.Wait(); e != nil {
		t.Fatal("agent create failed")
	}
	var result receipt
	if json.Unmarshal(response.Bytes(), &result) != nil || !uuid.MatchString(result.ID) || bytes.Contains(response.Bytes(), []byte(secret)) {
		t.Fatal("unexpected create receipt")
	}
	out, e = launch("search", "identity").Output()
	if e != nil || !bytes.Contains(out, []byte(result.ID)) || bytes.Contains(out, []byte(secret)) {
		t.Fatal("agent search failed")
	}
	// Leave a private prompt idle to exercise automatic lock and terminal restoration.
	change := launch("update", "-password", "private", result.ID)
	if e = change.Start(); e != nil {
		t.Fatal(e)
	}
	defer change.Process.Kill()
	expect("Type yes to approve: ")
	fmt.Fprintln(master, "yes")
	expect("Password (hidden): ")
	if e = broker.Wait(); e != nil {
		t.Fatal("broker shutdown", e)
	}
	if e = change.Wait(); e == nil {
		t.Fatal("interrupted edit succeeded")
	}
	state, e := unix.IoctlGetTermios(int(tty.Fd()), unix.TCGETS)
	if e != nil || state.Lflag&unix.ECHO == 0 {
		t.Fatal("operator terminal echo was not restored")
	}
	out, e = bw.run(nil, "status")
	var locked struct{ Status string }
	if e != nil || json.Unmarshal(out, &locked) != nil || locked.Status != "locked" {
		t.Fatal("broker failed to lock the test vault")
	}
}
