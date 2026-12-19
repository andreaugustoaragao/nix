package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Only run in a trusted broker-owned terminal. No password flags or stdin pipes.
func fleetOperator() error {
	tty := os.Stdin
	info, e := tty.Stat()
	if e != nil || info.Mode()&os.ModeCharDevice == 0 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) || os.Geteuid() == 0 {
		return denied
	}
	if unix.Fchmod(0, 0600) != nil || unix.Setrlimit(unix.RLIMIT_CORE, &unix.Rlimit{}) != nil || unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0) != nil {
		return denied
	}
	op := operator{tty: tty}
	restore, e := op.quiet()
	if e != nil {
		return e
	}
	defer restore()
	request := func(r fleetRequest) (fleetResult, error) {
		var res fleetResult
		c, e := net.DialUnix("unixpacket", nil, &net.UnixAddr{Name: fleetSocket, Net: "unixpacket"})
		if e != nil {
			return res, e
		}
		defer c.Close()
		uid, e := peer(c)
		if e != nil || uid != uint32(os.Geteuid()) {
			return res, denied
		}
		c.SetDeadline(time.Now().Add(4 * time.Minute))
		if json.NewEncoder(c).Encode(r) != nil {
			return res, denied
		}
		if r.Op == "unlock" {
			var mark [16]byte
			n, e := c.Read(mark[:])
			if e != nil || string(mark[:n]) != "private" {
				return res, denied
			}
			secret, e := op.private("Unlock Network maintenance for 12 hours")
			if e != nil {
				return res, denied
			}
			secret = append(secret, '\n')
			_, e = c.Write(secret)
			clear(secret)
			if e != nil {
				return res, denied
			}
		}
		e = json.NewDecoder(c).Decode(&res)
		return res, e
	}
	status, e := request(fleetRequest{Op: "status"})
	if e != nil {
		return e
	}
	switch {
	case status.State == "locked":
		status, e = request(fleetRequest{Op: "unlock"})
		if e != nil || status.State != "ready" {
			return denied
		}
		fmt.Fprintln(tty, "Unlocked. Disconnecting leaves the 12-hour window open.")
	case status.Pending != "":
		line, err := op.line("Review this one action: " + status.Pending + "\nType yes to approve: ")
		if err != nil {
			return err
		}
		choice := "no"
		if string(line) == "yes" {
			choice = "yes"
		}
		clear(line)
		status, e = request(fleetRequest{Op: "decision", Host: choice, Closure: status.Pending})
		if e != nil || status.State != "recorded" {
			return denied
		}
		fmt.Fprintln(tty, "Decision recorded.")
	case status.State == "ready":
		line, err := op.line("Ready until " + status.Until + ". Type lock to end now, or Enter to leave open: ")
		if err != nil {
			return err
		}
		defer clear(line)
		if string(line) == "lock" {
			_, e = request(fleetRequest{Op: "lock"})
			return e
		}
	default:
		return denied
	}
	return nil
}

// Forced SSH command for a separately enrolled, unprivileged WireGuard client.
func fleetForward() error {
	c, e := net.DialUnix("unixpacket", nil, &net.UnixAddr{Name: fleetSocket, Net: "unixpacket"})
	if e != nil {
		return e
	}
	defer c.Close()
	uid, e := peer(c)
	if e != nil || uid == uint32(os.Geteuid()) {
		return denied
	}
	var r fleetRequest
	if json.NewDecoder(io.LimitReader(os.Stdin, 4096)).Decode(&r) != nil {
		return denied
	}
	if json.NewEncoder(c).Encode(r) != nil {
		return denied
	}
	var res fleetResult
	if json.NewDecoder(c).Decode(&res) != nil {
		return denied
	}
	return json.NewEncoder(os.Stdout).Encode(res)
}
