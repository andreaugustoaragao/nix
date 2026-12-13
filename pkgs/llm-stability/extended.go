package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"net/http"
	"strings"
	"time"
)

func extendedChecks(ctx context.Context, c *http.Client) error {
	// Exercise the projector with a deterministic solid red image.
	im := image.NewRGBA(image.Rect(0, 0, 512, 512))
	draw.Draw(im, im.Bounds(), image.NewUniform(color.RGBA{255, 0, 0, 255}), image.Point{}, draw.Src)
	var buf bytes.Buffer
	if err := png.Encode(&buf, im); err != nil {
		return err
	}
	content := []any{
		map[string]any{"type": "image_url", "image_url": map[string]string{"url": "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())}},
		map[string]string{"type": "text", "text": "Name the solid color in one word."},
	}
	body := map[string]any{"model": "qwen4-35b-a3b-local", "temperature": 0, "max_tokens": 128,
		"chat_template_kwargs": map[string]bool{"enable_thinking": false},
		"messages":             []any{map[string]any{"role": "user", "content": content}}}
	var reply struct {
		Choices []struct{ Message struct{ Content string } }
	}
	if err := request(ctx, c, "/v1/chat/completions", body, &reply); err != nil {
		return err
	}
	if len(reply.Choices) != 1 || !strings.EqualFold(strings.Trim(reply.Choices[0].Message.Content, " .\n"), "red") {
		return fmt.Errorf("vision failed: %+v", reply)
	}
	fmt.Println("vision passed")

	results := make(chan error, 4)
	for range 4 {
		go func() { results <- probe(ctx, c) }()
	}
	for range 4 {
		if err := <-results; err != nil {
			return fmt.Errorf("concurrent check: %w", err)
		}
	}
	fmt.Println("four concurrent clients passed")

	p := "The verification code is FAWN-7924. " + strings.Repeat("This is a filler sentence. ", 41660) + "What was the verification code? Return just the code."
	long := *c
	long.Timeout = 8 * time.Minute
	r, err := sample(ctx, &long, p, 32)
	if err != nil {
		return err
	}
	if strings.TrimSpace(r.Content) != "FAWN-7924" || r.Timings.PromptTokens < 249000 {
		return fmt.Errorf("retrieval failed after %d tokens: %q", r.Timings.PromptTokens, r.Content)
	}
	fmt.Printf("retrieval passed: %d prompt tokens in %.2fs\n", r.Timings.PromptTokens, r.Timings.PromptMS/1000)
	return nil
}
