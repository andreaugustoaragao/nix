package main

import (
	"encoding/binary"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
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

func TestParseWhisperOJFAndTailGate(t *testing.T) {
	sample := []byte(`{
		"transcription": [
			{
				"text": " Teste rápido.",
				"tokens": [
					{"text": "[_BEG_]", "offsets": {"from": 0, "to": 0}},
					{"text": " T", "offsets": {"from": 50, "to": 70}},
					{"text": "este", "offsets": {"from": 70, "to": 350}},
					{"text": " rápido", "offsets": {"from": 350, "to": 780}},
					{"text": ".", "offsets": {"from": 780, "to": 820}},
					{"text": "[_TT_100]", "offsets": {"from": 820, "to": 820}}
				]
			}
		]
	}`)

	doc, err := parseWhisperOJF(sample)
	if err != nil {
		t.Fatalf("parseWhisperOJF error: %v", err)
	}
	if doc.Source != "whisper-cli" {
		t.Fatalf("source = %q, want whisper-cli", doc.Source)
	}
	if len(doc.Words) != 2 {
		t.Fatalf("got %d words (%+v), want 2", len(doc.Words), doc.Words)
	}
	if doc.Words[0].Text != "Teste" || doc.Words[0].Start != 0.05 || doc.Words[0].End != 0.35 {
		t.Fatalf("word[0] = %+v, want {Teste 0.05 0.35}", doc.Words[0])
	}
	if doc.Words[1].Text != "rápido." || doc.Words[1].Start != 0.35 || doc.Words[1].End != 0.82 {
		t.Fatalf("word[1] = %+v, want {rápido. 0.35 0.82}", doc.Words[1])
	}
	if len(doc.Alignment.Characters) != len(doc.Alignment.CharacterEndTimesSeconds) || len(doc.Alignment.Characters) == 0 {
		t.Fatalf("mismatched alignment arrays: %+v", doc.Alignment)
	}

	dir := t.TempDir()
	audioPath := filepath.Join(dir, "ch01.wav")
	writeTestPCM16WAV(t, audioPath, 1000, 1, make([]int16, 1500))
	encoded, _ := json.Marshal(doc)
	if err := os.WriteFile(timestampsPathFor(audioPath), encoded, 0o644); err != nil {
		t.Fatal(err)
	}

	gate := detectCleanTailCutoff(audioPath, 1.50)
	if gate == nil {
		t.Fatalf("expected detectCleanTailCutoff to trigger on whisper timestamps")
	}
	if gate.lastAlnum < 0.77 || gate.lastAlnum > 0.79 {
		t.Fatalf("lastAlnum = %.3f, want ~0.780", gate.lastAlnum)
	}
}

func TestAlignCaptionsToWords(t *testing.T) {
	words := []alignedWord{
		{Text: "Welcome", Start: 0.1, End: 0.5},
		{Text: "to", Start: 0.5, End: 0.65},
		{Text: "Avaya.", Start: 0.65, End: 1.2},
		{Text: "Clusters", Start: 1.5, End: 2.0},
		{Text: "run", Start: 2.0, End: 2.3},
		{Text: "99.99%", Start: 2.3, End: 3.1},
	}
	cues, ok := alignCaptionsToWords(
		[]string{"Welcome to Avaya.", "Clusters run 99.99%"},
		words,
		1.0,
		5.0,
	)
	if !ok || len(cues) != 2 {
		t.Fatalf("alignCaptionsToWords failed: ok=%v cues=%+v", ok, cues)
	}
	if math.Abs(cues[0].start-1.1) > 0.01 || math.Abs(cues[0].end-2.2) > 0.01 {
		t.Fatalf("cue[0] = %+v, want start~1.1 end~2.2", cues[0])
	}
	if math.Abs(cues[1].start-2.5) > 0.01 || math.Abs(cues[1].end-4.1) > 0.01 {
		t.Fatalf("cue[1] = %+v, want start~2.5 end~4.1", cues[1])
	}

	// Verify ElevenLabs character-alignment reconstruction path.
	dir := t.TempDir()
	elAudio := filepath.Join(dir, "el.wav")
	elTS := []byte(`{"alignment":{"characters":["H","i"," ","A","I"],"character_start_times_seconds":[0.0,0.1,0.2,0.3,0.4],"character_end_times_seconds":[0.1,0.2,0.2,0.4,0.6]}}`)
	if err := os.WriteFile(timestampsPathFor(elAudio), elTS, 0o644); err != nil {
		t.Fatal(err)
	}
	reconstructed, ok := loadAlignmentWords(elAudio)
	if !ok || len(reconstructed) != 2 || reconstructed[0].Text != "Hi" || reconstructed[1].Text != "AI" {
		t.Fatalf("loadAlignmentWords(el) = %v, %+v", ok, reconstructed)
	}
}

func TestSynthesizeChapterLocalTTS(t *testing.T) {
	dir := t.TempDir()
	voicesDir := filepath.Join(dir, "voices")
	if err := os.MkdirAll(voicesDir, 0o755); err != nil {
		t.Fatal(err)
	}
	refWAV := filepath.Join(voicesDir, "andre-pt.wav")
	writeTestPCM16WAV(t, refWAV, 48000, 1, make([]int16, 4800))
	if err := os.WriteFile(filepath.Join(voicesDir, "andre-pt.txt"), []byte("Olá, teste."), 0o644); err != nil {
		t.Fatal(err)
	}

	var gotPayload map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/audio/speech":
			if err := json.NewDecoder(r.Body).Decode(&gotPayload); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			tmp := filepath.Join(dir, "resp.wav")
			writeTestPCM16WAV(t, tmp, 48000, 1, make([]int16, 2400))
			data, _ := os.ReadFile(tmp)
			w.Header().Set("Content-Type", "audio/wav")
			_, _ = w.Write(data)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	tts := &ttsConfig{
		Provider:  "local-tts",
		URL:       srv.URL,
		VoicesDir: voicesDir,
		Voice:     "andre-pt",
	}
	dest := filepath.Join(dir, "out", "ch01.wav")
	if err := synthesizeChapterLocalTTS(tts, map[string]any{"narration": "Capítulo um."}, dest); err != nil {
		t.Fatalf("synthesizeChapterLocalTTS continuation failed: %v", err)
	}
	if gotPayload["prompt_text"] != "Olá, teste." || gotPayload["input"] != "Capítulo um." {
		t.Fatalf("unexpected continuation payload: %+v", gotPayload)
	}
	if ref, ok := gotPayload["reference_audio"].(string); !ok || ref == "" {
		t.Fatalf("expected non-empty reference_audio base64")
	}

	// Mutual exclusion: style + continuation (.txt) voice must fail.
	if err := synthesizeChapterLocalTTS(tts, map[string]any{"narration": "Teste", "style": "faster"}, dest); err == nil {
		t.Fatalf("expected error combining style with continuation voice")
	}

	// Voice Design mode (no voice / ref).
	ttsDesign := &ttsConfig{Provider: "local-tts", URL: srv.URL, Style: "warm narrator"}
	dest2 := filepath.Join(dir, "out", "ch02.wav")
	if err := synthesizeChapterLocalTTS(ttsDesign, map[string]any{"narration": "Hello."}, dest2); err != nil {
		t.Fatalf("synthesizeChapterLocalTTS design failed: %v", err)
	}
	if gotPayload["input"] != "(warm narrator)Hello." {
		t.Fatalf("got input %q, want (warm narrator)Hello.", gotPayload["input"])
	}
}
