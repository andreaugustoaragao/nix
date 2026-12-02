package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
)

const liveReleaseTimeout = 30 * time.Second

func waitForLiveRelease(port int, caFile string, manifest *releaseManifest) error {
	url := fmt.Sprintf("https://127.0.0.1:%d/api/version", port)
	ctx, cancel := context.WithTimeout(context.Background(), liveReleaseTimeout)
	defer cancel()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()

	for {
		err := checkLiveRelease(ctx, url, caFile, manifest)
		if err == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("Fulcrum did not serve %s (%s) at %s within %s: %w",
				manifest.PackageVersion, manifest.Source.Revision, url, liveReleaseTimeout, err)
		case <-ticker.C:
		}
	}
}

func checkLiveRelease(ctx context.Context, url, caFile string, manifest *releaseManifest) error {
	// The service can provision its certificate during startup on a fresh host.
	pem, err := os.ReadFile(caFile)
	if err != nil {
		return fmt.Errorf("read Fulcrum certificate: %w", err)
	}
	certs := x509.NewCertPool()
	if !certs.AppendCertsFromPEM(pem) {
		return fmt.Errorf("no certificates in %s", caFile)
	}
	transport := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: certs}}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport,
		Timeout:   3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("version endpoint returned HTTP %d", resp.StatusCode)
	}
	var live struct {
		Version  string `json:"version"`
		Revision string `json:"revision"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&live); err != nil {
		return fmt.Errorf("decode live release: %w", err)
	}
	if live.Version != manifest.PackageVersion || live.Revision != manifest.Source.Revision {
		return fmt.Errorf("live release is %q (%q)", live.Version, live.Revision)
	}
	return nil
}
