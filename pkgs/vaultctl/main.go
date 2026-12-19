// vaultctl is a Linux-only broker and unprivileged client for scoped login items.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"

	"golang.org/x/sys/unix"
)

const usage = `vaultctl serve /absolute/protected/policy.json
vaultctl fleet-serve POLICY REGISTRY
vaultctl fleet-operator|fleet-forward
vaultctl [-socket PATH] search|trash-list [name substring]
vaultctl [-socket PATH] create -name TITLE [-username USER] -password generate|private
vaultctl [-socket PATH] update [-name TITLE] [-username USER] [-password generate|private] ID
vaultctl [-socket PATH] trash|restore|ssh ID`

func clientRequest(args []string) (request, error) {
	var r request
	if len(args) == 0 {
		return r, errors.New(usage)
	}
	r.Op = args[0]
	args = args[1:]
	switch r.Op {
	case "search", "trash-list":
		if len(args) == 1 {
			r.Name = args[0]
		} else if len(args) != 0 {
			return r, denied
		}
	case "create", "update":
		f := flag.NewFlagSet(r.Op, flag.ContinueOnError)
		f.StringVar(&r.Name, "name", "", "item title")
		user := f.String("username", "", "login username")
		f.StringVar(&r.PasswordMode, "password", "", "generate or private")
		if err := f.Parse(args); err != nil {
			return r, err
		}
		f.Visit(func(fl *flag.Flag) {
			if fl.Name == "username" {
				r.Username = user
			}
		})
		if r.Op == "update" && f.NArg() == 1 {
			r.ID = f.Arg(0)
		} else if f.NArg() != 0 {
			return r, denied
		}
	case "trash", "restore", "ssh":
		if len(args) != 1 {
			return r, denied
		}
		r.ID = args[0]
	default:
		return r, errors.New(usage)
	}
	if !r.valid() {
		return r, errors.New(usage)
	}
	return r, nil
}
func run(args []string) error {
	if len(args) == 3 && args[0] == "fleet-serve" {
		return serveFleet(args[1], args[2])
	}
	if len(args) == 1 && args[0] == "fleet-operator" {
		return fleetOperator()
	}
	if len(args) == 1 && args[0] == "fleet-forward" {
		return fleetForward()
	}
	if len(args) == 2 && args[0] == "serve" {
		return serve(args[1])
	}
	if len(args) == 1 && (args[0] == "help" || args[0] == "--help") {
		fmt.Println(usage)
		return nil
	}
	f := flag.NewFlagSet("vaultctl", flag.ContinueOnError)
	path := f.String("socket", "/run/vaultctl/agent.sock", "broker socket")
	if err := f.Parse(args); err != nil {
		return err
	}
	r, err := clientRequest(f.Args())
	if err != nil {
		return err
	}
	c, err := net.DialUnix("unixpacket", nil, &net.UnixAddr{Name: *path, Net: "unixpacket"})
	if err != nil {
		return err
	}
	defer c.Close()
	var anc []byte
	if r.Op == "ssh" {
		tty, e := ttyFD()
		if e != nil {
			return e
		}
		defer tty.Close()
		if e = withFD(tty, func(fd int) error { anc = unix.UnixRights(fd); return nil }); e != nil {
			return e
		}
	}
	data, _ := json.Marshal(r)
	if _, _, err = c.WriteMsgUnix(data, anc, nil); err != nil {
		return err
	}
	buf := make([]byte, maxResponse)
	n, _, flags, _, err := c.ReadMsgUnix(buf, nil)
	if err != nil {
		return err
	}
	var result receipt
	if flags&unix.MSG_TRUNC != 0 || json.Unmarshal(buf[:n], &result) != nil {
		return errors.New("invalid broker response")
	}
	if !result.OK {
		return fmt.Errorf("broker: %s", result.Error)
	}
	return json.NewEncoder(os.Stdout).Encode(result)
}
func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
