// Only move Tyler automation windows. Never toggle or expose the parking workspace.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const parking = "special:tyler-auto"

var notMapped = errors.New("Tyler window is not mapped")
var taskID = regexp.MustCompile("^tyler-task-(work|personal)-([a-z0-9-]+)-([a-f0-9]{16})$")
var address = regexp.MustCompile("^0x[a-fA-F0-9]+$")

type workspace struct {
	ID   int
	Name string
}
type client struct {
	Address, Class   string
	PID              int
	Floating, Mapped bool
	Workspace        workspace
}

func hypr(result any, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	data, err := exec.CommandContext(ctx, "hyprctl", args...).Output()
	if err != nil {
		return err
	}
	if result == nil {
		return nil
	}
	return json.Unmarshal(data, result)
}

type session struct {
	Instance string
	WLsocket string `json:"wl_socket"`
}

// Long-lived agent servers may retain the previous compositor's signature.
// Always bind to this Wayland display. Never fall back to the first instance.
func matchDisplay(sessions []session, display string) (string, error) {
	if display == "" {
		return "", errors.New("missing Wayland session")
	}
	var id string
	for _, s := range sessions {
		if s.WLsocket == display {
			if id != "" {
				return "", errors.New("ambiguous Wayland session")
			}
			id = s.Instance
		}
	}
	if id == "" {
		return "", errors.New("unknown Wayland session")
	}
	return id, nil
}

func instance() error {
	var sessions []session
	if err := hypr(&sessions, "instances", "-j"); err != nil {
		return err
	}
	display := os.Getenv("WAYLAND_DISPLAY")
	if filepath.IsAbs(display) && filepath.Dir(display) == os.Getenv("XDG_RUNTIME_DIR") {
		display = filepath.Base(display)
	}
	id, err := matchDisplay(sessions, display)
	if err != nil {
		return err
	}
	return os.Setenv("HYPRLAND_INSTANCE_SIGNATURE", id)
}

func candidates(all []client) []client {
	var tasks, anchors []client
	busy := make(map[int]bool)
	for _, c := range all {
		if !c.Mapped || c.PID <= 0 || !address.MatchString(c.Address) {
			continue
		}
		if taskID.MatchString(c.Class) {
			tasks = append(tasks, c)
			busy[c.PID] = true
		} else if c.Class == "tyler-automation" {
			anchors = append(anchors, c)
		}
	}
	for _, c := range anchors {
		if !busy[c.PID] {
			tasks = append(tasks, c)
		}
	}
	return tasks
}

func windows() ([]client, error) {
	var all []client
	if err := hypr(&all, "clients", "-j"); err != nil {
		return nil, err
	}
	return candidates(all), nil
}

func exact(list []client, target client) (client, error) {
	var found []client
	for _, c := range list {
		if c.Class == target.Class && c.PID == target.PID && (target.Address == "" || target.Address == c.Address) {
			found = append(found, c)
		}
	}
	if len(found) == 0 {
		return client{}, notMapped
	}
	if len(found) != 1 {
		return client{}, errors.New("expected exactly one matching Tyler window")
	}
	return found[0], nil
}

func (c client) statePath() string {
	return filepath.Join(os.Getenv("XDG_RUNTIME_DIR"), fmt.Sprintf("tyler-window-%d-%s", c.PID, c.Class))
}

func (c client) state() string {
	data, _ := os.ReadFile(c.statePath())
	switch string(data) {
	case "temporary", "paused", "waiting", "finished":
		return string(data)
	}
	return "running"
}

func pick(list []client) (client, bool) {
	if len(list) == 0 {
		return client{}, false
	}
	if len(list) == 1 {
		return list[0], true
	}
	var rows bytes.Buffer
	for _, c := range list {
		where := "workspace " + c.Workspace.Name
		if c.Workspace.Name == parking {
			where = "hidden"
		}
		label := "Ephemeral QA"
		if parts := taskID.FindStringSubmatch(c.Class); parts != nil {
			label = fmt.Sprintf("%s · %s · %s", parts[1], strings.ReplaceAll(parts[2], "-", " "), parts[3][:5])
		}
		status := c.state()
		if status == "temporary" {
			status = "sign-in paused"
		}
		fmt.Fprintf(&rows, "%s   %s · %s\n", label, status, where)
	}
	cmd := exec.Command("fuzzel", "--dmenu", "--index", "--prompt=Tyler  ")
	cmd.Stdin = &rows
	data, err := cmd.Output()
	if err != nil {
		return client{}, false
	}
	i, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || i < 0 || i >= len(list) {
		return client{}, false
	}
	return list[i], true
}

func move(c client, dest string) error {
	if err := hypr(nil, "dispatch", fmt.Sprintf("hl.dsp.window.move({ window = %q, workspace = %q, follow = false })", "address:"+c.Address, dest)); err != nil {
		return err
	}
	for range 20 {
		list, err := windows()
		if err != nil {
			return err
		}
		current, err := exact(list, c)
		if err != nil {
			return err
		}
		if current.Workspace.Name == strings.TrimPrefix(dest, "name:") || strconv.Itoa(current.Workspace.ID) == dest {
			return nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	return errors.New("Tyler workspace change was not confirmed")
}

func plan(c client, op, state string) (string, string) {
	hidden := c.Workspace.Name == parking
	switch op {
	case "finish", "stop":
		return "", "finished"
	case "pause":
		return "", "paused"
	case "resume":
		if state == "temporary" && !hidden && c.Floating {
			return parking, "running"
		}
		return "", "running"
	case "toggle":
		if state == "temporary" || state == "waiting" {
			state = "paused"
		}
		if !hidden {
			return parking, state
		}
	case "handoff":
		if hidden {
			return "here", "temporary"
		}
		if state != "temporary" {
			state = "paused"
		}
		return "", state
	case "show":
		if state == "temporary" || state == "waiting" {
			state = "paused"
		}
	}
	return "here", state
}

func run(args []string) error {
	if len(args) == 1 && args[0] == "--help" {
		fmt.Println("Run tyler-task-window to show or hide a task. With multiple tasks choose one in the picker.")
		return nil
	}
	if os.Getenv("XDG_RUNTIME_DIR") == "" {
		return errors.New("no session runtime directory")
	}
	if err := instance(); err != nil {
		return err
	}
	if len(args) == 1 && args[0] == "--check-session" {
		var here workspace
		return hypr(&here, "activeworkspace", "-j")
	}
	list, err := windows()
	if err != nil {
		return err
	}
	op := "toggle"
	var c client
	if len(args) == 0 {
		selected, ok := pick(list)
		if !ok {
			return nil
		}
		c = selected
	} else if len(args) == 3 && taskID.MatchString(args[1]) {
		op = args[0]
		switch op {
		case "show", "handoff", "resume", "pause", "stop", "finish":
		default:
			return errors.New("unknown operation")
		}
		pid, _ := strconv.Atoi(args[2])
		target := client{Class: args[1], PID: pid}
		c, err = exact(list, target)
		// CEF can attach the tab before Wayland has mapped its first frame.
		for attempt := 0; errors.Is(err, notMapped) && attempt < 30; attempt++ {
			time.Sleep(25 * time.Millisecond)
			if list, err = windows(); err != nil {
				return err
			}
			c, err = exact(list, target)
		}
	} else {
		return errors.New("invalid Tyler target")
	}
	if err != nil {
		return err
	}
	// Serialize only the placement change, leaving the picker outside the lock.
	lock, err := os.OpenFile(filepath.Join(os.Getenv("XDG_RUNTIME_DIR"), "tyler-placement.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	list, err = windows()
	if err != nil {
		return err
	}
	c, err = exact(list, c)
	if err != nil {
		return err
	}
	if op == "handoff" && c.Workspace.Name == parking {
		for _, other := range list {
			if other.Address == c.Address || other.Workspace.Name == parking {
				continue
			}
			switch other.state() {
			case "temporary", "paused":
				if err = os.WriteFile(c.statePath(), []byte("waiting"), 0600); err != nil {
					return err
				}
				fmt.Println("waiting")
				return nil
			}
		}
	}
	dest, next := plan(c, op, c.state())
	if dest == "here" {
		var here workspace
		if err = hypr(&here, "activeworkspace", "-j"); err != nil {
			return err
		}
		dest = strconv.Itoa(here.ID)
		if here.ID <= 0 {
			if !regexp.MustCompile("^[a-zA-Z0-9_.-]+$").MatchString(here.Name) {
				return errors.New("no regular active workspace")
			}
			dest = "name:" + here.Name
		}
		if here.ID == c.Workspace.ID {
			dest = ""
		}
	}
	if dest != "" {
		if err = move(c, dest); err != nil {
			return err
		}
	}
	if next == "running" || (op == "finish" && c.Workspace.Name == parking) {
		_ = os.Remove(c.statePath())
	} else if err = os.WriteFile(c.statePath(), []byte(next), 0600); err != nil {
		return err
	}
	if dest == parking || (dest == "" && c.Workspace.Name == parking) {
		fmt.Println("hidden")
	} else {
		fmt.Println("visible")
	}
	return nil
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
