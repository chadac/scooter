package main

import (
	"net/http"

	"github.com/chadac-me/scooter/conversation-router/svcauth"
)

// callerTokenHeader proves to agent-host that the router sent the request.
const callerTokenHeader = "X-Scooter-Caller-Token"

// callerTokenTransport stamps the router's caller token on requests to agent-host.
type callerTokenTransport struct {
	base http.RoundTripper
	// source is nil when no token is mounted.
	source *svcauth.TokenSource
}

func (t callerTokenTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	out := r.Clone(r.Context())
	out.Header.Del(callerTokenHeader)
	if t.source != nil {
		token, err := t.source.Token()
		if err != nil {
			logger("proxy").Warn("caller token unreadable, sending none", errAttr(err))
		} else if token != "" {
			out.Header.Set(callerTokenHeader, token)
		}
	}
	return t.base.RoundTrip(out)
}

// callerTokenSourceFromEnv reads CALLER_TOKEN_PATH, nil when unset.
func callerTokenSourceFromEnv() *svcauth.TokenSource {
	path := env("CALLER_TOKEN_PATH", "")
	if path == "" {
		return nil
	}
	return &svcauth.TokenSource{Path: path}
}

// agentHostTransport is every agent-host-bound request's transport; never a workspace's.
var agentHostTransport http.RoundTripper = callerTokenTransport{base: upstreamTransport, source: callerTokenSourceFromEnv()}
