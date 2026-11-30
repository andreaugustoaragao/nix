package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestConfirmationRequiresFreshLine(t *testing.T) {
	tty, _, master := testTTY(t)
	op := operator{tty, uint32(os.Getuid()), func() {}}
	restore, err := op.quiet()
	if err != nil {
		t.Fatal(err)
	}
	defer restore()
	if _, err := io.WriteString(master, "yes\n"); err != nil {
		t.Fatal(err)
	}
	result := make(chan bool, 1)
	go func() { result <- op.confirm("fixture") }()
	// Observe the prompt before supplying the actual operator decision.
	var seen bytes.Buffer
	end := time.Now().Add(2 * time.Second)
	for !strings.Contains(seen.String(), "Type yes to approve: ") {
		fds := []unix.PollFd{{Fd: int32(master.Fd()), Events: unix.POLLIN}}
		if n, e := unix.Poll(fds, 100); e != nil || time.Now().After(end) {
			t.Fatal("missing prompt")
		} else if n == 0 {
			continue
		}
		var buf [128]byte
		n, e := master.Read(buf[:])
		if e != nil {
			t.Fatal(e)
		}
		seen.Write(buf[:n])
	}
	io.WriteString(master, "no\r")
	select {
	case approved := <-result:
		if approved {
			t.Fatal("stale input authorized request")
		}
	case <-time.After(time.Second):
		t.Fatal("confirmation failed to read a CR-terminated answer")
	}
}

func TestSSHRechecksApprovedRecord(t *testing.T) {
	for _, change := range []string{"folder", "deleted", "password", "reprompt"} {
		t.Run(change, func(t *testing.T) {
			approved := false
			v := vault{folder: testFolder, confirm: func(string) bool { approved = true; return true }, run: func(_ []byte, args ...string) ([]byte, error) {
				if args[0] == "sync" {
					return nil, nil
				}
				row := object{"id": testID, "folderId": testFolder, "type": 1, "login": object{"password": "fixture"}}
				if approved {
					switch change {
					case "folder":
						row["folderId"] = testID
					case "deleted":
						row["deletedDate"] = "today"
					case "password":
						row["login"] = object{"password": "changed"}
					case "reprompt":
						row["reprompt"] = 1
					}
				}
				return json.Marshal([]object{row})
			}}
			r, e := v.handle(request{Op: "ssh", ID: testID}, func(object) error { t.Fatal("used stale authorization"); return nil })
			if !approved || e == nil || r.OK {
				t.Fatal("stale SSH request was not rejected")
			}
		})
	}
}

func TestPolicyRejectsUnsafeConfiguration(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("broker refuses root")
	}
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "policy.json")
	write := func(p policy) error {
		t.Helper()
		data, _ := json.Marshal(p)
		if e := os.WriteFile(path, data, 0600); e != nil {
			t.Fatal(e)
		}
		_, e := readPolicy(path)
		return e
	}
	base := policy{AgentUID: uint32(os.Getuid() + 1), FolderID: testFolder, AccountID: testID, ServerURL: "https://vault.example.invalid", Socket: filepath.Join(dir, "agent.sock"), AppData: dir, BW: path}
	// Nix builds may place TMPDIR below a build-user-writable sandbox root.
	// Exercise the full ancestor walk only when this is a trusted test directory.
	if !protected(dir) {
		t.Skip("test directory ancestry outside broker policy")
	}
	if e := write(base); e != nil {
		t.Fatal(e)
	}
	for _, uid := range []uint32{0, 65534, ^uint32(0), uint32(os.Getuid())} {
		p := base
		p.AgentUID = uid
		if write(p) == nil {
			t.Fatal("accepted reserved UID")
		}
	}
	if validUID(42424, 42424) {
		t.Fatal("accepted configured overflow UID")
	}
	for _, sock := range []string{"agent.sock", dir + "/../" + filepath.Base(dir) + "/sock"} {
		p := base
		p.Socket = sock
		if write(p) == nil {
			t.Fatal("accepted noncanonical socket")
		}
	}
	for _, url := range []string{"", "http://example.invalid", "https://user@example.invalid"} {
		p := base
		p.ServerURL = url
		if write(p) == nil {
			t.Fatal("accepted invalid server URL")
		}
	}
	p := base
	p.CACert = dir
	if write(p) == nil {
		t.Fatal("accepted non-file CA")
	}
}

func TestPaneEnrollment(t *testing.T) {
	tty, path, master := testTTY(t)
	d := destination{testID, "127.0.0.1:22", "fixture", "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", path}
	uid := uint32(os.Getuid())
	if b, e := pin(d, uid+1); e == nil {
		b.anchor.Close()
		t.Fatal("accepted wrong owner")
	}
	if e := tty.Chmod(0660); e != nil {
		t.Fatal(e)
	}
	b, e := pin(d, uid)
	if e != nil {
		t.Fatal(e)
	}
	defer b.anchor.Close()
	if !b.matches(tty) {
		t.Fatal("enrolled pane did not match")
	}
	if e = withFD(b.anchor, func(fd int) error {
		flags, e := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0)
		if e != nil || flags&unix.O_ACCMODE != unix.O_RDWR || flags&unix.O_NONBLOCK == 0 {
			return denied
		}
		return nil
	}); e != nil {
		t.Fatal("broker requires private nonblocking read/write descriptor")
	}
	if e = tty.Chmod(0664); e != nil {
		t.Fatal(e)
	}
	if b.matches(tty) {
		t.Fatal("accepted changed access permissions")
	}
	if other, e := pin(d, uid); e == nil {
		other.anchor.Close()
		t.Fatal("enrolled world-readable tty")
	}
	if e = tty.Chmod(0660); e != nil {
		t.Fatal(e)
	}
	master.Close()
	if b.matches(tty) {
		t.Fatal("accepted closed pane")
	}
}
func TestSyncThrottleHonorsCancellation(t *testing.T) {
	calls := 0
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	run := throttleSync(ctx, func([]byte, ...string) ([]byte, error) { calls++; return nil, nil }, time.Hour)
	run(nil, "sync")
	cancel()
	if _, err := run(nil, "sync"); !errors.Is(err, context.Canceled) || calls != 1 {
		t.Fatal("repeated sync ignored throttle or cancellation")
	}
}
func TestWhitespaceUpdateAndFailedReceipt(t *testing.T) {
	if (request{Op: "update", ID: testID, Name: "  "}).valid() {
		t.Fatal("whitespace-only rename accepted")
	}
	v := vault{folder: testFolder, confirm: func(string) bool { return true }, run: func(_ []byte, args ...string) ([]byte, error) {
		if args[0] == "delete" {
			return nil, backendError
		}
		if args[0] == "list" {
			return json.Marshal([]object{{"id": testID, "folderId": testFolder, "type": 1}})
		}
		return nil, nil
	}}
	result, e := v.handle(request{Op: "trash", ID: testID}, nil)
	if e == nil || result.OK {
		t.Fatal("successful receipt on failed deletion")
	}
}
