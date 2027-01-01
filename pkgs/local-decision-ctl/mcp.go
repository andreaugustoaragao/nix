package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"sort"
	"strings"
	"time"
)

const (
	mcpProtocolVersion = "2024-11-05"
	mcpServerName      = "local-decision"
	mcpServerVersion   = "0.1.0"
	maxMCPLineBytes    = 32 << 20 // 32 MiB
	maxBatchItems      = 64
)

type jsonRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type jsonRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type jsonRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *jsonRPCError   `json:"error,omitempty"`
}

type mcpToolContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type mcpToolResult struct {
	Content []mcpToolContent `json:"content"`
	IsError bool             `json:"isError,omitempty"`
}

type mcpToolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type mcpServer struct {
	client *Client
}

func runMCPServer(ctx context.Context, client *Client, stdin io.Reader, stdout io.Writer) int {
	srv := &mcpServer{client: client}
	reader := bufio.NewReaderSize(stdin, 64*1024)

	for {
		line, eof, err := readLineLimited(reader, maxMCPLineBytes)
		if err != nil {
			if errors.Is(err, errLineTooLong) {
				srv.writeError(stdout, json.RawMessage("null"), -32600, "request line exceeds 32 MiB limit")
				continue
			}
			return 0
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			srv.handleLine(ctx, trimmed, stdout)
		}
		if eof {
			return 0
		}
	}
}

var errLineTooLong = errors.New("line exceeds maximum length")

func readLineLimited(r *bufio.Reader, maxBytes int) ([]byte, bool, error) {
	var buf []byte
	for {
		frag, err := r.ReadSlice('\n')
		if len(buf)+len(frag) > maxBytes {
			// Discard rest of the oversized line so subsequent requests remain readable.
			for errors.Is(err, bufio.ErrBufferFull) {
				_, err = r.ReadSlice('\n')
			}
			return nil, errors.Is(err, io.EOF), errLineTooLong
		}
		buf = append(buf, frag...)
		if err == nil {
			return buf, false, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			return buf, true, nil
		}
		return nil, false, err
	}
}

func (s *mcpServer) writeJSON(w io.Writer, resp jsonRPCResponse) {
	encoded, err := json.Marshal(resp)
	if err != nil {
		return
	}
	_, _ = w.Write(encoded)
	_, _ = w.Write([]byte("\n"))
}

func (s *mcpServer) writeError(w io.Writer, id json.RawMessage, code int, msg string) {
	if len(id) == 0 {
		id = json.RawMessage("null")
	}
	s.writeJSON(w, jsonRPCResponse{
		JSONRPC: "2.0",
		ID:      id,
		Error:   &jsonRPCError{Code: code, Message: msg},
	})
}

func (s *mcpServer) handleLine(ctx context.Context, line []byte, stdout io.Writer) {
	var req jsonRPCRequest
	if err := json.Unmarshal(line, &req); err != nil {
		s.writeError(stdout, json.RawMessage("null"), -32700, fmt.Sprintf("invalid JSON: %v", err))
		return
	}
	if req.Method == "" {
		if len(bytes.TrimSpace(req.ID)) > 0 {
			s.writeError(stdout, req.ID, -32600, "missing method")
		}
		return
	}
	// Notifications omit id; never emit a response.
	if len(bytes.TrimSpace(req.ID)) == 0 {
		return
	}

	switch req.Method {
	case "initialize":
		s.writeJSON(stdout, jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": mcpProtocolVersion,
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo": map[string]any{
					"name":    mcpServerName,
					"version": mcpServerVersion,
				},
			},
		})
	case "ping":
		s.writeJSON(stdout, jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{},
		})
	case "tools/list":
		s.writeJSON(stdout, jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  map[string]any{"tools": mcpToolDefinitions()},
		})
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil || params.Name == "" {
			s.writeError(stdout, req.ID, -32602, "invalid tools/call params")
			return
		}
		res := s.callTool(ctx, params.Name, params.Arguments)
		s.writeJSON(stdout, jsonRPCResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result:  res,
		})
	default:
		s.writeError(stdout, req.ID, -32601, fmt.Sprintf("method not found: %s", req.Method))
	}
}

func mcpToolDefinitions() []mcpToolDef {
	return []mcpToolDef{
		{
			Name:        "decision_classify",
			Description: "Classify or score text and optional local images via the local System One backend (/v1/systemone).",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"model": map[string]any{
						"type":        "string",
						"description": "Optional model id (defaults to d1-2b).",
					},
					"state": map[string]any{
						"description": "Input state (string, object, or array).",
					},
					"questions": map[string]any{
						"type":        "object",
						"description": "Non-empty map of question id to noul/choice/score/number question object.",
					},
					"image_paths": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"description": "Optional local image file paths (PNG/JPEG/WebP/GIF, regular files, <= 16 MiB each).",
					},
				},
				"required": []string{"questions"},
			},
		},
		{
			Name:        "decision_locate",
			Description: "Locate one or more named targets in a local image using a single batched present+box System One call.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"image_path": map[string]any{
						"type":        "string",
						"description": "Local image file path (PNG/JPEG/WebP/GIF, regular file, <= 16 MiB).",
					},
					"targets": map[string]any{
						"type":        "array",
						"items":       map[string]any{"type": "string"},
						"minItems":    1,
						"description": "Non-empty list of target descriptions to locate.",
					},
					"presence_threshold": map[string]any{
						"type":        "number",
						"description": "Minimum noul probability to consider a target drawn (default 0.5).",
					},
				},
				"required": []string{"image_path", "targets"},
			},
		},
		{
			Name:        "decision_score_batch",
			Description: "Sequentially evaluate up to 64 items with a single choice, noul, or score question, then rank and filter results.",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"items": map[string]any{
						"type":     "array",
						"minItems": 1,
						"maxItems": maxBatchItems,
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"id":   map[string]any{"type": "string"},
								"text": map[string]any{"type": "string"},
							},
							"required": []string{"id", "text"},
						},
						"description": "Items to evaluate sequentially (max 64).",
					},
					"question": map[string]any{
						"type":        "object",
						"description": "Single choice, noul, or score question object.",
					},
					"min_score": map[string]any{
						"type":        "number",
						"description": "Optional minimum score (or choice probability) to keep.",
					},
					"filter_choice": map[string]any{
						"type":        "string",
						"description": "Optional choice label to keep (for choice questions).",
					},
				},
				"required": []string{"items", "question"},
			},
		},
	}
}

func (s *mcpServer) callTool(ctx context.Context, name string, args json.RawMessage) mcpToolResult {
	switch name {
	case "decision_classify":
		return s.toolClassify(ctx, args)
	case "decision_locate":
		return s.toolLocate(ctx, args)
	case "decision_score_batch":
		return s.toolScoreBatch(ctx, args)
	default:
		return toolError(fmt.Sprintf("unknown tool %q", name))
	}
}

func toolError(msg string) mcpToolResult {
	return mcpToolResult{
		Content: []mcpToolContent{{Type: "text", Text: msg}},
		IsError: true,
	}
}

func toolJSON(v any) mcpToolResult {
	encoded, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return toolError(fmt.Sprintf("marshal tool result: %v", err))
	}
	return mcpToolResult{
		Content: []mcpToolContent{{Type: "text", Text: string(encoded)}},
	}
}

func (s *mcpServer) toolClassify(ctx context.Context, rawArgs json.RawMessage) mcpToolResult {
	var args struct {
		Model      string                    `json:"model"`
		State      any                       `json:"state"`
		Questions  map[string]map[string]any `json:"questions"`
		ImagePaths []string                  `json:"image_paths"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return toolError(fmt.Sprintf("invalid arguments: %v", err))
	}
	if len(args.Questions) == 0 {
		return toolError("\"questions\" must be a non-empty object")
	}

	questions := make(map[string]any, len(args.Questions))
	for id, q := range args.Questions {
		if q == nil {
			return toolError(fmt.Sprintf("question %q must be an object", id))
		}
		qType, _ := q["type"].(string)
		switch qType {
		case "noul", "choice", "score", "number":
		default:
			return toolError(fmt.Sprintf("question %q has unsupported type %q (allowed: noul, choice, score, number)", id, qType))
		}
		questions[id] = q
	}

	var files []string
	for _, p := range args.ImagePaths {
		img, err := loadAndEncodeImage(p)
		if err != nil {
			return toolError(err.Error())
		}
		files = append(files, img.DataURL)
	}

	start := time.Now()
	resp, _, err := s.client.Query(ctx, SystemOneRequest{
		Model:     args.Model,
		State:     args.State,
		Questions: questions,
		Files:     files,
	})
	if err != nil {
		return toolError(err.Error())
	}

	return toolJSON(map[string]any{
		"model":      resp.Model,
		"answers":    resp.Answers,
		"usage":      resp.Usage,
		"elapsed_ms": time.Since(start).Milliseconds(),
	})
}

type locatePixels struct {
	X0 int `json:"x0"`
	Y0 int `json:"y0"`
	X1 int `json:"x1"`
	Y1 int `json:"y1"`
}

type locateTargetResult struct {
	Index      int           `json:"index"`
	Label      string        `json:"label"`
	Present    float64       `json:"present"`
	Found      float64       `json:"found"`
	Drawn      bool          `json:"drawn"`
	Confidence float64       `json:"confidence"`
	Box        BoxCoords     `json:"box"`
	Pixels     *locatePixels `json:"pixels,omitempty"`
}

func (s *mcpServer) toolLocate(ctx context.Context, rawArgs json.RawMessage) mcpToolResult {
	var args struct {
		ImagePath         string   `json:"image_path"`
		Targets           []string `json:"targets"`
		PresenceThreshold *float64 `json:"presence_threshold"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return toolError(fmt.Sprintf("invalid arguments: %v", err))
	}
	if strings.TrimSpace(args.ImagePath) == "" {
		return toolError("\"image_path\" is required")
	}
	if len(args.Targets) == 0 {
		return toolError("\"targets\" must be a non-empty array")
	}
	for i, t := range args.Targets {
		if strings.TrimSpace(t) == "" {
			return toolError(fmt.Sprintf("targets[%d] must not be empty", i))
		}
	}

	threshold := 0.5
	if args.PresenceThreshold != nil {
		threshold = *args.PresenceThreshold
	}

	img, err := loadAndEncodeImage(args.ImagePath)
	if err != nil {
		return toolError(err.Error())
	}

	questions := make(map[string]any, len(args.Targets)*2)
	for i, label := range args.Targets {
		questions[fmt.Sprintf("present_%d", i)] = map[string]any{
			"type":         "noul",
			"instructions": fmt.Sprintf("Is %q visible in the image?", label),
		}
		questions[fmt.Sprintf("box_%d", i)] = map[string]any{
			"type":         "box",
			"image":        0,
			"instructions": label,
		}
	}

	start := time.Now()
	resp, _, err := s.client.Query(ctx, SystemOneRequest{
		Model:     defaultModel,
		State:     "Locate each requested target in the attached image.",
		Questions: questions,
		Files:     []string{img.DataURL},
	})
	if err != nil {
		return toolError(err.Error())
	}

	targets := make([]locateTargetResult, 0, len(args.Targets))
	for i, label := range args.Targets {
		present, _ := resp.NoulAnswer(fmt.Sprintf("present_%d", i))
		box, found, confidence, _ := resp.BoxAnswer(fmt.Sprintf("box_%d", i))
		nonZero := box.Right > box.Left && box.Bottom > box.Top
		drawn := present >= threshold && nonZero

		item := locateTargetResult{
			Index:      i,
			Label:      label,
			Present:    present,
			Found:      found,
			Drawn:      drawn,
			Confidence: confidence,
			Box:        box,
		}
		if img.HasDims && drawn {
			px := locatePixels{
				X0: clampInt(int(math.Round(clampUnit(box.Left)*float64(img.Width))), 0, img.Width),
				Y0: clampInt(int(math.Round(clampUnit(box.Top)*float64(img.Height))), 0, img.Height),
				X1: clampInt(int(math.Round(clampUnit(box.Right)*float64(img.Width))), 0, img.Width),
				Y1: clampInt(int(math.Round(clampUnit(box.Bottom)*float64(img.Height))), 0, img.Height),
			}
			item.Pixels = &px
		}
		targets = append(targets, item)
	}

	return toolJSON(map[string]any{
		"image_path": args.ImagePath,
		"width":      img.Width,
		"height":     img.Height,
		"elapsed_ms": time.Since(start).Milliseconds(),
		"targets":    targets,
	})
}

func clampUnit(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

type batchResultItem struct {
	ID            string             `json:"id"`
	Type          string             `json:"type"`
	Score         *float64           `json:"score,omitempty"`
	Choice        string             `json:"choice,omitempty"`
	Probability   *float64           `json:"probability,omitempty"`
	Probabilities map[string]float64 `json:"probabilities,omitempty"`
	rankVal       float64
}

func (s *mcpServer) toolScoreBatch(ctx context.Context, rawArgs json.RawMessage) mcpToolResult {
	var args struct {
		Items []struct {
			ID   string `json:"id"`
			Text string `json:"text"`
		} `json:"items"`
		Question     map[string]any `json:"question"`
		MinScore     *float64       `json:"min_score"`
		FilterChoice *string        `json:"filter_choice"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return toolError(fmt.Sprintf("invalid arguments: %v", err))
	}
	if len(args.Items) == 0 || len(args.Items) > maxBatchItems {
		return toolError(fmt.Sprintf("\"items\" must contain between 1 and %d entries", maxBatchItems))
	}
	if args.Question == nil {
		return toolError("\"question\" is required")
	}
	qType, _ := args.Question["type"].(string)
	switch qType {
	case "choice", "noul", "score":
	default:
		return toolError(fmt.Sprintf("\"question.type\" %q unsupported (allowed: choice, noul, score)", qType))
	}

	start := time.Now()
	results := make([]batchResultItem, 0, len(args.Items))
	for _, item := range args.Items {
		if err := ctx.Err(); err != nil {
			return toolError(fmt.Sprintf("batch cancelled: %v", err))
		}
		resp, _, err := s.client.Query(ctx, SystemOneRequest{
			Model: defaultModel,
			State: item.Text,
			Questions: map[string]any{
				"q": args.Question,
			},
		})
		if err != nil {
			return toolError(fmt.Sprintf("item %q failed: %v", item.ID, err))
		}

		res := batchResultItem{
			ID:   item.ID,
			Type: qType,
		}
		switch qType {
		case "noul":
			val, _ := resp.NoulAnswer("q")
			res.Score = &val
			res.rankVal = val
		case "score":
			val, _ := resp.ScoreAnswer("q")
			res.Score = &val
			res.rankVal = val
		case "choice":
			choice, prob, _ := resp.ChoiceAnswer("q")
			res.Choice = choice
			res.Probability = &prob
			res.Probabilities = resp.Answers["q"].Probabilities
			res.rankVal = prob
		}

		if args.FilterChoice != nil && qType == "choice" && res.Choice != *args.FilterChoice {
			continue
		}
		if args.MinScore != nil && res.rankVal < *args.MinScore {
			continue
		}
		results = append(results, res)
	}

	sort.SliceStable(results, func(i, j int) bool {
		return results[i].rankVal > results[j].rankVal
	})

	return toolJSON(map[string]any{
		"results":    results,
		"total":      len(args.Items),
		"kept":       len(results),
		"elapsed_ms": time.Since(start).Milliseconds(),
	})
}
