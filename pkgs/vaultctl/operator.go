package main

import (
	"bytes"
	"fmt"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

type operator struct {
	tty      *os.File
	uid      uint32
	activity func()
}

// Keep type-ahead private in the intervals between prompts too.
func (op operator) quiet() (func(), error) {
	var saved *unix.Termios
	err := withFD(op.tty, func(fd int) error {
		var e error
		saved, e = unix.IoctlGetTermios(fd, unix.TCGETS)
		if e != nil {
			return e
		}
		state := *saved
		state.Lflag &^= unix.ECHO | unix.ECHONL
		return unix.IoctlSetTermios(fd, unix.TCSETS, &state)
	})
	return func() {
		if saved != nil {
			withFD(op.tty, func(fd int) error { return unix.IoctlSetTermios(fd, unix.TCSETS, saved) })
		}
	}, err
}

// Flush stale input before displaying the prompt. Suppress echo for both
// prompts so early password keystrokes during confirmation aren't displayed.
func (op operator) line(prompt string) ([]byte, error) {
	var original *unix.Termios
	err := withFD(op.tty, func(fd int) error {
		var e error
		original, e = unix.IoctlGetTermios(fd, unix.TCGETS)
		if e != nil {
			return e
		}
		state := *original
		state.Lflag &^= unix.ECHO | unix.ECHONL
		state.Lflag |= unix.ICANON
		state.Iflag &^= unix.IGNCR | unix.INLCR
		state.Iflag |= unix.ICRNL
		if e = unix.IoctlSetTermios(fd, unix.TCSETS, &state); e != nil {
			return e
		}
		return unix.IoctlSetInt(fd, unix.TCFLSH, unix.TCIFLUSH)
	})
	if original != nil {
		defer withFD(op.tty, func(fd int) error { return unix.IoctlSetTermios(fd, unix.TCSETS, original) })
	}
	if err != nil {
		return nil, err
	}
	if _, err = fmt.Fprint(op.tty, prompt); err != nil {
		return nil, err
	}
	// One allocation; read exactly through the newline, including on a PTY in canonical mode.
	line := make([]byte, 4096)
	for i := range line {
		n, e := op.tty.Read(line[i : i+1])
		if n != 1 || e != nil {
			clear(line)
			return nil, denied
		}
		if line[i] == '\n' {
			fmt.Fprintln(op.tty)
			return line[:i], nil
		}
	}
	clear(line)
	return nil, denied
}
func (op operator) private(label string) ([]byte, error) {
	return op.line("\n" + label + "\nPassword (hidden): ")
}
func (op operator) confirm(label string) bool {
	answer, err := op.line(fmt.Sprintf("\nAgent UID %d requests %s\nType yes to approve: ", op.uid, label))
	defer clear(answer)
	if err != nil || !bytes.Equal(answer, []byte("yes")) {
		return false
	}
	op.activity()
	fmt.Fprintln(op.tty, "Approved, working...")
	return true
}
func (op operator) audit(action string, err error) {
	status := "completed"
	if err != nil {
		status = "aborted/failed"
	}
	fmt.Fprintf(op.tty, "%s op=%s %s\n", time.Now().UTC().Format(time.RFC3339), action, status)
}
