package main

import (
	"bytes"
	"context"
	"encoding/xml"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

// Device policy is private to the broker. No arbitrary command or target is accepted.
type device struct {
	Address, User, HostKey, IdentityFile, ItemID, ItemName string
	Actions                                                []string
	BackupRecipient                                        string
}

func (d device) valid(name string) bool {
	ap, e := netip.ParseAddrPort(d.Address)
	if e != nil || ap.Port() == 0 || !ap.Addr().IsPrivate() && !ap.Addr().IsLoopback() || !plain(d.User) || d.User == "" || len(d.Actions) == 0 {
		return false
	}
	if _, _, _, rest, e := ssh.ParseAuthorizedKey([]byte(d.HostKey)); e != nil || len(bytes.TrimSpace(rest)) != 0 {
		return false
	}
	if (d.ItemID == "") == (d.ItemName == "") || d.ItemID != "" && !uuid.MatchString(d.ItemID) || !plain(d.ItemName) {
		return false
	}
	if d.IdentityFile != "" {
		info, e := os.Stat(d.IdentityFile)
		if e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || !protected(d.IdentityFile) {
			return false
		}
	}
	for _, action := range d.Actions {
		if action != "check" && d.IdentityFile == "" {
			return false
		}
		switch action {
		case "check":
		case "upgrade":
			if name == "workstation" || name == "prl-dev-vm" {
				return false
			}
		case "backup":
			if name != "maui" {
				return false
			}
		case "activate":
			if name != "workstation" && name != "prl-dev-vm" || d.User == "aragao" {
				return false
			}
		case "snapshot", "firmware":
			if name != "chief-tui-opn" || !regexp.MustCompile("^age1[0-9a-z]{58}$").MatchString(d.BackupRecipient) {
				return false
			}
		default:
			return false
		}
	}
	return true
}

var bootEnv = regexp.MustCompile("^pre-[A-Za-z0-9._-]{1,80}-[0-9]{8}T[0-9]{4}$")

func (d device) allows(r fleetRequest) bool {
	if !containsHost(d.Actions, r.Op) {
		return false
	}
	switch r.Op {
	case "activate":
		return regexp.MustCompile("^/nix/store/[0-9a-z]{32}-nixos-system-" + regexp.QuoteMeta(r.Host) + "-[a-zA-Z0-9._+-]+$").MatchString(r.Closure)
	case "firmware":
		return bootEnv.MatchString(r.Closure)
	default:
		return r.Closure == ""
	}
}

func (d device) execute(ctx context.Context, r fleetRequest, pass string) error {
	if !d.allows(r) || ctx.Err() != nil {
		return denied
	}
	key, _, _, _, err := ssh.ParseAuthorizedKey([]byte(d.HostKey))
	if err != nil {
		return denied
	}
	auth := ssh.PasswordCallback(func() (string, error) {
		if ctx.Err() != nil {
			return "", denied
		}
		return pass, nil
	})
	if d.IdentityFile != "" {
		data, err := os.ReadFile(d.IdentityFile)
		if err != nil {
			return denied
		}
		signer, err := ssh.ParsePrivateKey(data)
		clear(data)
		if err != nil {
			return denied
		}
		auth = ssh.PublicKeys(signer)
	} else if r.Op != "check" {
		return denied
	}
	dial := net.Dialer{Timeout: 10 * time.Second}
	conn, err := dial.DialContext(ctx, "tcp", d.Address)
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	conn.SetDeadline(time.Now().Add(20 * time.Second))
	cfg := &ssh.ClientConfig{User: d.User, HostKeyCallback: ssh.FixedHostKey(key), Auth: []ssh.AuthMethod{auth}}
	raw, ch, req, err := ssh.NewClientConn(conn, d.Address, cfg)
	if err != nil {
		return denied
	}
	client := ssh.NewClient(raw, ch, req)
	defer client.Close()
	if r.Op == "check" && d.IdentityFile == "" {
		return nil
	}
	conn.SetDeadline(time.Time{})
	run := func(cmd string, output *bytes.Buffer) error {
		if ctx.Err() != nil {
			return denied
		}
		s, e := client.NewSession()
		if e != nil {
			return denied
		}
		defer s.Close()
		if output != nil {
			s.Stdout = output
		}
		sudo := "/run/wrappers/bin/sudo"
		if r.Host == "chief-tui-opn" {
			sudo = "/usr/local/bin/sudo"
		}
		// The outer shell and sudo binary must be trusted. No PTY or echoed input.
		s.Stdin = strings.NewReader(pass + "\n")
		return s.Run(sudo + " -k -S -p '' -- " + cmd)
	}
	switch r.Op {
	case "check":
		cmd := "/run/current-system/sw/bin/true"
		if r.Host == "chief-tui-opn" {
			cmd = "/usr/bin/true"
		}
		return run(cmd, nil)
	case "upgrade":
		if err := run("/run/current-system/sw/bin/systemctl start nixos-upgrade.service", nil); err != nil {
			return err
		}
		if r.Host == "maui" {
			return run("/run/current-system/sw/bin/maui-verify", nil)
		}
		return run("/run/current-system/sw/bin/systemctl is-active nixos-upgrade.timer", nil)
	case "backup":
		return run("/run/current-system/sw/bin/systemctl start maui-backup.service", nil)
	case "activate":
		return run("/bin/sh -ec 'p="+r.Closure+"; test -x $p/bin/switch-to-configuration; if test -f /run/current-system/etc/systemd/system/tmp.mount; then test -f $p/etc/systemd/system/tmp.mount; else test ! -f $p/etc/systemd/system/tmp.mount; fi; /run/current-system/sw/bin/nixos-rebuild switch --store-path $p --no-reexec </dev/null; test \"$(readlink -f /run/current-system)\" = \"$p\"'", nil)
	case "snapshot", "firmware":
		var out bytes.Buffer
		defer func() { clear(out.Bytes()) }()
		if err := run("/bin/cat /conf/config.xml", &out); err != nil {
			return err
		}
		if err := sealSnapshot(ctx, out.Bytes(), d.BackupRecipient); err != nil {
			return err
		}
		if r.Op == "snapshot" {
			return nil
		}
		return run("/bin/sh -ec 'export PATH=/sbin:/bin:/usr/sbin:/usr/bin:/usr/local/sbin:/usr/local/bin; bectl create "+r.Closure+"; exec /usr/local/opnsense/scripts/firmware/update.sh </dev/null'", nil)
	}
	return denied
}

func sealSnapshot(ctx context.Context, data []byte, recipient string) error {
	var config struct {
		XMLName xml.Name  `xml:"opnsense"`
		System  *struct{} `xml:"system"`
	}
	if xml.Unmarshal(data, &config) != nil || config.System == nil {
		return denied
	}
	dir := "/run/vault-fleet"
	tmp, err := os.CreateTemp(dir, ".sealed-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	cmd := exec.CommandContext(ctx, "/run/current-system/sw/bin/age", "-r", recipient)
	cmd.Stdin = bytes.NewReader(data)
	cmd.Stdout = tmp
	if cmd.Run() != nil || tmp.Sync() != nil || tmp.Chmod(0644) != nil || tmp.Close() != nil {
		return denied
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, "latest.xml.age"))
}
