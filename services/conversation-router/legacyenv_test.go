package main

import "testing"

func TestLegacyValue(t *testing.T) {
	get := func(k string) string { return map[string]string{"SANDBOX_DOMAIN": "w.example.com"}[k] }
	if got := legacyValue("WORKSPACE_DOMAIN", get); got != "w.example.com" {
		t.Fatalf("WORKSPACE_DOMAIN fallback = %q", got)
	}
	if got := legacyValue("NAMESPACE", get); got != "" {
		t.Fatalf("unrenamed var = %q, want empty", got)
	}
}
