package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"time"
)

const agentDeadline = 65 * time.Second

type trialResult struct {
	Config  string  `json:"config"`
	Group   string  `json:"group"`
	Task    string  `json:"task"`
	OK      bool    `json:"ok"`
	Seconds float64 `json:"seconds"`
	GPU     float64 `json:"gpu_j"`
	CPU     float64 `json:"cpu_s"`
	VRAM    float64 `json:"vram_gib"`
	Load    string  `json:"load"`
	Budget  string  `json:"budget_used,omitempty"`
	In      int     `json:"in"`
	Out     int     `json:"out"`
	Stop    string  `json:"stop"`
	Error   string  `json:"error,omitempty"`
}

type trialReply struct {
	Model   string
	Choices []struct {
		Stop    string `json:"finish_reason"`
		Message struct {
			Content string
			Calls   []struct {
				Function struct{ Name, Arguments string }
			} `json:"tool_calls"`
		}
	}
	Usage struct {
		In      int `json:"prompt_tokens"`
		Out     int `json:"completion_tokens"`
		Details struct {
			Cached int `json:"cached_tokens"`
		} `json:"prompt_tokens_details"`
	}
}

func (r *trialResult) score(t task, reply trialReply, alias string) {
	r.In, r.Out = reply.Usage.In, reply.Usage.Out
	if len(reply.Choices) != 1 || reply.Model != alias || r.In < 1 || r.Out < 1 || reply.Usage.Details.Cached != 0 {
		r.Error = "invalid model, usage, cache or choice count"
		return
	}
	c := reply.Choices[0]
	r.Stop = c.Stop
	if t.call == "" {
		r.OK = c.Stop == "stop" && len(c.Message.Calls) == 0 && strings.TrimSpace(c.Message.Content) == t.expected
		return
	}
	if c.Stop != "tool_calls" || len(c.Message.Calls) != 1 {
		return
	}
	f := c.Message.Calls[0].Function
	var want, got obj
	r.OK = f.Name == t.call && json.Unmarshal([]byte(t.expected), &want) == nil && json.Unmarshal([]byte(f.Arguments), &got) == nil && reflect.DeepEqual(got, want)
}

// GPU readings include the displays. Counters are optional so absence of
// telemetry cannot silently manufacture zero-energy results or block service.
type trialMeter struct {
	power, memory []string
	cpu           string
}

func meterFor(unit string) trialMeter {
	var m trialMeter
	cg, err := command("systemctl", "--user", "show", unit, "--property=ControlGroup", "--value")
	if err == nil && filepath.Base(cg) == unit {
		m.cpu = filepath.Join("/sys/fs/cgroup", cg, "cpu.stat")
	}
	cards, _ := filepath.Glob("/sys/class/drm/card[0-9]*/device/mem_info_vram_total")
	for _, f := range cards {
		if readCounter(f) < (12 << 30) {
			continue
		}
		dir := filepath.Dir(f)
		p, _ := filepath.Glob(filepath.Join(dir, "hwmon/hwmon*/power1_average"))
		if len(p) == 1 {
			m.power = append(m.power, p[0])
		}
		m.memory = append(m.memory, filepath.Join(dir, "mem_info_vram_used"))
	}
	return m
}

func readCounter(path string) float64 {
	b, err := os.ReadFile(path)
	if err != nil {
		return -1
	}
	fields := strings.Fields(string(b))
	if len(fields) == 0 {
		return -1
	}
	if fields[0] == "usage_usec" {
		fields = fields[1:]
	}
	if len(fields) == 0 {
		return -1
	}
	n, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return -1
	}
	return n
}

func gpuSum(paths []string) float64 {
	if len(paths) != 2 {
		return -1
	}
	var sum float64
	for _, f := range paths {
		v := readCounter(f)
		if v < 0 {
			return -1
		}
		sum += v
	}
	return sum
}

func (m trialMeter) measure(r *trialResult, fn func()) {
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		r.Load, _, _ = strings.Cut(string(b), " ")
	}
	prev := gpuSum(m.power)
	peak := gpuSum(m.memory)
	first := readCounter(m.cpu)
	start := time.Now()
	done := make(chan struct{})
	go func() { defer close(done); fn() }()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	last := start
	r.CPU = -1
	for {
		finished := false
		select {
		case <-done:
			finished = true
		case <-ticker.C:
		}
		now := time.Now()
		watts := gpuSum(m.power)
		peak = max(peak, gpuSum(m.memory))
		if prev < 0 || watts < 0 {
			r.GPU = -1
		} else if r.GPU >= 0 {
			r.GPU += now.Sub(last).Seconds() * (prev + watts) / 2e6
		}
		last, prev = now, watts
		if finished {
			r.Seconds = now.Sub(start).Seconds()
			end := readCounter(m.cpu)
			if end >= first && first >= 0 {
				r.CPU = (end - first) / 1e6
			}
			r.VRAM = peak / (1 << 30)
			return
		}
	}
}

type trialServer struct {
	adaptive        bool
	client          *http.Client
	url             string
	alias           string
	weights         string
	build           string
	reasoningEffort string
	meter           trialMeter
}

func (s *trialServer) get(ctx context.Context, path string, out any) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.url+path, nil)
	if err != nil {
		return err
	}
	res, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("%s: HTTP %d", path, res.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(out)
}

func (s *trialServer) identify(ctx context.Context) error {
	var props struct {
		Model string `json:"model_alias"`
		Path  string `json:"model_path"`
		Build string `json:"build_info"`
	}
	if err := s.get(ctx, "/props", &props); err != nil {
		return err
	}
	if props.Model == "" || !filepath.IsAbs(props.Path) {
		return errors.New("unidentified model")
	}
	s.alias, s.weights, s.build = props.Model, props.Path, props.Build
	return nil
}

func (s *trialServer) idle(ctx context.Context) error {
	var slots []slot
	if err := s.get(ctx, "/slots", &slots); err != nil {
		return err
	}
	if len(slots) == 0 {
		return errors.New("no inference slots")
	}
	for _, sl := range slots {
		if sl.Busy == nil || sl.Size < 196608 {
			return errors.New("missing slot metadata or context below 192 Ki tokens")
		}
		if *sl.Busy {
			return errors.New("inference busy, leaving current requests alone")
		}
	}
	return nil
}

func (s *trialServer) runCase(ctx context.Context, t task) trialResult {
	r := trialResult{Group: t.group, Task: t.name, Config: filepath.Base(s.weights)}
	body := make(obj, len(t.req)+1)
	for k, v := range t.req {
		body[k] = v
	}
	if s.alias != "" {
		body["model"] = s.alias
	}
	if s.reasoningEffort != "" {
		body["reasoning_effort"] = s.reasoningEffort
		r.Budget = s.reasoningEffort
	}
	data, err := json.Marshal(body)
	if s.adaptive && err == nil {
		var limit int
		data, limit, err = budgetBody(data)
		if limit >= 0 {
			r.Budget = strconv.Itoa(limit)
		}
	}
	if err != nil {
		r.Error = "invalid fixture"
		return r
	}
	ctx, cancel := context.WithTimeout(ctx, agentDeadline)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.url+chatPath, bytes.NewReader(data))
	if err != nil {
		r.Error = "invalid request"
		return r
	}
	req.Header.Set("Content-Type", "application/json")
	var reply trialReply
	s.meter.measure(&r, func() {
		res, e := s.client.Do(req)
		if e != nil {
			err = e
			return
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			r.Error = res.Status
			return
		}
		if !s.adaptive && s.reasoningEffort == "" {
			r.Budget = res.Header.Get("X-Reasoning-Budget-Tokens")
		}
		err = json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&reply)
	})
	if err != nil {
		r.Error = "request failed"
		if errors.Is(err, context.DeadlineExceeded) {
			r.Error = "timeout"
		}
	} else if r.Error == "" {
		r.score(t, reply, s.alias)
	}
	return r
}

type trialSummary struct {
	Total, Correct, Tools, Agent, Reasoning, Vision, Failures int
	Seconds, P95, GPU, CPU, VRAM                              float64
}

func trialTotals(rows []trialResult) trialSummary {
	var v trialSummary
	var times []float64
	for _, r := range rows {
		v.Total++
		v.Seconds += r.Seconds
		times = append(times, r.Seconds)
		if v.GPU < 0 || r.GPU <= 0 {
			v.GPU = -1
		} else {
			v.GPU += r.GPU
		}
		if v.CPU < 0 || r.CPU < 0 {
			v.CPU = -1
		} else {
			v.CPU += r.CPU
		}
		v.VRAM = max(v.VRAM, r.VRAM)
		if r.Error != "" || r.Seconds <= 0 || r.Seconds >= agentDeadline.Seconds() || r.Stop == "length" {
			v.Failures++
		}
		if r.OK {
			v.Correct++
			switch r.Group {
			case "network", "archive":
				v.Agent++
			case "vision":
				v.Vision++
			case "reasoning":
				v.Reasoning++
			}
			if r.Stop == "tool_calls" {
				v.Tools++
			}
		}
	}
	if len(times) > 0 {
		slices.Sort(times)
		v.P95 = times[(len(times)*95-1)/100]
	}
	return v
}

func (v trialSummary) approve() error {
	if v.Total != 25 || v.Agent < 10 || v.Tools != 4 || v.Correct < 22 || v.Vision != 1 || v.Reasoning < 9 {
		return fmt.Errorf("accuracy gate: %d/25, agents %d/12, tools %d/4, reasoning %d/12, vision %d/1", v.Correct, v.Agent, v.Tools, v.Reasoning, v.Vision)
	}
	if v.Failures > 0 || v.P95 > 45 {
		return fmt.Errorf("latency or response gate: p95 %.2fs, %d errors, timeouts or truncations", v.P95, v.Failures)
	}
	return nil
}
