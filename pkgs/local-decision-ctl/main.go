package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

type stringSliceFlag []string

func (s *stringSliceFlag) String() string {
	return strings.Join(*s, ",")
}

func (s *stringSliceFlag) Set(val string) error {
	*s = append(*s, val)
	return nil
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		printUsage(stderr)
		return 2
	}
	switch args[0] {
	case "health":
		return runHealth(args[1:], stdout, stderr)
	case "query":
		return runQuery(args[1:], stdout, stderr)
	case "hook":
		return runHook(args[1:], stdin, stdout)
	case "mcp":
		return runMCP(args[1:], stdin, stdout, stderr)
	case "-h", "--help", "help":
		printUsage(stdout)
		return 0
	default:
		fmt.Fprintf(stderr, "unknown subcommand %q\n", args[0])
		printUsage(stderr)
		return 2
	}
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage:")
	fmt.Fprintln(w, "  local-decision-ctl health [--url <url>] [--timeout-ms <n>]")
	fmt.Fprintln(w, "  local-decision-ctl query [--url <url>] [--model <id>] [--state <str> | --state-file <path>] (--questions <json> | --questions-file <path>) [--image <path>]... [--timeout-ms <n>]")
	fmt.Fprintln(w, "  local-decision-ctl hook <stop|pre-tool-use|pre-invocation> [--url <url>]")
	fmt.Fprintln(w, "  local-decision-ctl mcp [--url <url>] [--timeout-ms <n>]")
}

func timeoutFromMS(ms int, fallback time.Duration) time.Duration {
	if ms > 0 {
		return time.Duration(ms) * time.Millisecond
	}
	return fallback
}

func writePrettyJSON(w io.Writer, raw []byte) {
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, raw, "", "  "); err == nil {
		_, _ = w.Write(pretty.Bytes())
		_, _ = w.Write([]byte("\n"))
		return
	}
	_, _ = w.Write(raw)
	if len(raw) > 0 && raw[len(raw)-1] != '\n' {
		_, _ = w.Write([]byte("\n"))
	}
}

func runHealth(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("health", flag.ContinueOnError)
	fs.SetOutput(stderr)
	rawURL := fs.String("url", "", "System One endpoint or base URL")
	timeoutMS := fs.Int("timeout-ms", 0, "HTTP timeout in milliseconds (default 15000)")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	timeout := timeoutFromMS(*timeoutMS, defaultCLITimeout)
	client, err := NewClient(*rawURL, timeout)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	body, status, err := client.Health(ctx)
	if err != nil {
		fmt.Fprintf(stderr, "health check failed: %v\n", err)
		return 1
	}
	if len(bytes.TrimSpace(body)) > 0 {
		writePrettyJSON(stdout, body)
	}
	if status < 200 || status >= 300 {
		return 1
	}
	return 0
}

func runQuery(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("query", flag.ContinueOnError)
	fs.SetOutput(stderr)
	rawURL := fs.String("url", "", "System One endpoint or base URL")
	model := fs.String("model", defaultModel, "Model ID")
	stateStr := fs.String("state", "", "State string")
	stateFile := fs.String("state-file", "", "Path to file containing state")
	questionsStr := fs.String("questions", "", "Questions JSON object")
	questionsFile := fs.String("questions-file", "", "Path to file containing questions JSON object")
	timeoutMS := fs.Int("timeout-ms", 0, "HTTP timeout in milliseconds (default 15000)")
	var imagePaths stringSliceFlag
	fs.Var(&imagePaths, "image", "Path to local image file (repeatable)")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	if *stateStr != "" && *stateFile != "" {
		fmt.Fprintln(stderr, "error: --state and --state-file are mutually exclusive")
		return 2
	}
	if *questionsStr != "" && *questionsFile != "" {
		fmt.Fprintln(stderr, "error: --questions and --questions-file are mutually exclusive")
		return 2
	}
	if *questionsStr == "" && *questionsFile == "" {
		fmt.Fprintln(stderr, "error: one of --questions or --questions-file is required")
		return 2
	}

	var state any = *stateStr
	if *stateFile != "" {
		data, err := readRegularFileBounded(*stateFile, maxInputFileBytes)
		if err != nil {
			fmt.Fprintf(stderr, "error reading --state-file: %v\n", err)
			return 1
		}
		state = string(data)
	}

	qRaw := []byte(*questionsStr)
	if *questionsFile != "" {
		data, err := readRegularFileBounded(*questionsFile, maxInputFileBytes)
		if err != nil {
			fmt.Fprintf(stderr, "error reading --questions-file: %v\n", err)
			return 1
		}
		qRaw = data
	}
	var questions map[string]any
	if err := json.Unmarshal(qRaw, &questions); err != nil || len(questions) == 0 {
		fmt.Fprintln(stderr, "error: questions must be a valid non-empty JSON object")
		return 2
	}

	var files []string
	for _, p := range imagePaths {
		img, err := loadAndEncodeImage(p)
		if err != nil {
			fmt.Fprintf(stderr, "error: %v\n", err)
			return 1
		}
		files = append(files, img.DataURL)
	}

	timeout := timeoutFromMS(*timeoutMS, defaultCLITimeout)
	client, err := NewClient(*rawURL, timeout)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()

	body, status, err := client.QueryRaw(ctx, SystemOneRequest{
		Model:     *model,
		State:     state,
		Questions: questions,
		Files:     files,
	})
	if err != nil {
		fmt.Fprintf(stderr, "query failed: %v\n", err)
		return 1
	}
	if status < 200 || status >= 300 {
		fmt.Fprintf(stderr, "systemone HTTP %d: %s\n", status, strings.TrimSpace(string(body)))
		return 1
	}
	writePrettyJSON(stdout, body)
	return 0
}

func runHook(args []string, stdin io.Reader, stdout io.Writer) int {
	if len(args) == 0 {
		writeHookJSON(stdout, struct{}{})
		return 0
	}
	sub := args[0]
	fs := flag.NewFlagSet("hook "+sub, flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	rawURL := fs.String("url", "", "System One endpoint or base URL")
	if err := fs.Parse(args[1:]); err != nil {
		writeHookJSON(stdout, struct{}{})
		return 0
	}

	ctx := context.Background()
	switch sub {
	case "stop":
		return runHookStop(ctx, *rawURL, stdin, stdout)
	case "pre-tool-use":
		return runHookPreToolUse(ctx, *rawURL, stdin, stdout)
	case "pre-invocation":
		return runHookPreInvocation(ctx, *rawURL, stdin, stdout)
	default:
		writeHookJSON(stdout, struct{}{})
		return 0
	}
}

func runMCP(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("mcp", flag.ContinueOnError)
	fs.SetOutput(stderr)
	rawURL := fs.String("url", "", "System One endpoint or base URL")
	timeoutMS := fs.Int("timeout-ms", 0, "HTTP timeout in milliseconds (default 30000)")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	timeout := timeoutFromMS(*timeoutMS, defaultMCPTimeout)
	client, err := NewClient(*rawURL, timeout)
	if err != nil {
		fmt.Fprintf(stderr, "error: %v\n", err)
		return 1
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	return runMCPServer(ctx, client, stdin, stdout)
}
