// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// fakeAgentPolicy answers `agent policy`'s one read.
type fakeAgentPolicy struct {
	policy *api.AgentPolicy
	err    error
	calls  int
}

func (f *fakeAgentPolicy) GetAgentPolicy() (*api.AgentPolicy, error) {
	f.calls++
	return f.policy, f.err
}

// apStr is a pointer to s, for the policy's nullable fields.
func apStr(s string) *string { return &s }

// apPolicy is Acme Cloud's policy as Rafael, who cannot change it, reads it.
func apPolicy() *api.AgentPolicy {
	return &api.AgentPolicy{
		Organization:            apStr("Acme Cloud"),
		AgentAccessEnabled:      true,
		AgentsKeptOffProduction: true,
		ApprovalTTLMinutes:      60,
		EnterpriseControls:      true,
		CanManage:               false,
		ManagedBy:               &api.AgentPolicyManagers{Names: []string{"Dana Okoye"}, More: 0},
		UpdatedAt:               apStr("2026-12-29T10:00:00.000Z"),
		UpdatedBy:               apStr("Dana Okoye"),
	}
}

func TestAgentPolicy(t *testing.T) {
	t.Run("json is the wire record, for a pipeline", func(t *testing.T) {
		var out bytes.Buffer
		if err := runAgentPolicy(&fakeAgentPolicy{policy: apPolicy()}, &out, ui.FormatJSON); err != nil {
			t.Fatal(err)
		}
		var got map[string]any
		if err := json.Unmarshal(out.Bytes(), &got); err != nil {
			t.Fatalf("printed %s (%v)", out.String(), err)
		}
		if got["agent_access_enabled"] != true || got["agents_kept_off_production"] != true || got["approval_ttl_minutes"] != float64(60) {
			t.Errorf("printed %s", out.String())
		}
	})
	t.Run("the card says each setting as the page does, and who can change it", func(t *testing.T) {
		var out bytes.Buffer
		if err := runAgentPolicy(&fakeAgentPolicy{policy: apPolicy()}, &out, ui.FormatTable); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(strings.ReplaceAll(out.String(), " ", ""), "AGENTPOLICY") {
			t.Errorf("card has no title:\n%s", out.String())
		}
		for _, want := range []string{"Acme Cloud", "Agent access", "On", "Kept off production", "1 hour", "Who can change it", "Dana Okoye"} {
			if !strings.Contains(out.String(), want) {
				t.Errorf("card lacks %q:\n%s", want, out.String())
			}
		}
	})
	t.Run("a manager is told where to change it, and not who else can", func(t *testing.T) {
		p := apPolicy()
		p.CanManage, p.ManagedBy = true, nil
		rows := agentPolicyRows(p, ui.FormatTable)
		for _, r := range rows {
			if r[0] == "Who can change it" {
				t.Errorf("a manager was told who else can: %v", rows)
			}
			if r[0] == "You can change it" && !strings.Contains(r[1], "Settings › Agents") {
				t.Errorf("you can change it = %q", r[1])
			}
		}
	})
	t.Run("csv carries machine values", func(t *testing.T) {
		rows := agentPolicyRows(apPolicy(), ui.FormatCSV)
		want := map[string]string{
			"Agent access":        "true",
			"Kept off production": "true",
			"Request lifetime":    "60",
			"You can change it":   "false",
			"Last changed":        "2026-12-29T10:00:00.000Z",
		}
		for _, r := range rows {
			if w, ok := want[r[0]]; ok && r[1] != w {
				t.Errorf("%s = %q, want %q", r[0], r[1], w)
			}
		}
	})
	t.Run("a policy never changed says so", func(t *testing.T) {
		p := apPolicy()
		p.UpdatedAt, p.UpdatedBy = nil, nil
		if got := apLastChanged(p, ui.FormatTable); got != "Never: every setting is the default" {
			t.Errorf("last changed = %q", got)
		}
	})
	t.Run("a refusal and an empty answer fail", func(t *testing.T) {
		var out bytes.Buffer
		if err := runAgentPolicy(&fakeAgentPolicy{err: errBoom}, &out, ui.FormatJSON); err == nil {
			t.Error("a refused read succeeded")
		}
		err := runAgentPolicy(&fakeAgentPolicy{}, &out, ui.FormatJSON)
		if e := clierr.From(err); err == nil || e.Code != clierr.CodeOperationFailed {
			t.Errorf("an empty answer = %v, want operation_failed", err)
		}
	})
}

func TestAgentPolicy_Words(t *testing.T) {
	for minutes, want := range map[int]string{15: "15 min", 30: "30 min", 60: "1 hour", 240: "4 hours", 1440: "24 hours", 90: "90 min"} {
		if got := apRequestLifetime(minutes); got != want {
			t.Errorf("apRequestLifetime(%d) = %q, want %q", minutes, got, want)
		}
	}
	cases := []struct {
		m    *api.AgentPolicyManagers
		want string
	}{
		{nil, "Someone with the Manage agents permission"},
		{&api.AgentPolicyManagers{More: 2}, "Someone with the Manage agents permission"},
		{&api.AgentPolicyManagers{Names: []string{"Dana Okoye"}}, "Dana Okoye"},
		{&api.AgentPolicyManagers{Names: []string{"Ana", "Ben", "Cleo"}, More: 1}, "Ana, Ben, Cleo and 1 other"},
		{&api.AgentPolicyManagers{Names: []string{"Ana", "Ben", "Cleo"}, More: 4}, "Ana, Ben, Cleo and 4 others"},
	}
	for _, c := range cases {
		if got := apWhoCanChange(c.m); got != c.want {
			t.Errorf("apWhoCanChange(%+v) = %q, want %q", c.m, got, c.want)
		}
	}
}

// The command reads and nothing else: it takes no argument and no flag of its own.
func TestAgentPolicy_IsReadOnly(t *testing.T) {
	if agentPolicyCmd.Args == nil {
		t.Fatal("agent policy accepts arguments")
	}
	if err := agentPolicyCmd.Args(agentPolicyCmd, []string{"off"}); err == nil {
		t.Error("agent policy accepted an argument")
	}
	if agentPolicyCmd.LocalFlags().HasFlags() {
		t.Error("agent policy has flags of its own; it only reads")
	}
}
