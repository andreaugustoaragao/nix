package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

var ptsPath = regexp.MustCompile("^/dev/pts/[0-9]+$")

type policy struct {
	AgentUID                                 uint32
	Socket, BW, AppData, FolderID, AccountID string
	SSH                                      *destination
	ServerURL, CACert                        string
	IdleTimeoutSeconds                       int
}

func validUID(uid, overflow uint32) bool {
	return uid != 0 && uid != 65534 && uid != ^uint32(0) && uid != overflow
}
func cleanAbsolute(path string) bool { return filepath.IsAbs(path) && filepath.Clean(path) == path }
func serverURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && u.RawQuery == "" && u.Fragment == ""
}

// Every ancestor must be controlled by the broker or root. This also prevents
// an agent replacing a protected file by renaming its containing directory.
func protected(path string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return false
	}
	for p := path; ; p = filepath.Dir(p) {
		info, err := os.Lstat(p)
		if err != nil {
			return false
		}
		uid := info.Sys().(*syscall.Stat_t).Uid
		// A root-owned sticky ancestor (e.g. /nix/store) protects
		// its existing trusted child against replacement by the agent.
		stickyParent := p != path && uid == 0 && info.IsDir() && info.Mode()&os.ModeSticky != 0
		if info.Mode()&os.ModeSymlink != 0 || (info.Mode().Perm()&0022 != 0 && !stickyParent) || (uid != 0 && uid != uint32(os.Geteuid())) {
			return false
		}
		if p == "/" {
			return true
		}
	}
}
func readPolicy(path string) (policy, error) {
	var p policy
	if !protected(path) {
		return p, errors.New("policy or parent is untrusted")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return p, err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err = dec.Decode(&p); err != nil || !json.Valid(data) {
		return p, errors.New("invalid policy JSON")
	}
	raw, err := os.ReadFile("/proc/sys/kernel/overflowuid")
	if err != nil {
		return p, err
	}
	overflow, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 32)
	if err != nil {
		return p, err
	}
	if os.Geteuid() == 0 || !validUID(p.AgentUID, uint32(overflow)) || p.AgentUID == uint32(os.Geteuid()) {
		return p, errors.New("separate unprivileged broker and agent UIDs required")
	}
	if !uuid.MatchString(p.FolderID) || !uuid.MatchString(p.AccountID) || !serverURL(p.ServerURL) || !protected(p.BW) || !protected(p.AppData) || !cleanAbsolute(p.Socket) || !protected(filepath.Dir(p.Socket)) {
		return p, errors.New("invalid scope or untrusted broker paths")
	}
	if p.CACert != "" {
		fi, err := os.Stat(p.CACert)
		if err != nil || !fi.Mode().IsRegular() || !protected(p.CACert) {
			return p, errors.New("untrusted CA bundle")
		}
	}
	if p.IdleTimeoutSeconds == 0 {
		p.IdleTimeoutSeconds = 900
	}
	if p.IdleTimeoutSeconds < 1 || p.IdleTimeoutSeconds > 86400 {
		return p, errors.New("idle timeout must be 1 to 86400 seconds")
	}
	fi, err := os.Stat(p.AppData)
	if err != nil || !fi.IsDir() || fi.Mode().Perm()&0077 != 0 || fi.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return p, errors.New("private broker-owned CLI profile required")
	}
	return p, nil
}
func serve(path string) (retErr error) {
	p, err := readPolicy(path)
	if err != nil {
		return err
	}
	var target *binding
	if p.SSH != nil {
		target, err = pin(*p.SSH, p.AgentUID)
		if err != nil {
			return errors.New("invalid SSH destination or pane")
		}
		defer target.anchor.Close()
	}
	// One writer per CLI profile, including multiple broker instances.
	lock, err := os.OpenFile(filepath.Join(p.AppData, ".vaultctl.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB) != nil {
		return errors.New("CLI profile already in use")
	}
	privatePath, err := os.Readlink("/proc/self/fd/0")
	if err != nil || !(ptsPath.MatchString(privatePath) || regexp.MustCompile("^/dev/tty[0-9]+$").MatchString(privatePath)) {
		return errors.New("launch from the broker owner's private terminal")
	}
	tty, err := os.OpenFile(privatePath, os.O_RDWR|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_NOCTTY, 0)
	if err != nil {
		return errors.New("trusted operator terminal required")
	}
	defer tty.Close()
	info, err := tty.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice == 0 || info.Mode().Perm()&0077 != 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		return errors.New("operator terminal must be broker-owned, mode 0600")
	}
	signalCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	ctx, cancel := context.WithCancel(signalCtx)
	defer cancel()
	interruptRead := context.AfterFunc(ctx, func() { tty.SetDeadline(time.Now()) })
	defer interruptRead()
	// Prevent a core dump from containing vault material.
	if err = unix.Setrlimit(unix.RLIMIT_CORE, &unix.Rlimit{}); err != nil {
		return err
	}
	if err = unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0); err != nil {
		return err
	}
	if ptsPath.MatchString(privatePath) {
		fmt.Fprintln(tty, "Private operator PTY: proceed only if its terminal master and all enclosing sessions are trusted.")
	}
	timeout := time.Duration(p.IdleTimeoutSeconds) * time.Second
	var idle *time.Timer
	op := operator{tty, p.AgentUID, func() { idle.Reset(timeout) }}
	restore, err := op.quiet()
	if err != nil {
		return err
	}
	defer restore()
	home, err := os.UserHomeDir()
	if err != nil || !protected(home) {
		return errors.New("trusted broker home required")
	}
	bw := bitwarden{path: p.BW, home: home, data: p.AppData, caCert: p.CACert, ctx: ctx}
	out, err := bw.run(nil, "status")
	var status struct{ UserID, ServerURL string }
	if err != nil || json.Unmarshal(out, &status) != nil || status.UserID != p.AccountID || status.ServerURL != p.ServerURL {
		clear(out)
		return errors.New("CLI profile does not match the configured account and server URL")
	}
	clear(out)
	pw, err := op.private("Unlock broker vault " + p.AccountID + " on " + p.ServerURL)
	if err != nil {
		return denied
	}
	pw = append(pw, '\n')
	out, err = bw.run(pw, "unlock", "--passwordfile", "/dev/stdin", "--raw")
	clear(pw)
	if err != nil {
		return err
	}
	bw.session = string(bytes.TrimSpace(out))
	clear(out)
	if bw.session == "" {
		return backendError
	}
	defer func() {
		bw.ctx = context.Background()
		if _, e := bw.run(nil, "lock"); e != nil {
			retErr = errors.Join(retErr, errors.New("Bitwarden lock failed; lock the broker profile privately"))
		}
	}()
	idle = time.AfterFunc(timeout, cancel)
	defer idle.Stop()
	v := vault{folder: p.FolderID, run: throttleSync(ctx, bw.run, 2*time.Second), confirm: op.confirm, prompt: func(label string) (string, error) { b, e := op.private(label); defer clear(b); return string(b), e }}
	if target != nil {
		v.enrolledID = target.ItemID
	}
	oldMask := unix.Umask(0077)
	lis, err := net.ListenUnix("unixpacket", &net.UnixAddr{Name: p.Socket, Net: "unixpacket"})
	unix.Umask(oldMask)
	if err != nil {
		return err
	}
	defer lis.Close()
	if err = os.Chmod(p.Socket, 0660); err != nil {
		return err
	}
	stopAccept := context.AfterFunc(ctx, func() { lis.Close() })
	defer stopAccept()
	fmt.Fprintln(tty, "Vault broker ready. Requests and approvals appear here.")
	for {
		c, e := lis.AcceptUnix()
		if errors.Is(e, net.ErrClosed) {
			return nil
		}
		if e != nil {
			return e
		}
		closePeer := context.AfterFunc(ctx, func() { c.Close() })
		action := "invalid"
		result, e := dispatch(ctx, c, p.AgentUID, v, target, func(name string) { action = name })
		closePeer()
		if e != nil {
			result = receipt{Error: "request denied or failed"}
			if errors.Is(e, backendError) {
				result.Error = backendError.Error()
			}
		}
		raw, _ := json.Marshal(result)
		if len(raw) > maxResponse {
			e = errors.New("response too large")
			raw = []byte(`{"ok":false,"error":"too many results; narrow your search"}`)
		}
		c.SetWriteDeadline(time.Now().Add(3 * time.Second))
		if _, writeErr := c.Write(raw); writeErr != nil {
			e = writeErr
			if errors.Is(writeErr, unix.EMSGSIZE) {
				c.Write([]byte(`{"ok":false,"error":"response too large; narrow your search"}`))
			}
		}
		c.Close()
		op.audit(action, e)
	}
}

const maxResponse = 60 * 1024

func peer(c *net.UnixConn) (uint32, error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return 0, err
	}
	var cred *unix.Ucred
	var inner error
	err = raw.Control(func(fd uintptr) { cred, inner = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED) })
	if err != nil || inner != nil || cred == nil {
		return 0, denied
	}
	return cred.Uid, nil
}
func dispatch(ctx context.Context, c *net.UnixConn, uid uint32, v vault, target *binding, record func(string)) (receipt, error) {
	caller, err := peer(c)
	if err != nil || caller != uid {
		return receipt{}, denied
	}
	buf := make([]byte, 4096)
	anc := make([]byte, unix.CmsgSpace(4))
	c.SetReadDeadline(time.Now().Add(4 * time.Second))
	n, an, flags, _, err := c.ReadMsgUnix(buf, anc)
	if err != nil {
		return receipt{}, denied
	}
	msgs, err := unix.ParseSocketControlMessage(anc[:an])
	if err != nil {
		return receipt{}, denied
	}
	var tty *os.File
	count := 0
	for _, m := range msgs {
		fds, e := unix.ParseUnixRights(&m)
		if e != nil {
			return receipt{}, denied
		}
		for _, fd := range fds {
			count++
			unix.CloseOnExec(fd)
			if tty == nil {
				tty = os.NewFile(uintptr(fd), "agent-terminal")
				defer tty.Close()
			} else {
				unix.Close(fd)
			}
		}
	}
	if flags&(unix.MSG_TRUNC|unix.MSG_CTRUNC) != 0 || count > 1 {
		return receipt{}, denied
	}
	var r request
	dec := json.NewDecoder(bytes.NewReader(buf[:n]))
	dec.DisallowUnknownFields()
	if !json.Valid(buf[:n]) || dec.Decode(&r) != nil || !r.valid() || (r.Op == "ssh") != (tty != nil) {
		return receipt{}, denied
	}
	if record != nil {
		record(r.Op)
	}
	if r.Op != "ssh" {
		return v.handle(r, nil)
	}
	if target == nil || !target.matches(tty) || r.ID != target.ItemID {
		return receipt{}, denied
	}
	if err := withFD(tty, func(fd int) error {
		flags, e := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0)
		if e != nil || flags&unix.O_ACCMODE != unix.O_RDWR {
			return denied
		}
		return nil
	}); err != nil {
		return receipt{}, denied
	}
	peerCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	c.SetReadDeadline(time.Time{})
	go func() { var extra [1]byte; c.Read(extra[:]); cancel() }()
	ready := func() bool {
		if peerCtx.Err() != nil || !target.matches(tty) {
			return false
		}
		raw, e := c.SyscallConn()
		if e != nil {
			return false
		}
		alive := false
		e = raw.Control(func(fd uintptr) {
			fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN | unix.POLLRDHUP}}
			n, e := unix.Poll(fds, 0)
			alive = e == nil && n == 0
		})
		return e == nil && alive
	}
	approve := v.confirm
	v.confirm = func(label string) bool { return ready() && approve(label+" "+target.label()) && ready() }
	return v.handle(r, func(item object) error { return target.login(peerCtx, item, ready) })
}
func ttyFD() (*os.File, error) {
	path, err := os.Readlink("/proc/self/fd/0")
	if err != nil || !ptsPath.MatchString(path) {
		return nil, errors.New("SSH requires a foreground Herdr terminal")
	}
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_CLOEXEC|unix.O_NOCTTY|unix.O_NONBLOCK|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), path), nil
}

// All requests run serially. Space out sync starts without reusing stale data.
func throttleSync(ctx context.Context, run func([]byte, ...string) ([]byte, error), interval time.Duration) func([]byte, ...string) ([]byte, error) {
	var next time.Time
	return func(in []byte, args ...string) ([]byte, error) {
		if len(args) > 0 && args[0] == "sync" {
			if delay := time.Until(next); delay > 0 {
				select {
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-time.After(delay):
				}
			}
			next = time.Now().Add(interval)
		}
		return run(in, args...)
	}
}
