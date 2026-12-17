package main

import "testing"

func TestDisplay(t *testing.T) {
	sessions := []session{{"old", "wayland-2"}, {"live", "wayland-1"}}
	t.Setenv("HYPRLAND_INSTANCE_SIGNATURE", "old")
	if id, err := matchDisplay(sessions, "wayland-1"); err != nil || id != "live" {
		t.Fatal(id, err)
	}
	for _, display := range []string{"", "wayland-3"} {
		if _, err := matchDisplay(sessions, display); err == nil {
			t.Fatal("unexpected fallback")
		}
	}
	if _, err := matchDisplay(append(sessions, session{"duplicate", "wayland-1"}), "wayland-1"); err == nil {
		t.Fatal("ambiguous session")
	}
}

func TestIdentity(t *testing.T) {
	task := client{Address: "0x123", Class: "tyler-task-work-kestrel-abcdefabcdefabcd", PID: 4, Mapped: true}
	anchor := client{Address: "0x777", Class: "tyler-automation", PID: 4, Mapped: true}
	daily := client{Address: "0xaaa", Class: "tyler-work", PID: 5, Mapped: true}
	list := candidates([]client{daily, anchor, task})
	if len(list) != 1 || list[0] != task {
		t.Fatalf("wrong task set: %v", list)
	}
	if _, err := exact(list, client{Class: task.Class, PID: 5}); err == nil {
		t.Fatal("PID mismatch")
	}
	if _, err := exact(append(list, task), task); err == nil {
		t.Fatal("ambiguous task")
	}
}

func TestPlacement(t *testing.T) {
	parked := client{Workspace: workspace{Name: parking}, Floating: true}
	tile := client{Workspace: workspace{ID: 4}}
	floating := tile
	floating.Floating = true
	for _, tc := range []struct {
		win                   client
		op, state, dest, next string
	}{
		{parked, "handoff", "running", "here", "temporary"},
		{floating, "handoff", "running", "", "paused"},
		{tile, "handoff", "running", "", "paused"},
		{floating, "resume", "temporary", parking, "running"},
		{tile, "resume", "temporary", "", "running"},
		{floating, "resume", "paused", "", "running"},
		{floating, "show", "temporary", "here", "paused"},
		{tile, "toggle", "running", parking, "running"},
		{parked, "toggle", "paused", "here", "paused"},
		{tile, "finish", "running", "", "finished"},
	} {
		if dest, next := plan(tc.win, tc.op, tc.state); dest != tc.dest || next != tc.next {
			t.Errorf("%+v: got %q %q", tc, dest, next)
		}
	}
}
