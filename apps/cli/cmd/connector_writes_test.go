// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/alethialabs-io/alethialabs/packages/core/categories"
	"github.com/alethialabs-io/alethialabs/packages/core/types"
)

// `connector connect`, `rename` and `disconnect`, and `agent connections`. The secret-handling
// assertions are the point: a secret never comes from a flag value, never reaches stdout or stderr,
// and travels only in the request body.

// plantedSecret is a value no output may contain.
const plantedSecret = "s3cr3t-value-that-must-never-print"

// fakeConnectorWriter records what `connector connect` sent.
type fakeConnectorWriter struct {
	slug    string
	fields  map[string]string
	calls   int
	list    *api.ConnectionList
	listErr error
	// res and err, when set, are the write's answer; the default is a verified credential.
	res *api.ConnectionConnected
	err error
	// noRecord makes the write answer with nothing.
	noRecord bool
}

// ListConnectionsPage answers the list.
func (f *fakeConnectorWriter) ListConnectionsPage() (*api.ConnectionList, error) {
	if f.listErr != nil {
		return nil, f.listErr
	}
	return f.list, nil
}

// ConnectConnector records the write.
func (f *fakeConnectorWriter) ConnectConnector(slug string, fields map[string]string) (*api.ConnectionConnected, error) {
	f.calls++
	f.slug, f.fields = slug, fields
	if f.err != nil || f.noRecord {
		return nil, f.err
	}
	if f.res != nil {
		return f.res, nil
	}
	return &api.ConnectionConnected{Provider: slug, Verified: true}, nil
}

// connectWith runs runConnectorConnect headless and returns its error and everything it printed.
func connectWith(t *testing.T, f *fakeConnectorWriter, slug string, opts connectOptions) (error, string) {
	t.Helper()
	prev := noInputMode
	noInputMode = true
	t.Cleanup(func() { noInputMode = prev })
	var err error
	var buf bytes.Buffer
	p := &Printer{Out: &buf, Err: &buf, Format: ui.FormatJSON}
	stdout, stderr := captureStreams(t, func() {
		err = runConnectorConnect(p, f, slug, opts)
	})
	return err, buf.String() + stdout + stderr
}

// TestConnectorConnect_SecretNeverFromAFlag refuses a secret field given with --field, before any
// request, and the refusal does not repeat the value.
func TestConnectorConnect_SecretNeverFromAFlag(t *testing.T) {
	f := &fakeConnectorWriter{}
	err, out := connectWith(t, f, "cloudflare", connectOptions{Fields: []string{"api_token=" + plantedSecret}})
	if err == nil || f.calls != 0 {
		t.Fatalf("a secret in --field was accepted: err=%v calls=%d", err, f.calls)
	}
	if !strings.Contains(err.Error(), "never taken from a flag value") {
		t.Errorf("refusal = %v", err)
	}
	if strings.Contains(err.Error()+out+clierr.From(err).Hint, plantedSecret) {
		t.Error("the refusal repeated the secret")
	}
}

// TestConnectorConnect_FromEnvAndStdin reads the secret from the environment and from stdin, sends
// it only in the request, and prints nothing of it.
func TestConnectorConnect_FromEnvAndStdin(t *testing.T) {
	t.Run("from-env", func(t *testing.T) {
		t.Setenv("CONNECT_TEST_TOKEN", plantedSecret)
		f := &fakeConnectorWriter{}
		err, out := connectWith(t, f, "ghcr", connectOptions{
			Fields: []string{"username=octocat"}, FromEnv: []string{"password=CONNECT_TEST_TOKEN"},
		})
		if err != nil {
			t.Fatalf("connect: %v", err)
		}
		if f.slug != "ghcr" || f.fields["username"] != "octocat" || f.fields["password"] != plantedSecret || len(f.fields) != 2 {
			t.Errorf("sent %s %v", f.slug, f.fields)
		}
		if strings.Contains(out, plantedSecret) {
			t.Error("the output contains the secret")
		}
	})
	t.Run("one secret on stdin", func(t *testing.T) {
		f := &fakeConnectorWriter{}
		err, out := connectWith(t, f, "cloudflare", connectOptions{SecretStdin: true, Stdin: strings.NewReader(plantedSecret + "\n")})
		if err != nil || f.fields["api_token"] != plantedSecret {
			t.Fatalf("connect: %v, %v", err, f.fields)
		}
		if strings.Contains(out, plantedSecret) {
			t.Error("the output contains the secret")
		}
	})
	t.Run("two secrets on stdin", func(t *testing.T) {
		f := &fakeConnectorWriter{}
		err, _ := connectWith(t, f, "datadog", connectOptions{SecretStdin: true, Stdin: strings.NewReader("api_key=a\napp_key=b\n")})
		if err != nil || f.fields["api_key"] != "a" || f.fields["app_key"] != "b" {
			t.Fatalf("connect: %v, %v", err, f.fields)
		}
	})
}

// TestConnectorConnect_Refusals names the field and the flags, and sends nothing.
func TestConnectorConnect_Refusals(t *testing.T) {
	cases := []struct {
		name string
		slug string
		opts connectOptions
		want string
	}{
		{"an unknown connector", "nope", connectOptions{}, `no connector "nope"`},
		{"a cloud", "aws", connectOptions{}, "alethia connector aws"},
		{"an unknown field", "cloudflare", connectOptions{Fields: []string{"zone=x"}}, "its fields: api_token"},
		{"not key=value", "ghcr", connectOptions{Fields: []string{"username"}}, "is not key=value"},
		{"an unset variable", "cloudflare", connectOptions{FromEnv: []string{"api_token=CONNECT_TEST_UNSET_VAR"}}, "is not set"},
		{"a missing secret headless", "cloudflare", connectOptions{}, "--from-env api_token=VAR"},
		{"stdin empty", "cloudflare", connectOptions{SecretStdin: true, Stdin: strings.NewReader("")}, "stdin was empty"},
		{"a cloud identity connector", "ecr-xacct", connectOptions{}, "no credential to connect"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CONNECT_TEST_UNSET_VAR", "")
			f := &fakeConnectorWriter{}
			err, _ := connectWith(t, f, tc.slug, tc.opts)
			if err == nil || f.calls != 0 {
				t.Fatalf("err=%v calls=%d", err, f.calls)
			}
			full := err.Error() + " " + clierr.From(err).Hint
			if !strings.Contains(full, tc.want) {
				t.Errorf("refusal %q does not say %q", full, tc.want)
			}
		})
	}
}

// TestConnectorConnect_GitHandsOff prints the Connectors page with the connector's sheet open, and
// writes nothing; an older control plane is refused with where to go.
func TestConnectorConnect_GitHandsOff(t *testing.T) {
	f := &fakeConnectorWriter{list: &api.ConnectionList{ConnectorsURL: "https://console.example/acme/~/connectors"}}
	err, out := connectWith(t, f, "gitlab", connectOptions{})
	if err != nil || f.calls != 0 {
		t.Fatalf("err=%v calls=%d", err, f.calls)
	}
	if !strings.Contains(out, "https://console.example/acme/~/connectors?connect=gitlab") {
		t.Errorf("output = %q", out)
	}

	f = &fakeConnectorWriter{listErr: &api.APIError{StatusCode: http.StatusNotFound}}
	err, _ = connectWith(t, f, "github", connectOptions{})
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeConflict {
		t.Errorf("older control plane: %v", err)
	}
}

// TestConnectorConnect_EveryPickerEntryIsConnectable keeps the picker to connectors the command can
// finish: git hand-offs and API-key connectors with credential fields.
func TestConnectorConnect_EveryPickerEntryIsConnectable(t *testing.T) {
	for _, c := range categories.Connectors() {
		if c.Category == "git" || c.Category == "cloud" {
			continue
		}
		if c.AuthMethod == "api_key" {
			secret := false
			for _, f := range c.Fields() {
				secret = secret || f.Secret
			}
			if !secret {
				t.Errorf("%s has no secret field; check the catalogue before connect offers it", c.Slug)
			}
		}
	}
}

// TestConnectorRename_ValidatesTheName holds the console's name rule.
func TestConnectorRename_ValidatesTheName(t *testing.T) {
	if validateCloudAccountName("  ") == nil {
		t.Error("an empty name passed")
	}
	if validateCloudAccountName(strings.Repeat("a", 121)) == nil {
		t.Error("a 121-character name passed")
	}
	if err := validateCloudAccountName(strings.Repeat("é", 120)); err != nil {
		t.Errorf("120 characters refused: %v", err)
	}
}

// TestConnectorDisconnect_APIKeyAsksThenDeletes deletes an API-key connector's credential with
// --yes, and refuses without it when nobody can be asked.
func TestConnectorDisconnect_APIKeyAsksThenDeletes(t *testing.T) {
	rec := &connRecorder{}
	run := connEnv(t, connFakeAPI{connections: sampleConnections(), rec: rec})
	got := cloudsInvoke(t, run, "connector", "disconnect", "cloudflare", "--no-input")
	if !got.exited || !strings.Contains(got.stderr, "--yes") {
		t.Errorf("without --yes: exited=%v stderr=%q", got.exited, got.stderr)
	}

	run = connEnv(t, connFakeAPI{connections: sampleConnections(), rec: rec})
	got = cloudsInvoke(t, run, "connector", "disconnect", "cloudflare", "--yes", "--no-input", "--output", "json")
	if got.exited {
		t.Fatalf("exited %d: %s", got.code, got.stderr)
	}
	if !strings.Contains(got.stdout, `"deleted"`) || !strings.Contains(got.stdout, "cred-1") {
		t.Errorf("stdout = %q", got.stdout)
	}
}

// TestConnectorDisconnect_GitHandsOff changes nothing for a git connection and prints the console.
func TestConnectorDisconnect_GitHandsOff(t *testing.T) {
	rec := &connRecorder{}
	run := connEnv(t, connFakeAPI{connections: sampleConnections(), rec: rec})
	got := cloudsInvoke(t, run, "connector", "disconnect", "link:github", "--yes", "--no-input")
	if got.exited {
		t.Fatalf("exited %d: %s", got.code, got.stderr)
	}
	if !strings.Contains(got.stdout+got.stderr, "connectors?connect=github") {
		t.Errorf("output = %q %q", got.stdout, got.stderr)
	}
	for _, p := range rec.paths {
		if strings.HasSuffix(p, "/disconnect") {
			t.Errorf("a git hand-off made a write: %s", p)
		}
	}
}

// agentConnectionsEnv serves the connected-agents routes and records the revoke.
func agentConnectionsEnv(t *testing.T, revoked *[]string) func(args ...string) error {
	t.Helper()
	credsPath := isolatedHome(t)
	tok := makeToken(t, time.Now().Add(time.Hour))
	if err := saveCredentials(credsPath, types.ExchangeResponse{AccessToken: tok, RefreshToken: "r"}); err != nil {
		t.Fatalf("saveCredentials: %v", err)
	}
	agentConnectionsRevokeYes = false
	t.Cleanup(func() { agentConnectionsRevokeYes = false })
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		enc := json.NewEncoder(w)
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/cli/agent-connections":
			_ = enc.Encode(map[string]interface{}{"agent_connections": []map[string]interface{}{{
				"id": "g-1", "client_id": "c-1", "name": "Claude", "verified": true, "scopes": []string{"read"},
				"project_ids": nil, "connected_at": "2026-04-01T00:00:00.000Z",
			}}})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/api/cli/agent-connections/"):
			id := strings.TrimPrefix(r.URL.Path, "/api/cli/agent-connections/")
			*revoked = append(*revoked, id)
			_ = enc.Encode(map[string]interface{}{"revoked": map[string]string{"id": id}})
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = enc.Encode(map[string]string{"error": "not found"})
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("ALETHIA_WEB_ORIGIN", srv.URL)
	t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
	return func(args ...string) error {
		execRootArgs(args)
		return rootCmd.Execute()
	}
}

// TestAgentConnections_ListAndRevoke lists the caller's grants, refuses a revoke nobody confirmed,
// and revokes with --yes.
func TestAgentConnections_ListAndRevoke(t *testing.T) {
	var revoked []string
	run := agentConnectionsEnv(t, &revoked)
	got := cloudsInvoke(t, run, "agent", "connections", "list", "--no-input", "--output", "json")
	if got.exited || !strings.Contains(got.stdout, `"g-1"`) || !strings.Contains(got.stdout, `"Claude"`) {
		t.Fatalf("list: exited=%v stdout=%q stderr=%q", got.exited, got.stdout, got.stderr)
	}

	got = cloudsInvoke(t, run, "agent", "connections", "revoke", "g-1", "--no-input")
	if !got.exited || len(revoked) != 0 {
		t.Errorf("an unconfirmed revoke: exited=%v revoked=%v", got.exited, revoked)
	}

	got = cloudsInvoke(t, run, "agent", "connections", "revoke", "g-1", "--yes", "--no-input")
	if got.exited || len(revoked) != 1 || revoked[0] != "g-1" {
		t.Errorf("revoke: exited=%v revoked=%v stderr=%q", got.exited, revoked, got.stderr)
	}

	got = cloudsInvoke(t, run, "agent", "connections", "revoke", "--no-input")
	if !got.exited || !strings.Contains(got.stderr, "agent connections list") {
		t.Errorf("no id headless: exited=%v stderr=%q", got.exited, got.stderr)
	}
}
