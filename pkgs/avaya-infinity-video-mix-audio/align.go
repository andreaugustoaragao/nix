package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

type alignmentData struct {
	Characters                 []string  `json:"characters"`
	CharacterStartTimesSeconds []float64 `json:"character_start_times_seconds"`
	CharacterEndTimesSeconds   []float64 `json:"character_end_times_seconds"`
}

type alignedWord struct {
	Text  string  `json:"text"`
	Start float64 `json:"start"`
	End   float64 `json:"end"`
}

type timestampDoc struct {
	Source    string        `json:"source"`
	Text      string        `json:"text"`
	Alignment alignmentData `json:"alignment"`
	Words     []alignedWord `json:"words,omitempty"`
}

type whisperOJFOFFsets struct {
	From int64 `json:"from"`
	To   int64 `json:"to"`
}

type whisperOJFToken struct {
	Text    string            `json:"text"`
	Offsets whisperOJFOFFsets `json:"offsets"`
}

type whisperOJFSegment struct {
	Text   string            `json:"text"`
	Tokens []whisperOJFToken `json:"tokens"`
}

type whisperOJFDoc struct {
	Transcription []whisperOJFSegment `json:"transcription"`
}

func whisperBin() string {
	if v := strings.TrimSpace(os.Getenv("WHISPER_CLI")); v != "" {
		return v
	}
	return "whisper-cli"
}

func defaultWhisperModel() (string, error) {
	if v := strings.TrimSpace(os.Getenv("WHISPER_MODEL")); v != "" {
		return v, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cache", "whisper-cpp", "ggml-large-v3-turbo.bin"), nil
}

func timestampsPathFor(audioPath string) string {
	ext := filepath.Ext(audioPath)
	stem := strings.TrimSuffix(filepath.Base(audioPath), ext)
	return filepath.Join(filepath.Dir(audioPath), stem+".timestamps.json")
}

func isWhisperControlToken(text string) bool {
	trimmed := strings.TrimSpace(text)
	return strings.HasPrefix(trimmed, "[_") && strings.HasSuffix(trimmed, "]")
}

func parseWhisperOJF(raw []byte) (*timestampDoc, error) {
	var parsed whisperOJFDoc
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, fmt.Errorf("parse whisper JSON: %w", err)
	}

	var (
		chars  []string
		starts []float64
		ends   []float64
		words  []alignedWord
		curBuf strings.Builder
		curSt  float64
		curEn  float64
		inWord bool
		lastT  float64
	)

	flushWord := func() {
		if !inWord {
			return
		}
		w := curBuf.String()
		if w != "" {
			words = append(words, alignedWord{
				Text:  w,
				Start: roundN(curSt, 3),
				End:   roundN(curEn, 3),
			})
		}
		curBuf.Reset()
		inWord = false
	}

	for _, seg := range parsed.Transcription {
		for _, tok := range seg.Tokens {
			if tok.Text == "" || isWhisperControlToken(tok.Text) {
				continue
			}
			fromS := math.Max(0, float64(tok.Offsets.From)/1000.0)
			toS := math.Max(fromS, float64(tok.Offsets.To)/1000.0)
			if fromS < lastT {
				fromS = lastT
			}
			if toS < fromS {
				toS = fromS
			}

			runes := []rune(tok.Text)
			firstNonWS := -1
			lastNonWS := -1
			nonWSCount := 0
			for i, r := range runes {
				if !unicode.IsSpace(r) {
					if firstNonWS == -1 {
						firstNonWS = i
					}
					lastNonWS = i
					nonWSCount++
				}
			}

			nonWSIdx := 0
			span := toS - fromS
			for i, r := range runes {
				var rSt, rEn float64
				if unicode.IsSpace(r) {
					if firstNonWS == -1 || i < firstNonWS {
						rSt, rEn = fromS, fromS
					} else if i > lastNonWS {
						rSt, rEn = toS, toS
					} else {
						mid := fromS
						if nonWSCount > 0 {
							mid = fromS + span*(float64(nonWSIdx)/float64(nonWSCount))
						}
						rSt, rEn = mid, mid
					}
					flushWord()
				} else {
					if nonWSCount > 0 {
						rSt = fromS + span*(float64(nonWSIdx)/float64(nonWSCount))
						rEn = fromS + span*(float64(nonWSIdx+1)/float64(nonWSCount))
					} else {
						rSt, rEn = fromS, toS
					}
					nonWSIdx++
					if !inWord {
						curSt = rSt
						inWord = true
					}
					curBuf.WriteRune(r)
					curEn = rEn
				}
				chars = append(chars, string(r))
				starts = append(starts, roundN(rSt, 3))
				ends = append(ends, roundN(rEn, 3))
			}
			lastT = toS
		}
		flushWord()
	}

	if len(chars) == 0 {
		return nil, errors.New("whisper produced no aligned tokens")
	}

	textParts := make([]string, 0, len(words))
	for _, w := range words {
		textParts = append(textParts, w.Text)
	}
	return &timestampDoc{
		Source: "whisper-cli",
		Text:   strings.Join(textParts, " "),
		Alignment: alignmentData{
			Characters:                 chars,
			CharacterStartTimesSeconds: starts,
			CharacterEndTimesSeconds:   ends,
		},
		Words: words,
	}, nil
}

func whisperAlignFile(audioPath, lang, whisperModel string) (*timestampDoc, error) {
	if strings.TrimSpace(whisperModel) == "" {
		var err error
		whisperModel, err = defaultWhisperModel()
		if err != nil {
			return nil, fmt.Errorf("resolve whisper model: %w", err)
		}
	}
	if _, err := os.Stat(whisperModel); err != nil {
		return nil, fmt.Errorf("whisper model not found at %s (set WHISPER_MODEL to override)", whisperModel)
	}
	if strings.TrimSpace(lang) == "" {
		lang = "auto"
	}

	tmpDir, err := os.MkdirTemp("", "avaya-whisper-align-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)

	wavPath := filepath.Join(tmpDir, "audio16k.wav")
	if err := runFFmpeg(
		"-nostdin", "-hide_banner", "-loglevel", "error", "-y",
		"-i", audioPath,
		"-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le",
		wavPath,
	); err != nil {
		return nil, fmt.Errorf("prepare 16k WAV for whisper alignment: %w", err)
	}

	outPrefix := filepath.Join(tmpDir, "align")
	cmd := exec.Command(
		whisperBin(),
		"-ojf", "-of", outPrefix,
		"-np", "-ng", "-t", "4",
		"-l", lang,
		"-m", whisperModel,
		"-f", wavPath,
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("whisper-cli align failed (%v): %s", err, strings.TrimSpace(stderr.String()))
	}

	raw, err := os.ReadFile(outPrefix + ".json")
	if err != nil {
		return nil, fmt.Errorf("read whisper JSON output: %w", err)
	}
	doc, err := parseWhisperOJF(raw)
	if err != nil {
		return nil, err
	}

	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return nil, err
	}
	tsPath := timestampsPathFor(audioPath)
	tmpOut := tsPath + ".tmp"
	if err := os.WriteFile(tmpOut, append(encoded, '\n'), 0o644); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpOut, tsPath); err != nil {
		_ = os.Remove(tmpOut)
		return nil, err
	}
	return doc, nil
}

func wordsFromCharAlignment(chars []string, starts, ends []float64) []alignedWord {
	n := min(len(chars), len(starts), len(ends))
	var (
		words  []alignedWord
		buf    strings.Builder
		st, en float64
		inWord bool
	)
	flush := func() {
		if !inWord {
			return
		}
		if buf.Len() > 0 {
			words = append(words, alignedWord{
				Text:  buf.String(),
				Start: roundN(st, 3),
				End:   roundN(en, 3),
			})
		}
		buf.Reset()
		inWord = false
	}
	for i := range n {
		r, _ := utf8.DecodeRuneInString(chars[i])
		if chars[i] == "" || unicode.IsSpace(r) {
			flush()
			continue
		}
		if !inWord {
			st = starts[i]
			inWord = true
		}
		buf.WriteString(chars[i])
		en = ends[i]
	}
	flush()
	return words
}

func loadAlignmentWords(audioPath string) ([]alignedWord, bool) {
	raw, err := os.ReadFile(timestampsPathFor(audioPath))
	if err != nil {
		return nil, false
	}
	var doc struct {
		Words               []alignedWord `json:"words"`
		Alignment           alignmentData `json:"alignment"`
		NormalizedAlignment alignmentData `json:"normalized_alignment"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, false
	}
	if len(doc.Words) > 0 {
		return doc.Words, true
	}
	if len(doc.Alignment.Characters) > 0 {
		words := wordsFromCharAlignment(
			doc.Alignment.Characters,
			doc.Alignment.CharacterStartTimesSeconds,
			doc.Alignment.CharacterEndTimesSeconds,
		)
		return words, len(words) > 0
	}
	if len(doc.NormalizedAlignment.Characters) > 0 {
		words := wordsFromCharAlignment(
			doc.NormalizedAlignment.Characters,
			doc.NormalizedAlignment.CharacterStartTimesSeconds,
			doc.NormalizedAlignment.CharacterEndTimesSeconds,
		)
		return words, len(words) > 0
	}
	return nil, false
}

func normalizeAlnum(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func normalizeCaptionWords(s string) []string {
	fields := strings.Fields(s)
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		norm := normalizeAlnum(f)
		if norm != "" {
			out = append(out, norm)
		}
	}
	return out
}

func alignCaptionsToWords(captions []string, words []alignedWord, speechStart, speechEnd float64) ([]captionCue, bool) {
	if len(captions) == 0 || len(words) == 0 || speechEnd <= speechStart {
		return nil, false
	}

	type normWord struct {
		norm  string
		start float64
		end   float64
	}
	nWords := make([]normWord, 0, len(words))
	for _, w := range words {
		nw := normalizeAlnum(w.Text)
		if nw == "" {
			continue
		}
		nWords = append(nWords, normWord{norm: nw, start: w.Start, end: w.End})
	}
	if len(nWords) == 0 {
		return nil, false
	}

	type cueMatch struct {
		matched bool
		start   float64
		end     float64
	}
	matches := make([]cueMatch, len(captions))
	cursor := 0
	matchedCount := 0

	for i, capText := range captions {
		tokens := normalizeCaptionWords(capText)
		if len(tokens) == 0 {
			continue
		}
		firstTok := tokens[0]
		lastTok := tokens[len(tokens)-1]

		startIdx := -1
		maxStartLookahead := min(len(nWords), cursor+8)
		for j := cursor; j < maxStartLookahead; j++ {
			if nWords[j].norm == firstTok || strings.HasPrefix(nWords[j].norm, firstTok) || strings.HasPrefix(firstTok, nWords[j].norm) {
				startIdx = j
				break
			}
		}
		if startIdx == -1 && len(tokens) >= 2 {
			secondTok := tokens[1]
			for j := cursor; j < maxStartLookahead; j++ {
				if nWords[j].norm == secondTok {
					startIdx = max(cursor, j-1)
					break
				}
			}
		}
		if startIdx == -1 {
			continue
		}

		expectedEnd := min(len(nWords)-1, startIdx+len(tokens)-1)
		endIdx := expectedEnd
		searchLo := max(startIdx, expectedEnd-3)
		searchHi := min(len(nWords)-1, expectedEnd+4)
		for j := searchLo; j <= searchHi; j++ {
			if nWords[j].norm == lastTok || strings.HasPrefix(nWords[j].norm, lastTok) || strings.HasPrefix(lastTok, nWords[j].norm) {
				endIdx = j
				break
			}
		}
		if endIdx < startIdx {
			endIdx = startIdx
		}

		st := math.Max(speechStart, math.Min(speechEnd, speechStart+nWords[startIdx].start))
		en := math.Max(st, math.Min(speechEnd, speechStart+nWords[endIdx].end))
		matches[i] = cueMatch{matched: true, start: st, end: en}
		matchedCount++
		cursor = min(len(nWords)-1, endIdx+1)
	}

	if matchedCount*2 < len(captions) {
		return nil, false
	}

	cues := make([]captionCue, len(captions))
	prevEnd := speechStart
	for i, capText := range captions {
		st := prevEnd
		en := speechEnd
		if matches[i].matched {
			st = math.Max(prevEnd, matches[i].start)
			en = math.Max(st+0.15, matches[i].end)
		} else {
			// Interpolate cleanly until the next matched cue (or speechEnd).
			nextStart := speechEnd
			rem := len(captions) - i
			for k := i + 1; k < len(captions); k++ {
				if matches[k].matched {
					nextStart = matches[k].start
					rem = k - i
					break
				}
			}
			span := math.Max(0.15, nextStart-st)
			en = st + span/float64(rem)
		}
		if i == len(captions)-1 {
			en = math.Min(speechEnd, math.Max(st+0.15, en))
		} else {
			en = math.Min(speechEnd, en)
		}
		if en < st {
			en = st
		}
		cues[i] = captionCue{start: st, end: en, text: capText}
		prevEnd = en
	}
	return cues, true
}
