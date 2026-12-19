package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const fleetSocket = "/run/vault-fleet/control.sock"
const window = 12 * time.Hour

type registry struct {
	FolderID string
	Clients  map[uint32][]string
	Devices  map[string]device
}
type fleetRequest struct{ Op, Host, Closure string }
type fleetResult struct {
	State   string
	Until   string `json:",omitempty"`
	Pending string `json:",omitempty"`
}
type approval struct {
	label  string
	answer chan bool
}
type fleet struct {
	policy     policy
	registry   registry
	bw         bitwarden
	mu         sync.Mutex
	auditMu    sync.Mutex
	busy       chan struct{}
	backend    sync.Mutex
	generation uint64
	session    string
	until      time.Time
	ctx        context.Context
	stop       context.CancelFunc
	pending    *approval
}

var aliasPattern = regexp.MustCompile("^[a-z][a-z0-9-]{0,47}$")

func readRegistry(path string) (registry, error) {
	var reg registry
	if !protected(path) {
		return reg, denied
	}
	data, e := os.ReadFile(path)
	if e != nil {
		return reg, e
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if !json.Valid(data) || dec.Decode(&reg) != nil || (reg.FolderID != "" && !uuid.MatchString(reg.FolderID)) || len(reg.Clients) == 0 || len(reg.Devices) == 0 {
		return reg, denied
	}
	for name, d := range reg.Devices {
		if !aliasPattern.MatchString(name) || !d.valid(name) {
			return reg, fmt.Errorf("invalid device enrollment %q", name)
		}
	}
	for uid, hosts := range reg.Clients {
		if !validUID(uid, 65534) || uid == uint32(os.Geteuid()) || len(hosts) == 0 {
			return reg, denied
		}
		for _, h := range hosts {
			if _, ok := reg.Devices[h]; !ok {
				return reg, denied
			}
		}
	}
	return reg, nil
}

func (f *fleet) audit(uid uint32, op, host, state string) error {
	f.auditMu.Lock()
	defer f.auditMu.Unlock()
	dir := filepath.Join(f.bw.home, "fleet-audit")
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	now := time.Now().UTC()
	files, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, entry := range files {
		day, e := time.Parse("2006-01-02", entry.Name())
		if e == nil && !day.After(now.Truncate(24*time.Hour).AddDate(0, 0, -30)) {
			if err := os.Remove(filepath.Join(dir, entry.Name())); err != nil {
				return err
			}
		}
	}
	if op == "" {
		return nil
	}
	file, e := os.OpenFile(filepath.Join(dir, now.Format("2006-01-02")), os.O_CREATE|os.O_WRONLY|os.O_APPEND|unix.O_NOFOLLOW, 0600)
	if e != nil {
		return e
	}
	defer file.Close()
	_, e = fmt.Fprintf(file, "%s uid=%d op=%s device=%s result=%s\n", now.Format(time.RFC3339), uid, op, host, state)
	return e
}

func (f *fleet) status(operator bool) fleetResult {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.session == "" || !time.Now().Round(0).Before(f.until) {
		return fleetResult{State: "locked"}
	}
	res := fleetResult{State: "ready", Until: f.until.UTC().Format(time.RFC3339)}
	if operator && f.pending != nil {
		res.Pending = f.pending.label
	}
	return res
}

func (f *fleet) lock() {
	f.mu.Lock()
	active := f.session != ""
	f.generation++
	if f.stop != nil {
		f.stop()
	}
	f.session = ""
	f.pending = nil
	f.stop = nil
	f.mu.Unlock()
	if active {
		f.backend.Lock()
		defer f.backend.Unlock()
		f.mu.Lock()
		locked := f.session == ""
		f.mu.Unlock()
		if locked {
			if _, e := f.bw.run(nil, "lock"); e != nil {
				f.audit(0, "backend-lock", "-", "failed")
			}
		}
	}
}

// Only the broker account's independent operator connection may unlock.
func (f *fleet) unlock(parent context.Context, gen uint64, pw []byte) error {
	defer clear(pw)
	f.backend.Lock()
	defer f.backend.Unlock()
	f.mu.Lock()
	if f.session != "" || gen != f.generation {
		f.mu.Unlock()
		return denied
	}
	ctx, stop := context.WithTimeout(parent, window+5*time.Minute)
	f.stop = stop
	f.mu.Unlock()
	bw := f.bw
	bw.ctx = ctx
	raw, e := bw.run(nil, "status")
	var status struct{ UserID, ServerURL string }
	if e != nil || json.Unmarshal(raw, &status) != nil || status.UserID != f.policy.AccountID || status.ServerURL != f.policy.ServerURL {
		stop()
		return denied
	}
	out, e := bw.run(pw, "unlock", "--passwordfile", "/dev/stdin", "--raw")
	defer clear(out)
	if e != nil || len(bytes.TrimSpace(out)) < 16 {
		stop()
		return denied
	}
	bw.session = string(bytes.TrimSpace(out))
	if _, e = bw.run(nil, "sync"); e == nil {
		var folders []struct{ ID, Name string }
		raw, e = bw.run(nil, "list", "folders")
		if e != nil || json.Unmarshal(raw, &folders) != nil {
			e = denied
		} else {
			id, err := networkFolder(folders, f.registry.FolderID)
			if err != nil {
				e = err
			} else {
				f.registry.FolderID = id
			}
		}
	}
	f.mu.Lock()
	if e != nil || ctx.Err() != nil {
		f.mu.Unlock()
		stop()
		bw.ctx = context.Background()
		bw.run(nil, "lock")
		return denied
	}
	f.session = bw.session
	f.ctx = ctx
	f.until = time.Now().Round(0).Add(window)
	time.AfterFunc(window, func() {
		f.mu.Lock()
		same := gen == f.generation && f.session != ""
		f.mu.Unlock()
		if same {
			f.lock()
		}
	})
	f.mu.Unlock()
	return nil
}

func (f *fleet) confirm(ctx context.Context, label string) bool {
	a := &approval{label: label, answer: make(chan bool, 1)}
	f.mu.Lock()
	if ctx.Err() != nil || f.pending != nil {
		f.mu.Unlock()
		return false
	}
	f.pending = a
	f.mu.Unlock()
	defer func() {
		f.mu.Lock()
		if f.pending == a {
			f.pending = nil
		}
		f.mu.Unlock()
	}()
	select {
	case yes := <-a.answer:
		return yes
	case <-ctx.Done():
	case <-time.After(5 * time.Minute):
	}
	return false
}

func (f *fleet) action(c *net.UnixConn, r fleetRequest, uid uint32) string {
	d := f.registry.Devices[r.Host]
	f.mu.Lock()
	if f.session == "" || !time.Now().Round(0).Before(f.until) {
		f.mu.Unlock()
		return "locked"
	}
	bw := f.bw
	bw.session = f.session
	ctx, cancel := context.WithTimeout(f.ctx, 45*time.Minute)
	defer cancel()
	f.mu.Unlock()
	// Abort a pending approval or running SSH connection if the client disappears.
	go func() { var b [1]byte; c.Read(b[:]); cancel() }()
	if r.Op == "activate" || r.Op == "firmware" {
		if !f.confirm(ctx, fmt.Sprintf("%s uid=%d %s %s %s", time.Now().UTC().Format(time.RFC3339Nano), uid, r.Op, r.Host, r.Closure)) {
			return "denied"
		}
	}
	bw.ctx = ctx
	v := vault{folder: f.registry.FolderID, run: bw.run}
	if _, e := v.run(nil, "sync"); e != nil {
		return "sync-failed"
	}
	rows, e := v.items(false)
	if e != nil {
		return "lookup-failed"
	}
	if d.ItemName != "" {
		for _, m := range rows {
			if str(m, "name") == d.ItemName {
				if d.ItemID != "" {
					return "ambiguous"
				}
				d.ItemID = str(m, "id")
			}
		}
	}
	for _, m := range rows {
		if str(m, "id") != d.ItemID {
			continue
		}
		fields, _ := m["login"].(map[string]any)
		pass := str(fields, "password")
		if str(fields, "username") != d.User || pass == "" || strings.ContainsAny(pass, "\r\n\x00") {
			return "denied"
		}
		if ctx.Err() != nil || f.status(false).State != "ready" {
			return "locked"
		}
		if e := d.execute(ctx, r, pass); e != nil {
			return "action-failed"
		}
		return "complete"
	}
	return "not-enrolled"
}

func (f *fleet) handle(parent context.Context, c *net.UnixConn) fleetResult {
	uid, err := peer(c)
	deniedResult := fleetResult{State: "denied"}
	owner := uid == uint32(os.Geteuid())
	hosts, allowed := f.registry.Clients[uid]
	if err != nil || (!owner && !allowed) {
		return deniedResult
	}
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	buf := make([]byte, 4097)
	defer clear(buf)
	n, err := c.Read(buf)
	var r fleetRequest
	if err != nil || n > 4096 || json.Unmarshal(buf[:n], &r) != nil {
		return deniedResult
	}
	c.SetReadDeadline(time.Time{})
	if r.Op == "status" {
		return f.status(owner)
	}
	if r.Op == "lock" {
		f.lock()
		f.audit(uid, "lock", "-", "locked")
		return fleetResult{State: "locked"}
	}
	if owner && r.Op == "decision" {
		f.mu.Lock()
		defer f.mu.Unlock()
		if a := f.pending; a != nil && a.label == r.Closure {
			select {
			case a.answer <- r.Host == "yes":
				f.pending = nil
				return fleetResult{State: "recorded"}
			default:
			}
		}
		return deniedResult
	}
	f.mu.Lock()
	gen := f.generation
	f.mu.Unlock()
	if owner && r.Op == "unlock" {
		r.Host = "-"
		if f.status(true).State != "locked" {
			return deniedResult
		}
	} else {
		if !allowed || !containsHost(hosts, r.Host) || !f.registry.Devices[r.Host].allows(r) {
			f.audit(uid, "rejected", "-", "denied")
			return deniedResult
		}
	}
	select {
	case f.busy <- struct{}{}:
		defer func() { <-f.busy }()
	default:
		return fleetResult{State: "busy"}
	}
	if f.audit(uid, r.Op, r.Host, "requested") != nil {
		return deniedResult
	}
	state := "denied"
	if owner {
		if _, err = c.Write([]byte("private")); err != nil {
			return deniedResult
		}
		c.SetReadDeadline(time.Now().Add(2 * time.Minute))
		n, err = c.Read(buf)
		if err == nil && n > 1 && n <= 4096 && buf[n-1] == '\n' && f.unlock(parent, gen, buf[:n]) == nil {
			state = "ready"
		}
	} else {
		f.backend.Lock()
		state = f.action(c, r, uid)
		f.backend.Unlock()
	}
	f.audit(uid, r.Op, r.Host, state)
	return fleetResult{State: state}
}
func containsHost(names []string, name string) bool {
	for _, n := range names {
		if n == name {
			return true
		}
	}
	return false
}

func serveFleet(policyPath, regPath string) error {
	p, e := readPolicy(policyPath)
	if e != nil {
		return e
	}
	reg, e := readRegistry(regPath)
	if e != nil {
		return e
	}
	home, e := os.UserHomeDir()
	if e != nil || !protected(home) || !protected(filepath.Dir(fleetSocket)) {
		return denied
	}
	if unix.Setrlimit(unix.RLIMIT_CORE, &unix.Rlimit{}) != nil || unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0) != nil {
		return denied
	}
	lock, e := os.OpenFile(filepath.Join(p.AppData, ".vaultctl.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return e
	}
	defer lock.Close()
	if unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB) != nil {
		return errors.New("CLI profile busy")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	f := &fleet{policy: p, registry: reg, bw: bitwarden{path: p.BW, home: home, data: p.AppData, caCert: p.CACert}, busy: make(chan struct{}, 1)}
	if e = f.audit(0, "", "", ""); e != nil {
		return e
	}
	if e = os.Remove(fleetSocket); e != nil && !os.IsNotExist(e) {
		return e
	}
	l, e := net.ListenUnix("unixpacket", &net.UnixAddr{Name: fleetSocket, Net: "unixpacket"})
	if e != nil {
		return e
	}
	defer l.Close()
	if e = os.Chmod(fleetSocket, 0666); e != nil {
		return e
	}
	var wg sync.WaitGroup
	defer func() { stop(); f.lock(); wg.Wait(); f.bw.run(nil, "lock") }()
	go func() { <-ctx.Done(); l.Close() }()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				f.mu.Lock()
				expired := f.session != "" && !now.Round(0).Before(f.until)
				f.mu.Unlock()
				if expired {
					f.lock()
					f.audit(0, "expire", "-", "locked")
				}
				if now.Unix()%3600 == 0 {
					f.audit(0, "", "", "")
				}
			}
		}
	}()
	slots := make(chan struct{}, 32)
	for {
		c, err := l.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case slots <- struct{}{}:
		default:
			c.Close()
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			defer c.Close()
			interrupt := context.AfterFunc(ctx, func() { c.Close() })
			defer interrupt()
			res := f.handle(ctx, c)
			c.SetWriteDeadline(time.Now().Add(time.Second))
			json.NewEncoder(c).Encode(res)
		}()
	}
}

func networkFolder(folders []struct{ ID, Name string }, pinned string) (string, error) {
	id := ""
	for _, folder := range folders {
		if !strings.EqualFold(folder.Name, "Network") || pinned != "" && folder.ID != pinned {
			continue
		}
		if id != "" || !uuid.MatchString(folder.ID) {
			return "", denied
		}
		id = folder.ID
	}
	if id == "" {
		return "", denied
	}
	return id, nil
}
