// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// The `alethia sso policy` commands driven end to end (#8657): the real cobra tree, the real client,
// a fake control plane answering `/api/cli/sso-policy`. This holds what the unit tests beside it
// cannot see: each command's wiring from its flags to the request it sends, and that a dry run, a
// missing --yes or a refusal sends no write.

// spServer is the fake control plane: the policy it holds, what it was sent, and a refusal to give.
type spServer struct {
	mu       sync.Mutex
	enforced bool
	requests []string
	bodies   []map[string]any
	status   int
	code     string
}

// refuse makes every request answer status with code.
func (s *spServer) refuse(status int, code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status, s.code = status, code
}

// writes are the requests that change something.
func (s *spServer) writes() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, r := range s.requests {
		if !strings.HasPrefix(r, "GET ") {
			out = append(out, r)
		}
	}
	return out
}

// spEnv starts the fake control plane and returns a runner of `alethia … --no-input` against it.
func spEnv(t *testing.T, enforced bool) (*spServer, func(args ...string) (int, string)) {
	t.Helper()
	return spEnvWith(t, enforced, true)
}

// spEnvWith is spEnv, signed in or not.
func spEnvWith(t *testing.T, enforced, withCredentials bool) (*spServer, func(args ...string) (int, string)) {
	t.Helper()
	credsPath := isolatedHome(t)
	if withCredentials {
		tok := makeToken(t, time.Now().Add(time.Hour))
		if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: tok, RefreshToken: "r"}); err != nil {
			t.Fatalf("saveCredentials: %v", err)
		}
	}
	if err := types.SaveCliConfig(types.CliConfig{ActiveOrgID: "o1", ActiveOrgName: "Acme", ActiveOrgSlug: "acme"}); err != nil {
		t.Fatalf("SaveCliConfig: %v", err)
	}
	s := &spServer{enforced: enforced}
	policy := func() map[string]any {
		return map[string]any{
			"entitled": true, "enforced": s.enforced, "read_only": false, "can_manage": true,
			"owner_email_code_bypass": true, "verified_providers": 1, "verified_domains": []string{"acme.test"},
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Method + " " + r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.requests = append(s.requests, key)
		enc := json.NewEncoder(w)
		if s.status != 0 {
			w.WriteHeader(s.status)
			_ = enc.Encode(map[string]any{"error": "refused by the console", "code": s.code})
			return
		}
		switch key {
		case "GET /api/cli/sso-policy":
			_ = enc.Encode(map[string]any{"policy": policy()})
		case "PUT /api/cli/sso-policy":
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			s.bodies = append(s.bodies, body)
			want, _ := body["enforced"].(bool)
			changed := want != s.enforced
			s.enforced = want
			_ = enc.Encode(map[string]any{"policy": policy(), "changed": changed})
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

// spEveryCommand is one invocation of each command, and the write it ends with.
var spEveryCommand = []struct {
	args     []string
	enforced bool
	write    string
}{
	{[]string{"sso", "policy", "get"}, false, ""},
	{[]string{"sso", "policy", "on", "--yes"}, false, "PUT /api/cli/sso-policy"},
	{[]string{"sso", "policy", "off"}, true, "PUT /api/cli/sso-policy"},
}

func TestSsoPolicyE2E_EveryCommandSendsItsRequest(t *testing.T) {
	for _, format := range []string{"json", "table"} {
		for _, tc := range spEveryCommand {
			t.Run(format+" "+strings.Join(tc.args[2:], " "), func(t *testing.T) {
				s, run := spEnv(t, tc.enforced)
				code, out := run(append(append([]string{}, tc.args...), "--output", format)...)
				if code != 0 {
					t.Fatalf("exit %d: %s", code, out)
				}
				writes := s.writes()
				if tc.write == "" && len(writes) > 0 {
					t.Errorf("a read sent %v", writes)
				}
				if tc.write != "" && (len(writes) != 1 || writes[0] != tc.write) {
					t.Errorf("sent %v, want %s", writes, tc.write)
				}
				for _, b := range s.bodies {
					if b["owner_email_code_bypass"] != true {
						t.Errorf("body %v does not keep the owners' email-code entry", b)
					}
				}
			})
		}
	}
}

func TestSsoPolicyE2E_OnWarnsBeforeItLocksMembersOut(t *testing.T) {
	s, run := spEnv(t, false)
	code, out := run("sso", "policy", "on", "--yes")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	if !strings.Contains(out, "lock members out") || !strings.Contains(out, "acme.test") {
		t.Errorf("no lock-out warning: %s", out)
	}
	if len(s.bodies) != 1 || s.bodies[0]["enforced"] != true {
		t.Errorf("sent %v", s.bodies)
	}
}

func TestSsoPolicyE2E_OnWithNobodyToAskNeedsYes(t *testing.T) {
	s, run := spEnv(t, false)
	code, out := run("sso", "policy", "on")
	if code != clierr.ExitInputRequired {
		t.Fatalf("exit %d, want %d: %s", code, clierr.ExitInputRequired, out)
	}
	if !strings.Contains(out, "--yes") {
		t.Errorf("the refusal does not name --yes: %s", out)
	}
	if w := s.writes(); len(w) != 0 {
		t.Errorf("sent %v without a confirmation", w)
	}
}

func TestSsoPolicyE2E_ADryRunWritesNothing(t *testing.T) {
	for _, tc := range spEveryCommand {
		if tc.write == "" {
			continue
		}
		t.Run(strings.Join(tc.args[2:], " "), func(t *testing.T) {
			s, run := spEnv(t, tc.enforced)
			code, out := run(append(append([]string{}, tc.args...), "--dry-run", "--output", "json")...)
			if code != 0 {
				t.Fatalf("exit %d: %s", code, out)
			}
			if w := s.writes(); len(w) != 0 {
				t.Errorf("a dry run sent %v", w)
			}
			if !strings.Contains(out, `"dry_run": true`) && !strings.Contains(out, `"dry_run":true`) {
				t.Errorf("the result does not say it was a dry run: %s", out)
			}
		})
	}
}

func TestSsoPolicyE2E_ARefusalFailsTheCommand(t *testing.T) {
	cases := []struct {
		status int
		code   string
		want   string
	}{
		{http.StatusForbidden, signInPolicyCode, "complete sign-in in the console"},
		{http.StatusForbidden, "forbidden", "only an owner"},
		{http.StatusPaymentRequired, "plan_limit", "read-only"},
		{http.StatusConflict, "conflict", "refused by the console"},
	}
	for _, tc := range spEveryCommand {
		for _, refusal := range cases {
			t.Run(strings.Join(tc.args[2:], " ")+" "+refusal.code, func(t *testing.T) {
				s, run := spEnv(t, tc.enforced)
				s.refuse(refusal.status, refusal.code)
				code, out := run(tc.args...)
				if code == 0 {
					t.Fatalf("a refused request exited 0: %s", out)
				}
				if !strings.Contains(out, refusal.want) {
					t.Errorf("output does not say %q: %s", refusal.want, out)
				}
			})
		}
	}
}

func TestSsoPolicyE2E_NoCredentialsSendsNothing(t *testing.T) {
	for _, tc := range spEveryCommand {
		t.Run(strings.Join(tc.args[2:], " "), func(t *testing.T) {
			s, run := spEnvWith(t, tc.enforced, false)
			code, _ := run(tc.args...)
			if code == 0 {
				t.Error("a command with no credentials exited 0")
			}
			if len(s.writes()) != 0 {
				t.Errorf("sent %v", s.writes())
			}
		})
	}
}
