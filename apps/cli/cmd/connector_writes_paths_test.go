// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// The arms of connect, rename, disconnect and agent connections that the end-to-end tests do not
// reach: the pickers and forms, the provider's verdict, and each failure the control plane can give.

// stubForm makes every form return err without answering, with prompting enabled.
func stubForm(t *testing.T, err error) {
	t.Helper()
	hygCliConfirmInteractive(t)
	prev := runHuhForm
	runHuhForm = func(...*huh.Group) error { return err }
	t.Cleanup(func() { runHuhForm = prev })
}

// jsonPrinter is a Printer writing json into one buffer.
func jsonPrinter() (*Printer, *bytes.Buffer) {
	var buf bytes.Buffer
	return &Printer{Out: &buf, Err: &buf, Format: ui.FormatJSON}, &buf
}

// connectInteractive runs runConnectorConnect with prompting enabled.
func connectInteractive(t *testing.T, f *fakeConnectorWriter, slug string, opts connectOptions) (string, error) {
	t.Helper()
	p, buf := jsonPrinter()
	var err error
	stdout, stderr := captureStreams(t, func() { err = runConnectorConnect(p, f, slug, opts) })
	return buf.String() + stdout + stderr, err
}

// TestConnectorConnect_PickerAndForm picks the first connector the picker offers and asks for its
// fields, a secret one without echo; an aborted picker or form connects nothing.
func TestConnectorConnect_PickerAndForm(t *testing.T) {
	t.Run("picked and answered", func(t *testing.T) {
		stubForm(t, nil)
		f := &fakeConnectorWriter{}
		if _, err := connectInteractive(t, f, "", connectOptions{}); err != nil || f.calls != 1 || f.slug == "" {
			t.Fatalf("err=%v calls=%d slug=%q", err, f.calls, f.slug)
		}
	})
	t.Run("picker aborted", func(t *testing.T) {
		stubForm(t, huh.ErrUserAborted)
		f := &fakeConnectorWriter{}
		if _, err := connectInteractive(t, f, "", connectOptions{}); err == nil || f.calls != 0 {
			t.Errorf("err=%v calls=%d", err, f.calls)
		}
	})
	t.Run("fields form aborted", func(t *testing.T) {
		stubForm(t, huh.ErrUserAborted)
		f := &fakeConnectorWriter{}
		if _, err := connectInteractive(t, f, "ghcr", connectOptions{}); err == nil || f.calls != 0 {
			t.Errorf("err=%v calls=%d", err, f.calls)
		}
	})
	t.Run("fields typed", func(t *testing.T) {
		connStubFormTyping(t, "octocat", plantedSecret)
		f := &fakeConnectorWriter{}
		out, err := connectInteractive(t, f, "ghcr", connectOptions{})
		if err != nil || f.fields["username"] != "octocat" || f.fields["password"] != plantedSecret {
			t.Fatalf("err=%v fields=%v", err, f.fields)
		}
		if strings.Contains(out, plantedSecret) {
			t.Error("the output contains the secret")
		}
	})
}

// TestConnectorConnect_Verdicts reports a credential the provider refused, a failed write and a
// write that answered nothing.
func TestConnectorConnect_Verdicts(t *testing.T) {
	t.Setenv("CONNECT_TEST_TOKEN", plantedSecret)
	opts := connectOptions{FromEnv: []string{"api_token=CONNECT_TEST_TOKEN"}}

	p, buf := tablePrinter()
	f := &fakeConnectorWriter{res: &api.ConnectionConnected{Provider: "cloudflare", Message: "401 from Cloudflare"}}
	var err error
	captureStreams(t, func() { err = runConnectorConnect(p, f, "cloudflare", opts) })
	if err != nil || !strings.Contains(buf.String(), "did not accept") || !strings.Contains(buf.String(), "401 from Cloudflare") {
		t.Errorf("unverified: err=%v out=%q", err, buf.String())
	}
	if strings.Contains(buf.String(), plantedSecret) {
		t.Error("the output contains the secret")
	}

	if _, err := connectWith(t, &fakeConnectorWriter{err: errors.New("down")}, "cloudflare", opts); err == nil {
		t.Error("a failed write was not reported")
	}
	if _, err := connectWith(t, &fakeConnectorWriter{noRecord: true}, "cloudflare", opts); err == nil {
		t.Error("an empty answer was not reported")
	}
}

// TestConnectorConnect_MoreRefusals covers the remaining malformed inputs; none sends anything.
func TestConnectorConnect_MoreRefusals(t *testing.T) {
	t.Setenv("CONNECT_TEST_TOKEN", "x")
	cases := []struct {
		name string
		slug string
		opts connectOptions
		want string
	}{
		{"an empty key", "ghcr", connectOptions{Fields: []string{"=octocat"}}, "is not key=value"},
		{"a field twice", "ghcr", connectOptions{Fields: []string{"username=a"}, FromEnv: []string{"username=CONNECT_TEST_TOKEN"}}, "given twice"},
		{"from-env not key=value", "cloudflare", connectOptions{FromEnv: []string{"api_token"}}, "is not key=value"},
		{"from-env an unknown field", "cloudflare", connectOptions{FromEnv: []string{"zone=CONNECT_TEST_TOKEN"}}, "its fields"},
		{"stdin with every secret given", "cloudflare", connectOptions{FromEnv: []string{"api_token=CONNECT_TEST_TOKEN"}, SecretStdin: true, Stdin: strings.NewReader("x")}, "already has a value"},
		{"stdin names a field that is not secret", "datadog", connectOptions{SecretStdin: true, Stdin: strings.NewReader("site=eu\n")}, "not a secret field"},
		{"stdin line not key=value", "datadog", connectOptions{SecretStdin: true, Stdin: strings.NewReader("api_key\n")}, "is not key=value"},
		{"a field that is not secret, headless", "ghcr", connectOptions{FromEnv: []string{"password=CONNECT_TEST_TOKEN"}}, "--field username="},
		{"a cloud with no command", "digitalocean", connectOptions{}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := &fakeConnectorWriter{}
			_, err := connectWith(t, f, tc.slug, tc.opts)
			if err == nil || f.calls != 0 {
				t.Fatalf("err=%v calls=%d", err, f.calls)
			}
			if tc.want != "" && !strings.Contains(err.Error()+" "+clierr.From(err).Hint, tc.want) {
				t.Errorf("refusal %q does not say %q", err, tc.want)
			}
		})
	}
}

// TestConnectorConnect_HandOffFailure reports a Connectors page that could not be read.
func TestConnectorConnect_HandOffFailure(t *testing.T) {
	if _, err := connectWith(t, &fakeConnectorWriter{listErr: errors.New("down")}, "github", connectOptions{}); err == nil {
		t.Error("a failed read was not reported")
	}
}

// TestRedactAssignment never shows a value.
func TestRedactAssignment(t *testing.T) {
	for raw, want := range map[string]string{"k=secret": "k=…", "secret": "…", "": ""} {
		if got := redactAssignment(raw); got != want {
			t.Errorf("redactAssignment(%q) = %q, want %q", raw, got, want)
		}
	}
}

// fakeRenamer answers the cloud-identity list and the rename.
type fakeRenamer struct {
	res *api.ConnectionRenamed
	err error
}

// GetCloudIdentities lists one AWS account.
func (f *fakeRenamer) GetCloudIdentities() ([]api.CloudIdentity, error) {
	return []api.CloudIdentity{{ID: "ci1", Provider: "aws", Label: "prod"}}, nil
}

// RenameCloudAccount answers the rename.
func (f *fakeRenamer) RenameCloudAccount(id, name string) (*api.ConnectionRenamed, error) {
	return f.res, f.err
}

// TestConnectorRename_Paths covers the name prompt, the name rule and each answer of the rename.
func TestConnectorRename_Paths(t *testing.T) {
	p, _ := jsonPrinter()
	if err := runConnectorRename(p, &fakeRenamer{err: notFound}, "ci1", "prod"); err == nil || !strings.Contains(err.Error(), "no cloud account") {
		t.Errorf("not found: %v", err)
	}
	if err := runConnectorRename(p, &fakeRenamer{err: errors.New("down")}, "ci1", "prod"); err == nil {
		t.Error("a failed rename was not reported")
	}
	if err := runConnectorRename(p, &fakeRenamer{}, "ci1", "prod"); err == nil {
		t.Error("an empty answer was not reported")
	}
	if err := runConnectorRename(p, &fakeRenamer{}, "ci1", strings.Repeat("a", 121)); err == nil {
		t.Error("a long name was sent")
	}

	stubForm(t, nil)
	if err := runConnectorRename(p, &fakeRenamer{}, "ci1", ""); err == nil {
		t.Error("an empty answer to the prompt was sent")
	}
	stubForm(t, huh.ErrUserAborted)
	if err := runConnectorRename(p, &fakeRenamer{}, "ci1", ""); err == nil {
		t.Error("an aborted prompt was sent")
	}
	connStubFormTyping(t, "production")
	if err := runConnectorRename(p, &fakeRenamer{res: &api.ConnectionRenamed{ID: "ci1", Name: "production"}}, "ci1", ""); err != nil {
		t.Errorf("a typed name: %v", err)
	}
}

// fakeDisconnector answers the connections reads and the two disconnects.
type fakeDisconnector struct {
	fakeConnectorWriter
	fakeConnections
	res      *api.ConnectionDisconnected
	err      error
	cloudErr error
}

// ListConnections answers the list.
func (f *fakeDisconnector) ListConnections() ([]api.Connection, error) {
	return f.fakeConnections.ListConnections()
}

// DisconnectConnector answers the credential removal.
func (f *fakeDisconnector) DisconnectConnector(string) (*api.ConnectionDisconnected, error) {
	return f.res, f.err
}

// DisconnectProviderIdentity answers the cloud disconnect.
func (f *fakeDisconnector) DisconnectProviderIdentity(string, string) error { return f.cloudErr }

// TestConnectorDisconnect_Paths covers a declined question and each failure of the two removals,
// and a connection whose provider the catalogue does not know.
func TestConnectorDisconnect_Paths(t *testing.T) {
	conns := []api.Connection{
		{ID: "ci1", Method: "cloud_account", Provider: "aws", ProviderName: "AWS", Label: "AWS (1)"},
		{ID: "cred-1", Method: "api_key", Provider: "cloudflare", ProviderName: "Cloudflare", Label: "Cloudflare"},
		{ID: "bot-1", Method: "git_bot", Provider: "someforge", ProviderName: "Someforge", Label: "bot"},
	}
	p, buf := jsonPrinter()
	f := &fakeDisconnector{fakeConnections: fakeConnections{list: conns}, cloudErr: errors.New("down")}
	if err := runConnectorDisconnect(p, f, "ci1", true); err == nil {
		t.Error("a failed cloud disconnect was not reported")
	}
	f = &fakeDisconnector{fakeConnections: fakeConnections{list: conns}, err: errors.New("down")}
	if err := runConnectorDisconnect(p, f, "cred-1", true); err == nil {
		t.Error("a failed credential removal was not reported")
	}
	f = &fakeDisconnector{fakeConnections: fakeConnections{list: conns}}
	if err := runConnectorDisconnect(p, f, "cred-1", true); err == nil {
		t.Error("an empty answer was not reported")
	}
	f = &fakeDisconnector{fakeConnections: fakeConnections{list: conns}}
	f.fakeConnectorWriter.list = &api.ConnectionList{ConnectorsURL: "https://console.example/acme/~/connectors"}
	if err := runConnectorDisconnect(p, f, "bot-1", true); err != nil || !strings.Contains(buf.String(), "connect=someforge") {
		t.Errorf("hand-off: %v %q", err, buf.String())
	}

	hygCliConfirmInteractive(t)
	prev := confirm
	confirm = func(string, string) bool { return false }
	t.Cleanup(func() { confirm = prev })
	for _, id := range []string{"ci1", "cred-1"} {
		f = &fakeDisconnector{fakeConnections: fakeConnections{list: conns}, cloudErr: errors.New("must not run"), err: errors.New("must not run")}
		if err := runConnectorDisconnect(p, f, id, false); err != nil {
			t.Errorf("%s: a declined question is not an error: %v", id, err)
		}
	}
}

// fakeAgentConnections answers the connected-agents reads.
type fakeAgentConnections struct {
	list      []api.AgentConnection
	listErr   error
	revokeErr error
	revoked   []string
}

// ListAgentConnections answers the list.
func (f *fakeAgentConnections) ListAgentConnections() ([]api.AgentConnection, error) {
	return f.list, f.listErr
}

// RevokeAgentConnection records the revoke.
func (f *fakeAgentConnections) RevokeAgentConnection(id string) error {
	f.revoked = append(f.revoked, id)
	return f.revokeErr
}

// TestAgentConnectionRevoke_Paths covers the picker, an empty list, and each failure.
func TestAgentConnectionRevoke_Paths(t *testing.T) {
	one := []api.AgentConnection{{ID: "g-1", Name: "Claude", ConnectedAt: "2026-04-01T00:00:00Z"}}
	p, _ := jsonPrinter()

	if err := runAgentConnectionRevoke(p, &fakeAgentConnections{revokeErr: errors.New("down")}, "g-1", true); err == nil {
		t.Error("a failed revoke was not reported")
	}

	stubForm(t, nil)
	f := &fakeAgentConnections{list: one}
	if err := runAgentConnectionRevoke(p, f, "", true); err != nil || len(f.revoked) != 1 || f.revoked[0] != "g-1" {
		t.Errorf("picked: err=%v revoked=%v", err, f.revoked)
	}
	if err := runAgentConnectionRevoke(p, &fakeAgentConnections{}, "", true); err == nil {
		t.Error("an empty list resolved")
	}
	if err := runAgentConnectionRevoke(p, &fakeAgentConnections{listErr: errors.New("down")}, "", true); err == nil {
		t.Error("a failed list was not reported")
	}
	stubForm(t, huh.ErrUserAborted)
	if err := runAgentConnectionRevoke(p, &fakeAgentConnections{list: one}, "", true); err == nil {
		t.Error("an aborted picker revoked")
	}
}

// TestAgentConnectionRows names a limited grant's project count, and keeps the ids for a document.
func TestAgentConnectionRows(t *testing.T) {
	items := []api.AgentConnection{
		{ID: "g-1", Name: "Claude", Scopes: []string{"read", "write"}, ProjectIDs: []string{"p1", "p2"}, ConnectedAt: "2026-04-01T00:00:00Z"},
		{ID: "g-2", Name: "Cursor", Scopes: []string{"read"}},
	}
	table := agentConnectionRows(items, ui.FormatTable)
	if table[0][2] != "2" || table[1][2] != "All projects" {
		t.Errorf("table projects = %q, %q", table[0][2], table[1][2])
	}
	csv := agentConnectionRows(items, ui.FormatCSV)
	if csv[0][2] != "p1 p2" {
		t.Errorf("csv projects = %q", csv[0][2])
	}
}

// TestConnectionCommands_SignedOut refuses every connections command before any request when there
// is no sign-in, and a connected-agents list the control plane refuses.
func TestConnectionCommands_SignedOut(t *testing.T) {
	run := func(args ...string) error {
		execRootArgs(args)
		return rootCmd.Execute()
	}
	for _, args := range [][]string{
		{"connector", "list"},
		{"connector", "show", "aws"},
		{"connector", "connect", "cloudflare"},
		{"connector", "rename", "aws", "prod"},
		{"connector", "disconnect", "aws", "--yes"},
		{"agent", "connections", "list"},
		{"agent", "connections", "revoke", "g-1", "--yes"},
	} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			hygCliConfirmResetFlags()
			connResetConnectorFlags(t)
			isolatedHome(t)
			t.Setenv("ALETHIA_NO_UPDATE_CHECK", "1")
			got := cloudsInvoke(t, run, append(args, "--no-input")...)
			if !got.exited || got.code == 0 {
				t.Errorf("signed out: exited=%v code=%d", got.exited, got.code)
			}
		})
	}
}

// TestAgentConnectionsList_Refused reports the control plane's refusal of the list.
func TestAgentConnectionsList_Refused(t *testing.T) {
	var revoked []string
	run := agentConnectionsEnv(t, &revoked)
	t.Setenv("ALETHIA_WEB_ORIGIN", "http://127.0.0.1:1")
	got := cloudsInvoke(t, run, "agent", "connections", "list", "--no-input")
	if !got.exited || got.code == 0 {
		t.Errorf("unreachable: exited=%v code=%d", got.exited, got.code)
	}
}

// TestConnectorConnect_OfferedCloudWithoutACommand sends an offered cloud with no connector command
// to the console rather than doing nothing.
func TestConnectorConnect_OfferedCloudWithoutACommand(t *testing.T) {
	cloudsOffer(t, "digitalocean")
	_, err := connectWith(t, &fakeConnectorWriter{}, "digitalocean", connectOptions{})
	if err == nil || !strings.Contains(err.Error(), "no connector command") {
		t.Errorf("err = %v", err)
	}
}
