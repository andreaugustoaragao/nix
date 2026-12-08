package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"syscall"
)

const appID = "herdr-app"

type commandRunner func(string, ...string) ([]byte, error)

type hyprWindow struct {
	Class   string `json:"class"`
	Address string `json:"address"`
}

type niriWindow struct {
	AppID   string `json:"app_id"`
	ID      uint64 `json:"id"`
	Focused bool   `json:"is_focused"`
}

type window struct {
	ID      string
	IsHerdr bool
}

type returnWindow struct {
	Herdr    string
	Previous string
}

type focusAction struct {
	ID     string
	Launch bool
	Return returnWindow
}

func readJSON(run commandRunner, dest any, name string, args ...string) error {
	output, err := run(name, args...)
	if err != nil {
		return fmt.Errorf("%s %v: %w", name, args, err)
	}
	if err := json.Unmarshal(output, dest); err != nil {
		return fmt.Errorf("decode %s %v: %w", name, args, err)
	}
	return nil
}

func desktopWindows(compositor string, run commandRunner) ([]window, string, error) {
	var windows []window
	switch compositor {
	case "hyprland":
		var focused hyprWindow
		if err := readJSON(run, &focused, "hyprctl", "-j", "activewindow"); err != nil {
			return nil, "", err
		}
		var clients []hyprWindow
		if err := readJSON(run, &clients, "hyprctl", "-j", "clients"); err != nil {
			return nil, "", err
		}
		for _, client := range clients {
			windows = append(windows, window{ID: client.Address, IsHerdr: client.Class == appID})
		}
		return windows, focused.Address, nil
	case "niri":
		var clients []niriWindow
		if err := readJSON(run, &clients, "niri", "msg", "--json", "windows"); err != nil {
			return nil, "", err
		}
		var focused string
		for _, client := range clients {
			id := strconv.FormatUint(client.ID, 10)
			if client.Focused {
				focused = id
			}
			windows = append(windows, window{ID: id, IsHerdr: client.AppID == appID})
		}
		return windows, focused, nil
	default:
		return nil, "", fmt.Errorf("unknown compositor %q", compositor)
	}
}

func planFocus(windows []window, focused string, previous returnWindow) focusAction {
	if slices.ContainsFunc(windows, func(w window) bool { return w.IsHerdr && w.ID == focused }) {
		if previous.Previous != "" && (previous.Herdr == "" || previous.Herdr == focused) &&
			slices.ContainsFunc(windows, func(w window) bool { return !w.IsHerdr && w.ID == previous.Previous }) {
			return focusAction{ID: previous.Previous}
		}
		return focusAction{}
	}
	for _, w := range windows {
		if w.IsHerdr && w.ID != "" {
			return focusAction{ID: w.ID, Return: returnWindow{Herdr: w.ID, Previous: focused}}
		}
	}
	return focusAction{Launch: true, Return: returnWindow{Previous: focused}}
}

func statePath(compositor string) (string, error) {
	var socket string
	switch compositor {
	case "hyprland":
		socket = os.Getenv("HYPRLAND_INSTANCE_SIGNATURE")
	case "niri":
		socket = os.Getenv("NIRI_SOCKET")
	default:
		return "", fmt.Errorf("unknown compositor %q", compositor)
	}
	runtimeDir := os.Getenv("XDG_RUNTIME_DIR")
	if socket == "" || runtimeDir == "" {
		return "", errors.New("the compositor session and XDG_RUNTIME_DIR must be set")
	}
	digest := sha256.Sum256([]byte(socket))
	return filepath.Join(runtimeDir, fmt.Sprintf("herdr-focus-%s-%x", compositor, digest[:8])), nil
}

func run(compositor string) error {
	path, err := statePath(compositor)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	var previous returnWindow
	if err := json.NewDecoder(file).Decode(&previous); err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("read previous window: %w", err)
	}
	windows, focused, err := desktopWindows(compositor, func(name string, args ...string) ([]byte, error) {
		cmd := exec.Command(name, args...)
		cmd.Stderr = os.Stderr
		return cmd.Output()
	})
	if err != nil {
		return err
	}
	action := planFocus(windows, focused, previous)
	if err := applyFocus(compositor, action); err != nil {
		return err
	}
	if previous == action.Return {
		return nil
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return err
	}
	if err := file.Truncate(0); err != nil {
		return err
	}
	return json.NewEncoder(file).Encode(action.Return)
}

func applyFocus(compositor string, action focusAction) error {
	if action.Launch {
		cmd := exec.Command(appID)
		if err := cmd.Start(); err != nil {
			return err
		}
		return cmd.Process.Release()
	}
	if action.ID == "" {
		return nil
	}
	var cmd *exec.Cmd
	if compositor == "hyprland" {
		cmd = exec.Command("hyprctl", "dispatch", fmt.Sprintf("hl.dsp.focus({ window = %q })", "address:"+action.ID))
	} else {
		cmd = exec.Command("niri", "msg", "action", "focus-window", "--id", action.ID)
	}
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "Usage: herdr-focus hyprland|niri")
		os.Exit(2)
	}
	if err := run(os.Args[1]); err != nil {
		fmt.Fprintln(os.Stderr, "herdr-focus:", err)
		os.Exit(1)
	}
}
