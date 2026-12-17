package main

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"net/http/httptest"
	"testing"
)

func TestVision(t *testing.T) {
	im := image.NewRGBA(image.Rect(0, 0, 2000, 1000))
	im.Set(20, 20, color.Black)
	var b bytes.Buffer
	if err := png.Encode(&b, im); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "/v1/vision?focus=labels", &b)
	q, err := readRequest(httptest.NewRecorder(), r)
	if err != nil {
		t.Fatal(err)
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(q.Image))
	if err != nil || cfg.Width != 1280 || cfg.Height != 640 || q.Focus != "labels" {
		t.Fatal("preview dimensions or prompt")
	}
	raw, err := json.Marshal(q)
	if err != nil {
		t.Fatal(err)
	}
	var wire request
	if len(raw) >= 3<<20 || json.Unmarshal(raw, &wire) != nil {
		t.Fatal("transport")
	}
	url, p, err := validate(wire)
	payload, _ := json.Marshal(p)
	if err != nil || url != "http://127.0.0.1:8080/v1/chat/completions" || !bytes.Contains(payload, []byte("data:image/jpeg;base64,")) || !bytes.Contains(payload, []byte("labels")) {
		t.Fatal("vision routing")
	}
	for _, invalid := range []request{{Image: []byte("https://example.org")}, {Image: q.Image, Embedding: true}, {Image: q.Image, Payload: json.RawMessage("{}")}, {Image: q.Image, Focus: string(make([]byte, 513))}} {
		if _, _, err := validate(invalid); err == nil {
			t.Fatal("accepted invalid request")
		}
	}
}
func TestImageBounds(t *testing.T) {
	if _, err := preview([]byte("not image data")); err == nil {
		t.Fatal("non-image accepted")
	}
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewGray(image.Rect(0, 0, 17000, 1))); err != nil {
		t.Fatal(err)
	}
	if _, err := preview(b.Bytes()); err == nil {
		t.Fatal("oversize accepted")
	}
}

func TestLocalPhotoSignature(t *testing.T) {
	imageData := image.NewRGBA(image.Rect(0, 0, 10, 8))
	for y := range 8 {
		for x := range 10 {
			imageData.Set(x, y, color.RGBA{255, 0, 0, 255})
		}
	}
	var data bytes.Buffer
	if err := jpeg.Encode(&data, imageData, nil); err != nil {
		t.Fatal(err)
	}
	result := signature(data.Bytes())
	if len(result) != 192 || result[0] < 245 || result[1] > 10 || result[2] > 10 {
		t.Fatal("invalid color layout")
	}
	if signature([]byte("invalid")) != nil {
		t.Fatal("accepted invalid jpeg")
	}
}
