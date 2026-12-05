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

// The `alethia sign-in-policy` commands driven end to end (#8661): the real cobra tree, the real
// client, a fake control plane answering `/api/cli/sign-in-policy`. This holds what the unit tests
// beside it cannot see: each command's wiring from its flags to the request it sends, and that a dry
// run, a missing --yes or a refusal sends no write.

// sipServer is the fake control plane: the policy it holds, what it was sent, and a refusal to give.
type sipServer struct {
	mu       sync.Mutex
	policy   map[string]any
	requests []string
	bodies   []map[string]any
	status   int
	code     string
}

// refuse makes every request answer status with code.
func (s *sipServer) refuse(status int, code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status, s.code = status, code
}

// writes are the requests that change something.
func (s *sipServer) writes() []string {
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

// sipEnv starts the fake control plane holding a policy that requires a second factor when strict,
// and returns a runner of `alethia … --no-input` against it.
func sipEnv(t *testing.T, strict bool) (*sipServer, func(args ...string) (int, string)) {
	t.Helper()
	return sipEnvWith(t, strict, true)
}

// sipEnvWith is sipEnv, signed in or not.
func sipEnvWith(t *testing.T, strict, withCredentials bool) (*sipServer, func(args ...string) (int, string)) {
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
	s := &sipServer{policy: map[string]any{
		"require_second_factor": strict, "second_factor_phishing_resistant_only": false, "require_idp_mfa_claim": false,
		"session_max_age_minutes": nil, "session_idle_minutes": nil,
		"second_factor_entitled": true, "session_policy_entitled": true, "can_edit": true,
	}}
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
		case "GET /api/cli/sign-in-policy":
			_ = enc.Encode(map[string]any{"policy": s.policy})
		case "PUT /api/cli/sign-in-policy":
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			s.bodies = append(s.bodies, body)
			for k, v := range body {
				s.policy[k] = v
			}
			_ = enc.Encode(map[string]any{"policy": s.policy, "changed": len(body) > 0})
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

// sipEveryCommand is one invocation of each command, the policy it starts from, and the write it
// ends with.
var sipEveryCommand = []struct {
	args   []string
	strict bool
	write  string
}{
	{[]string{"sign-in-policy", "get"}, false, ""},
	{[]string{"sign-in-policy", "set", "--require-second-factor", "on", "--yes"}, false, "PUT /api/cli/sign-in-policy"},
	{[]string{"sign-in-policy", "set", "--require-second-factor", "off", "--session-idle", "none"}, true, "PUT /api/cli/sign-in-policy"},
}

func TestSignInPolicyE2E_EveryCommandSendsItsRequest(t *testing.T) {
	for _, format := range []string{"json", "table"} {
		for _, tc := range sipEveryCommand {
			t.Run(format+" "+strings.Join(tc.args[1:], " "), func(t *testing.T) {
				s, run := sipEnv(t, tc.strict)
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
			})
		}
	}
}

func TestSignInPolicyE2E_SetSendsOnlyTheSettingsNamed(t *testing.T) {
	s, run := sipEnv(t, false)
	code, out := run("sign-in-policy", "set", "--session-max-age", "12h", "--session-idle", "none", "--yes")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	if len(s.bodies) != 1 {
		t.Fatalf("sent %v", s.bodies)
	}
	body := s.bodies[0]
	if body["session_max_age_minutes"] != float64(720) || body["session_idle_minutes"] != nil || len(body) != 2 {
		t.Errorf("body = %v", body)
	}
	if _, named := body["session_idle_minutes"]; !named {
		t.Errorf("the idle timeout back to none was not sent as null: %v", body)
	}
}

func TestSignInPolicyE2E_TighteningWarnsAndNeedsYes(t *testing.T) {
	s, run := sipEnv(t, false)
	code, out := run("sign-in-policy", "set", "--require-second-factor", "on")
	if code != clierr.ExitInputRequired {
		t.Fatalf("exit %d, want %d: %s", code, clierr.ExitInputRequired, out)
	}
	if !strings.Contains(out, "--yes") || !strings.Contains(out, "steps members up") {
		t.Errorf("the refusal does not warn and name --yes: %s", out)
	}
	if w := s.writes(); len(w) != 0 {
		t.Errorf("sent %v without a confirmation", w)
	}
}

func TestSignInPolicyE2E_NothingNamedWithNoInputIsRefused(t *testing.T) {
	s, run := sipEnv(t, false)
	code, out := run("sign-in-policy", "set")
	if code == 0 || !strings.Contains(out, "--require-second-factor") {
		t.Errorf("exit %d: %s", code, out)
	}
	if len(s.writes()) != 0 {
		t.Errorf("sent %v", s.writes())
	}
}

func TestSignInPolicyE2E_ADryRunWritesNothing(t *testing.T) {
	s, run := sipEnv(t, false)
	code, out := run("sign-in-policy", "set", "--require-second-factor", "on", "--dry-run", "--output", "json")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	if w := s.writes(); len(w) != 0 {
		t.Errorf("a dry run sent %v", w)
	}
	if !strings.Contains(out, `"dry_run": true`) && !strings.Contains(out, `"dry_run":true`) {
		t.Errorf("the result does not say it was a dry run: %s", out)
	}
}

func TestSignInPolicyE2E_ARefusalFailsTheCommand(t *testing.T) {
	cases := []struct {
		status int
		code   string
		want   string
	}{
		{http.StatusForbidden, signInPolicyCode, "complete sign-in in the console"},
		{http.StatusForbidden, "forbidden", "only an owner"},
		{http.StatusPaymentRequired, "plan_limit", "only relax"},
		{http.StatusConflict, sipCodeOwnerNeedsFactor, "in the console"},
		{http.StatusConflict, sipCodeOwnerNeedsPasskey, "passkey or security key"},
		{http.StatusBadRequest, "invalid_input", "refused by the console"},
	}
	for _, tc := range sipEveryCommand {
		for _, refusal := range cases {
			t.Run(strings.Join(tc.args[1:], " ")+" "+refusal.code, func(t *testing.T) {
				s, run := sipEnv(t, tc.strict)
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

func TestSignInPolicyE2E_NoCredentialsSendsNothing(t *testing.T) {
	for _, tc := range sipEveryCommand {
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := sipEnvWith(t, tc.strict, false)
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
