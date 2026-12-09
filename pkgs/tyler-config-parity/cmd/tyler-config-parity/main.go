package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"regexp"
	"slices"
	"strings"
)

var (
	structStartRe = regexp.MustCompile(`^\s*pub\s+struct\s+AgentConfig\s*\{`)
	structFieldRe = regexp.MustCompile(`^\s*pub\s+([a-z][a-z0-9_]*)\s*:`)
)

func parseAgentConfigFields(rustSrc string) ([]string, error) {
	lines := strings.Split(rustSrc, "\n")
	inStruct := false
	depth := 0
	var fields []string
	seen := make(map[string]bool)

	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if !inStruct {
			if structStartRe.MatchString(raw) {
				inStruct = true
				depth = strings.Count(raw, "{") - strings.Count(raw, "}")
			}
			continue
		}
		if depth == 1 {
			if m := structFieldRe.FindStringSubmatch(raw); m != nil {
				name := m[1]
				if !seen[name] {
					seen[name] = true
					fields = append(fields, name)
				}
			}
		}
		depth += strings.Count(line, "{") - strings.Count(line, "}")
		if depth <= 0 {
			break
		}
	}

	if !inStruct {
		return nil, fmt.Errorf("pub struct AgentConfig not found in Rust source")
	}
	if len(fields) == 0 {
		return nil, fmt.Errorf("no fields parsed from pub struct AgentConfig")
	}
	slices.Sort(fields)
	return fields, nil
}

func parseJSONStringList(raw []byte) ([]string, error) {
	var items []string
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, fmt.Errorf("decode JSON string array: %w", err)
	}
	seen := make(map[string]bool, len(items))
	var out []string
	for _, item := range items {
		if !seen[item] {
			seen[item] = true
			out = append(out, item)
		}
	}
	slices.Sort(out)
	return out, nil
}

func parseRenderedAgentKeys(raw []byte) ([]string, error) {
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		return nil, fmt.Errorf("decode rendered config JSON: %w", err)
	}
	agentVal, ok := root["agent"]
	if !ok {
		return nil, fmt.Errorf("rendered config JSON has no top-level \"agent\" table")
	}
	agentMap, ok := agentVal.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("rendered config JSON \"agent\" field is %T, expected object", agentVal)
	}
	keys := make([]string, 0, len(agentMap))
	for k := range agentMap {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys, nil
}

func diffSets(label string, expected, actual []string) error {
	expSet := make(map[string]bool, len(expected))
	for _, k := range expected {
		expSet[k] = true
	}
	actSet := make(map[string]bool, len(actual))
	for _, k := range actual {
		actSet[k] = true
	}

	var missing, extra []string
	for _, k := range expected {
		if !actSet[k] {
			missing = append(missing, k)
		}
	}
	for _, k := range actual {
		if !expSet[k] {
			extra = append(extra, k)
		}
	}
	if len(missing) == 0 && len(extra) == 0 {
		return nil
	}
	return fmt.Errorf("%s mismatch: missing=%v extra=%v", label, missing, extra)
}

func verifyParity(agentRsPath, nixFieldsPath, configJSONPath string) error {
	rustBytes, err := os.ReadFile(agentRsPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", agentRsPath, err)
	}
	rustFields, err := parseAgentConfigFields(string(rustBytes))
	if err != nil {
		return err
	}

	nixBytes, err := os.ReadFile(nixFieldsPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", nixFieldsPath, err)
	}
	nixFields, err := parseJSONStringList(nixBytes)
	if err != nil {
		return err
	}

	cfgBytes, err := os.ReadFile(configJSONPath)
	if err != nil {
		return fmt.Errorf("read %s: %w", configJSONPath, err)
	}
	tomlKeys, err := parseRenderedAgentKeys(cfgBytes)
	if err != nil {
		return err
	}

	if err := diffSets("my.tyler.agent options vs Rust AgentConfig", rustFields, nixFields); err != nil {
		return err
	}
	if err := diffSets("rendered [agent] TOML keys vs Rust AgentConfig", rustFields, tomlKeys); err != nil {
		return err
	}
	return nil
}

func main() {
	agentRs := flag.String("agent-rs", "", "path to crates/tyler-core/src/agent.rs")
	nixFields := flag.String("nix-fields", "", "path to JSON array of my.tyler.agent option names")
	configJSON := flag.String("config-json", "", "path to JSON-converted rendered tyler/config.toml")
	flag.Parse()

	if *agentRs == "" || *nixFields == "" || *configJSON == "" {
		fmt.Fprintln(os.Stderr, "usage: tyler-config-parity --agent-rs <path> --nix-fields <path> --config-json <path>")
		os.Exit(2)
	}
	if err := verifyParity(*agentRs, *nixFields, *configJSON); err != nil {
		fmt.Fprintf(os.Stderr, "tyler-config-parity: %v\n", err)
		os.Exit(1)
	}
}
