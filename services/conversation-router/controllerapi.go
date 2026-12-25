// Outside writes go to the controller, independent of the hosting pod.
package main

import (
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

// The caller the controller acts for, set only here.
const (
	controllerUserHeader  = "X-Scooter-User"
	controllerEmailHeader = "X-Scooter-User-Email"
)

// IsControllerRoute matches GET and POST under /approval-inbox.
func IsControllerRoute(method, path string) bool {
	parts := splitPath(path)
	if len(parts) == 0 || parts[0] != "approval-inbox" {
		return false
	}
	return (method == http.MethodGet && len(parts) == 1) || (method == http.MethodPost && len(parts) == 3)
}

// IsCardRoute matches a broker raising or withdrawing an approval card.
func IsCardRoute(method, path string) bool {
	parts := splitPath(path)
	if len(parts) < 4 || parts[0] != "conversations" || parts[2] != "approvals" {
		return false
	}
	return (method == http.MethodPost && len(parts) == 4) || (method == http.MethodDelete && len(parts) == 5)
}

// serveController proxies r as the caller the ingress named.
func serveController(w http.ResponseWriter, r *http.Request, controller *url.URL, id identityConfig) {
	if controller == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "the conversation-controller API is not configured")
		return
	}
	r.Header.Del(controllerUserHeader)
	r.Header.Del(controllerEmailHeader)
	if user := id.owner(r); user != "" {
		r.Header.Set(controllerUserHeader, user)
		if email := id.email(r); email != "" {
			r.Header.Set(controllerEmailHeader, email)
		}
	}
	proxy := httputil.NewSingleHostReverseProxy(controller)
	proxy.Transport = agentHostTransport // carries the router's caller token
	proxy.ErrorHandler = func(ww http.ResponseWriter, rr *http.Request, e error) {
		logger("proxy").Error("controller proxy failed", slog.String("path", rr.URL.Path), errAttr(e))
		writeJSONError(ww, http.StatusBadGateway, "the conversation-controller is unavailable; try again")
	}
	proxy.ServeHTTP(w, r)
}

// email is the ingress-supplied email, as identity.ts reads it.
func (c identityConfig) email(r *http.Request) string {
	if c.mode != "alb-oidc" {
		return strings.TrimSpace(r.Header.Get(c.emailHeader))
	}
	parts := strings.Split(strings.TrimSpace(r.Header.Get(c.albDataHeader)), ".")
	if len(parts) != 3 {
		return ""
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return ""
	}
	var claims struct {
		Email string `json:"email"`
	}
	if json.Unmarshal(raw, &claims) != nil {
		return ""
	}
	return claims.Email
}

// controllerURLFromEnv reads CONTROLLER_URL, nil when unset.
func controllerURLFromEnv() *url.URL {
	raw := env("CONTROLLER_URL", "")
	if raw == "" {
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		logger("startup").Error("CONTROLLER_URL is not a URL; the controller API is off", errAttr(err))
		return nil
	}
	return u
}
