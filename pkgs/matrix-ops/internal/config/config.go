// Package config loads runtime settings and systemd credentials for faragao-matrix-ops
// without placing secrets on command-line arguments or world-readable store paths.
package config

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// WoLTarget defines an allowlisted Wake-on-LAN host target.
type WoLTarget struct {
	Name       string
	MAC        string
	Broadcasts []string
	Note       string
}

// Config holds validated settings and credentials loaded from systemd CredentialsDirectory,
// environment variables, or explicit file overrides.
type Config struct {
	ListenAddr         string
	HomeserverURL      string
	PrometheusURL      string
	AlertmanagerURL    string
	LokiURL            string
	NetwatchURL        string
	GrafanaBaseURL     string
	StateFile          string
	Timezone           string
	ChangePollInterval time.Duration

	BotToken           string
	WebhookToken       string
	SpaceID            string
	AlertsRoomID       string
	BriefingsRoomID    string
	ChangesRoomID      string
	ConsoleRoomID      string
	AllowedUser        string
	LokiQueryToken     string
	NetwatchFleetToken string

	WoLTargets map[string]WoLTarget
}

// Load reads environment variables and credential files into Config and validates required fields.
func Load() (Config, error) {
	fileVars := make(map[string]string)

	mergeEnvFile := func(path string) error {
		path = strings.TrimSpace(path)
		if path == "" {
			return nil
		}
		parsed, err := ParseEnvFile(path)
		if err != nil {
			return err
		}
		for k, v := range parsed {
			fileVars[k] = v
		}
		return nil
	}

	credDir := strings.TrimSpace(os.Getenv("CREDENTIALS_DIRECTORY"))
	loadCredEnv := func(envOverride, credName, sopsFallback string) error {
		if p := strings.TrimSpace(os.Getenv(envOverride)); p != "" {
			return mergeEnvFile(p)
		}
		if credDir != "" {
			p := filepath.Join(credDir, credName)
			if _, err := os.Stat(p); err == nil {
				return mergeEnvFile(p)
			}
		}
		if sopsFallback != "" {
			if f, err := os.Open(sopsFallback); err == nil {
				_ = f.Close()
				return mergeEnvFile(sopsFallback)
			}
		}
		return nil
	}

	if err := loadCredEnv("MATRIX_OPS_ENV_FILE", "matrix_ops_env", "/run/secrets/matrix_ops_env"); err != nil {
		return Config{}, err
	}
	if err := loadCredEnv("LOKI_QUERY_ENV_FILE", "loki_query_env", "/run/secrets/loki_query_env"); err != nil {
		return Config{}, err
	}
	if err := loadCredEnv("FLEET_ENV_FILE", "fleet_reporter_env", "/run/secrets/fleet_reporter_env"); err != nil {
		return Config{}, err
	}

	botToken := strings.TrimSpace(os.Getenv("MATRIX_BOT_TOKEN"))
	if botToken == "" {
		var tokPaths []string
		if p := strings.TrimSpace(os.Getenv("MATRIX_BOT_TOKEN_FILE")); p != "" {
			tokPaths = append(tokPaths, p)
		}
		if credDir != "" {
			tokPaths = append(tokPaths, filepath.Join(credDir, "matrix_bot_token"))
		}
		tokPaths = append(tokPaths, "/run/secrets/matrix_bot_token")
		for _, p := range tokPaths {
			if raw, err := os.ReadFile(p); err == nil {
				if t := strings.TrimSpace(string(raw)); t != "" {
					botToken = t
					break
				}
			}
		}
	}

	get := func(key, def string) string {
		if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
		if v, ok := fileVars[key]; ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
		return def
	}

	pollInterval, err := time.ParseDuration(get("MATRIX_OPS_CHANGE_POLL", "60s"))
	if err != nil || pollInterval <= 0 {
		return Config{}, fmt.Errorf("invalid MATRIX_OPS_CHANGE_POLL duration: %v", err)
	}

	cfg := Config{
		ListenAddr:         get("MATRIX_OPS_LISTEN_ADDR", "0.0.0.0:9099"),
		HomeserverURL:      strings.TrimRight(get("MATRIX_HOMESERVER_URL", "http://127.0.0.1:6167"), "/"),
		PrometheusURL:      strings.TrimRight(get("PROMETHEUS_URL", "http://127.0.0.1:9090"), "/"),
		AlertmanagerURL:    strings.TrimRight(get("ALERTMANAGER_URL", "http://127.0.0.1:9093"), "/"),
		LokiURL:            strings.TrimRight(get("LOKI_URL", "http://192.168.40.10:3101"), "/"),
		NetwatchURL:        strings.TrimRight(get("NETWATCH_URL", "http://192.168.40.10:9400"), "/"),
		GrafanaBaseURL:     strings.TrimRight(get("GRAFANA_BASE_URL", "https://monitoring.faragao.net"), "/"),
		StateFile:          get("MATRIX_OPS_STATE_FILE", "/var/lib/matrix-ops/state.json"),
		Timezone:           get("TZ", "America/Denver"),
		ChangePollInterval: pollInterval,

		BotToken:           botToken,
		WebhookToken:       get("MATRIX_OPS_WEBHOOK_TOKEN", ""),
		SpaceID:            get("MATRIX_OPS_SPACE_ID", ""),
		AlertsRoomID:       get("MATRIX_OPS_ALERTS_ROOM", ""),
		BriefingsRoomID:    get("MATRIX_OPS_BRIEFINGS_ROOM", ""),
		ChangesRoomID:      get("MATRIX_OPS_CHANGES_ROOM", ""),
		ConsoleRoomID:      get("MATRIX_OPS_CONSOLE_ROOM", ""),
		AllowedUser:        get("MATRIX_OPS_ALLOWED_USER", ""),
		LokiQueryToken:     get("LOKI_QUERY_TOKEN", ""),
		NetwatchFleetToken: get("NETWATCH_FLEET_TOKEN", ""),

		WoLTargets: map[string]WoLTarget{
			"workstation": {
				Name:       "workstation",
				MAC:        "98:b7:85:1f:58:48",
				Broadcasts: []string{"192.168.10.255:9", "255.255.255.255:9"},
				Note:       "workstation enp5s0f0 (ixgbe) sits on VLAN 10 (192.168.10.75) across L3 core switch tamatoa; requires BIOS/ethtool 'g' wake-on + VLAN 10 L2 WoL relay for cross-VLAN wakeup",
			},
		},
	}

	if err := cfg.Validate(); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// Validate enforces required credentials and room allowlists before startup.
func (c Config) Validate() error {
	missing := make([]string, 0)
	check := func(name, val string) {
		if strings.TrimSpace(val) == "" {
			missing = append(missing, name)
		}
	}
	check("matrix_bot_token", c.BotToken)
	check("MATRIX_OPS_WEBHOOK_TOKEN", c.WebhookToken)
	check("MATRIX_OPS_ALERTS_ROOM", c.AlertsRoomID)
	check("MATRIX_OPS_BRIEFINGS_ROOM", c.BriefingsRoomID)
	check("MATRIX_OPS_CHANGES_ROOM", c.ChangesRoomID)
	check("MATRIX_OPS_CONSOLE_ROOM", c.ConsoleRoomID)
	check("MATRIX_OPS_ALLOWED_USER", c.AllowedUser)
	if len(missing) > 0 {
		return fmt.Errorf("missing required configuration: %s", strings.Join(missing, ", "))
	}
	return nil
}

// ParseEnvFile parses KEY=VALUE dotenv files safely.
func ParseEnvFile(path string) (map[string]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open env file %s: %w", path, err)
	}
	defer f.Close()

	out := make(map[string]string)
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "export ")
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key := strings.TrimSpace(k)
		val := strings.TrimSpace(v)
		if len(val) >= 2 && ((val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'')) {
			val = val[1 : len(val)-1]
		}
		if key != "" {
			out[key] = val
		}
	}
	return out, sc.Err()
}
