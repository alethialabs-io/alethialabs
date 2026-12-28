// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// The arms of `connector list` and `connector show` the end-to-end tests do not reach: a failing
// control plane, the older control plane's interactive table, the pickers, and the card's optional
// rows. Each is driven directly against a fake client.

// fakeConnections is a control plane answering the connections and cloud-identity reads.
type fakeConnections struct {
	list    []api.Connection
	listErr error
	ids     []api.CloudIdentity
	idsErr  error
	get     *api.Connection
	getErr  error
}

// ListConnections answers the list.
func (f *fakeConnections) ListConnections() ([]api.Connection, error) { return f.list, f.listErr }

// GetCloudIdentities answers the older list.
func (f *fakeConnections) GetCloudIdentities() ([]api.CloudIdentity, error) { return f.ids, f.idsErr }

// GetConnection answers one connection.
func (f *fakeConnections) GetConnection(string) (*api.Connection, error) { return f.get, f.getErr }

// notFound is the 404 of a control plane without the route.
var notFound = &api.APIError{StatusCode: http.StatusNotFound}

// tableCmd is a command whose --output is the table format, for the arms that read it.
func tableCmd() *cobra.Command {
	c := &cobra.Command{Use: "list"}
	c.Flags().String("output", ui.FormatTable, "")
	return c
}

// tablePrinter is a Printer writing the table format into one buffer.
func tablePrinter() (*Printer, *bytes.Buffer) {
	var buf bytes.Buffer
	return &Printer{Out: &buf, Err: &buf, Format: ui.FormatTable}, &buf
}

// TestConnectionStateLabel_EveryState gives every state the console's word, and passes an unknown
// one through as it is.
func TestConnectionStateLabel_EveryState(t *testing.T) {
	seen := map[string]bool{}
	for _, s := range connectionStates {
		label := connectionStateLabel(s)
		if label == s || label == "" {
			t.Errorf("state %q has no label", s)
		}
		if seen[label] {
			t.Errorf("label %q is used twice", label)
		}
		seen[label] = true
	}
	if connectionStateLabel("new-state") != "new-state" {
		t.Error("an unknown state was not passed through")
	}
}

// TestRunConnectorList_FailurePaths reports a failing control plane, and a failing older one.
func TestRunConnectorList_FailurePaths(t *testing.T) {
	p, _ := tablePrinter()
	err := runConnectorList(tableCmd(), p, &fakeConnections{listErr: errors.New("boom")}, connectionFilter{})
	if err == nil || !strings.Contains(err.Error(), "failed to fetch connections") {
		t.Errorf("a failing list: %v", err)
	}
	err = runConnectorList(tableCmd(), p, &fakeConnections{listErr: notFound, idsErr: errors.New("down")}, connectionFilter{})
	if err == nil {
		t.Error("a failing older control plane was not reported")
	}
}

// TestRunConnectorList_InteractiveTables draws the navigable table, for every connection and for
// the older control plane's cloud accounts. Under go test the program cannot open a terminal, so the
// draw fails and the command says so; that is the arm.
func TestRunConnectorList_InteractiveTables(t *testing.T) {
	covListForceTTY(t)
	prev := noInputMode
	noInputMode = false
	t.Cleanup(func() { noInputMode = prev })
	p, _ := tablePrinter()

	err := runConnectorList(tableCmd(), p, &fakeConnections{list: []api.Connection{{ID: "c1", Provider: "aws", State: "connected"}}}, connectionFilter{})
	if err == nil || !strings.Contains(err.Error(), "could not draw the table") {
		t.Errorf("connections table: %v", err)
	}
	err = runConnectorList(tableCmd(), p, &fakeConnections{
		listErr: notFound,
		ids:     []api.CloudIdentity{{ID: "ci1", Provider: "aws", Label: "prod", CreatedAt: "2026-01-01T00:00:00Z"}},
	}, connectionFilter{})
	if err == nil || !strings.Contains(err.Error(), "could not draw the table") {
		t.Errorf("older control plane table: %v", err)
	}
}

// TestRenderConnections_Empty says what to do next on stderr, with and without a filter.
func TestRenderConnections_Empty(t *testing.T) {
	p, buf := tablePrinter()
	if err := renderConnections(p, nil, connectionFilter{Kind: "git"}); err != nil || !strings.Contains(buf.String(), "No connections match") {
		t.Errorf("filtered: %v %q", err, buf.String())
	}
	p, buf = tablePrinter()
	if err := renderConnections(p, nil, connectionFilter{}); err != nil || !strings.Contains(buf.String(), "alethia connector") {
		t.Errorf("unfiltered: %v %q", err, buf.String())
	}
}

// TestConnectionKindFor_Picker narrows by the picker's answer, falls back to every connection when
// the picker cannot be shown, and stops on an abort.
func TestConnectionKindFor_Picker(t *testing.T) {
	covListForceTTY(t)
	hygCliConfirmInteractive(t)

	cases := []struct {
		name    string
		formErr error
		wantErr bool
	}{
		{"answered", nil, false},
		{"aborted", huh.ErrUserAborted, true},
		{"could not be shown", errors.New("no tty"), false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			prev := runHuhForm
			runHuhForm = func(...*huh.Group) error { return tc.formErr }
			t.Cleanup(func() { runHuhForm = prev })
			var err error
			captureStreams(t, func() { _, err = connectionKindFor(tableCmd(), connectionFilter{}) })
			if (err != nil) != tc.wantErr {
				t.Errorf("err = %v, want error %v", err, tc.wantErr)
			}
		})
	}
	if f, err := connectionKindFor(tableCmd(), connectionFilter{Kind: "git"}); err != nil || f.Kind != "git" {
		t.Errorf("a given --kind asked anyway: %+v %v", f, err)
	}
}

// TestResolveConnection_Paths covers every way the argument resolves or is refused.
func TestResolveConnection_Paths(t *testing.T) {
	two := []api.Connection{
		{ID: "c1", Provider: "aws", ProviderName: "AWS", Label: "a", State: "connected"},
		{ID: "c2", Provider: "cloudflare", ProviderName: "Cloudflare", Label: "b", State: "unverified"},
	}
	t.Run("a failing list", func(t *testing.T) {
		_, err := resolveConnection(&fakeConnections{listErr: errors.New("boom")}, "c1")
		if err == nil || !strings.Contains(err.Error(), "failed to fetch connections") {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("the older control plane does not have it", func(t *testing.T) {
		_, err := resolveConnection(&fakeConnections{listErr: notFound}, "cloudflare")
		var ce *clierr.Error
		if !errors.As(err, &ce) || ce.Code != clierr.CodeNotFound {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("the older control plane cannot list", func(t *testing.T) {
		if _, err := resolveConnection(&fakeConnections{listErr: notFound, idsErr: errors.New("down")}, "aws"); err == nil {
			t.Error("no error")
		}
	})
	t.Run("asked by id: found", func(t *testing.T) {
		c, err := resolveConnection(&fakeConnections{list: two, get: &api.Connection{ID: "c9"}}, "c9")
		if err != nil || c.ID != "c9" {
			t.Errorf("c = %+v, err = %v", c, err)
		}
	})
	t.Run("asked by id: a failure", func(t *testing.T) {
		if _, err := resolveConnection(&fakeConnections{list: two, getErr: errors.New("down")}, "c9"); err == nil {
			t.Error("no error")
		}
	})
	t.Run("asked by id: no record", func(t *testing.T) {
		if _, err := resolveConnection(&fakeConnections{list: two}, "c9"); err == nil {
			t.Error("no error")
		}
	})

	covListForceTTY(t)
	hygCliConfirmInteractive(t)
	t.Run("the picker with nothing to pick", func(t *testing.T) {
		_, err := resolveConnection(&fakeConnections{}, "")
		var ce *clierr.Error
		if !errors.As(err, &ce) || ce.Code != clierr.CodeNotFound {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("the picker on its first option", func(t *testing.T) {
		prev := runHuhForm
		runHuhForm = func(...*huh.Group) error { return nil }
		t.Cleanup(func() { runHuhForm = prev })
		if c, err := resolveConnection(&fakeConnections{list: two}, ""); err != nil || c.ID != "c1" {
			t.Errorf("c = %+v, err = %v", c, err)
		}
	})
	t.Run("the picker aborted", func(t *testing.T) {
		prev := runHuhForm
		runHuhForm = func(...*huh.Group) error { return huh.ErrUserAborted }
		t.Cleanup(func() { runHuhForm = prev })
		if _, err := resolveConnection(&fakeConnections{list: two}, ""); err == nil {
			t.Error("an aborted picker resolved")
		}
	})
}

// TestConnectionCardRows_OptionalRows shows the rows a connection has and leaves out the rest.
func TestConnectionCardRows_OptionalRows(t *testing.T) {
	full := connectionCardRows(&api.Connection{
		ID: "c1", ProviderName: "AWS", Kind: "cloud", Label: "AWS (1)", Name: "prod", State: "degraded",
		Detail: "why", MissingPermissions: []string{"eks:CreateCluster"}, Scope: "personal",
		CreatedAt: "2026-01-01T00:00:00Z",
	}, ui.FormatTable)
	keys := make([]string, len(full))
	for i, r := range full {
		keys[i] = r[0]
	}
	if got := strings.Join(keys, ","); got != "Provider,Kind,Account,Name,State,Detail,Missing permissions,Shared with,Connected,ID" {
		t.Errorf("rows = %s", got)
	}
	bare := connectionCardRows(&api.Connection{ID: "c1", State: "connected"}, ui.FormatTable)
	if len(bare) != 5 {
		t.Errorf("a bare connection has %d rows, want 5", len(bare))
	}
}

// TestTableDrawError passes a drawn table through and names a failed one.
func TestTableDrawError(t *testing.T) {
	if tableDrawError(nil) != nil {
		t.Error("a drawn table reported an error")
	}
	if err := tableDrawError(errors.New("no tty")); err == nil || !strings.Contains(err.Error(), "could not draw the table") {
		t.Errorf("err = %v", err)
	}
}
