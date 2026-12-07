// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/charmbracelet/huh"
)

// The `alethia license` commands driven end to end (#8937): the real cobra tree, the real client, a
// fake control plane answering `/api/cli/license`. This holds each command's wiring from its argument
// to the request it sends, and the exit code each answer leaves with.

// licServer is the fake control plane: what it was sent, and the answers it gives.
type licServer struct {
	mu       sync.Mutex
	requests []string
	bodies   []map[string]any
	kind     string
	status   int
}

// licEnv starts the fake control plane and returns a runner of `alethia … --no-input` against it.
func licEnv(t *testing.T, kind string, status int) (*licServer, func(args ...string) (int, string)) {
	t.Helper()
	credsPath := isolatedHome(t)
	tok := makeToken(t, time.Now().Add(time.Hour))
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: tok, RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	if err := types.SaveCliConfig(types.CliConfig{ActiveOrgID: "o1", ActiveOrgName: "Acme", ActiveOrgSlug: "acme"}); err != nil {
		t.Fatalf("SaveCliConfig: %v", err)
	}
	s := &licServer{kind: kind, status: status}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Method + " " + r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.requests = append(s.requests, key)
		enc := json.NewEncoder(w)
		if s.status != 0 {
			w.WriteHeader(s.status)
			_ = enc.Encode(map[string]any{"error": "refused by the console"})
			return
		}
		switch key {
		case "GET /api/cli/license":
			_ = enc.Encode(map[string]any{"license": map[string]any{
				"build": "enterprise", "state": "active", "licensed_to": "Example GmbH", "tier": "enterprise",
				"expires_at": "2027-12-01T00:00:00.000Z", "grace_ends_at": nil, "capabilities": []string{"sso"}, "can_manage": true,
			}})
		case "POST /api/cli/license/check":
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			s.bodies = append(s.bodies, body)
			_ = enc.Encode(map[string]any{"result": map[string]any{
				"kind": s.kind, "licensed_to": "Example GmbH", "tier": "enterprise", "expires_at": "2027-12-01T00:00:00.000Z",
				"grace_ends_at": nil, "capabilities": []string{"sso"}, "capability_delta": 0, "replaces": nil,
			}})
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = enc.Encode(map[string]any{"error": "no route " + key})
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")

	prevExit := exitFunc
	exitFunc = func(code int) { panic(hygCliConfirmExit{code: code}) }
	t.Cleanup(func() {
		exitFunc = prevExit
		hygCliConfirmResetFlags()
	})
	return s, func(args ...string) (code int, out string) {
		read := orgFormCapture(t, &os.Stdout)
		readErr := orgFormCapture(t, &os.Stderr)
		defer func() {
			out = read() + readErr()
			hygCliConfirmResetFlags()
			if r := recover(); r != nil {
				e, ok := r.(hygCliConfirmExit)
				if !ok {
					panic(r)
				}
				code = e.code
			}
		}()
		hygCliConfirmResetFlags()
		applyCommandMeta()
		execRootArgs(append(args, "--no-input"))
		if err := rootCmd.Execute(); err != nil {
			return 1, ""
		}
		return 0, ""
	}
}

// licFile writes a license file and returns its path.
func licFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "license.txt")
	if err := os.WriteFile(path, []byte("a.b.c\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLicenseE2E_StatusReadsTheRoute(t *testing.T) {
	for _, format := range []string{"json", "table"} {
		t.Run(format, func(t *testing.T) {
			s, run := licEnv(t, "valid", 0)
			code, out := run("license", "status", "--output", format)
			if code != 0 || !strings.Contains(out, "Example GmbH") {
				t.Fatalf("exit %d: %s", code, out)
			}
			if len(s.requests) != 1 || s.requests[0] != "GET /api/cli/license" {
				t.Errorf("sent %v", s.requests)
			}
		})
	}
}

func TestLicenseE2E_TheHostedServiceExits6(t *testing.T) {
	_, run := licEnv(t, "valid", http.StatusNotFound)
	if code, out := run("license", "status"); code != clierr.ExitNotFound {
		t.Errorf("exit %d: %s", code, out)
	}
}

func TestLicenseE2E_CheckSendsTheFile(t *testing.T) {
	s, run := licEnv(t, "valid", 0)
	code, out := run("license", "check", licFile(t))
	if code != 0 || !strings.Contains(out, "Valid for this instance.") || !strings.Contains(out, "ALETHIA_LICENSE_KEY") {
		t.Fatalf("exit %d: %s", code, out)
	}
	if len(s.bodies) != 1 || s.bodies[0]["license"] != "a.b.c" {
		t.Errorf("sent %v", s.bodies)
	}
}

func TestLicenseE2E_ExitCodes(t *testing.T) {
	cases := []struct {
		name   string
		kind   string
		status int
		want   int
	}{
		{"unusable", "unusable", 0, clierr.ExitUsage},
		{"forbidden", "valid", http.StatusForbidden, clierr.ExitForbidden},
		{"hosted", "valid", http.StatusNotFound, clierr.ExitNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, run := licEnv(t, tc.kind, tc.status)
			if code, out := run("license", "check", licFile(t)); code != tc.want {
				t.Errorf("exit %d, want %d: %s", code, tc.want, out)
			}
		})
	}
	t.Run("a missing file sends nothing", func(t *testing.T) {
		s, run := licEnv(t, "valid", 0)
		if code, out := run("license", "check", filepath.Join(t.TempDir(), "missing.txt")); code != clierr.ExitUsage {
			t.Errorf("exit %d: %s", code, out)
		}
		if len(s.requests) != 0 {
			t.Errorf("sent %v", s.requests)
		}
	})
	t.Run("no file and nobody to ask exits 9 and sends nothing", func(t *testing.T) {
		s, run := licEnv(t, "valid", 0)
		if code, out := run("license", "check"); code != clierr.ExitInputRequired {
			t.Errorf("exit %d: %s", code, out)
		}
		if len(s.requests) != 0 {
			t.Errorf("sent %v", s.requests)
		}
	})
}

func TestLicenseFilePath_AsksOnATerminal(t *testing.T) {
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })

	runHuhForm = func(...*huh.Group) error { return nil }
	if got, err := licenseFilePath(""); err != nil || got != "" {
		t.Errorf("got %q, %v", got, err)
	}
	dismissed := errors.New("dismissed")
	runHuhForm = func(...*huh.Group) error { return dismissed }
	if _, err := licenseFilePath(""); !errors.Is(err, dismissed) {
		t.Errorf("err = %v, want the form's own", err)
	}
}
