// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// `connector list` over every connection and `connector show`, against the /api/cli/connections
// routes — and against a control plane that predates them, where list falls back to the cloud
// accounts it always printed.

// sampleConnections is an organization holding one connection of several kinds.
func sampleConnections() []map[string]interface{} {
	return []map[string]interface{}{
		{
			"id": "ci1", "kind": "cloud", "method": "cloud_account", "provider": "aws", "provider_name": "Amazon Web Services",
			"label": "AWS (123456789012)", "name": "prod", "state": "connected", "detail": nil,
			"missing_permissions": []string{}, "scope": "org", "created_at": "2026-01-01T00:00:00Z",
		},
		{
			"id": "ci2", "kind": "cloud", "method": "cloud_account", "provider": "aws", "provider_name": "Amazon Web Services",
			"label": "AWS (999999999999)", "name": nil, "state": "degraded", "detail": nil,
			"missing_permissions": []string{"eks:CreateCluster"}, "scope": "personal", "created_at": "2026-01-02T00:00:00Z",
		},
		{
			"id": "link:github", "kind": "git", "method": "git_link", "provider": "github", "provider_name": "GitHub",
			"label": "GitHub", "name": nil, "state": "expired", "detail": nil,
			"missing_permissions": []string{}, "scope": "personal", "created_at": nil,
		},
		{
			"id": "cred-1", "kind": "dns", "method": "api_key", "provider": "cloudflare", "provider_name": "Cloudflare",
			"label": "Cloudflare", "name": nil, "state": "unverified",
			"detail":              "The provider did not accept the credential when it was checked.",
			"missing_permissions": []string{}, "scope": "org", "created_at": nil,
		},
	}
}

// listIDs decodes a json list and returns its ids.
func listIDs(t *testing.T, stdout string) []string {
	t.Helper()
	var records []map[string]interface{}
	if err := json.Unmarshal([]byte(stdout), &records); err != nil {
		t.Fatalf("stdout is not a list of records: %v\n%q", err, stdout)
	}
	ids := make([]string, len(records))
	for i, r := range records {
		ids[i], _ = r["id"].(string)
	}
	return ids
}

// TestConnectorList_EveryConnection lists every kind, and keeps a cloud record's id, provider and
// label where a script reading the old list found them.
func TestConnectorList_EveryConnection(t *testing.T) {
	run := connEnv(t, connFakeAPI{connections: sampleConnections()})
	got := cloudsInvoke(t, run, "connector", "list", "--no-input", "--output", "json")
	if ids := strings.Join(listIDs(t, got.stdout), ","); ids != "ci1,ci2,link:github,cred-1" {
		t.Fatalf("ids = %s", ids)
	}
	var records []map[string]interface{}
	_ = json.Unmarshal([]byte(got.stdout), &records)
	if records[0]["provider"] != "aws" || records[0]["label"] != "AWS (123456789012)" || records[0]["created_at"] == "" {
		t.Errorf("the cloud record moved its fields: %v", records[0])
	}
}

// TestConnectorList_Filters narrows by --kind and --state, and refuses a value that is neither.
func TestConnectorList_Filters(t *testing.T) {
	run := connEnv(t, connFakeAPI{connections: sampleConnections()})
	got := cloudsInvoke(t, run, "connector", "list", "--no-input", "--output", "json", "--kind", "cloud")
	if ids := strings.Join(listIDs(t, got.stdout), ","); ids != "ci1,ci2" {
		t.Errorf("--kind cloud = %s", ids)
	}

	run = connEnv(t, connFakeAPI{connections: sampleConnections()})
	got = cloudsInvoke(t, run, "connector", "list", "--no-input", "--output", "json", "--state", "unverified")
	if ids := strings.Join(listIDs(t, got.stdout), ","); ids != "cred-1" {
		t.Errorf("--state unverified = %s", ids)
	}

	run = connEnv(t, connFakeAPI{connections: sampleConnections()})
	got = cloudsInvoke(t, run, "connector", "list", "--no-input", "--kind", "secret")
	if !got.exited || got.code != clierr.ExitUsage || !strings.Contains(got.stderr, "--kind") {
		t.Errorf("an unknown --kind: exited=%v code=%d stderr=%q", got.exited, got.code, got.stderr)
	}

	run = connEnv(t, connFakeAPI{connections: sampleConnections()})
	got = cloudsInvoke(t, run, "connector", "list", "--no-input", "--state", "registry")
	if got.stdout != "" && !strings.Contains(got.stderr, "No connections match") {
		t.Errorf("a filter matching nothing: stdout=%q stderr=%q", got.stdout, got.stderr)
	}
}

// TestConnectorList_TableNamesTheState shows the console's word for a state, and the columns of the
// old list first.
func TestConnectorList_TableNamesTheState(t *testing.T) {
	run := connEnv(t, connFakeAPI{connections: sampleConnections()})
	got := cloudsInvoke(t, run, "connector", "list", "--no-input", "--output", "csv")
	lines := strings.Split(strings.TrimSpace(got.stdout), "\n")
	if len(lines) != 5 || !strings.HasPrefix(lines[0], "Provider,Account,Connected,Kind,State") {
		t.Fatalf("csv = %q", got.stdout)
	}
	if !strings.HasPrefix(lines[1], "aws,AWS (123456789012),2026-01-01T00:00:00Z,cloud,connected") {
		t.Errorf("a cloud row = %q", lines[1])
	}

	run = connEnv(t, connFakeAPI{connections: sampleConnections()})
	got = cloudsInvoke(t, run, "connector", "list", "--no-input")
	if !strings.Contains(got.stdout, "Missing permissions") || !strings.Contains(got.stdout, "Not verified") {
		t.Errorf("table = %q", got.stdout)
	}
}

// TestConnectorList_OlderControlPlane falls back to the cloud accounts a control plane without the
// route still lists, and refuses a filter it cannot answer rather than ignoring it.
func TestConnectorList_OlderControlPlane(t *testing.T) {
	run := connEnv(t, connFakeAPI{})
	got := cloudsInvoke(t, run, "connector", "list", "--no-input", "--output", "json", "--kind", "cloud")
	if ids := strings.Join(listIDs(t, got.stdout), ","); ids != "ci1" {
		t.Errorf("fallback = %s", ids)
	}

	run = connEnv(t, connFakeAPI{})
	got = cloudsInvoke(t, run, "connector", "list", "--no-input", "--kind", "git")
	if !got.exited || got.code != clierr.ExitConflict || !strings.Contains(got.stderr, "cloud accounts only") {
		t.Errorf("a git filter on an older control plane: exited=%v code=%d stderr=%q", got.exited, got.code, got.stderr)
	}
}

// TestConnectorShow resolves an id, a provider with one connection, a provider with two (refused
// with the ids), an unknown id (not found), and no argument with nobody to ask.
func TestConnectorShow(t *testing.T) {
	cases := []struct {
		name   string
		args   []string
		code   int
		stdout string
		stderr string
	}{
		{"by id", []string{"ci2"}, 0, `"missing_permissions"`, ""},
		{"by provider", []string{"cloudflare"}, 0, `"cred-1"`, ""},
		{"an ambiguous provider", []string{"aws"}, clierr.ExitUsage, "", "ci1, ci2"},
		{"an unknown id", []string{"00000000-0000-4000-8000-000000000000"}, clierr.ExitNotFound, "", "no connection"},
		{"nothing to pick from", nil, clierr.ExitInputRequired, "", "no connection given"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			run := connEnv(t, connFakeAPI{connections: sampleConnections()})
			args := append([]string{"connector", "show", "--no-input", "--output", "json"}, c.args...)
			got := cloudsInvoke(t, run, args...)
			if c.code == 0 && got.exited {
				t.Fatalf("exited %d: %q", got.code, got.stderr)
			}
			if c.code != 0 && (!got.exited || got.code != c.code) {
				t.Fatalf("exited=%v code=%d, want %d; stderr=%q", got.exited, got.code, c.code, got.stderr)
			}
			if !strings.Contains(got.stdout, c.stdout) || !strings.Contains(got.stderr, c.stderr) {
				t.Errorf("stdout=%q stderr=%q", got.stdout, got.stderr)
			}
		})
	}

	run := connEnv(t, connFakeAPI{connections: sampleConnections()})
	got := cloudsInvoke(t, run, "connector", "show", "cloudflare", "--no-input")
	for _, want := range []string{"Cloudflare", "Not verified", "did not accept", "The organization", "cred-1"} {
		if !strings.Contains(got.stdout, want) {
			t.Errorf("card is missing %q:\n%s", want, got.stdout)
		}
	}
}

// TestConnectionCardRows_VerificationTimes shows a cloud account's last check and last pass, and
// "never" for a failing account no check ever passed — the console Manage dialog's line.
func TestConnectionCardRows_VerificationTimes(t *testing.T) {
	labels := func(rows [][]string) map[string]string {
		m := map[string]string{}
		for _, r := range rows {
			m[r[0]] = r[1]
		}
		return m
	}
	healthy := labels(connectionCardRows(&api.Connection{
		ID: "ci1", State: "connected", CheckedAt: "2026-01-02T00:00:00Z", LastPassedAt: "2026-01-02T00:00:00Z",
	}, "json"))
	if healthy["Last checked"] == "" || healthy["Last passed"] == "" {
		t.Errorf("healthy account rows = %v", healthy)
	}
	failing := labels(connectionCardRows(&api.Connection{ID: "ci2", State: "degraded", CheckedAt: "2026-01-02T00:00:00Z"}, "json"))
	if failing["Last passed"] != "never" {
		t.Errorf("never-passed account: Last passed = %q, want never", failing["Last passed"])
	}
	git := labels(connectionCardRows(&api.Connection{ID: "link:github", State: "connected"}, "json"))
	if _, ok := git["Last checked"]; ok {
		t.Errorf("a connection with no check time shows one: %v", git)
	}
}
