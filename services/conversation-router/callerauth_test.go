package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/chadac-me/scooter/conversation-router/svcauth"
)

// gotCallerToken returns the caller-token header agent-host saw for a request sent via `rt`.
func gotCallerToken(t *testing.T, rt http.RoundTripper, sent string) string {
	t.Helper()
	var seen string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r.Header.Get(callerTokenHeader)
	}))
	defer srv.Close()
	req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
	if sent != "" {
		req.Header.Set(callerTokenHeader, sent)
	}
	res, err := rt.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if req.Header.Get(callerTokenHeader) != sent {
		t.Error("RoundTrip modified the caller's request")
	}
	return seen
}

func TestCallerTokenReplacesAClientSuppliedOne(t *testing.T) {
	path := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(path, []byte("router-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rt := callerTokenTransport{base: http.DefaultTransport, source: &svcauth.TokenSource{Path: path}}
	if got := gotCallerToken(t, rt, "forged"); got != "router-token" {
		t.Errorf("agent-host saw %q, want the router's token", got)
	}
}

func TestNoCallerTokenStripsAClientSuppliedOne(t *testing.T) {
	for name, src := range map[string]*svcauth.TokenSource{
		"no source":    nil,
		"missing file": {Path: filepath.Join(t.TempDir(), "absent")},
	} {
		rt := callerTokenTransport{base: http.DefaultTransport, source: src}
		if got := gotCallerToken(t, rt, "forged"); got != "" {
			t.Errorf("%s: agent-host saw %q, want none", name, got)
		}
	}
}
