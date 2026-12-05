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

	"github.com/alethialabs-io/alethialabs/packages/core/types"
	"github.com/charmbracelet/huh"
)

// The `alethia audit-stream` commands driven end to end (#8660): the real cobra tree, the real
// client, a fake control plane answering the `/api/cli/audit-stream` routes. This holds what the
// unit tests beside it cannot see: each command's wiring from its flags and arguments to the request
// it sends, that a dry run or a refusal sends no write, and that a secret piped in with
// --secret-stdin reaches the request body and is never printed.

// The destinations the fake control plane holds.
const (
	asE2EWebhookID = "11111111-1111-4111-8111-111111111111"
	asE2ES3ID      = "22222222-2222-4222-8222-222222222222"
	asE2ESecret    = "e2e-signing-key-0123456789abcdef"
)

// asServer is the fake control plane: what it was sent, and which route fails.
type asServer struct {
	mu       sync.Mutex
	requests []string
	bodies   map[string]string
	failing  map[string]int
	code     string
}

// failWith makes "METHOD path" answer status (with code, when set).
func (s *asServer) failWith(method, path string, status int, code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failing[method+" "+path] = status
	s.code = code
}

// writes are the requests that change something.
func (s *asServer) writes() []string {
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

// body is what "METHOD path" was last sent.
func (s *asServer) body(key string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.bodies[key]
}

// asE2EDestinations are the two destinations the fake lists: a failing webhook and a paused S3 one.
func asE2EDestinations() []map[string]any {
	lastErr := "HTTP 503 from the receiver"
	return []map[string]any{
		{
			"id": asE2EWebhookID, "name": "SIEM", "kind": "webhook",
			"config":            map[string]any{"kind": "webhook", "url": "https://siem.example.com/alethia", "format": "ndjson"},
			"credential_stored": true, "enabled": true, "state": "failing", "consecutive_failures": 12,
			"last_error": lastErr, "starts_at": "2026-12-01T00:00:00Z", "last_attempt_at": "2026-12-04T10:00:00Z",
			"last_success_at": "2026-12-03T10:00:00Z", "next_attempt_at": "2026-12-04T10:15:00Z",
			"state_changed_at": "2026-12-04T09:00:00Z", "created_at": "2026-12-01T00:00:00Z", "updated_at": "2026-12-04T10:00:00Z",
		},
		{
			"id": asE2ES3ID, "name": "Archive", "kind": "s3",
			"config": map[string]any{"kind": "s3", "bucket": "acme-audit", "region": "eu-central-1", "prefix": "alethia/",
				"role_arn": "arn:aws:iam::123456789012:role/alethia-audit"},
			"credential_stored": false, "enabled": false, "state": "active", "consecutive_failures": 0,
			"last_error": nil, "starts_at": "2026-12-01T00:00:00Z", "last_attempt_at": nil,
			"last_success_at": nil, "next_attempt_at": nil,
			"state_changed_at": nil, "created_at": "2026-12-02T00:00:00Z", "updated_at": "2026-12-02T00:00:00Z",
		},
	}
}

// asEnv starts the fake control plane and returns a runner of `alethia …` against it. extra is
// appended to every invocation (`--no-input` for a script).
func asEnv(t *testing.T, extra ...string) (*asServer, func(args ...string) (int, string, string)) {
	t.Helper()
	credsPath := isolatedHome(t)
	tok := makeToken(t, time.Now().Add(time.Hour))
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: tok, RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	if err := types.SaveCliConfig(types.CliConfig{ActiveOrgID: "o1", ActiveOrgName: "Acme", ActiveOrgSlug: "acme"}); err != nil {
		t.Fatalf("SaveCliConfig: %v", err)
	}
	s := &asServer{bodies: map[string]string{}, failing: map[string]int{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Method + " " + r.URL.Path
		raw, _ := io.ReadAll(r.Body)
		s.mu.Lock()
		s.requests = append(s.requests, key)
		s.bodies[key] = string(raw)
		status, failing := s.failing[key]
		code := s.code
		s.mu.Unlock()
		enc := json.NewEncoder(w)
		if failing {
			w.WriteHeader(status)
			_ = enc.Encode(map[string]any{"error": "refused by the console", "code": code})
			return
		}
		base := "/api/cli/audit-stream"
		webhook := asE2EDestinations()[0]
		switch key {
		case "GET " + base:
			_ = enc.Encode(map[string]any{"audit_stream": map[string]any{"entitled": true, "can_manage": true, "max_destinations": 3,
				"non_public_addresses_allowed": false, "egress": map[string]any{"published": false, "addresses": []string{}}}})
		case "GET " + base + "/destinations":
			_ = enc.Encode(map[string]any{"destinations": asE2EDestinations()})
		case "POST " + base + "/destinations":
			w.WriteHeader(http.StatusCreated)
			_ = enc.Encode(map[string]any{"destination": webhook})
		case "PATCH " + base + "/destinations/" + asE2EWebhookID,
			"POST " + base + "/destinations/" + asE2EWebhookID + "/revalidate",
			"PUT " + base + "/destinations/" + asE2EWebhookID + "/enabled":
			_ = enc.Encode(map[string]any{"destination": webhook})
		case "DELETE " + base + "/destinations/" + asE2EWebhookID:
			_ = enc.Encode(map[string]any{"deleted": true})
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

// asPipeStdin makes stdin a pipe carrying text for the rest of the test.
func asPipeStdin(t *testing.T, text string) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.WriteString(text); err != nil {
		t.Fatal(err)
	}
	_ = w.Close()
	prev := os.Stdin
	os.Stdin = r
	t.Cleanup(func() { os.Stdin = prev; _ = r.Close() })
}

// asEveryCommand is one invocation of each audit-stream command, every value given on the command line.
var asEveryCommand = []struct {
	args  []string
	write string
	read  string
}{
	{[]string{"audit-stream", "status"}, "", "/api/cli/audit-stream"},
	{[]string{"audit-stream", "list"}, "", "/api/cli/audit-stream/destinations"},
	{[]string{"audit-stream", "show", "SIEM"}, "", "/api/cli/audit-stream/destinations"},
	{[]string{"audit-stream", "create", "--name", "Archive", "--kind", "s3", "--bucket", "acme-audit", "--region", "eu-central-1",
		"--role-arn", "arn:aws:iam::123456789012:role/alethia-audit"}, "POST /api/cli/audit-stream/destinations", ""},
	{[]string{"audit-stream", "update", "SIEM", "--url", "https://siem.example.com/v2"}, "PATCH /api/cli/audit-stream/destinations/" + asE2EWebhookID, ""},
	{[]string{"audit-stream", "revalidate", "SIEM"}, "POST /api/cli/audit-stream/destinations/" + asE2EWebhookID + "/revalidate", ""},
	{[]string{"audit-stream", "pause", "SIEM", "--yes"}, "PUT /api/cli/audit-stream/destinations/" + asE2EWebhookID + "/enabled", ""},
	{[]string{"audit-stream", "resume", asE2EWebhookID}, "PUT /api/cli/audit-stream/destinations/" + asE2EWebhookID + "/enabled", ""},
	{[]string{"audit-stream", "delete", "SIEM", "--yes"}, "DELETE /api/cli/audit-stream/destinations/" + asE2EWebhookID, ""},
}

func TestAuditStreamE2E_EveryCommandSendsItsRequest(t *testing.T) {
	for _, format := range []string{"json", "table"} {
		for _, tc := range asEveryCommand {
			t.Run(format+" "+strings.Join(tc.args[1:], " "), func(t *testing.T) {
				s, run := asEnv(t, "--no-input")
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
			})
		}
	}
}

func TestAuditStreamE2E_TheBodiesAreTheFlags(t *testing.T) {
	s, run := asEnv(t, "--no-input")
	if code, out, errOut := run("audit-stream", "create", "--name", "Archive", "--kind", "S3", "--bucket", "acme-audit",
		"--region", "eu-central-1", "--prefix", "alethia/", "--role-arn", "arn:aws:iam::123456789012:role/alethia-audit", "--output", "json"); code != 0 {
		t.Fatalf("exit %d: %s %s", code, out, errOut)
	}
	if got := s.body("POST /api/cli/audit-stream/destinations"); got != `{"name":"Archive","config":{"kind":"s3","bucket":"acme-audit","region":"eu-central-1","prefix":"alethia/","role_arn":"arn:aws:iam::123456789012:role/alethia-audit"}}` {
		t.Errorf("create body = %s", got)
	}
	// An edit sends the whole config with the flag written over it, and keeps the stored secret.
	if code, out, errOut := run("audit-stream", "update", "SIEM", "--url", "https://siem.example.com/v2", "--output", "json"); code != 0 {
		t.Fatalf("exit %d: %s %s", code, out, errOut)
	}
	if got := s.body("PATCH /api/cli/audit-stream/destinations/" + asE2EWebhookID); got != `{"config":{"kind":"webhook","url":"https://siem.example.com/v2","format":"ndjson"}}` {
		t.Errorf("update body = %s", got)
	}
	if code, _, _ := run("audit-stream", "pause", asE2EWebhookID, "--yes"); code != 0 {
		t.Fatal("pause failed")
	}
	if got := s.body("PUT /api/cli/audit-stream/destinations/" + asE2EWebhookID + "/enabled"); got != `{"enabled":false}` {
		t.Errorf("pause body = %s", got)
	}
}

func TestAuditStreamE2E_ASecretOnStdinIsSentAndNeverPrinted(t *testing.T) {
	for _, tc := range []struct {
		args []string
		key  string
	}{
		{[]string{"audit-stream", "create", "--name", "SIEM", "--kind", "webhook", "--url", "https://siem.example.com/alethia", "--secret-stdin"},
			"POST /api/cli/audit-stream/destinations"},
		{[]string{"audit-stream", "update", "SIEM", "--secret-stdin"}, "PATCH /api/cli/audit-stream/destinations/" + asE2EWebhookID},
	} {
		for _, format := range []string{"json", "table"} {
			t.Run(format+" "+tc.args[1], func(t *testing.T) {
				s, run := asEnv(t, "--no-input")
				asPipeStdin(t, asE2ESecret+"\n")
				code, out, errOut := run(append(append([]string{}, tc.args...), "--output", format)...)
				if code != 0 {
					t.Fatalf("exit %d: %s %s", code, out, errOut)
				}
				if !strings.Contains(s.body(tc.key), `"secret":"`+asE2ESecret+`"`) {
					t.Errorf("the secret is not in the request body: %s", s.body(tc.key))
				}
				if strings.Contains(out+errOut, asE2ESecret) {
					t.Errorf("the secret was printed:\n%s%s", out, errOut)
				}
			})
		}
	}
}

func TestAuditStreamE2E_ADryRunWritesNothingAndPrintsNoSecret(t *testing.T) {
	for _, tc := range asEveryCommand {
		if tc.write == "" {
			continue
		}
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := asEnv(t, "--no-input")
			code, out, errOut := run(append(append([]string{}, tc.args...), "--dry-run", "--output", "json")...)
			if code != 0 {
				t.Fatalf("exit %d: %s %s", code, out, errOut)
			}
			if w := s.writes(); len(w) > 0 {
				t.Errorf("a dry run sent %v", w)
			}
		})
	}
	t.Run("create with a secret", func(t *testing.T) {
		s, run := asEnv(t, "--no-input")
		asPipeStdin(t, asE2ESecret)
		code, out, errOut := run("audit-stream", "create", "--name", "SIEM", "--kind", "webhook", "--url", "https://siem.example.com/alethia",
			"--secret-stdin", "--dry-run", "--output", "json")
		if code != 0 {
			t.Fatalf("exit %d: %s %s", code, out, errOut)
		}
		if w := s.writes(); len(w) > 0 {
			t.Errorf("a dry run sent %v", w)
		}
		if strings.Contains(out+errOut, asE2ESecret) || !strings.Contains(out, `"secret_given": true`) {
			t.Errorf("a dry run must say a secret was given and never show it:\n%s%s", out, errOut)
		}
	})
}

func TestAuditStreamE2E_ARefusalFailsTheCommand(t *testing.T) {
	for _, tc := range asEveryCommand {
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := asEnv(t, "--no-input")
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

func TestAuditStreamE2E_SignInPolicyNamesTheConsoleAndLogin(t *testing.T) {
	s, run := asEnv(t, "--no-input")
	s.failWith("GET", "/api/cli/audit-stream/destinations", http.StatusForbidden, "sign_in_policy")
	code, out, errOut := run("audit-stream", "list")
	if code == 0 || !strings.Contains(out+errOut, "complete sign-in in the console") || !strings.Contains(out+errOut, "alethia login") {
		t.Errorf("exit %d, said %q", code, out+errOut)
	}
}

func TestAuditStreamE2E_ScriptedRefusalsNameWhatToPassAndSendNothing(t *testing.T) {
	webhook := []string{"audit-stream", "create", "--name", "SIEM", "--kind", "webhook", "--url", "https://siem.example.com/alethia"}
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"audit-stream", "show"}, "[destination]"},
		{[]string{"audit-stream", "update"}, "[destination]"},
		{[]string{"audit-stream", "revalidate"}, "[destination]"},
		{[]string{"audit-stream", "pause", "--yes"}, "[destination]"},
		{[]string{"audit-stream", "resume"}, "[destination]"},
		{[]string{"audit-stream", "delete", "--yes"}, "[destination]"},
		{[]string{"audit-stream", "pause", "SIEM"}, "--yes"},
		{[]string{"audit-stream", "delete", "SIEM"}, "--yes"},
		{[]string{"audit-stream", "show", "Gone"}, "no audit-stream destination named"},
		{[]string{"audit-stream", "create"}, "--name"},
		{[]string{"audit-stream", "create", "--name", "X"}, "--kind"},
		{[]string{"audit-stream", "create", "--name", "X", "--kind", "kafka"}, "not one of"},
		{[]string{"audit-stream", "create", "--name", "X", "--kind", "s3"}, "--bucket"},
		{[]string{"audit-stream", "create", "--name", "X", "--kind", "webhook", "--bucket", "b"}, "does not apply"},
		{webhook, "--secret-stdin"},
		{append(append([]string{}, webhook...), "--format", "xml"), "not one of"},
		{[]string{"audit-stream", "update", "SIEM"}, "nothing to change"},
		{[]string{"audit-stream", "update", "Archive", "--url", "https://x.example.com"}, "does not apply"},
	} {
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := asEnv(t, "--no-input")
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

func TestAuditStreamE2E_ASecretPipedWrongIsRefused(t *testing.T) {
	for _, tc := range []struct {
		name, stdin string
		args        []string
		want        string
	}{
		{"empty stdin", "", []string{"update", "SIEM", "--secret-stdin"}, "stdin was empty"},
		{"too short", "short", []string{"update", "SIEM", "--secret-stdin"}, "at least 16"},
		{"s3 takes none", asE2ESecret, []string{"update", "Archive", "--secret-stdin"}, "takes no secret"},
		{"s3 create takes none", asE2ESecret, []string{"create", "--name", "A", "--kind", "s3", "--bucket", "b", "--region", "eu-central-1",
			"--role-arn", "arn:aws:iam::123456789012:role/r", "--secret-stdin"}, "takes no secret"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, run := asEnv(t, "--no-input")
			asPipeStdin(t, tc.stdin)
			code, out, errOut := run(append([]string{"audit-stream"}, tc.args...)...)
			if code == 0 || !strings.Contains(out+errOut, tc.want) {
				t.Errorf("exit %d, said %q; want a refusal naming %q", code, out+errOut, tc.want)
			}
			if tc.stdin != "" && strings.Contains(out+errOut, tc.stdin) {
				t.Errorf("the refusal quoted the secret")
			}
			if w := s.writes(); len(w) > 0 {
				t.Errorf("a refusal sent %v", w)
			}
		})
	}
}

func TestAuditStreamE2E_OnATerminalEveryTargetIsPicked(t *testing.T) {
	for _, tc := range []struct {
		args  []string
		write string
	}{
		{[]string{"audit-stream", "show"}, ""},
		{[]string{"audit-stream", "update"}, ""}, // the form changes nothing, so nothing is sent
		{[]string{"audit-stream", "revalidate"}, "POST /api/cli/audit-stream/destinations/" + asE2EWebhookID + "/revalidate"},
		{[]string{"audit-stream", "pause", "--yes"}, "PUT /api/cli/audit-stream/destinations/" + asE2EWebhookID + "/enabled"},
		{[]string{"audit-stream", "resume"}, "PUT /api/cli/audit-stream/destinations/" + asE2EWebhookID + "/enabled"},
		{[]string{"audit-stream", "delete", "--yes"}, "DELETE /api/cli/audit-stream/destinations/" + asE2EWebhookID},
	} {
		t.Run(strings.Join(tc.args[1:], " "), func(t *testing.T) {
			s, run := asEnv(t)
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

func TestAuditStreamE2E_AFormErrorStopsTheCommand(t *testing.T) {
	for _, args := range [][]string{{"audit-stream", "create"}, {"audit-stream", "update", "SIEM"}, {"audit-stream", "show"}} {
		t.Run(strings.Join(args[1:], " "), func(t *testing.T) {
			s, run := asEnv(t)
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

func TestAuditStreamE2E_WithoutCredentialsNothingIsSent(t *testing.T) {
	s, run := asEnv(t, "--no-input")
	path, err := getCredentialsPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatalf("remove credentials: %v", err)
	}
	for _, tc := range asEveryCommand {
		if code, _, _ := run(tc.args...); code == 0 {
			t.Errorf("%v ran without credentials", tc.args)
		}
	}
	if len(s.requests) > 0 {
		t.Errorf("requests without credentials: %v", s.requests)
	}
}
