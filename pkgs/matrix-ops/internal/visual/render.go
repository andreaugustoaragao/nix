package visual

import (
	"bytes"
	"context"
	"fmt"
	"html"
	"image/png"
	"math"
	"os"
	"os/exec"
	"strings"
	"time"
)

type Figure struct {
	SVG, Caption, Name string
	Width, Height      int
}

func (f Figure) PNG(ctx context.Context) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	fonts := os.Getenv("MATRIX_FONT_DIR")
	cmd := exec.CommandContext(ctx, os.Getenv("MATRIX_RESVG"), "--skip-system-fonts", "--use-font-file", fonts+"/DejaVuSans.ttf", "--use-font-file", fonts+"/DejaVuSans-Bold.ttf", "-", "-c")
	cmd.Stdin = strings.NewReader(f.SVG)
	data, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width != f.Width || cfg.Height != f.Height {
		return nil, fmt.Errorf("invalid figure dimensions")
	}
	return data, nil
}

type canvas struct{ strings.Builder }

func (c *canvas) add(format string, a ...any) { fmt.Fprintf(c, format, a...) }
func (c *canvas) rect(x, y, w, h, r int, color string) {
	c.add(`<rect x="%d" y="%d" width="%d" height="%d" rx="%d" fill="%s"/>`, x, y, w, h, r, color)
}
func (c *canvas) label(x, y, size int, color, value string, bold bool) {
	weight := 400
	if bold {
		weight = 700
	}
	c.add(`<text x="%d" y="%d" fill="%s" font-weight="%d" font-size="%d">%s</text>`, x, y, color, weight, size, html.EscapeString(value))
}

const (
	ink   = "#122942"
	slate = "#49617a"
	muted = "#abc1d6"
	ice   = "#f2f7fb"
	mint  = "#5ee5ce"
	gold  = "#ffbc65"
)

func (c *canvas) header(height int, heading, sub string, now time.Time) {
	c.add(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="%d" font-family="DejaVu Sans">`, height)
	c.rect(0, 0, 1200, height, 0, ink)
	c.rect(48, 38, 10, 21, 4, mint)
	c.label(72, 56, 20, mint, "FARAGAO.NET   /   "+heading, true)
	c.label(864, 56, 20, muted, now.Format("02 Jan 2006  ·  15:04 MST"), false)
	c.label(48, 118, 42, ice, sub, true)
}
func (c *canvas) finish(name, caption string, h int) Figure {
	c.WriteString("</svg>")
	return Figure{c.String(), caption, name, 1200, h}
}

func peak(s series) float64 {
	m := 0.
	for _, v := range s {
		if v > m {
			m = v
		}
	}
	return m
}
func mbps(v float64) string {
	if math.IsNaN(v) {
		return "No data"
	}
	return fmt.Sprintf("%.1f Mbps", v)
}
func Chart(t Traffic) Figure {
	var c canvas
	c.header(810, "TRAFFIC", "WAN traffic  ·  last 24 hours", t.End)
	c.label(49, 158, 21, muted, "Quantum Fiber     /     tamatoa   ·   port 1/1/2     /     five-minute rates", false)
	for j, s := range []series{t.Down, t.Up} {
		y := 205 + j*263
		color := []string{mint, gold}[j]
		title := []string{"Download", "Upload"}[j]
		maxV := peak(s)
		ceiling := math.Max(1, math.Ceil(maxV*1.05))
		c.label(48, y+14, 25, color, title, true)
		c.label(436, y+14, 21, ice, "Latest   "+mbps(s[samples-1]), false)
		c.label(852, y+14, 21, ice, "Peak   "+mbps(maxV), true)
		base := y + 208
		for i := 0; i <= 2; i++ {
			py := base - i*78
			c.rect(120, py, 1020, 1, 0, "#39536e")
			c.label(46, py+6, 17, muted, fmt.Sprintf("%.1f", float64(i)*ceiling/2), false)
		}
		for i := 0; i <= 4; i++ {
			x := 120 + i*255
			c.rect(x, y+52, 1, 156, 0, "#34506b")
			if j == 1 {
				c.label(x-29, 716, 19, muted, t.End.Add(time.Duration(i-4)*6*time.Hour).Format("15:04"), false)
			}
		}
		// Break the line at missing samples instead of manufacturing zero traffic.
		prev := false
		for i, v := range s {
			if math.IsNaN(v) {
				prev = false
				continue
			}
			x := 120 + float64(i)*1020/(samples-1)
			py := float64(base) - 156*v/ceiling
			c.add(`<path d="M%.2f %.2fV%d" stroke="%s" stroke-opacity=".24" stroke-width="3.55"/>`, x, py, base, color)
			if prev {
				c.add(`<path d="M%.2f %.2fL%.2f %.2f" stroke="%s" stroke-width="3" stroke-linecap="round"/>`, x-1020.0/(samples-1), float64(base)-156*s[i-1]/ceiling, x, py, color)
			} else {
				c.add(`<circle cx="%.2f" cy="%.2f" r="3" fill="%s"/>`, x, py, color)
			}
			prev = true
		}
	}
	c.label(48, 773, 19, muted, "Prometheus   /   Mbps  ·  scales differ by direction  ·  gaps indicate missing samples", false)
	return c.finish("wan-24h.png", fmt.Sprintf("WAN · 24h ending %s\nDownload peak %s · Upload peak %s\nFive-minute rates from tamatoa. Gaps indicate missing samples.", t.End.Format("Jan 2 15:04 MST"), mbps(peak(t.Down)), mbps(peak(t.Up))), 810)
}

func Topology(states map[string]State, now time.Time) Figure {
	var c canvas
	c.header(906, "INFRASTRUCTURE", "Network map", now)
	c.label(48, 157, 21, muted, "Documented links   /   latest probe results from maui", false)
	c.rect(0, 188, 1200, 718, 0, ice)
	c.add(`<path d="M210 342V392H990V342 M600 342V438 M600 559V611 M132 611H1068 M132 611V653 M366 611V653 M600 611V653 M834 611V653 M1068 611V653" fill="none" stroke="#8ca7bf" stroke-width="4" stroke-linejoin="round"/>`)
	c.label(50, 381, 17, slate, "WAN · VLAN 201", true)
	c.label(619, 381, 17, slate, "LAN · VLAN 100", true)
	c.label(1004, 381, 16, slate, "LAN only", true)
	c.label(52, 601, 18, slate, "Servers  /  VLAN 40", true)
	c.label(798, 601, 18, slate, "Wi-Fi  /  VLAN trunks", true)
	var readings []string
	box := func(x, y, w int, key, title, subtitle string) {
		s := states[key]
		color := []string{slate, "#007361", "#b63738"}[s]
		status := []string{"No sample", "Responding", "Probe failed"}[s]
		if key == "" {
			status = "Handoff"
		} else {
			if key == "maui" {
				status = []string{"No sample", "Scrape OK", "Scrape failed"}[s]
			}
			readings = append(readings, title+" · "+status)
		}
		c.rect(x-1, y-1, w+2, 124, 16, "#d2dfe9")
		c.rect(x, y, w, 122, 16, "white")
		c.label(x+17, y+33, 21, ink, title, true)
		c.label(x+17, y+63, 17, slate, subtitle, false)
		c.rect(x+17, y+86, 12, 12, 6, color)
		c.label(x+38, y+99, 17, color, status, true)
	}
	box(46, 220, 328, "", "Quantum Fiber", "SmartNID  /  1/1/2")
	box(436, 220, 328, "chief-tui-opn", "chief-tui-opn", "OPNsense  /  primary router")
	box(826, 220, 328, "chief-tui", "chief-tui", "EdgeRouter  /  cold standby")
	box(436, 437, 328, "tamatoa", "tamatoa", "ICX6450  /  layer 3 core")
	for i, n := range []struct{ id, title, desc string }{{"maui", "maui", "Matrix + metrics"}, {"tala", "tala", "Loki + netwatch"}, {"teka", "teka", "Storage"}, {"ruckus-basement", "Basement", "Ruckus AP"}, {"ruckus-secondfloor", "Upstairs", "Ruckus AP"}} {
		box(27+i*234, 653, 210, n.id, n.title, n.desc)
	}
	c.label(45, 833, 19, ink, "Lines show the configured topology, not measured link health.", true)
	c.label(45, 868, 18, slate, "ICMP probes except maui (node scrape). A failed probe alone does not establish an outage.", false)
	return c.finish("network-map.png", "Network map · "+now.Format("Jan 2 15:04 MST")+"\n"+strings.Join(readings, "\n"), 906)
}
