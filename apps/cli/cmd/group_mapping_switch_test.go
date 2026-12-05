// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/api"
)

// TestSourceSwitchSide_EveryTeamAndRoleShape holds the line each linked team and role mapping of a
// source-switch preview prints (#8651 Q1): emptied, partly moved, unmoved, a deleted group, and a
// role mapping that stops or starts.
func TestSourceSwitchSide_EveryTeamAndRoleShape(t *testing.T) {
	name := "Platform engineers"
	empty := ""
	side := api.SourceSwitchMappings{
		Teams: []api.SourceSwitchTeam{
			{TeamName: "Platform", Group: &name, SourceKind: "claim", WouldRemove: 9, Emptied: true},
			{TeamName: "Data", Group: nil, SourceKind: "claim", WouldRemove: 1, WouldAdd: 2},
			{TeamName: "Finance", Group: &empty, SourceKind: "claim"},
		},
		Roles: []api.SourceSwitchRole{{Role: "admin", Group: &name, SourceKind: "claim", People: 1}},
	}
	got := strings.Join(sourceSwitchSide("Stops applying", side, true), "\n")
	for _, want := range []string{
		"Stops applying: 4 mappings on claim groups",
		"Team Platform <- Platform engineers: emptied (9 people taken off)",
		"Team Data <- a deleted group: 1 person taken off, 2 people put on",
		"Team Finance <- a deleted group: nobody moves",
		"Role Admin <- Platform engineers: 1 person back to their earlier role",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %q in:\n%s", want, got)
		}
	}

	starting := sourceSwitchSide("Starts applying", api.SourceSwitchMappings{
		Roles: []api.SourceSwitchRole{{Role: "member", SourceKind: "scim", People: 3}},
	}, false)
	if len(starting) != 2 || starting[0] != "Starts applying: 1 mapping on SCIM groups" ||
		!strings.HasSuffix(starting[1], "applies to 3 people") {
		t.Errorf("starting side = %q", starting)
	}
	if sourceSwitchSide("Stops applying", api.SourceSwitchMappings{}, true) != nil {
		t.Error("an empty side prints nothing")
	}
	if roleTitle("") != "" {
		t.Error("an empty role stays empty")
	}
}

// TestTeamManagedByGroup names the group a linked team follows, a deleted SCIM group, or nothing.
func TestTeamManagedByGroup(t *testing.T) {
	name := "Platform engineers"
	empty := ""
	cases := []struct {
		in   *api.TeamManagedBy
		want string
	}{
		{nil, ""},
		{&api.TeamManagedBy{Group: &name}, "Platform engineers"},
		{&api.TeamManagedBy{Group: nil}, "a deleted SCIM group"},
		{&api.TeamManagedBy{Group: &empty}, "a deleted SCIM group"},
	}
	for _, c := range cases {
		if got := teamManagedByGroup(c.in); got != c.want {
			t.Errorf("teamManagedByGroup(%v) = %q, want %q", c.in, got, c.want)
		}
	}
}
