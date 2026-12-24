package main

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultPhotoMaxTempC    = 88
	defaultPhotoResumeTempC = 72
	defaultPhotoCooldownSec = 30
)

type thermalGuard struct {
	mu          sync.Mutex
	readMilliC  func() (int, error)
	now         func() time.Time
	maxMilliC   int
	resumeMilli int
	minCooldown time.Duration
	coolUntil   time.Time
	lastMilliC  int
	peakMilliC  int
	cooling     bool
}

func readTempMilliC(path string) (int, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	v, err := strconv.Atoi(strings.TrimSpace(string(b)))
	if err != nil {
		return 0, fmt.Errorf("parse temp %q: %w", path, err)
	}
	if v < -20000 || v > 200000 {
		return 0, fmt.Errorf("temp out of range in %q: %d", path, v)
	}
	return v, nil
}

func findGPUTempFileIn(sysRoot, pciAddr string) (string, error) {
	pciAddr = strings.TrimSpace(pciAddr)
	if pciAddr == "" || strings.Contains(pciAddr, "/") || strings.Contains(pciAddr, "..") {
		return "", fmt.Errorf("invalid GPU PCI address %q", pciAddr)
	}
	pattern := filepath.Join(sysRoot, "bus", "pci", "devices", pciAddr, "hwmon", "hwmon*")
	dirs, err := filepath.Glob(pattern)
	if err != nil {
		return "", err
	}
	sort.Strings(dirs)
	var fallback string
	for _, dir := range dirs {
		labels, _ := filepath.Glob(filepath.Join(dir, "temp*_label"))
		sort.Strings(labels)
		for _, labelPath := range labels {
			raw, err := os.ReadFile(labelPath)
			if err != nil {
				continue
			}
			if strings.TrimSpace(string(raw)) == "junction" {
				inputPath := strings.TrimSuffix(labelPath, "_label") + "_input"
				if _, err := readTempMilliC(inputPath); err == nil {
					return inputPath, nil
				}
			}
		}
		if fallback == "" {
			candidate := filepath.Join(dir, "temp1_input")
			if _, err := readTempMilliC(candidate); err == nil {
				fallback = candidate
			}
		}
	}
	if fallback != "" {
		return fallback, nil
	}
	return "", fmt.Errorf("no readable hwmon temperature sensor for PCI %s", pciAddr)
}

func findGPUTempFile(pciAddr string) (string, error) {
	return findGPUTempFileIn("/sys", pciAddr)
}

func parseEnvInt(key string, def, minVal, maxVal int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return def
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < minVal || v > maxVal {
		_, _ = fmt.Fprintf(os.Stderr, "inference-gateway: invalid %s=%q, using default %d\n", key, raw, def)
		return def
	}
	return v
}

func newThermalGuardFromEnv() *thermalGuard {
	tempFile := strings.TrimSpace(os.Getenv("INFERENCE_GPU_TEMP_FILE"))
	pciAddr := strings.TrimSpace(os.Getenv("INFERENCE_GPU_PCI"))
	if tempFile == "" && pciAddr == "" {
		return nil
	}
	maxC := parseEnvInt("INFERENCE_PHOTO_MAX_TEMP_C", defaultPhotoMaxTempC, 40, 105)
	resumeDef := defaultPhotoResumeTempC
	if resumeDef > maxC-5 {
		resumeDef = maxC - 5
	}
	resumeC := parseEnvInt("INFERENCE_PHOTO_RESUME_TEMP_C", resumeDef, 30, maxC-5)
	cooldownSec := parseEnvInt("INFERENCE_PHOTO_COOLDOWN_SEC", defaultPhotoCooldownSec, 0, 300)

	var reader func() (int, error)
	if tempFile != "" {
		reader = func() (int, error) {
			return readTempMilliC(tempFile)
		}
	} else {
		var cached string
		reader = func() (int, error) {
			if cached != "" {
				if v, err := readTempMilliC(cached); err == nil {
					return v, nil
				}
				cached = ""
			}
			path, err := findGPUTempFile(pciAddr)
			if err != nil {
				return 0, err
			}
			v, err := readTempMilliC(path)
			if err != nil {
				return 0, err
			}
			cached = path
			return v, nil
		}
	}

	return &thermalGuard{
		readMilliC:  reader,
		now:         time.Now,
		maxMilliC:   maxC * 1000,
		resumeMilli: resumeC * 1000,
		minCooldown: time.Duration(cooldownSec) * time.Second,
	}
}

func (g *thermalGuard) currentTime() time.Time {
	if g.now != nil {
		return g.now()
	}
	return time.Now()
}

func (g *thermalGuard) observe() (int, error) {
	if g == nil {
		return 0, nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.currentTime()
	if g.readMilliC == nil {
		err := errors.New("no reader configured")
		if !g.cooling {
			g.cooling = true
			g.coolUntil = now.Add(g.minCooldown)
			g.peakMilliC = 0
			g.lastMilliC = 0
			_, _ = fmt.Fprintf(os.Stderr, "inference-gateway: photo-index thermal pause (sensor error: %v)\n", err)
		}
		return 0, err
	}
	milli, err := g.readMilliC()
	if err != nil {
		if !g.cooling {
			g.cooling = true
			g.coolUntil = now.Add(g.minCooldown)
			g.peakMilliC = 0
			g.lastMilliC = 0
			_, _ = fmt.Fprintf(os.Stderr, "inference-gateway: photo-index thermal pause (sensor error: %v)\n", err)
		}
		return 0, err
	}
	g.lastMilliC = milli
	tempC := (milli + 500) / 1000
	if milli >= g.maxMilliC {
		if milli > g.peakMilliC {
			g.peakMilliC = milli
		}
		g.coolUntil = now.Add(g.minCooldown)
		if !g.cooling {
			g.cooling = true
			_, _ = fmt.Fprintf(os.Stderr, "inference-gateway: photo-index thermal pause at %dC (>= %dC, cooldown %ds, resuming <= %dC)\n",
				tempC, g.maxMilliC/1000, int(g.minCooldown.Seconds()), g.resumeMilli/1000)
		}
		return milli, nil
	}
	if g.cooling && !now.Before(g.coolUntil) && milli <= g.resumeMilli {
		g.cooling = false
		g.peakMilliC = 0
		_, _ = fmt.Fprintf(os.Stderr, "inference-gateway: photo-index thermal resume at %dC (<= %dC)\n", tempC, g.resumeMilli/1000)
	}
	return milli, nil
}

func (g *thermalGuard) allow() (bool, int, int, int) {
	if g == nil {
		return true, 0, 0, 0
	}
	_, _ = g.observe()
	g.mu.Lock()
	defer g.mu.Unlock()
	tempC := 0
	if g.lastMilliC > 0 {
		tempC = (g.lastMilliC + 500) / 1000
	}
	peakC := 0
	if g.peakMilliC > 0 {
		peakC = (g.peakMilliC + 500) / 1000
	}
	if !g.cooling {
		return true, tempC, peakC, 0
	}
	rem := int(math.Ceil(g.coolUntil.Sub(g.currentTime()).Seconds()))
	if rem < 15 {
		rem = 15
	}
	return false, tempC, peakC, rem
}

func (g *thermalGuard) startPoller(ctx context.Context, interval time.Duration) {
	if g == nil {
		return
	}
	_, _ = g.observe()
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				_, _ = g.observe()
			}
		}
	}()
}
