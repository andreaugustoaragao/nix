package main

import (
	"encoding/binary"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeTestPCM16WAV(t *testing.T, path string, sampleRate, channels int, samples []int16) {
	t.Helper()
	dataSize := uint32(len(samples) * 2)
	byteRate := uint32(sampleRate * channels * 2)
	blockAlign := uint16(channels * 2)

	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	write := func(v any) {
		if err := binary.Write(f, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	_, _ = f.Write([]byte("RIFF"))
	write(uint32(36 + dataSize))
	_, _ = f.Write([]byte("WAVE"))
	_, _ = f.Write([]byte("fmt "))
	write(uint32(16))
	write(uint16(1))
	write(uint16(channels))
	write(uint32(sampleRate))
	write(byteRate)
	write(blockAlign)
	write(uint16(16))
	_, _ = f.Write([]byte("data"))
	write(dataSize)
	for _, s := range samples {
		write(s)
	}
}

func TestFmtSRTAndVTT(t *testing.T) {
	if got := fmtSRT(3661.25); got != "01:01:01,250" {
		t.Fatalf("fmtSRT(3661.25) = %q, want 01:01:01,250", got)
	}
	if got := fmtVTT(3661.25); got != "01:01:01.250" {
		t.Fatalf("fmtVTT(3661.25) = %q, want 01:01:01.250", got)
	}
}

func TestDeriveDeliveryName(t *testing.T) {
	got := deriveDeliveryName(audioPlan{Version: "v002"}, "/tmp/20261209-Fulcrum-Overview-Video")
	if got != "20261209-Fulcrum-Overview-v002" {
		t.Fatalf("got %q, want 20261209-Fulcrum-Overview-v002", got)
	}
	got2 := deriveDeliveryName(audioPlan{Version: "v001", DeliveryName: "custom-name"}, "/tmp/20261209-Foo")
	if got2 != "custom-name" {
		t.Fatalf("got %q, want custom-name", got2)
	}
	got3 := deriveDeliveryName(audioPlan{Version: "v003"}, "/tmp/unprefixed")
	if got3 != "v003" {
		t.Fatalf("got %q, want v003", got3)
	}
}

func TestVoicedRMSAndContinuity(t *testing.T) {
	dir := t.TempDir()
	sr := 1000 // lightweight sample rate for fast deterministic unit test
	durS := 45
	nFrames := sr * durS

	voiceSamples := make([]int16, nFrames*2)
	musicSamples := make([]int16, nFrames*2)
	for i := range nFrames {
		// Constant full-scale * 0.5 for voice, 0.05 for music (~20 dB separation).
		v := int16(16384 * math.Sin(2*math.Pi*440*float64(i)/float64(sr)))
		m := int16(1638 * math.Sin(2*math.Pi*220*float64(i)/float64(sr)))
		voiceSamples[i*2], voiceSamples[i*2+1] = v, v
		musicSamples[i*2], musicSamples[i*2+1] = m, m
	}

	vPath := filepath.Join(dir, "voice.wav")
	mPath := filepath.Join(dir, "music.wav")
	writeTestPCM16WAV(t, vPath, sr, 2, voiceSamples)
	writeTestPCM16WAV(t, mPath, sr, 2, musicSamples)

	vDB, mDB, err := wavVoicedRMSDB(vPath, mPath, []interval{{start: 5, end: 40}})
	if err != nil {
		t.Fatalf("wavVoicedRMSDB error: %v", err)
	}
	diff := vDB - mDB
	if diff < 19.5 || diff > 20.5 {
		t.Fatalf("expected ~20 dB separation, got %.2f dB (v=%.2f m=%.2f)", diff, vDB, mDB)
	}

	cont, err := verifyMusicContinuity(mPath, float64(durS))
	if err != nil {
		t.Fatalf("expected continuity pass, got error: %v", err)
	}
	if cont["checked_windows"].(int) == 0 {
		t.Fatalf("expected > 0 checked windows, got %v", cont)
	}

	// Inject a 10-second silence dropout at t=20..30s and confirm failure.
	for i := 20 * sr; i < 30*sr; i++ {
		musicSamples[i*2] = 0
		musicSamples[i*2+1] = 0
	}
	mDropPath := filepath.Join(dir, "music_drop.wav")
	writeTestPCM16WAV(t, mDropPath, sr, 2, musicSamples)
	if _, err := verifyMusicContinuity(mDropPath, float64(durS)); err == nil || !strings.Contains(err.Error(), "continuity check FAILED") {
		t.Fatalf("expected continuity failure for dropout, got: %v", err)
	}
}
