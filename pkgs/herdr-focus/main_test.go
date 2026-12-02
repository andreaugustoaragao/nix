package main

import (
	"errors"
	"testing"
)

func TestPlanFocus(t *testing.T) {
	herdr := window{ID: "herdr", IsHerdr: true}
	editor := window{ID: "editor"}
	fulcrum := window{ID: "fulcrum"}
	tests := []struct {
		name    string
		windows []window
		focused string
		saved   returnWindow
		want    focusAction
	}{
		{
			name:    "Herdr focused directly does not reopen Fulcrum",
			windows: []window{herdr, fulcrum}, focused: herdr.ID,
		},
		{
			name:    "jump from editor and save the return window",
			windows: []window{herdr, editor, fulcrum}, focused: editor.ID,
			want: focusAction{ID: herdr.ID, Return: returnWindow{Herdr: herdr.ID, Previous: editor.ID}},
		},
		{
			name:    "return to the exact window selected when jumping into Herdr",
			windows: []window{herdr, fulcrum, editor}, focused: herdr.ID,
			saved: returnWindow{Herdr: herdr.ID, Previous: editor.ID},
			want:  focusAction{ID: editor.ID},
		},
		{
			name:    "stay in Herdr if the return window closed",
			windows: []window{herdr, editor}, focused: herdr.ID,
			saved: returnWindow{Herdr: herdr.ID, Previous: fulcrum.ID},
		},
		{
			name:    "remember where Herdr was launched from",
			windows: []window{editor}, focused: editor.ID,
			want: focusAction{Launch: true, Return: returnWindow{Previous: editor.ID}},
		},
		{
			name:    "return after launching Herdr",
			windows: []window{herdr, editor}, focused: herdr.ID,
			saved: returnWindow{Previous: editor.ID},
			want:  focusAction{ID: editor.ID},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if action := planFocus(tt.windows, tt.focused, tt.saved); action != tt.want {
				t.Fatalf("got %+v; want %+v", action, tt.want)
			}
		})
	}
}

func TestIPCFailureDoesNotLaunch(t *testing.T) {
	unavailable := errors.New("socket unavailable")
	windows, _, err := desktopWindows("hyprland", func(string, ...string) ([]byte, error) {
		return nil, unavailable
	})
	if windows != nil || !errors.Is(err, unavailable) {
		t.Fatalf("got %v, %v; want no windows and IPC error", windows, err)
	}
}
