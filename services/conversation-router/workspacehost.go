// Workspace hosts: each conversation's web services are served from their own origin,
// https://<label>.<workspace domain>/<service>/, where <label> is a prefix of the
// conversation id. The router resolves the label to the conversation, rewrites the
// request onto the internal /c/<id>/<service>/ shape the agent-host proxy already
// serves, and marks it with WorkspaceHostHeader so the proxy forwards /<service>/...
// (not /c/<id>/...) to the pod.
//
// The bytes go straight to the workspace pod when the agent-host says the service is up
// (workspacedirect.go); otherwise, and for the loading page's poll, the agent-host serves it.
//
// Workspace hosts are served by their own listener (newWorkspaceRouter, on
// WORKSPACE_LISTEN_ADDR), which is all the public wildcard Ingress reaches. It serves a
// conversation's web services and nothing else: an unknown host, a bad label or a
// path with no service is a 404, and no router endpoint is behind it. The main
// listener in turn refuses every workspace-domain host.
package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

// platformService is the reserved segment agent-host serves itself (the ACP socket,
// /_scooter/acp), so it never goes straight to the pod.
const platformService = "_scooter"

// WorkspaceHostHeader carries the workspace label of a host-routed request to the
// agent-host. The router always removes a client-supplied copy first, so only the
// router can set it.
const WorkspaceHostHeader = "X-Scooter-Sandbox-Host"

// workspaceLabelRE: a DNS label made of conversation-id characters, at least 8 long,
// not starting or ending with a hyphen.
var workspaceLabelRE = regexp.MustCompile(`^[0-9a-f][0-9a-f-]{6,34}[0-9a-f]$`)

// ErrAmbiguousLabel is returned when a label is a prefix of more than one conversation.
var ErrAmbiguousLabel = errors.New("workspace label matches more than one conversation")

// WorkspaceLabel returns the conversation label of host under domain, or ("", false)
// when host is not a workspace host. domain == "" disables workspace hosts.
func WorkspaceLabel(host, domain string) (string, bool) {
	if domain == "" {
		return "", false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	label, rest, ok := strings.Cut(host, ".")
	if !ok || rest != strings.ToLower(strings.TrimSuffix(domain, ".")) {
		return "", false
	}
	if !workspaceLabelRE.MatchString(label) {
		return "", false
	}
	return label, true
}

// labelResolver maps a workspace label to its conversation id.
type labelResolver interface {
	ConversationByLabel(ctx context.Context, label string) (id string, found bool, err error)
}

// ConversationByLabel resolves a label to the one top-level conversation whose id
// starts with it. Two matches are refused rather than guessed (ErrAmbiguousLabel).
func (s *Store) ConversationByLabel(ctx context.Context, label string) (string, bool, error) {
	if !workspaceLabelRE.MatchString(label) {
		return "", false, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id FROM conversations
		 WHERE parent_id IS NULL AND starts_with(id, $1)
		 LIMIT 2`, label)
	if err != nil {
		return "", false, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return "", false, err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return "", false, err
	}
	switch len(ids) {
	case 0:
		return "", false, nil
	case 1:
		return ids[0], true, nil
	default:
		return "", false, ErrAmbiguousLabel
	}
}

// rewriteWorkspaceRequest resolves a workspace-host request and rewrites it in place onto
// /c/<id>/<service>/..., marked with WorkspaceHostHeader. It writes the error response
// itself and returns false when the request must not be proxied.
func rewriteWorkspaceRequest(w http.ResponseWriter, r *http.Request, label string, labels labelResolver) bool {
	if labels == nil {
		http.Error(w, "conversation store unavailable", http.StatusServiceUnavailable)
		return false
	}
	// A workspace origin serves only services: /<service>/... with a service segment.
	if len(splitPath(r.URL.Path)) == 0 {
		http.NotFound(w, r)
		return false
	}
	id, found, err := labels.ConversationByLabel(r.Context(), label)
	switch {
	case errors.Is(err, ErrAmbiguousLabel):
		logger("route").Warn("workspace label is ambiguous", "label", label)
		http.Error(w, "this workspace address matches more than one conversation", http.StatusConflict)
		return false
	case err != nil:
		logger("route").Warn("workspace label lookup failed", "label", label, errAttr(err))
		http.Error(w, "conversation lookup failed", http.StatusServiceUnavailable)
		return false
	case !found:
		http.NotFound(w, r)
		return false
	}
	prefix := "/c/" + id
	r.URL.Path = prefix + r.URL.Path
	if r.URL.RawPath != "" {
		r.URL.RawPath = prefix + r.URL.RawPath
	}
	r.RequestURI = ""
	r.Header.Set(WorkspaceHostHeader, label)
	return true
}

// IsWorkspaceDomainHost reports whether host is any name under domain (a workspace host or
// not), which the main listener refuses.
func IsWorkspaceDomainHost(host, domain string) bool {
	if domain == "" {
		return false
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.ToLower(strings.TrimSuffix(host, "."))
	return strings.HasSuffix(host, "."+strings.ToLower(strings.TrimSuffix(domain, ".")))
}

// newWorkspaceRouter is the workspace listener's whole handler: a valid workspace host is
// rewritten onto its conversation's /c/<id>/<service>/... and proxied to the owning
// agent-host; anything else is a 404.
// direct is nil when workspace-direct is off.
func newWorkspaceRouter(shutdownCtx context.Context, cfg config, resolver ownerResolver, store *Store, direct *directProxy) http.Handler {
	fallback := cfg.fallback
	// A typed-nil *Store in an interface is not nil.
	var labels labelResolver
	if store != nil {
		labels = newLabelCache(store)
	}
	return newWorkspaceHandler(shutdownCtx, cfg, resolver, labels, fallback, direct)
}

// newWorkspaceHandler: direct nil sends every request through the agent-host.
func newWorkspaceHandler(shutdownCtx context.Context, cfg config, resolver ownerResolver, labels labelResolver, fallback *url.URL, direct *directProxy) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Del(WorkspaceHostHeader)
		label, ok := WorkspaceLabel(r.Host, cfg.workspaceDomain)
		if !ok {
			http.NotFound(w, r)
			return
		}
		if crossOriginWebSocket(r) {
			http.Error(w, "cross-origin WebSocket refused", http.StatusForbidden)
			return
		}
		browserPath := r.URL.EscapedPath()
		if !rewriteWorkspaceRequest(w, r, label, labels) {
			return
		}
		convID, target, err := resolveTargetFor(cfg, resolver, r, fallback)
		if errors.Is(err, ErrNoPods) {
			w.Header().Set("Retry-After", "2")
			http.Error(w, "no agent-host pod is ready", http.StatusServiceUnavailable)
			return
		}
		// Tracked so a switch to private can end a non-owner's open terminal or other service.
		r, release := liveConns.track(r, convID, ownerFrom(r))
		defer release()
		viaAgentHost := func(ww http.ResponseWriter, rr *http.Request) {
			serveVia(shutdownCtx, ww, rr, target, fallback, target.Host != fallback.Host, convID)
		}
		if direct != nil {
			if service, rest, ok := workspaceService(browserPath); ok && rest != "/"+statusSegment && service != platformService {
				if t := direct.lookup(r.Context(), target, fallback, convID, service, label, r); t != nil {
					direct.serve(shutdownCtx, w, r, t, target, browserPath, rest, viaAgentHost)
					return
				}
			}
		}
		viaAgentHost(w, r)
	})
}

// crossOriginWebSocket reports a browser WebSocket upgrade from another origin.
func crossOriginWebSocket(r *http.Request) bool {
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		return false
	}
	origin := r.Header.Get("Origin")
	if origin == "" {
		return false // Only browsers send Origin; tunnels and CLIs don't.
	}
	u, err := url.Parse(origin)
	return err != nil || !strings.EqualFold(u.Host, r.Host)
}
