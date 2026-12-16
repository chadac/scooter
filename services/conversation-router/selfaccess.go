package main

// Self-access: a workspace pod calling its OWN conversation's API (e.g. VS Code in the workspace
// continuing the conversation), authenticated by the pod's projected ServiceAccount token.
// Served on a separate listener so the main one keeps trusting ingress identity headers while
// this one never does: a NetworkPolicy can admit workspace pods to this port alone.

import (
	"context"
	"log/slog"
	"net/http"
	"regexp"
	"sync"
	"time"

	"github.com/chadac-me/scooter/conversation-router/svcauth"
)

// selfRoutes is the whole surface a workspace may reach; anything else is 404. Tool-permission
// answers are deliberately absent: anything in the pod holds the token, so it must not be able
// to approve its own requests.
var selfRoutes = []selfRouteDef{
	{method: http.MethodGet, re: regexp.MustCompile(`^/conversations/([^/]+)/events$`)},
	// The replay+live stream; /events alone replays and never carries live events to a viewer.
	{method: http.MethodGet, re: regexp.MustCompile(`^/conversations/([^/]+)/events\.integrity$`)},
	{method: http.MethodGet, re: regexp.MustCompile(`^/conversations/([^/]+)/history$`)},
	{method: http.MethodPost, re: regexp.MustCompile(`^/conversations/([^/]+)/messages$`), limit: limitMessages},
	// scooter-notify events, under the messages rate cap.
	{method: http.MethodPost, re: regexp.MustCompile(`^/conversations/([^/]+)/notifications$`), limit: limitMessages},
	{method: http.MethodPost, re: regexp.MustCompile(`^/conversations/([^/]+)/cancel$`)},
	// Sessions: children a pod service, such as VS Code, drives.
	{method: http.MethodPost, re: regexp.MustCompile(`^/conversations/([^/]+)/sessions$`), limit: limitSessions},
	{method: http.MethodGet, re: regexp.MustCompile(`^/conversations/([^/]+)/sessions$`)},
	// Sessions only: a pod must not stop its own conversation.
	{method: http.MethodPost, re: regexp.MustCompile(`^/conversations/([^/]+)/suspend$`), sessionOnly: true},
	// The owner's Scooter theme, read-only, for services themed at start.
	{method: http.MethodGet, re: regexp.MustCompile(`^/c/([^/]+)/_scooter/theme\.json$`)},
}

type selfLimit int

const (
	limitNone selfLimit = iota
	limitMessages
	limitSessions
)

type selfRouteDef struct {
	method      string
	re          *regexp.Regexp
	limit       selfLimit
	sessionOnly bool
}

// selfRoute returns the matching allowed route and its conversation id.
func selfRoute(method, path string) (convID string, route selfRouteDef, ok bool) {
	for _, r := range selfRoutes {
		if r.method != method {
			continue
		}
		if m := r.re.FindStringSubmatch(path); m != nil {
			return m[1], r, true
		}
	}
	return "", selfRouteDef{}, false
}

// workspaceIDFromUsername matches `sandbox-<id>` only within namespace.
func workspaceIDFromUsername(username, namespace string) (string, bool) {
	return svcauth.WorkspaceID(username, namespace)
}

// conversationLookup reads the row a self-access request targets; (nil, nil) means no such conversation.
type conversationLookup func(ctx context.Context, id string) (*ConversationRow, error)

type selfAccess struct {
	verifier  *svcauth.Verifier
	namespace string
	lookup    conversationLookup
	// Identity headers stripped from every request: the agent-host must never see a pod-chosen user.
	stripHeaders []string
	// The headers the router sets to the conversation's owner once the pod is proven to be that
	// conversation's workspace: it acts for its owner, so a private conversation admits it.
	ownerHeaders []string
	// Per-conversation cap on POST /messages, so the agent cannot drive itself in a tight loop.
	messagesPerMinute int
	// Per-conversation cap on POST /sessions; floods clutter the sidebar.
	sessionsPerMinute int
	now               func() time.Time

	mu   sync.Mutex
	sent map[string][]time.Time // limit + conversation id -> recent request times
}

// selfReviewTTL bounds how long a TokenReview verdict is reused.
const selfReviewTTL = svcauth.CacheTTL

func newSelfAccess(review reviewTokenFunc, namespace string, lookup conversationLookup, identity identityConfig, messagesPerMinute, sessionsPerMinute int) *selfAccess {
	strip := []string{identity.userHeader, identity.albIdentityHeader, "x-auth-email", "x-amzn-oidc-data", "x-amzn-oidc-accesstoken", userAssertionHeader}
	s := &selfAccess{
		verifier: svcauth.NewVerifier(review), namespace: namespace, lookup: lookup,
		stripHeaders: strip, messagesPerMinute: messagesPerMinute, sessionsPerMinute: sessionsPerMinute, now: time.Now,
		ownerHeaders: []string{identity.userHeader, identity.albIdentityHeader},
		sent:         map[string][]time.Time{},
	}
	s.verifier.Now = func() time.Time { return s.now() }
	return s
}

// wrap admits a request to `next` only if it is an allowed route on a conversation owned by the calling workspace.
func (s *selfAccess) wrap(next http.Handler) http.Handler {
	log := logger("self-access")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, h := range s.stripHeaders {
			r.Header.Del(h)
		}
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			return
		}
		convID, route, ok := selfRoute(r.Method, r.URL.Path)
		if !ok {
			http.Error(w, "not available to workspaces", http.StatusNotFound)
			return
		}
		token := bearerToken(r)
		if token == "" {
			http.Error(w, "bearer token required", http.StatusUnauthorized)
			return
		}
		username, authed, err := s.verifier.Verify(r.Context(), token)
		if err != nil {
			log.Warn("TokenReview failed", errAttr(err))
			http.Error(w, "token verification unavailable", http.StatusServiceUnavailable)
			return
		}
		workspaceID, isWorkspace := workspaceIDFromUsername(username, s.namespace)
		if !authed || !isWorkspace {
			log.Warn("rejected self-access token", slog.String("username", username), slog.Bool("authenticated", authed))
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		row, err := s.lookup(r.Context(), convID)
		if err != nil {
			log.Warn("conversation lookup failed", convAttr(convID), errAttr(err))
			http.Error(w, "conversation lookup unavailable", http.StatusServiceUnavailable)
			return
		}
		// The row's sandbox_ref names the pod that serves it (subagents share their parent's), so a pod reaches exactly the conversations it runs.
		if row == nil || row.SandboxRef == nil || *row.SandboxRef != "conv-"+workspaceID {
			log.Warn("workspace does not own conversation", convAttr(convID), slog.String("sandbox", workspaceID))
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if route.sessionOnly && (row.ParentID == nil || row.Kind == nil || *row.Kind != KindSession) {
			log.Warn("workspace may only end a session", convAttr(convID), slog.String("sandbox", workspaceID))
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if !s.allow(route.limit, convID) {
			w.Header().Set("Retry-After", "60")
			http.Error(w, "too many requests from the workspace", http.StatusTooManyRequests)
			return
		}
		r.Header.Del("authorization") // the pod's token is for this router only
		if row.Owner != nil {
			for _, h := range s.ownerHeaders {
				r.Header.Set(h, *row.Owner)
			}
		}
		r.Header.Set("x-scooter-caller", "sandbox")
		next.ServeHTTP(w, r)
	})
}

// allow applies the route's per-minute cap; <= 0 is unlimited.
func (s *selfAccess) allow(limit selfLimit, convID string) bool {
	var perMinute int
	switch limit {
	case limitMessages:
		perMinute = s.messagesPerMinute
	case limitSessions:
		perMinute = s.sessionsPerMinute
		convID = "sessions:" + convID
	}
	if perMinute <= 0 {
		return true
	}
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	recent := s.sent[convID][:0]
	for _, t := range s.sent[convID] {
		if now.Sub(t) < time.Minute {
			recent = append(recent, t)
		}
	}
	if len(recent) >= perMinute {
		s.sent[convID] = recent
		return false
	}
	s.sent[convID] = append(recent, now)
	if len(s.sent) > 4096 { // bounded: forget conversations idle for a minute
		for id, ts := range s.sent {
			if len(ts) == 0 || now.Sub(ts[len(ts)-1]) >= time.Minute {
				delete(s.sent, id)
			}
		}
	}
	return true
}
