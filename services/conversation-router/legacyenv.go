package main

import "log/slog"

// TODO(remove next release): pre-rename names of renamed env vars, keyed by new name.
var legacyEnv = map[string]string{
	"WORKSPACE_DOMAIN":                 "SANDBOX_DOMAIN",
	"WORKSPACE_LISTEN_ADDR":            "SANDBOX_LISTEN_ADDR",
	"WORKSPACE_DIRECT":                 "SANDBOX_DIRECT",
	"AUTH_WORKSPACE_SESSION_CHECK_URL": "AUTH_SANDBOX_SESSION_CHECK_URL",
}

// legacyValue reads k's old name, warning when it is set.
func legacyValue(k string, getenv func(string) string) string {
	old, ok := legacyEnv[k]
	if !ok {
		return ""
	}
	v := getenv(old)
	if v != "" {
		slog.Warn("env var renamed; the old name stops working next release",
			slog.String("old", old), slog.String("new", k))
	}
	return v
}
