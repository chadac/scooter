package main

import (
	"strings"
	"testing"
)

func TestDefaultListenAddrsDistinct(t *testing.T) {
	t.Setenv("WORKSPACE_DOMAIN", "sandbox.example.com")
	t.Setenv("SELF_LISTEN_ADDR", ":8081")
	t.Setenv("WORKSPACE_LISTEN_ADDR", "")
	cfg := configFromEnv()
	if err := validateListenAddrs(cfg); err != nil {
		t.Fatalf("defaults with self-access + workspace domain collide: %v", err)
	}
}

func TestValidateListenAddrsCollision(t *testing.T) {
	cases := []struct {
		name string
		cfg  config
		want string
	}{
		{"self vs workspace", config{listenAddr: ":8080", selfListenAddr: ":8081", workspaceDomain: "d", workspaceListenAddr: "0.0.0.0:8081"}, "SELF_LISTEN_ADDR and WORKSPACE_LISTEN_ADDR"},
		{"main vs self", config{listenAddr: ":8080", selfListenAddr: ":8080"}, "LISTEN_ADDR and SELF_LISTEN_ADDR"},
	}
	for _, c := range cases {
		err := validateListenAddrs(c.cfg)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: got %v, want error mentioning %q", c.name, err, c.want)
		}
	}
	// Workspace listener off: its address is irrelevant.
	if err := validateListenAddrs(config{listenAddr: ":8080", selfListenAddr: ":8081", workspaceListenAddr: ":8081"}); err != nil {
		t.Errorf("disabled workspace listener flagged: %v", err)
	}
}
