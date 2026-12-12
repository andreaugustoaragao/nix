package webhooks

import (
	"net/http/httptest"
	"testing"
)

func TestVerifyUILocalOnly(t *testing.T) {
	s := &Server{}
	handler := s.Handler()
	for _, tc := range []struct {
		addr, method string
		code         int
	}{{"192.0.2.1:42", "GET", 403}, {"127.0.0.1:42", "POST", 405}, {"[::1]:42", "GET", 503}} {
		r := httptest.NewRequest(tc.method, "/internal/verify-matrix-ui", nil)
		r.RemoteAddr = tc.addr
		r.Header.Set("X-Forwarded-For", "127.0.0.1")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.code {
			t.Fatalf("got %d", w.Code)
		}
	}
}
