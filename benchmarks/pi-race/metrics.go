package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
)

type SessionMetrics struct {
	DeclaredTools   []string `json:"declared_tools"`
	AssistantTurns  int      `json:"assistant_turns"`
	ToolCalls       int      `json:"tool_calls"`
	RaceRecallCalls int      `json:"race_recall_calls"`
	Compactions     int      `json:"compactions"`
	ErrorResponses  int      `json:"error_responses"`
	InputTokens     int64    `json:"input_tokens"`
	OutputTokens    int64    `json:"output_tokens"`
	CacheReadTokens int64    `json:"cache_read_tokens"`
	CacheWriteToks  int64    `json:"cache_write_tokens"`
	TotalTokens     int64    `json:"total_tokens"`
	CacheHitRatio   float64  `json:"cache_hit_ratio"`
}

type TelemetryMetrics struct {
	Requests        int `json:"requests"`
	Epochs          int `json:"epochs"`
	VoluntaryEpochs int `json:"voluntary_epochs"`
	ColdEpochs      int `json:"cold_epochs"`
	ForcedEpochs    int `json:"forced_epochs"`
	RefusedEpochs   int `json:"refused_epochs"`
	PrefixBreaks    int `json:"prefix_breaks"`
	MaxMaskedCount  int `json:"max_masked_count"`
	MaxRawEstTokens int `json:"max_raw_est_tokens"`
	MaxViewEstToks  int `json:"max_view_est_tokens"`
	Recalls         int `json:"recalls"`
}

type RateCard struct {
	Name       string
	InputPerM  float64
	ReadPerM   float64
	WritePerM  float64
	OutputPerM float64
}

var CounterfactualRateCards = []RateCard{
	{Name: "Gemini-25% (legacy)", InputPerM: 1.25, ReadPerM: 0.3125, WritePerM: 1.25, OutputPerM: 10.0},
	{Name: "Gemini-10% (3.x)", InputPerM: 2.00, ReadPerM: 0.20, WritePerM: 2.00, OutputPerM: 12.0},
	{Name: "Gemini-4-Neon (5%)", InputPerM: 3.00, ReadPerM: 0.15, WritePerM: 3.00, OutputPerM: 15.0},
	{Name: "Claude-5m (10%/125%)", InputPerM: 3.00, ReadPerM: 0.30, WritePerM: 3.75, OutputPerM: 15.0},
	{Name: "OpenAI-Codex (10%)", InputPerM: 2.00, ReadPerM: 0.20, WritePerM: 2.00, OutputPerM: 8.0},
	{Name: "GPT-6.2-Sol (5%/125%)", InputPerM: 2.00, ReadPerM: 0.10, WritePerM: 2.50, OutputPerM: 10.0},
}

// ComputeCounterfactualUSD re-prices provider-reported token counts under a published rate card.
// When the underlying provider reports cacheWrite === 0 (OpenAI/Google encode cache misses inside
// `input`), applying an Anthropic 1.25x cache-write card maps `input` to `effectiveCacheWrite`
// so the 0.25x cache-miss surcharge is never dropped.
func ComputeCounterfactualUSD(m SessionMetrics, card RateCard) float64 {
	effInput := m.InputTokens
	effWrite := m.CacheWriteToks
	if effWrite == 0 && card.WritePerM > card.InputPerM {
		effWrite = m.InputTokens
		effInput = 0
	}
	return (float64(effInput)*card.InputPerM +
		float64(m.CacheReadTokens)*card.ReadPerM +
		float64(effWrite)*card.WritePerM +
		float64(m.OutputTokens)*card.OutputPerM) / 1_000_000.0
}

func ParseSessionJSONL(path string) (SessionMetrics, error) {
	f, err := os.Open(path)
	if err != nil {
		return SessionMetrics{}, err
	}
	defer f.Close()

	var m SessionMetrics
	toolSet := make(map[string]struct{})
	scanner := bufio.NewScanner(f)
	// Session lines can carry large tool outputs; allow up to 16 MiB per line.
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var raw struct {
			Type    string          `json:"type"`
			Message json.RawMessage `json:"message"`
		}
		if err := json.Unmarshal([]byte(line), &raw); err != nil {
			continue
		}
		if raw.Type == "compaction" {
			m.Compactions++
			continue
		}
		if raw.Type != "message" || len(raw.Message) == 0 {
			continue
		}
		var msg struct {
			Role       string `json:"role"`
			StopReason string `json:"stopReason"`
			ToolsAdded []struct {
				Name string `json:"name"`
			} `json:"toolsAdded"`
			Content json.RawMessage `json:"content"`
			Usage   *struct {
				Input       int64 `json:"input"`
				Output      int64 `json:"output"`
				CacheRead   int64 `json:"cacheRead"`
				CacheWrite  int64 `json:"cacheWrite"`
				TotalTokens int64 `json:"totalTokens"`
			} `json:"usage"`
		}
		if err := json.Unmarshal(raw.Message, &msg); err != nil {
			continue
		}
		switch msg.Role {
		case "system":
			for _, t := range msg.ToolsAdded {
				if t.Name != "" {
					toolSet[t.Name] = struct{}{}
				}
			}
		case "assistant":
			m.AssistantTurns++
			if msg.StopReason == "error" || msg.StopReason == "aborted" {
				m.ErrorResponses++
			}
			if msg.Usage != nil {
				m.InputTokens += msg.Usage.Input
				m.OutputTokens += msg.Usage.Output
				m.CacheReadTokens += msg.Usage.CacheRead
				m.CacheWriteToks += msg.Usage.CacheWrite
				m.TotalTokens += msg.Usage.TotalTokens
			}
			var blocks []struct {
				Type string `json:"type"`
				Name string `json:"name"`
			}
			if err := json.Unmarshal(msg.Content, &blocks); err == nil {
				for _, b := range blocks {
					if b.Type == "toolCall" {
						m.ToolCalls++
						if b.Name == "race_recall" {
							m.RaceRecallCalls++
						}
					}
				}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return SessionMetrics{}, err
	}

	for name := range toolSet {
		m.DeclaredTools = append(m.DeclaredTools, name)
	}
	slices.Sort(m.DeclaredTools)

	denom := m.InputTokens + m.CacheReadTokens + m.CacheWriteToks
	if denom > 0 {
		m.CacheHitRatio = float64(m.CacheReadTokens) / float64(denom)
	}
	return m, nil
}

// ValidateDeclaredTools enforces the pre-aggregation tool-set contract so
// misconfigured runs (such as `--tools` silently stripping `race_recall`) fail loudly.
func ValidateDeclaredTools(arm string, declared []string) error {
	hasRecall := slices.Contains(declared, "race_recall")
	if arm == "plain" && hasRecall {
		return fmt.Errorf("arm %q unexpectedly declared race_recall (tools=%v)", arm, declared)
	}
	if strings.HasPrefix(arm, "race") && !hasRecall {
		return fmt.Errorf("arm %q did NOT declare race_recall (tools=%v)", arm, declared)
	}
	return nil
}

func ParseTelemetryJSONL(path string) (TelemetryMetrics, error) {
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return TelemetryMetrics{}, nil
		}
		return TelemetryMetrics{}, err
	}
	defer f.Close()

	var t TelemetryMetrics
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 32*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var rec struct {
			Type            string `json:"type"`
			Kind            string `json:"kind"`
			CutDecision     string `json:"cutDecision"`
			PrefixUnchanged bool   `json:"prefixUnchanged"`
			MaskedCount     int    `json:"maskedCount"`
			RawEstTokens    int    `json:"rawEstTokens"`
			ViewEstTokens   int    `json:"viewEstTokens"`
		}
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			continue
		}
		switch rec.Type {
		case "request":
			t.Requests++
			if !rec.PrefixUnchanged {
				t.PrefixBreaks++
			}
			if rec.CutDecision == "refused" {
				t.RefusedEpochs++
			}
			if rec.MaskedCount > t.MaxMaskedCount {
				t.MaxMaskedCount = rec.MaskedCount
			}
			if rec.RawEstTokens > t.MaxRawEstTokens {
				t.MaxRawEstTokens = rec.RawEstTokens
			}
			if rec.ViewEstTokens > t.MaxViewEstToks {
				t.MaxViewEstToks = rec.ViewEstTokens
			}
		case "epoch":
			t.Epochs++
			switch rec.Kind {
			case "voluntary":
				t.VoluntaryEpochs++
			case "cold":
				t.ColdEpochs++
			case "forced":
				t.ForcedEpochs++
			}
		case "recall":
			t.Recalls++
		}
	}
	return t, scanner.Err()
}
