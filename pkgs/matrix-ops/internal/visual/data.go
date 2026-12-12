// Package visual renders fixed, read-only network views. No caller can supply
// SVG, PromQL, filenames or renderer flags.
package visual

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"time"

	"faragao.net/matrix-ops/internal/clients"
)

const samples = 289
const step = 5 * time.Minute

type series [samples]float64
type Traffic struct {
	End      time.Time
	Down, Up series
}

func ReadTraffic(ctx context.Context, be *clients.Backend, now time.Time) (Traffic, error) {
	t := Traffic{End: now.Truncate(step)}
	for _, direction := range []string{"In", "Out"} {
		target := &t.Down
		if direction == "Out" {
			target = &t.Up
		}
		for i := range target {
			target[i] = math.NaN()
		}
		start := t.End.Add(-24 * time.Hour)
		q := url.Values{
			"query": {fmt.Sprintf(`sum(rate(ifHC%sOctets{device="tamatoa",ifAlias="wan-quantum-nid"}[5m]) * 8) / 1e6`, direction)},
			"start": {strconv.FormatInt(start.Unix(), 10)}, "end": {strconv.FormatInt(t.End.Unix(), 10)}, "step": {"300"}}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, be.PrometheusURL+"/api/v1/query_range?"+q.Encode(), nil)
		if err != nil {
			return t, err
		}
		resp, err := be.HTTP.Do(req)
		if err != nil {
			return t, err
		}
		var result struct {
			Status string
			Data   struct {
				Result []struct{ Values [][2]json.RawMessage }
			}
		}
		err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&result)
		resp.Body.Close()
		if err != nil || resp.StatusCode != 200 || result.Status != "success" || len(result.Data.Result) != 1 {
			return t, errors.New("WAN data unavailable")
		}
		count := 0
		for _, pair := range result.Data.Result[0].Values {
			var stamp float64
			var value string
			if json.Unmarshal(pair[0], &stamp) != nil || json.Unmarshal(pair[1], &value) != nil {
				continue
			}
			delta := int64(stamp) - start.Unix()
			v, err := strconv.ParseFloat(value, 64)
			if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 || delta%300 != 0 || delta < 0 || delta/300 >= samples {
				continue
			}
			target[delta/300] = v
			count++
		}
		if count < 2 {
			return t, errors.New("insufficient WAN measurements")
		}
	}
	return t, nil
}

type State int

const (
	Missing State = iota
	Pass
	Fail
)

func ReadProbes(ctx context.Context, be *clients.Backend) map[string]State {
	seen := map[string]State{}
	values, err := be.QueryProm(ctx, `probe_success{job="blackbox_icmp"}`)
	if err == nil {
		for _, s := range values {
			if s.Value == 1 {
				seen[s.Metric["device"]] = Pass
			} else if s.Value == 0 {
				seen[s.Metric["device"]] = Fail
			}
		}
	}
	if v, found, err := be.ScalarValue(ctx, `up{job="node",device="maui"}`); err == nil && found {
		if v == 1 {
			seen["maui"] = Pass
		} else if v == 0 {
			seen["maui"] = Fail
		}
	}
	return seen
}
