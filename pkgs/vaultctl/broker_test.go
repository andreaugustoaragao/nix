package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/sys/unix"
)

const testID = "11111111-1111-4111-8111-111111111111"
const testFolder = "22222222-2222-4222-8222-222222222222"

func TestScopeAndMutation(t *testing.T) {
	secret := rand.Text()
	row := object{"id": testID, "name": "kept", "type": 1, "folderId": testFolder, "notes": secret, "fields": []any{object{"type": 1, "value": secret}}, "login": object{"totp": secret, "password": secret}}
	approved := false
	writes := 0
	v := vault{folder: testFolder, confirm: func(string) bool { return approved }, run: func(in []byte, args ...string) ([]byte, error) {
		switch args[0] {
		case "sync":
			return nil, nil
		case "list":
			return json.Marshal([]object{row, {"id": testFolder, "type": 1, "folderId": testID, "name": "other"}, {"id": testFolder, "type": 1, "folderId": testFolder, "organizationId": testID, "name": "shared"}})
		case "edit":
			writes++
			b, e := base64.StdEncoding.DecodeString(string(in))
			if e != nil {
				t.Fatal(e)
			}
			if !bytes.Contains(b, []byte(secret)) || !bytes.Contains(b, []byte(`"totp"`)) || !bytes.Contains(b, []byte(`"fields"`)) {
				t.Fatal("full record was not preserved")
			}
			return json.Marshal(row)
		}
		return nil, errors.New("unexpected call")
	}}
	for _, r := range []request{{Op: "update", ID: testID, Name: "refused"}, {Op: "trash", ID: testFolder}, {Op: "update", ID: "--help", Name: "invalid"}, {Op: "read-password", ID: testID}} {
		if _, e := v.handle(r, nil); e == nil {
			t.Fatal("unauthorized request accepted")
		}
	}
	if writes != 0 {
		t.Fatal("mutation before approval")
	}
	approved = true
	r, e := v.handle(request{Op: "update", ID: testID, Name: "updated"}, nil)
	if e != nil || writes != 1 {
		t.Fatal("edit failed", e)
	}
	data, _ := json.Marshal(r)
	if bytes.Contains(data, []byte(secret)) {
		t.Fatal("secret in receipt")
	}
	r, e = v.handle(request{Op: "search"}, nil)
	if e != nil || len(r.Items) != 1 || r.Items[0].ID != testID {
		t.Fatal("scope failure")
	}
}
func testTTY(t *testing.T) (*os.File, string, *os.File) {
	t.Helper()
	fd, e := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if e != nil {
		t.Fatal(e)
	}
	master := os.NewFile(uintptr(fd), "test-master")
	t.Cleanup(func() { master.Close() })
	if e = unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0); e != nil {
		t.Fatal(e)
	}
	n, e := unix.IoctlGetInt(fd, unix.TIOCGPTN)
	if e != nil {
		t.Fatal(e)
	}
	path := "/dev/pts/" + strconv.Itoa(n)
	fd, e = unix.Open(path, unix.O_RDWR|unix.O_NONBLOCK|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	if e != nil {
		t.Fatal(e)
	}
	file := os.NewFile(uintptr(fd), path)
	t.Cleanup(func() { file.Close() })
	if e = file.Chmod(0600); e != nil {
		t.Fatal(e)
	}
	return file, path, master
}
func TestSSHBoundary(t *testing.T) {
	password := rand.Text()
	row := object{"id": testID, "name": "test", "type": 1, "folderId": testFolder, "login": object{"password": password}}
	v := vault{folder: testFolder, run: func(_ []byte, args ...string) ([]byte, error) {
		if args[0] == "sync" {
			return nil, nil
		}
		return json.Marshal([]object{row})
	}, confirm: func(string) bool { return true }}
	exerciseSSH(t, v, testID, password)
}

func exerciseSSH(t *testing.T, v vault, id, password string) {
	t.Helper()
	_, key, e := ed25519.GenerateKey(rand.Reader)
	if e != nil {
		t.Fatal(e)
	}
	signer, e := ssh.NewSignerFromKey(key)
	if e != nil {
		t.Fatal(e)
	}
	var authCalls atomic.Int32
	sshd := &ssh.ServerConfig{PasswordCallback: func(m ssh.ConnMetadata, p []byte) (*ssh.Permissions, error) {
		authCalls.Add(1)
		if m.User() != "fixture" || string(p) != password {
			return nil, denied
		}
		return nil, nil
	}}
	sshd.AddHostKey(signer)
	l, e := net.Listen("tcp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer l.Close()
	tty, path, master := testTTY(t)
	herdr := os.Getenv("VAULTCTL_TEST_HERDR_PANE") == "1"
	go func() {
		for {
			conn, e := l.Accept()
			if e != nil {
				return
			}
			go func() {
				defer conn.Close()
				sc, channels, reqs, e := ssh.NewServerConn(conn, sshd)
				if e != nil {
					return
				}
				defer sc.Close()
				go ssh.DiscardRequests(reqs)
				for ch := range channels {
					session, r, e := ch.Accept()
					if e != nil {
						return
					}
					for req := range r {
						switch req.Type {
						case "pty-req":
							req.Reply(true, nil)
						case "shell":
							req.Reply(true, nil)
							io.WriteString(session, "Disposable SSH login verified\r\n")
							io.WriteString(session, "Type status to finish the disposable session\r\n")
							conn.SetDeadline(time.Now().Add(time.Minute))
							if !herdr {
								io.WriteString(master, "status\r")
							}
							var input [7]byte
							_, err := io.ReadFull(session, input[:])
							code := uint32(1)
							if err == nil && strings.TrimSpace(string(input[:])) == "status" {
								code = 0
								io.WriteString(session, "Fixture status OK\r\n")
							}
							session.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{code}))
							session.Close()
						default:
							req.Reply(false, nil)
						}
					}
				}
			}()
		}
	}()
	if herdr {
		if os.Getenv("HC_TERMINAL_ID") == "" {
			t.Fatal("Herdr pane required")
		}
		tty, e = ttyFD()
		if e != nil {
			t.Fatal(e)
		}
		defer tty.Close()
		path = tty.Name()
	}
	d := destination{id, l.Addr().String(), "fixture", string(ssh.MarshalAuthorizedKey(signer.PublicKey())), path}
	target, e := pin(d, uint32(os.Getuid()))
	if e != nil {
		t.Fatal(e)
	}
	defer target.anchor.Close()
	other, _, _ := testTTY(t)
	if target.matches(other) {
		t.Fatal("accepted another terminal")
	}
	_, wrongKey, _ := ed25519.GenerateKey(rand.Reader)
	wrong, _ := ssh.NewSignerFromKey(wrongKey)
	bad := *target
	bad.key = wrong.PublicKey()
	r := request{Op: "ssh", ID: id}
	var beforeApproval func(*net.UnixConn)
	run := func(binding *binding, uid uint32, terminal *os.File) error {
		t.Helper()
		path := filepath.Join(t.TempDir(), "sock")
		ln, e := net.ListenUnix("unixpacket", &net.UnixAddr{Name: path, Net: "unixpacket"})
		if e != nil {
			t.Fatal(e)
		}
		defer ln.Close()
		c, e := net.DialUnix("unixpacket", nil, ln.Addr().(*net.UnixAddr))
		if e != nil {
			t.Fatal(e)
		}
		defer c.Close()
		s, e := ln.AcceptUnix()
		if e != nil {
			t.Fatal(e)
		}
		defer s.Close()
		data, _ := json.Marshal(r)
		_, _, e = c.WriteMsgUnix(data, unix.UnixRights(int(terminal.Fd())), nil)
		if e != nil {
			t.Fatal(e)
		}
		requestVault := v
		if beforeApproval != nil {
			requestVault.confirm = func(string) bool { beforeApproval(c); return true }
		}
		_, e = dispatch(context.Background(), s, uid, requestVault, binding, nil)
		return e
	}
	uid := uint32(os.Getuid())
	if e = run(target, uid+1, tty); e == nil {
		t.Fatal("accepted incorrect UID")
	}
	if e = run(target, uid, other); e == nil {
		t.Fatal("accepted unapproved pane")
	}
	if e = run(&bad, uid, tty); e == nil || !strings.Contains(e.Error(), "verification") {
		t.Fatalf("unexpected wrong-host result: %v", e)
	}
	beforeApproval = func(c *net.UnixConn) { c.Close() }
	if e = run(target, uid, tty); e == nil {
		t.Fatal("continued after caller disconnected at approval")
	}
	closing, pathClosing, masterClosing := testTTY(t)
	closingDest := d
	closingDest.PaneTTY = pathClosing
	closingTarget, e := pin(closingDest, uid)
	if e != nil {
		t.Fatal(e)
	}
	defer closingTarget.anchor.Close()
	beforeApproval = func(*net.UnixConn) { masterClosing.Close() }
	if e = run(closingTarget, uid, closing); e == nil {
		t.Fatal("continued after pane closed at approval")
	}
	beforeApproval = nil
	if authCalls.Load() != 0 {
		t.Fatal("credential delivered before host-key validation")
	}
	if e = run(target, uid, tty); e != nil {
		t.Fatal(e)
	}
	if authCalls.Load() != 1 {
		t.Fatal("authorized SSH authentication missing")
	}
}

func TestConsentDoesNotFollowMovedItem(t *testing.T) {
	reads := 0
	v := vault{folder: testFolder, confirm: func(string) bool { return true }, run: func(_ []byte, args ...string) ([]byte, error) {
		switch args[0] {
		case "sync":
			return nil, nil
		case "list":
			reads++
			folder := testFolder
			if reads > 1 {
				folder = testID
			}
			return json.Marshal([]object{{"id": testID, "folderId": folder, "type": 1, "name": "original", "login": object{}}})
		default:
			t.Fatal("write attempted after folder membership changed")
		}
		return nil, nil
	}}
	if _, e := v.handle(request{Op: "trash", ID: testID}, nil); e == nil {
		t.Fatal("moved item accepted")
	}
}
