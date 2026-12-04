package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"chat-send/internal/chatsend"
)

func defaultPath(envVar, fallbackRel, suffix string) string {
	base := os.Getenv(envVar)
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, fallbackRel)
	}
	return filepath.Join(base, suffix)
}

func defaultVaultRoot() string {
	if v := os.Getenv("FULCRUM_VAULT_DIR"); v != "" {
		return v
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "projects", "work", "notes")
}

func parseArgs(argv []string) (chatsend.Options, error) {
	opts := chatsend.Options{
		RoutesFile: defaultPath("XDG_CONFIG_HOME", ".config", "chat-send/routes.json"),
		StateDir:   defaultPath("XDG_STATE_HOME", ".local/state", "chat-send"),
		Account:    "",
		VaultRoot:    defaultVaultRoot(),
		Limit:        20,
		ExpectedKind: strings.TrimSpace(os.Getenv("CHAT_SEND_EXPECTED_KIND")),
		FastTests:    os.Getenv("CHAT_SEND_FAST_TESTS") == "1",
	}
	for i := 0; i < len(argv); i++ {
		arg := argv[i]
		if !strings.HasPrefix(arg, "-") {
			switch arg {
			case "status", "cancel", "list-targets", "resolve-target", "read-recent":
				if opts.Mode != "" {
					return opts, fmt.Errorf("unexpected argument: %s", arg)
				}
				opts.Mode = arg
			default:
				return opts, fmt.Errorf("unexpected argument: %s", arg)
			}
			continue
		}
		nextVal := func() (string, error) {
			if i+1 >= len(argv) {
				return "", fmt.Errorf("missing value for %s", arg)
			}
			i++
			return argv[i], nil
		}
		key := arg
		var val string
		hasEq := false
		if idx := strings.IndexByte(arg, '='); idx >= 0 {
			key = arg[:idx]
			val = arg[idx+1:]
			hasEq = true
		}
		switch key {
		case "--send":
			if hasEq {
				return opts, fmt.Errorf("--send does not take a value")
			}
			opts.Send = true
		case "--route":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.Route = val
		case "--dm":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.DM = val
		case "--space":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.Space = val
		case "--url":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.URL = val
		case "--account":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.Account = val
		case "--vault-root":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.VaultRoot = val
		case "--lock-dir":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.LockDir = val
		case "--limit":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			n, err := strconv.Atoi(val)
			if err != nil {
				return opts, fmt.Errorf("invalid --limit value: %s", val)
			}
			opts.Limit = n
		case "--message":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.Message = val
		case "--operation":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.Operation = val
		case "--attach":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.Attach = append(opts.Attach, val)
		case "--routes-file":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.RoutesFile = val
		case "--state-dir":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.StateDir = val
		case "--expected-url":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.ExpectedURL = val
		case "--expected-kind":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.ExpectedKind = val
		case "--digest":
			if !hasEq {
				var err error
				val, err = nextVal()
				if err != nil {
					return opts, err
				}
			}
			opts.ExternalDigest = val
		case "-h", "--help":
			fmt.Fprintln(os.Stderr, `Usage: chat-send [status|cancel|list-targets|resolve-target|read-recent] [options]

Discovery modes (read-only):
  list-targets
  resolve-target  (--route ALIAS | --dm EMAIL|PERSON | --space NAME|URL | --url URL)
  read-recent     (--route | --dm | --space | --url, --limit N default 20)

Send:
  chat-send [--route ALIAS | --dm EMAIL|PERSON | --space NAME|URL | --url URL] --message FILE [--attach FILE] [--send] [--operation ID]
Options:
  --account EMAIL         (default empty; discovery uses aragao@avaya.com)
  --expected-url URL      optional canonical URL binding
  --expected-kind KIND    optional audience kind binding (dm|space|group)
  --digest HEX            optional 64-char lowercase external digest
  --lock-dir DIR
  --routes-file FILE
  --state-dir DIR`)
			os.Exit(0)
		default:
			return opts, fmt.Errorf("unknown flag: %s", key)
		}
	}
	return opts, nil
}

func main() {
	opts, err := parseArgs(os.Args[1:])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	result := chatsend.Run(opts)
	raw, _ := chatsend.Encode(result)
	fmt.Println(string(raw))
	outcome, _ := result["outcome"].(string)
	os.Exit(chatsend.ExitCode(outcome))
}