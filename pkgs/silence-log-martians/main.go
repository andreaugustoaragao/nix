package main

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
)

type nsID struct {
	dev uint64
	ino uint64
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func silenceConfGlob(pattern string) {
	matches, err := filepath.Glob(pattern)
	if err != nil {
		return
	}
	for _, path := range matches {
		_ = os.WriteFile(path, []byte("0\n"), 0o644)
	}
}

func statNetns(path string) (nsID, bool) {
	var st syscall.Stat_t
	if err := syscall.Stat(path, &st); err != nil {
		return nsID{}, false
	}
	return nsID{dev: uint64(st.Dev), ino: st.Ino}, true
}

func discoverOtherNetns(procRoot string, hostID nsID) []string {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return nil
	}
	seen := map[nsID]bool{hostID: true}
	var paths []string
	for _, entry := range entries {
		name := entry.Name()
		if !isDigits(name) {
			continue
		}
		nsPath := filepath.Join(procRoot, name, "ns", "net")
		id, ok := statNetns(nsPath)
		if !ok || seen[id] {
			continue
		}
		seen[id] = true
		paths = append(paths, nsPath)
	}
	return paths
}

func setns(fd uintptr) error {
	_, _, errno := syscall.Syscall(sysSetns, fd, uintptr(cloneNewnet), 0)
	if errno != 0 {
		return errno
	}
	return nil
}

func silenceInNetns(hostFd uintptr, nsPath string) {
	target, err := os.Open(nsPath)
	if err != nil {
		return
	}
	defer target.Close()

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	if err := setns(target.Fd()); err != nil {
		return
	}
	silenceConfGlob("/proc/sys/net/ipv4/conf/*/log_martians")
	if err := setns(hostFd); err != nil {
		fmt.Fprintf(os.Stderr, "silence-log-martians: cannot restore initial namespace: %v\n", err)
		os.Exit(1)
	}
}

func main() {
	silenceConfGlob("/proc/sys/net/ipv4/conf/*/log_martians")

	hostID, ok := statNetns("/proc/self/ns/net")
	if !ok {
		return
	}
	hostFile, err := os.Open("/proc/self/ns/net")
	if err != nil {
		fmt.Fprintf(os.Stderr, "silence-log-martians: %v\n", err)
		return
	}
	defer hostFile.Close()

	for _, nsPath := range discoverOtherNetns("/proc", hostID) {
		silenceInNetns(hostFile.Fd(), nsPath)
	}
}
