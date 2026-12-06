// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/charmbracelet/huh"
)

// The `alethia scim` commands driven end to end (#8659): the real cobra tree, the real client, a fake
// control plane answering the `/api/cli/scim` routes. This holds what the unit tests beside it cannot
// see: each command's wiring from its flags and arguments to the request it sends, that a dry run or
// a refusal sends no write, and that a new credential's token reaches stdout once and stderr never.

// scimE2EToken is the token the fake control plane issues.
const scimE2EToken = "scim-e2e-token-abcdef"

// scimServer is the fake control plane: what it was sent, and which route fails.
type scimServer struct {
	mu       sync.Mutex
	requests []string
	bodies   map[string]string
	failing  map[string]int
	code     string
}

// failWith makes "METHOD path" answer status (with code, when set).
func (s *scimServer) failWith(method, path string, status int, code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failing[method+" "+path] = status
	s.code = code
}

// writes are the requests that change something.
func (s *scimServer) writes() []string {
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

// scimEnv starts the fake control plane and returns a runner of `alethia …` against it. extra is
// appended to every invocation (`--no-input` for a script).
func scimEnv(t *testing.T, extra ...string) (*scimServer, func(args ...string) (int, string, string)) {
	t.Helper()
	credsPath := isolatedHome(t)
	tok := makeToken(t, time.Now().Add(time.Hour))
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: tok, RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	if err := types.SaveCliConfig(types.CliConfig{ActiveOrgID: "o1", ActiveOrgName: "Acme", ActiveOrgSlug: "acme"}); err != nil {
		t.Fatalf("SaveCliConfig: %v", err)
	}
	used := "2026-11-30T10:00:00Z"
	conn := map[string]any{
		"connection_id": "ba_scim_connection_c1", "status": "active", "created_at": "2026-12-01T00:00:00Z", "decommissioned_at": nil,
		"credentials": []map[string]any{
			{"credential_id": "ba_scim_credential_k2", "status": "active", "live": true, "scopes": []string{"scim.users.read"},
				"expires_at": "2027-12-01T00:00:00Z", "created_at": "2026-12-01T00:00:00Z", "last_used_at": used, "revoked_at": nil},
			{"credential_id": "ba_scim_credential_k3", "status": "active", "live": true, "scopes": []string{"scim.users.read"},
				"expires_at": "2027-06-01T00:00:00Z", "created_at": "2026-12-02T00:00:00Z", "last_used_at": nil, "revoked_at": nil},
		},
	}
	issued := map[string]any{"credential": map[string]any{
		"connection_id": "ba_scim_connection_c1", "credential_id": "ba_scim_credential_new", "expires_at": "2027-12-04T00:00:00Z",
		"scopes": []string{"scim.users.read"}, "token": scimE2EToken,
		"base_url": "https://c.example/api/auth/scim/v2", "token_url": "https://c.example/api/auth/scim/oauth/token",
	}}
	s := &scimServer{bodies: map[string]string{}, failing: map[string]int{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Method + " " + r.URL.Path
		var body strings.Builder
		buf := make([]byte, 1024)
		for {
			n, err := r.Body.Read(buf)
			body.Write(buf[:n])
			if err != nil {
				break
			}
		}
		s.mu.Lock()
		s.requests = append(s.requests, key)
		s.bodies[key] = body.String()
		status, failing := s.failing[key]
		code := s.code
		s.mu.Unlock()
		enc := json.NewEncoder(w)
		if failing {
			w.WriteHeader(status)
			_ = enc.Encode(map[string]any{"error": "refused by the console", "code": code})
			return
		}
		base := "/api/cli/scim"
		switch key {
		case "GET " + base:
			_ = enc.Encode(map[string]any{"scim": map[string]any{"entitled": true, "available": true, "can_manage": true,
				"base_url": "https://c.example/api/auth/scim/v2", "token_url": "https://c.example/api/auth/scim/oauth/token"}})
		case "GET " + base + "/connections":
			_ = enc.Encode(map[string]any{"connections": []map[string]any{conn}})
		case "GET " + base + "/connections/ba_scim_connection_c1/events":
			_ = enc.Encode(map[string]any{"events": []map[string]any{
				{"sequence": 2, "type": "credential.issued", "actor_id": "u1", "credential_id": "ba_scim_credential_k3", "created_at": "2026-12-02T00:00:00Z"},
				{"sequence": 1, "type": "connection.created", "actor_id": "u1", "credential_id": nil, "created_at": "2026-12-01T00:00:00Z"},
			}})
		case "POST " + base + "/connections", "POST " + base + "/connections/ba_scim_connection_c1/credentials":
			w.WriteHeader(http.StatusCreated)
			_ = enc.Encode(issued)
		case "DELETE " + base + "/connections/ba_scim_connection_c1/credentials/ba_scim_credential_k2":
			_ = enc.Encode(map[string]any{"revoked": true})
		case "DELETE " + base + "/connections/ba_scim_connection_c1":
			_ = enc.Encode(map[string]any{"decommissioned": true})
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
	return s, func(args ...string) (code int, stdout, stderr string) {
		read := orgFormCapture(t, &os.Stdout)
		readErr := orgFormCapture(t, &os.Stderr)
		defer func() {
			stdout, stderr = read(), readErr()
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
		execRootArgs(append(append([]string{}, args...), extra...))
		if err := rootCmd.Execute(); err != nil {
			return 1, "", ""
		}
		return 0, "", ""
	}
}

// scimEveryCommand is one invocation of each SCIM command, every value given on the command line.
var scimEveryCommand = []struct {
	args  []string
	write string
	read  string
}{
	{[]string{"scim", "status"}, "", "/api/cli/scim"},
	{[]string{"scim", "list"}, "", "/api/cli/scim/connections"},
	{[]string{"scim", "show", "ba_scim_connection_c1"}, "", "/api/cli/scim/connections"},
	{[]string{"scim", "events", "ba_scim_connection_c1"}, "", "/api/cli/scim/connections/ba_scim_connection_c1/events"},
	{[]string{"scim", "connect", "--name", "Okta", "--expires-in-days", "90", "--scope", "scim.users.read"}, "POST /api/cli/scim/connections", ""},
	{[]string{"scim", "rotate", "ba_scim_connection_c1", "--expires-in-days", "30"}, "POST /api/cli/scim/connections/ba_scim_connection_c1/credentials", ""},
	{[]string{"scim", "revoke", "ba_scim_credential_k2", "--yes"}, "DELETE /api/cli/scim/connections/ba_scim_connection_c1/credentials/ba_scim_credential_k2", ""},
	{[]string{"scim", "disconnect", "ba_scim_connection_c1", "--yes"}, "DELETE /api/cli/scim/connections/ba_scim_connection_c1", ""},
}

func TestScimE2E_EveryCommandSendsItsRequest(t *testing.T) {
	for _, format := range []string{"json", "table"} {
		for _, tc := range scimEveryCommand {
			t.Run(format+" "+strings.Join(tc.args[1:], " "), func(t *testing.T) {
				s, run := scimEnv(t, "--no-input")
				code, out, errOut := run(append(append([]string{}, tc.args...), "--output", format)...)
				if code != 0 {
					t.Fatalf("exit %d: %s %s", code, out, errOut)
				}
				writes := s.writes()
				if tc.write == "" && len(writes) > 0 {
					t.Errorf("a read sent %v", writes)
				}
				if tc.write != "" && (len(writes) != 1 || writes[0] != tc.write) {
					t.Errorf("sent %v, want exactly %s", writes, tc.write)
				}
				if strings.Contains(errOut, scimE2EToken) {
					t.Errorf("the token reached stderr:\n%s", errOut)
				}
				if strings.HasPrefix(tc.write, "POST ") && strings.Count(out, scimE2EToken) != 1 {
					t.Errorf("the new token is on stdout %d time(s), want once:\n%s", strings.Count(out, scimE2EToken), out)
				}
			})
		}
	}
}

func TestScimE2E_ConnectSendsTheFlagsAsTheBody(t *testing.T) {
	s, run := scimEnv(t, "--no-input")
	if code, out, errOut := run("scim", "connect", "--name", "Entra ID", "--mode", "OAuth", "--expires-in-days", "90", "--scope", "scim.users.read,SCIM.Groups.Read", "--output", "json"); code != 0 {
		t.Fatalf("exit %d: %s %s", code, out, errOut)
	}
	if got := s.bodies["POST /api/cli/scim/connections"]; got != `{"name":"Entra ID","auth_mode":"oauth","expires_in_days":90,"scopes":["scim.users.read","scim.groups.read"]}` {
		t.Errorf("body = %s", got)
	}
}

func TestScimE2E_ADryRunWritesNothing(t *testing.T) {
	for _, tc := range scimEveryCommand {
		if tc.write == "" {
			continue
		}
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := scimEnv(t, "--no-input")
			code, out, errOut := run(append(append([]string{}, tc.args...), "--dry-run", "--output", "json")...)
			if code != 0 {
				t.Fatalf("exit %d: %s %s", code, out, errOut)
			}
			if w := s.writes(); len(w) > 0 {
				t.Errorf("a dry run sent %v", w)
			}
			if strings.Contains(out+errOut, scimE2EToken) {
				t.Errorf("a dry run printed a token")
			}
		})
	}
}

func TestScimE2E_ARefusalFailsTheCommand(t *testing.T) {
	for _, tc := range scimEveryCommand {
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := scimEnv(t, "--no-input")
			method, path := "GET", tc.read
			if tc.write != "" {
				parts := strings.SplitN(tc.write, " ", 2)
				method, path = parts[0], parts[1]
			}
			s.failWith(method, path, http.StatusPaymentRequired, "plan_limit")
			code, out, errOut := run(append(append([]string{}, tc.args...), "--output", "json")...)
			if code == 0 {
				t.Fatalf("a refused %s %s exited 0: %s", method, path, out)
			}
			if !strings.Contains(errOut+out, "refused by the console") {
				t.Errorf("the console's sentence was not printed:\n%s%s", out, errOut)
			}
		})
	}
}

func TestScimE2E_SignInPolicyNamesTheConsoleAndLogin(t *testing.T) {
	s, run := scimEnv(t, "--no-input")
	s.failWith("GET", "/api/cli/scim/connections", http.StatusForbidden, "sign_in_policy")
	code, out, errOut := run("scim", "list")
	if code == 0 || !strings.Contains(out+errOut, "complete sign-in in the console") {
		t.Errorf("exit %d, said %q", code, out+errOut)
	}
}

func TestScimE2E_ScriptedWithoutATargetRefusesAndSendsNothing(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"scim", "show"}, "[connection]"},
		{[]string{"scim", "events"}, "[connection]"},
		{[]string{"scim", "rotate"}, "[connection]"},
		{[]string{"scim", "revoke"}, "[credential]"},
		{[]string{"scim", "disconnect", "--yes"}, "[connection]"},
		{[]string{"scim", "revoke", "ba_scim_credential_k2"}, "--yes"},
		{[]string{"scim", "disconnect", "ba_scim_connection_c1"}, "--yes"},
		{[]string{"scim", "revoke", "ba_scim_credential_gone"}, "no active SCIM credential"},
		{[]string{"scim", "show", "ba_scim_connection_gone"}, "no SCIM connection"},
		{[]string{"scim", "connect", "--name", "Okta", "--expires-in-days", "400"}, "out of range"},
		{[]string{"scim", "connect"}, "--name"},
	} {
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := scimEnv(t, "--no-input")
			code, out, errOut := run(tc.args...)
			if code == 0 {
				t.Fatalf("exit 0: %s", out)
			}
			if !strings.Contains(out+errOut, tc.want) {
				t.Errorf("the refusal does not name %q:\n%s%s", tc.want, out, errOut)
			}
			if w := s.writes(); len(w) > 0 {
				t.Errorf("a refusal sent %v", w)
			}
		})
	}
}

func TestScimE2E_OnATerminalEveryTargetIsPicked(t *testing.T) {
	for _, tc := range []struct {
		args  []string
		write string
	}{
		{[]string{"scim", "show"}, ""},
		{[]string{"scim", "events"}, ""},
		{[]string{"scim", "connect", "--name", "Okta"}, "POST /api/cli/scim/connections"},
		{[]string{"scim", "rotate"}, "POST /api/cli/scim/connections/ba_scim_connection_c1/credentials"},
		{[]string{"scim", "revoke", "--yes"}, "DELETE /api/cli/scim/connections/ba_scim_connection_c1/credentials/ba_scim_credential_k2"},
		{[]string{"scim", "disconnect", "--yes"}, "DELETE /api/cli/scim/connections/ba_scim_connection_c1"},
	} {
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := scimEnv(t)
			projTTY(t)
			prev := runHuhForm
			t.Cleanup(func() { runHuhForm = prev })
			forms := 0
			runHuhForm = func(...*huh.Group) error { forms++; return nil }
			code, out, errOut := run(append(append([]string{}, tc.args...), "--output", "json")...)
			if code != 0 {
				t.Fatalf("exit %d: %s %s", code, out, errOut)
			}
			if forms == 0 {
				t.Errorf("no form or picker opened")
			}
			w := s.writes()
			if tc.write == "" && len(w) > 0 || tc.write != "" && (len(w) != 1 || w[0] != tc.write) {
				t.Errorf("sent %v, want %q", w, tc.write)
			}
		})
	}
}

func TestScimE2E_AFormErrorStopsTheCommand(t *testing.T) {
	for _, args := range [][]string{{"scim", "connect"}, {"scim", "rotate", "ba_scim_connection_c1"}, {"scim", "show"}} {
		t.Run(strings.Join(args[1:], " "), func(t *testing.T) {
			s, run := scimEnv(t)
			projTTY(t)
			prev := runHuhForm
			t.Cleanup(func() { runHuhForm = prev })
			runHuhForm = func(...*huh.Group) error { return huh.ErrUserAborted }
			if code, out, _ := run(args...); code == 0 {
				t.Fatalf("an aborted form exited 0: %s", out)
			}
			if w := s.writes(); len(w) > 0 {
				t.Errorf("an aborted form sent %v", w)
			}
		})
	}
}

func TestScimE2E_WithoutCredentialsNothingIsSent(t *testing.T) {
	s, run := scimEnv(t, "--no-input")
	path, err := getCredentialsPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatalf("remove credentials: %v", err)
	}
	for _, tc := range scimEveryCommand {
		if code, _, _ := run(tc.args...); code == 0 {
			t.Errorf("%v ran without credentials", tc.args)
		}
	}
	if len(s.requests) > 0 {
		t.Errorf("requests without credentials: %v", s.requests)
	}
}
