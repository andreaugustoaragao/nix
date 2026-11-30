package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/sys/unix"
	"golang.org/x/term"
)

type destination struct{ ItemID, Address, User, HostKey, PaneTTY string }
type binding struct {
	destination
	key      ssh.PublicKey
	anchor   *os.File
	agentUID uint32
}

// Keep Go's nonblocking file description and runtime poller intact.
func withFD(f *os.File, fn func(int) error) error {
	raw, err := f.SyscallConn()
	if err != nil {
		return err
	}
	var inner error
	if err = raw.Control(func(fd uintptr) { inner = fn(int(fd)) }); err != nil {
		return err
	}
	return inner
}

func pin(d destination, uid uint32) (*binding, error) {
	key, _, _, rest, err := ssh.ParseAuthorizedKey([]byte(d.HostKey))
	if err != nil || len(bytes.TrimSpace(rest)) != 0 || !uuid.MatchString(d.ItemID) || !plain(d.User) || d.User == "" {
		return nil, denied
	}
	if ap, err := netip.ParseAddrPort(d.Address); err != nil || ap.Port() == 0 || !ptsPath.MatchString(d.PaneTTY) {
		return nil, denied
	}
	anchor, err := os.OpenFile(d.PaneTTY, unix.O_RDWR|unix.O_NONBLOCK|unix.O_NOCTTY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	b := &binding{d, key, anchor, uid}
	if !b.matches(anchor) {
		anchor.Close()
		return nil, denied
	}
	return b, nil
}

func (b *binding) matches(proof *os.File) bool {
	if proof == nil {
		return false
	}
	a, err := b.anchor.Stat()
	if err != nil {
		return false
	}
	p, err := proof.Stat()
	if err != nil || !os.SameFile(a, p) {
		return false
	}
	// Once both descriptors refer to the same inode all security checks and I/O
	// use the broker's open file description. Peer-controlled status flags are immaterial.
	return withFD(b.anchor, func(fd int) error {
		var st unix.Stat_t
		var fs unix.Statfs_t
		if unix.Fstat(fd, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFCHR || st.Uid != b.agentUID || st.Mode&0007 != 0 || !term.IsTerminal(fd) || unix.Fstatfs(fd, &fs) != nil || fs.Type != unix.DEVPTS_SUPER_MAGIC {
			return denied
		}
		fds := []unix.PollFd{{Fd: int32(fd)}}
		if _, err := unix.Poll(fds, 0); err != nil || fds[0].Revents != 0 {
			return denied
		}
		return nil
	}) == nil
}

func (b *binding) label() string {
	return fmt.Sprintf("SSH %q@%q key %s in %s", b.User, b.Address, ssh.FingerprintSHA256(b.key), b.PaneTTY)
}

func (b *binding) login(ctx context.Context, item object, ready func() bool) error {
	fields, _ := item["login"].(map[string]any)
	if !ready() || str(item, "id") != b.ItemID || str(fields, "password") == "" {
		return denied
	}
	// A remote shell may stop consuming input. Observe the enrolled terminal
	// independently of both SSH copy loops so revocation also interrupts blocked I/O.
	ctx, revoke := context.WithCancel(ctx)
	monitorDone := make(chan struct{})
	go func() {
		defer close(monitorDone)
		ticker := time.NewTicker(200 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if !b.matches(b.anchor) {
					revoke()
					return
				}
			}
		}
	}()
	defer func() { revoke(); <-monitorDone }()
	dialer := net.Dialer{Timeout: 8 * time.Second}
	conn, err := dialer.DialContext(ctx, "tcp", b.Address)
	if err != nil {
		return errors.New("SSH connection failed")
	}
	defer conn.Close()
	tty := b.anchor
	expires := time.Now().Add(30 * time.Minute)
	if err = tty.SetDeadline(expires); err != nil {
		return err
	}
	// Join cancellation before resetting the reusable anchor for the next session.
	done := make(chan struct{})
	interrupt := context.AfterFunc(ctx, func() { conn.Close(); tty.SetDeadline(time.Now()); close(done) })
	defer func() {
		if !interrupt() {
			<-done
		}
		tty.SetDeadline(time.Time{})
	}()
	cfg := &ssh.ClientConfig{User: b.User, HostKeyCallback: ssh.FixedHostKey(b.key), Auth: []ssh.AuthMethod{ssh.PasswordCallback(func() (string, error) {
		if ctx.Err() != nil || !ready() {
			return "", denied
		}
		return str(fields, "password"), nil
	})}}
	conn.SetDeadline(time.Now().Add(15 * time.Second))
	sc, channels, requests, err := ssh.NewClientConn(conn, b.Address, cfg)
	if err != nil {
		return errors.New("SSH host verification or authentication failed")
	}
	client := ssh.NewClient(sc, channels, requests)
	defer client.Close()
	conn.SetDeadline(expires)
	session, err := client.NewSession()
	if err != nil {
		return errors.New("SSH session unavailable")
	}
	defer session.Close()
	var w, h int
	if err = withFD(tty, func(fd int) error { var e error; w, h, e = term.GetSize(fd); return e }); err != nil {
		return denied
	}
	if err = session.RequestPty("xterm-256color", h, w, ssh.TerminalModes{}); err != nil {
		return errors.New("SSH PTY unavailable")
	}
	in, err := session.StdinPipe()
	if err != nil {
		return denied
	}
	session.Stdout = tty
	session.Stderr = tty
	var old *term.State
	if err = withFD(tty, func(fd int) error { var e error; old, e = term.MakeRaw(fd); return e }); err != nil {
		return denied
	}
	defer withFD(tty, func(fd int) error { return term.Restore(fd, old) })
	if err = session.Shell(); err != nil {
		return errors.New("SSH shell unavailable")
	}
	inputDone := make(chan struct{})
	go func() {
		defer close(inputDone)
		io.Copy(in, tty)
		conn.Close() // A vanished pane ends even a remote shell that ignores EOF.
		in.Close()
	}()
	err = session.Wait()
	conn.Close()
	tty.SetReadDeadline(time.Now())
	<-inputDone
	if err != nil {
		return errors.New("SSH session ended with an error")
	}
	return nil
}
