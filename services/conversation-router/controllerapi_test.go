package main

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestIsControllerRoute(t *testing.T) {
	cases := []struct {
		method, path string
		want         bool
	}{
		{http.MethodGet, "/approval-inbox", true},
		{http.MethodPost, "/approval-inbox/k8s/r1", true},
		{http.MethodPost, "/approval-inbox", false},
		{http.MethodGet, "/approval-inbox/k8s/r1", false},
		{http.MethodPost, "/conversations/c1/interrupts/r1", false},
	}
	for _, c := range cases {
		if got := IsControllerRoute(c.method, c.path); got != c.want {
			t.Errorf("IsControllerRoute(%s %s) = %v, want %v", c.method, c.path, got, c.want)
		}
	}
}

func TestIsCardRoute(t *testing.T) {
	cases := []struct {
		method, path string
		want         bool
	}{
		{http.MethodPost, "/conversations/c1/approvals/aws", true},
		{http.MethodDelete, "/conversations/c1/approvals/aws/r1", true},
		{http.MethodGet, "/conversations/c1/approvals/aws/r1/can-approve", false},
		{http.MethodPost, "/conversations/c1/approvals/aws/r1", false},
		{http.MethodDelete, "/conversations/c1/approvals/aws", false},
		{http.MethodPost, "/conversations/c1/grants/aws", false},
	}
	for _, c := range cases {
		if got := IsCardRoute(c.method, c.path); got != c.want {
			t.Errorf("IsCardRoute(%s %s) = %v, want %v", c.method, c.path, got, c.want)
		}
	}
}

func TestServeControllerStampsTheIngressUserOverAClientsCopy(t *testing.T) {
	var got http.Header
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()
	target, _ := url.Parse(upstream.URL)
	id := identityConfig{mode: "header", userHeader: "x-auth-user", emailHeader: "x-auth-email"}

	r := httptest.NewRequest(http.MethodGet, "/approval-inbox", nil)
	r.Header.Set("x-auth-user", "priya")
	r.Header.Set("x-auth-email", "priya@example.com")
	r.Header.Set(controllerUserHeader, "mallory")
	serveController(httptest.NewRecorder(), r, target, id)
	if got.Get(controllerUserHeader) != "priya" || got.Get(controllerEmailHeader) != "priya@example.com" {
		t.Fatalf("stamped %q <%s>, want priya <priya@example.com>", got.Get(controllerUserHeader), got.Get(controllerEmailHeader))
	}

	anon := httptest.NewRequest(http.MethodGet, "/approval-inbox", nil)
	anon.Header.Set(controllerUserHeader, "mallory")
	serveController(httptest.NewRecorder(), anon, target, id)
	if v := got.Get(controllerUserHeader); v != "" {
		t.Fatalf("an anonymous request reached the controller as %q", v)
	}
}

func TestServeControllerWithoutAControllerIs503(t *testing.T) {
	w := httptest.NewRecorder()
	serveController(w, httptest.NewRequest(http.MethodGet, "/approval-inbox", nil), nil, identityConfig{})
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status %d, want 503", w.Code)
	}
}

func TestAlbEmailComesFromTheClaims(t *testing.T) {
	id := identityConfig{mode: "alb-oidc", albDataHeader: "x-amzn-oidc-data"}
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	payload := base64.RawURLEncoding.EncodeToString([]byte(`{"email":"priya@example.com"}`))
	r.Header.Set("x-amzn-oidc-data", "h."+payload+"==.sig")
	if got := id.email(r); got != "priya@example.com" {
		t.Fatalf("email %q", got)
	}
}
