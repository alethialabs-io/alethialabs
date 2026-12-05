// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// The `alethia sso groups` commands (#8658). What is held here is the CLI's half: each command
// resolves what it was given, refuses what it cannot ask for with the flags to pass, sends the
// request the route takes, and sends nothing on a dry run or a refused confirmation. The route's half
// is apps/console/tests/api/cli/group-mapping-routes.test.ts.

// The shared guards' tables (hyg_cli_orgform_test.go, hyg_cli_confirm_test.go) learn this family's
// commands here, so this unit adds its rows without editing a list another unit owns.
func init() {
	for path, takesInput := range map[string]bool{
		"alethia sso groups settings":           false,
		"alethia sso groups set-source":         true,
		"alethia sso groups list":               false,
		"alethia sso groups create":             true,
		"alethia sso groups rename":             true,
		"alethia sso groups delete":             true,
		"alethia sso groups scim-groups":        false,
		"alethia sso groups seen":               false,
		"alethia sso groups reconcile":          false,
		"alethia sso groups mappings list":      false,
		"alethia sso groups mappings add-role":  true,
		"alethia sso groups mappings link-team": true,
		"alethia sso groups mappings delete":    true,
	} {
		orgFormLeafTakesInput[path] = takesInput
	}
	for path, args := range map[string][]string{
		gmCmdSetSource: {"sso", "groups", "set-source"},
		gmCmdCreate:    {"sso", "groups", "create"},
		gmCmdRename:    {"sso", "groups", "rename"},
		gmCmdDelete:    {"sso", "groups", "delete"},
		gmCmdAddRole:   {"sso", "groups", "mappings", "add-role"},
		gmCmdLinkTeam:  {"sso", "groups", "mappings", "link-team"},
		gmCmdUnmap:     {"sso", "groups", "mappings", "delete"},
	} {
		orgFormRefusalArgs[path] = args
	}
	hygCliConfirmDestructive = append(hygCliConfirmDestructive,
		struct {
			name string
			args []string
		}{"sso_groups_delete", []string{"sso", "groups", "delete", "g1"}},
		struct {
			name string
			args []string
		}{"sso_groups_mappings_delete", []string{"sso", "groups", "mappings", "delete", "m1"}},
	)
}

// gmNoTTY makes every prompt unavailable for the test, as --no-input does.
func gmNoTTY(t *testing.T) {
	t.Helper()
	prev := noInputMode
	noInputMode = true
	t.Cleanup(func() { noInputMode = prev })
}

// gmForms counts the forms a test opens, answering each with nothing.
func gmForms(t *testing.T) *int {
	t.Helper()
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	n := 0
	runHuhForm = func(...*huh.Group) error { n++; return nil }
	return &n
}

// gmPrinter is a json Printer over buffers, so a test reads the result a program would.
func gmPrinter() (*Printer, *bytes.Buffer) {
	p, out, _ := newTestPrinter("json", Mode{})
	return p, out
}

// gmClient is a fake holding one provider, two claim groups, one SCIM group and one team.
func gmClient() *fakeClient {
	return &fakeClient{
		teams: []api.Team{{ID: "t1", Name: "platform"}},
		fakeGroupMapping: fakeGroupMapping{
			gmSettings: &api.GroupMappingSettings{
				Entitled: true, CanManage: true, GroupSource: "sso_claim", GroupClaim: "groups",
				Providers: []api.GroupMappingProvider{{ID: "p1", ProviderID: "okta", Type: "oidc"}},
			},
			gmClaimGroups: []api.ClaimGroup{
				{ID: "g1", ProviderID: "okta", ClaimValue: "eng-oid", Label: "Engineering"},
				{ID: "g2", ProviderID: "okta", ClaimValue: "ops-oid", Label: "Operations"},
			},
			gmScimGroups: []api.GroupMappingScimGroup{{ID: "s1", DisplayName: "Contractors"}},
		},
	}
}

func TestGroupMappingError_SignInPolicyNamesTheConsoleAndLogin(t *testing.T) {
	err := groupMappingError(&api.APIError{StatusCode: http.StatusForbidden, Code: signInPolicyCode, Message: "Two-factor sign-in is required."})
	var e *clierr.Error
	if !errors.As(err, &e) {
		t.Fatalf("not a classified error: %v", err)
	}
	if !strings.Contains(e.Message, "complete sign-in in the console") || !strings.Contains(e.Message, "alethia login") {
		t.Errorf("message = %q, want it to send the person to the console and then `alethia login`", e.Message)
	}
	if e.Hint != "alethia login" {
		t.Errorf("hint = %q, want alethia login", e.Hint)
	}

	err = groupMappingError(&api.APIError{StatusCode: http.StatusConflict, Code: previewStaleCode, Message: "changed"})
	if !errors.As(err, &e) || !strings.Contains(e.Hint, "run the command again") {
		t.Errorf("a stale preview should say to run the command again, got %v", err)
	}
	if groupMappingError(nil) != nil {
		t.Error("no error must stay no error")
	}
}

func TestGroupMappingSetSource(t *testing.T) {
	t.Run("a source and a claim are sent as given", func(t *testing.T) {
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingSetSource(c, p, "SCIM", "teams", false, false); err != nil {
			t.Fatal(err)
		}
		if c.gmSetSource != [2]string{"scim", "teams"} {
			t.Errorf("sent %v", c.gmSetSource)
		}
	})
	t.Run("no claim keeps the current one", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingSetSource(c, p, "none", "", false, false); err != nil {
			t.Fatal(err)
		}
		if c.gmSetSource != [2]string{"none", "groups"} {
			t.Errorf("sent %v, want the current claim kept", c.gmSetSource)
		}
	})
	t.Run("no source and nobody to ask names the positional", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		err := runGroupMappingSetSource(c, p, "", "", false, false)
		if err == nil || !strings.Contains(err.Error(), "[source]") {
			t.Errorf("err = %v, want a refusal naming [source]", err)
		}
		if c.gmSetSource != [2]string{} {
			t.Error("a refused command sent a change")
		}
	})
	t.Run("an unknown source is refused before anything is sent", func(t *testing.T) {
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingSetSource(c, p, "ldap", "groups", false, false); err == nil {
			t.Error("ldap is not a group source")
		}
	})
	t.Run("a terminal asks for the source", func(t *testing.T) {
		forms := gmForms(t)
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingSetSource(c, p, "", "", false, false); err != nil {
			t.Fatal(err)
		}
		// The form starts at the current source (sso_claim), which reads a claim: two forms.
		if *forms != 2 || c.gmSetSource != [2]string{"sso_claim", "groups"} {
			t.Errorf("forms = %d, sent %v", *forms, c.gmSetSource)
		}
	})
	t.Run("a dry run sends nothing", func(t *testing.T) {
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingSetSource(c, p, "scim", "groups", false, true); err != nil {
			t.Fatal(err)
		}
		if c.gmSetSource != [2]string{} {
			t.Error("a dry run sent the change")
		}
	})
}

func TestClaimGroupCreate(t *testing.T) {
	t.Run("the provider is named by its slug and sent by its id", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		if err := runClaimGroupCreate(c, p, claimGroupDraft{Value: "eng-oid", Provider: "okta", Label: "Engineering"}, false); err != nil {
			t.Fatal(err)
		}
		if c.gmCreated != [3]string{"p1", "eng-oid", "Engineering"} {
			t.Errorf("sent %v", c.gmCreated)
		}
	})
	t.Run("nothing given and nobody to ask names every flag", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		err := runClaimGroupCreate(c, p, claimGroupDraft{}, false)
		for _, want := range []string{"[value]", "--provider", "--label"} {
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("err = %v, want it to name %s", err, want)
			}
		}
	})
	t.Run("an unknown provider is refused", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		if err := runClaimGroupCreate(c, p, claimGroupDraft{Value: "v", Provider: "entra", Label: "l"}, false); err == nil {
			t.Error("entra is not one of the organization's providers")
		}
		if c.gmCreated != [3]string{} {
			t.Error("a refused create was sent")
		}
	})
	t.Run("a terminal asks for the value and the label", func(t *testing.T) {
		forms := gmForms(t)
		c := gmClient()
		p, _ := gmPrinter()
		// The form is answered with nothing, so the values stay empty; only the asking is held here.
		_ = runClaimGroupCreate(c, p, claimGroupDraft{Provider: "okta"}, true)
		if *forms != 1 {
			t.Errorf("forms = %d, want the value-and-label form", *forms)
		}
	})
	t.Run("a dry run sends nothing", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		if err := runClaimGroupCreate(c, p, claimGroupDraft{Value: "v", Provider: "okta", Label: "l"}, true); err != nil {
			t.Fatal(err)
		}
		if c.gmCreated != [3]string{} {
			t.Error("a dry run created the group")
		}
	})
}

func TestClaimGroupRenameAndDelete(t *testing.T) {
	gmNoTTY(t)
	c := gmClient()
	p, _ := gmPrinter()
	if err := runClaimGroupRename(c, p, "", "eng-oid", "Platform", false); err != nil {
		t.Fatal(err)
	}
	if c.gmRenamed != [2]string{"g1", "Platform"} {
		t.Errorf("rename by value sent %v", c.gmRenamed)
	}
	if err := runClaimGroupRename(c, p, "g2", "", "", false); err == nil || !strings.Contains(err.Error(), "--label") {
		t.Errorf("no label and nobody to ask: err = %v, want it to name --label", err)
	}
	if err := runClaimGroupDelete(c, p, orgRef{ID: "g2", Name: "Operations"}); err != nil {
		t.Fatal(err)
	}
	if c.gmDeletedGroup != "g2" {
		t.Errorf("deleted %q", c.gmDeletedGroup)
	}
}

func TestGroupMappingAddRole(t *testing.T) {
	t.Run("a SCIM group by name", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingAddRole(c, p, "", "contractors", "Member", false); err != nil {
			t.Fatal(err)
		}
		if c.gmRoleSource != (api.GroupMappingSource{ScimGroupID: "s1"}) || c.gmRole != "member" {
			t.Errorf("sent %+v %q", c.gmRoleSource, c.gmRole)
		}
	})
	t.Run("both kinds of group are refused", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingAddRole(c, p, "Engineering", "Contractors", "admin", false); !errors.Is(err, errBothGroups) {
			t.Errorf("err = %v, want errBothGroups", err)
		}
	})
	t.Run("owner is not a mapped role", func(t *testing.T) {
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingAddRole(c, p, "Engineering", "", "owner", false); err == nil {
			t.Error("a mapping never grants owner")
		}
	})
	t.Run("nothing given and nobody to ask names what to pass", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		err := runGroupMappingAddRole(c, p, "", "", "", false)
		if err == nil || !strings.Contains(err.Error(), "--group or --scim-group") || !strings.Contains(err.Error(), "--role") {
			t.Errorf("err = %v", err)
		}
	})
	t.Run("a terminal picks the group and the role", func(t *testing.T) {
		forms := gmForms(t)
		c := gmClient()
		p, _ := gmPrinter()
		if err := runGroupMappingAddRole(c, p, "", "", "", false); err != nil {
			t.Fatal(err)
		}
		// The picker answered with nothing picks the first choice: the first claim group.
		if *forms != 2 || c.gmRoleSource != (api.GroupMappingSource{ClaimGroupID: "g1"}) || c.gmRole != "member" {
			t.Errorf("forms = %d, sent %+v %q", *forms, c.gmRoleSource, c.gmRole)
		}
	})
}

func TestGroupMappingLinkTeam(t *testing.T) {
	removing := &api.TeamLinkPreview{TeamID: "t1", WouldRemove: []api.TeamLinkPerson{{UserID: "u9", Email: "ex@acme.test"}}}
	t.Run("removals need --yes when nobody can confirm", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		c.gmPreview = removing
		p, _ := gmPrinter()
		err := runGroupMappingLinkTeam(c, p, "o1", "platform", "Engineering", "", false, false)
		var e *clierr.Error
		if !errors.As(err, &e) || e.Exit != clierr.ExitInputRequired {
			t.Errorf("err = %v, want the input-required refusal", err)
		}
		if c.gmLinked != nil {
			t.Error("the link was made without a confirmation")
		}
	})
	t.Run("--yes links and confirms the preview's removals", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		c.gmPreview = removing
		p, _ := gmPrinter()
		if err := runGroupMappingLinkTeam(c, p, "o1", "platform", "eng-oid", "", true, false); err != nil {
			t.Fatal(err)
		}
		if c.gmLinked == nil || c.gmLinked.TeamID != "t1" || c.gmLinked.Source.ClaimGroupID != "g1" ||
			len(c.gmLinked.Removals) != 1 || c.gmLinked.Removals[0] != "u9" {
			t.Errorf("linked %+v", c.gmLinked)
		}
	})
	t.Run("nobody removed needs no confirmation", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		c.gmPreview = &api.TeamLinkPreview{TeamID: "t1"}
		p, _ := gmPrinter()
		if err := runGroupMappingLinkTeam(c, p, "o1", "platform", "", "Contractors", false, false); err != nil {
			t.Fatal(err)
		}
		if c.gmLinked == nil || len(c.gmLinked.Removals) != 0 || c.gmLinked.Source.ScimGroupID != "s1" {
			t.Errorf("linked %+v", c.gmLinked)
		}
	})
	t.Run("a team already linked is refused", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		c.gmPreview = &api.TeamLinkPreview{TeamID: "t1", AlreadyLinked: true}
		p, _ := gmPrinter()
		if err := runGroupMappingLinkTeam(c, p, "o1", "platform", "Engineering", "", true, false); err == nil {
			t.Error("a second link is refused")
		}
		if c.gmLinked != nil {
			t.Error("the refused link was sent")
		}
	})
	t.Run("a dry run prints the preview and links nothing", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		c.gmPreview = removing
		p, out, _ := newTestPrinter("json", Mode{})
		if err := runGroupMappingLinkTeam(c, p, "o1", "platform", "Engineering", "", false, true); err != nil {
			t.Fatal(err)
		}
		if c.gmLinked != nil {
			t.Error("a dry run linked the team")
		}
		var res struct {
			DryRun bool `json:"dry_run"`
			Object struct {
				Preview api.TeamLinkPreview `json:"preview"`
			} `json:"object"`
		}
		if err := json.Unmarshal(out.Bytes(), &res); err != nil {
			t.Fatalf("decode %q: %v", out.String(), err)
		}
		if !res.DryRun || len(res.Object.Preview.WouldRemove) != 1 {
			t.Errorf("dry run result = %+v", res)
		}
	})
	t.Run("nothing given and nobody to ask names what to pass", func(t *testing.T) {
		gmNoTTY(t)
		c := gmClient()
		p, _ := gmPrinter()
		err := runGroupMappingLinkTeam(c, p, "o1", "", "", "", false, false)
		if err == nil || !strings.Contains(err.Error(), "--team") || !strings.Contains(err.Error(), "--group or --scim-group") {
			t.Errorf("err = %v", err)
		}
	})
}

func TestGroupMappingUnmapAndReconcile(t *testing.T) {
	c := gmClient()
	p, _ := gmPrinter()
	if err := runGroupMappingUnmap(c, p, orgRef{ID: "m1"}); err != nil {
		t.Fatal(err)
	}
	if c.gmUnmapped != "m1" {
		t.Errorf("deleted %q", c.gmUnmapped)
	}
	if err := runGroupMappingReconcile(c, p, true); err != nil || c.gmReconciled != 0 {
		t.Errorf("a dry run reconciled: %v, %d", err, c.gmReconciled)
	}
	if err := runGroupMappingReconcile(c, p, false); err != nil || c.gmReconciled != 1 {
		t.Errorf("reconcile: %v, %d", err, c.gmReconciled)
	}
	c.err = errBoom
	if err := runGroupMappingReconcile(c, p, false); !errors.Is(err, errBoom) {
		t.Errorf("a failed reconcile: err = %v, want it passed through", err)
	}
}

func TestGroupMappingSettingsCard(t *testing.T) {
	c := gmClient()
	_, out, _ := newTestPrinter("json", Mode{})
	if err := runGroupMappingSettings(c, out, "json"); err != nil {
		t.Fatal(err)
	}
	var got api.GroupMappingSettings
	if err := json.Unmarshal(out.Bytes(), &got); err != nil || got.GroupClaim != "groups" || len(got.Providers) != 1 {
		t.Errorf("settings json = %q (%v)", out.String(), err)
	}
}

func TestGroupMappingSourceSwitchSummary(t *testing.T) {
	group := "Engineering"
	p := &api.GroupSourceSwitchPreview{
		From: "sso_claim", To: "scim",
		Stopping: api.SourceSwitchMappings{
			Teams: []api.SourceSwitchTeam{{TeamName: "platform", Group: &group, SourceKind: "claim", WouldRemove: 9, Emptied: true}},
			Roles: []api.SourceSwitchRole{{Role: "admin", Group: &group, SourceKind: "claim", People: 3}},
		},
		Starting:       api.SourceSwitchMappings{Roles: []api.SourceSwitchRole{{Role: "member", SourceKind: "scim", People: 4}}},
		PeopleTakenOff: 9, TeamsLosingPeople: 1,
	}
	s := sourceSwitchSummary(p)
	for _, want := range []string{
		"Stops applying: 2 mappings on claim groups", "Team platform <- Engineering: emptied (9 people taken off)",
		"Role Admin <- Engineering: 3 people back to their earlier role", "Starts applying: 1 mapping on SCIM groups",
		"Role Member <- a deleted group: applies to 4 people", "Owners stay.",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("summary lacks %q:\n%s", want, s)
		}
	}
	if q := sourceSwitchQuestion(p); q != "Switch and empty 1 team(s)?" {
		t.Errorf("question = %q", q)
	}
	p.To = "none"
	p.Stopping.Teams[0].Emptied = false
	if q := sourceSwitchQuestion(p); q != "Turn off and take 9 people off 1 team(s)?" {
		t.Errorf("question = %q", q)
	}
	if sourceSwitchSummary(&api.GroupSourceSwitchPreview{From: "scim", To: "scim"}) != "" {
		t.Error("an unchanged source has a summary")
	}
}

func TestGroupMappingSetSource_NeedsYesWhenItTakesPeopleOff(t *testing.T) {
	gmNoTTY(t)
	p, _ := gmPrinter()
	c := gmClient()
	c.gmSwitch = &api.GroupSourceSwitchPreview{From: "sso_claim", To: "scim", PeopleTakenOff: 2, TeamsLosingPeople: 1}
	if err := runGroupMappingSetSource(c, p, "scim", "groups", false, false); err == nil || !strings.Contains(err.Error(), "--yes") {
		t.Errorf("err = %v, want a refusal naming --yes", err)
	}
	if c.gmSetSource != [2]string{} {
		t.Errorf("a refused switch sent %v", c.gmSetSource)
	}
	if err := runGroupMappingSetSource(c, p, "scim", "groups", true, false); err != nil {
		t.Fatal(err)
	}
	if c.gmSetSource != [2]string{"scim", "groups"} || c.gmSwitchAsked != "scim" {
		t.Errorf("sent %v after previewing %q", c.gmSetSource, c.gmSwitchAsked)
	}
}

func TestPickSeenClaimValue(t *testing.T) {
	forms := gmForms(t)
	c := gmClient()
	c.gmSeen = []api.ClaimValueSeen{
		{SsoProviderID: "p1", ClaimValue: "ops-oid", LastSeenAt: "t"},
		{SsoProviderID: "p1", ClaimValue: "eng-oid", Mapped: true},
		{SsoProviderID: "p2", ClaimValue: "other"},
	}
	v, err := pickSeenClaimValue(c, "p1")
	if err != nil || v != "ops-oid" || *forms != 1 {
		t.Errorf("v = %q, err = %v, forms = %d", v, err, *forms)
	}
	c.gmSeen = nil
	if v, _ := pickSeenClaimValue(c, "p1"); v != "" || *forms != 1 {
		t.Errorf("nothing to pick still asked: v = %q, forms = %d", v, *forms)
	}
	c.err = errBoom
	if v, err := pickSeenClaimValue(c, "p1"); v != "" || err != nil {
		t.Errorf("an unreadable list: v = %q, err = %v", v, err)
	}
}
