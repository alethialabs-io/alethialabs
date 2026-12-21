// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestReadOutputs_ReadsTheStateProxy pins the whole read: the GET goes to the job's state address
// with the job token as the Basic password, and the outputs come back as name → value, nested
// values intact, the way `tofu output -json` decodes them.
func TestReadOutputs_ReadsTheStateProxy(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, ok := r.BasicAuth()
		if r.Method != http.MethodGet || r.URL.Path != "/api/jobs/j-1/state" || !ok || user != "alethia" || pass != "tok" {
			http.Error(w, "no", http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"version":4,"outputs":{` +
			`"kubeconfig":{"value":"apiVersion: v1","type":"string","sensitive":true},` +
			`"urls":{"value":{"web":"x"},"type":["map","string"]}},"resources":[]}`))
	}))
	defer srv.Close()

	out, err := (&HTTPBackendConfig{ConsoleURL: srv.URL + "/", JobID: "j-1", Token: "tok"}).ReadOutputs(context.Background())
	if err != nil {
		t.Fatalf("ReadOutputs: %v", err)
	}
	if out["kubeconfig"] != "apiVersion: v1" {
		t.Errorf("kubeconfig = %#v", out["kubeconfig"])
	}
	if m, ok := out["urls"].(map[string]any); !ok || m["web"] != "x" {
		t.Errorf("urls = %#v", out["urls"])
	}
}

// TestReadOutputs_AbsentStateHasNoOutputs: a 404 (no state yet) is an empty map, not an error.
func TestReadOutputs_AbsentStateHasNoOutputs(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	out, err := (&HTTPBackendConfig{ConsoleURL: srv.URL, JobID: "j", Token: "t"}).ReadOutputs(context.Background())
	if err != nil || len(out) != 0 {
		t.Fatalf("want no outputs and no error, got %#v, %v", out, err)
	}
}

// TestReadOutputs_RefusesWhatItCannotRead: a refused request, a non-v4 state and broken JSON are
// errors, and an error never carries the response body (it can be a state).
func TestReadOutputs_RefusesWhatItCannotRead(t *testing.T) {
	for name, tc := range map[string]struct {
		status int
		body   string
		want   string
	}{
		"refused":    {http.StatusForbidden, `{"outputs":{"secret":{"value":"SECRET-BODY"}}}`, "403"},
		"old format": {http.StatusOK, `{"version":3,"outputs":{}}`, "format version 3"},
		"not json":   {http.StatusOK, `SECRET-BODY{`, "not valid JSON"},
		"bad output": {http.StatusOK, `{"version":4,"outputs":{"a":{"value":tru}}}`, "not valid JSON"},
	} {
		t.Run(name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			_, err := (&HTTPBackendConfig{ConsoleURL: srv.URL, JobID: "j", Token: "t"}).ReadOutputs(context.Background())
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want an error containing %q, got %v", tc.want, err)
			}
			if strings.Contains(err.Error(), "SECRET-BODY") {
				t.Errorf("the error carries the response body: %v", err)
			}
		})
	}
	if _, err := (*HTTPBackendConfig)(nil).ReadOutputs(context.Background()); err == nil {
		t.Error("a nil backend must be an error")
	}
}
