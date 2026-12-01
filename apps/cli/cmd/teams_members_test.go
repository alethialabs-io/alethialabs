// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"bytes"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
)

// `teams members list|add|remove` (#8316). The property these hold beyond "it calls the route":
// the person is sent by USER id — the id the shared roster write path and a grant's principal both
// take — never by the member id `members remove` uses; the picker offers only who the route could
// accept; and a scripted caller is told which flag to pass.

// rosterTestTeams is one team the --team resolver can find by name or id.
func rosterTestTeams() func() ([]orgChoice, error) {
	return func() ([]orgChoice, error) {
		return []orgChoice{{ID: "t1", Label: "platform · 2 members", Keys: []string{"platform"}}}, nil
	}
}

func TestResolveTeamFlag_ByNameOrID(t *testing.T) {
	for _, v := range []string{"platform", "PLATFORM", " t1 "} {
		ref, err := resolveTeamFlag(teamMembersAddTeamSpec, v, rosterTestTeams())
		if err != nil || ref.ID != "t1" || ref.Name != "platform" {
			t.Errorf("--team %q: got %+v, %v", v, ref, err)
		}
	}
}

func TestResolveTeamFlag_UnknownNameListsWhatThereIs(t *testing.T) {
	_, err := resolveTeamFlag(teamMembersAddTeamSpec, "nope", rosterTestTeams())
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeNotFound {
		t.Fatalf("err = %v, want not-found", err)
	}
	if !strings.Contains(err.Error(), `no team named "nope" (have: platform)`) {
		t.Errorf("refusal = %q", err.Error())
	}
}

func TestResolveTeamFlag_NoTeamAndNoFormNamesTheFlag(t *testing.T) {
	withNoInput(t, true)
	called := false
	_, err := resolveTeamFlag(teamMembersAddTeamSpec, "", func() ([]orgChoice, error) {
		called = true
		return nil, nil
	})
	var ce *clierr.Error
	if !errors.As(err, &ce) || ce.Code != clierr.CodeInputRequired || !strings.Contains(err.Error(), "--team") {
		t.Fatalf("err = %v, want an input-required refusal naming --team", err)
	}
	if called {
		t.Error("the team list was fetched although nothing could be picked from it")
	}
}

func TestResolveTeamFlag_EmptyOrgAndListError(t *testing.T) {
	_, err := resolveTeamFlag(teamMembersAddTeamSpec, "platform", func() ([]orgChoice, error) { return nil, nil })
	if err == nil || !strings.Contains(err.Error(), "this organization has no teams") {
		t.Errorf("empty org: err = %v", err)
	}
	_, err = resolveTeamFlag(teamMembersAddTeamSpec, "platform", func() ([]orgChoice, error) { return nil, errBoom })
	if !errors.Is(err, errBoom) {
		t.Errorf("list error: err = %v, want it passed through", err)
	}
}

func TestResolveTeamFlag_PicksOnATerminal(t *testing.T) {
	projTTY(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	asked := 0
	runHuhForm = func(...*huh.Group) error { asked++; return nil }
	ref, err := resolveTeamFlag(teamMembersAddTeamSpec, "", rosterTestTeams())
	if err != nil || ref.ID != "t1" || asked != 1 {
		t.Errorf("got %+v, %v after %d form(s)", ref, err, asked)
	}
}

func TestAddableTeamMemberChoices_OnlyActiveAndNotOnTheTeam(t *testing.T) {
	f := &fakeClient{
		members: []api.Member{
			{ID: "m1", UserID: "u1", Email: "ada@example.com", Status: "active"},
			{ID: "m2", UserID: "u2", Email: "bob@example.com", Status: "suspended"},
			{ID: "m3", UserID: "u3", Email: "cy@example.com", Status: "active"},
		},
		teamMembers: []api.TeamMember{{UserID: "u3", Email: "cy@example.com"}},
	}
	keys := func(cs []orgChoice) []string {
		var out []string
		for _, c := range cs {
			out = append(out, c.ID+"="+c.name())
		}
		return out
	}
	picker, err := addableTeamMemberChoices(f, "o1", "t1", true)()
	if err != nil {
		t.Fatal(err)
	}
	if got := keys(picker); !reflect.DeepEqual(got, []string{"u1=ada@example.com"}) {
		t.Errorf("picker offers %v; a suspended member and one already on the team cannot be added", got)
	}
	named, err := addableTeamMemberChoices(f, "o1", "t1", false)()
	if err != nil {
		t.Fatal(err)
	}
	if got := keys(named); !reflect.DeepEqual(got, []string{"u1=ada@example.com", "u3=cy@example.com"}) {
		t.Errorf("a named --email looks among %v, want every active member", got)
	}
}

func TestAddableTeamMemberChoices_Errors(t *testing.T) {
	if _, err := addableTeamMemberChoices(&fakeClient{err: errBoom}, "o1", "t1", true)(); !errors.Is(err, errBoom) {
		t.Errorf("members error: %v", err)
	}
	// The roster read failing is reported too, not taken as "nobody is on the team".
	f := &rosterErrClient{fakeClient: &fakeClient{members: []api.Member{{UserID: "u1", Status: "active"}}}}
	if _, err := addableTeamMemberChoices(f, "o1", "t1", true)(); !errors.Is(err, errBoom) {
		t.Errorf("roster error: %v", err)
	}
}

// rosterErrClient fails the roster read alone.
type rosterErrClient struct{ *fakeClient }

// ListTeamMembers always fails.
func (rosterErrClient) ListTeamMembers(string, string) ([]api.TeamMember, error) { return nil, errBoom }

func TestTeamRosterChoices_ByUserIdAndEmail(t *testing.T) {
	f := &fakeClient{teamMembers: []api.TeamMember{{UserID: "u1", Email: "ada@example.com", Name: "Ada"}}}
	cs, err := teamRosterChoices(f, "o1", "t1")()
	if err != nil || len(cs) != 1 || cs[0].ID != "u1" || !cs[0].matches("ADA@example.com") {
		t.Fatalf("got %+v, %v", cs, err)
	}
	if !strings.Contains(cs[0].Label, "Ada") || !strings.Contains(cs[0].Label, "ada@example.com") {
		t.Errorf("label = %q", cs[0].Label)
	}
	if _, err := teamRosterChoices(&fakeClient{err: errBoom}, "o1", "t1")(); !errors.Is(err, errBoom) {
		t.Errorf("err = %v", err)
	}
}

func TestTeamMemberRows_ADashForAPersonAndNothingForCSV(t *testing.T) {
	members := []api.TeamMember{{UserID: "u1", Email: "ada@example.com"}}
	if got := teamMemberRows(members, ui.FormatTable)[0][2]; got != ui.SymbolDash {
		t.Errorf("table name cell = %q", got)
	}
	if got := teamMemberRows(members, ui.FormatCSV)[0][2]; got != "" {
		t.Errorf("csv name cell = %q, want empty", got)
	}
}

func TestRunTeamsMembersList(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{teamMembers: []api.TeamMember{{UserID: "u1", Email: "ada@example.com", Name: "Ada"}}}
	if err := runTeamsMembersList(f, &buf, "csv", "o1", "t1"); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), "u1,ada@example.com,Ada") {
		t.Errorf("csv = %q", buf.String())
	}
	if err := runTeamsMembersList(&fakeClient{err: errBoom}, &buf, "csv", "o1", "t1"); err == nil {
		t.Error("want the client error")
	}
}

func TestRunTeamsMembersAdd_SendsTheUserId(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{}
	team := orgRef{ID: "t1", Name: "platform"}
	person := orgRef{ID: "u1", Name: "ada@example.com"}
	if err := runTeamsMembersAdd(f, testPrinter(&buf, "table"), "o1", team, person, false); err != nil {
		t.Fatal(err)
	}
	if f.addedTeamMember != [2]string{"t1", "u1"} {
		t.Errorf("sent %v", f.addedTeamMember)
	}
	if !strings.Contains(buf.String(), "Added u1@example.com to team platform") {
		t.Errorf("said %q", buf.String())
	}
}

func TestRunTeamsMembersAdd_AlreadyOnTheTeamIsUnchanged(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{teamMemberExisted: true}
	err := runTeamsMembersAdd(f, testPrinter(&buf, "json"), "o1", orgRef{ID: "t1"}, orgRef{ID: "u1"}, false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(buf.String(), `"action": "unchanged"`) || !strings.Contains(buf.String(), `"kind": "team_member"`) {
		t.Errorf("result = %s", buf.String())
	}
}

func TestRunTeamsMembersAdd_DryRunSendsNothing(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{}
	err := runTeamsMembersAdd(f, testPrinter(&buf, "table"), "o1", orgRef{ID: "t1", Name: "platform"},
		orgRef{ID: "u1", Name: "ada@example.com"}, true)
	if err != nil {
		t.Fatal(err)
	}
	if f.addedTeamMember != [2]string{} {
		t.Errorf("a dry run sent %v", f.addedTeamMember)
	}
	if !strings.Contains(buf.String(), "Would add ada@example.com to team platform") {
		t.Errorf("said %q", buf.String())
	}
}

func TestRunTeamsMembersAdd_ErrorAndNoRecord(t *testing.T) {
	var buf bytes.Buffer
	if err := runTeamsMembersAdd(&fakeClient{err: errBoom}, testPrinter(&buf, "table"), "o1",
		orgRef{ID: "t1"}, orgRef{ID: "u1"}, false); err == nil {
		t.Error("want the client error")
	}
	if err := runTeamsMembersAdd(nilMemberClient{&fakeClient{}}, testPrinter(&buf, "table"), "o1",
		orgRef{ID: "t1"}, orgRef{ID: "u1"}, false); err == nil || !strings.Contains(err.Error(), "team member") {
		t.Errorf("a success with no record: err = %v", err)
	}
}

// nilMemberClient answers an add with success and no record.
type nilMemberClient struct{ *fakeClient }

// AddTeamMember succeeds without a record.
func (nilMemberClient) AddTeamMember(string, string, string) (*api.TeamMember, bool, error) {
	return nil, true, nil
}

func TestRunTeamsMembersRemove(t *testing.T) {
	var buf bytes.Buffer
	f := &fakeClient{}
	team := orgRef{ID: "t1", Name: "platform"}
	if err := runTeamsMembersRemove(f, testPrinter(&buf, "table"), "o1", team, orgRef{ID: "u1", Name: "ada@example.com"}); err != nil {
		t.Fatal(err)
	}
	if f.removedTeamMember != [2]string{"t1", "u1"} {
		t.Errorf("sent %v", f.removedTeamMember)
	}
	if !strings.Contains(buf.String(), "Removed ada@example.com from team platform") {
		t.Errorf("said %q", buf.String())
	}
	if err := runTeamsMembersRemove(&fakeClient{err: errBoom}, testPrinter(&buf, "table"), "o1", team, orgRef{ID: "u1"}); err == nil {
		t.Error("want the client error")
	}
}

func TestTeamFlagValue(t *testing.T) {
	if got := teamFlagValue(orgRef{ID: "t1", Name: "platform"}); got != "platform" {
		t.Errorf("named: %q", got)
	}
	if got := teamFlagValue(orgRef{ID: "t1"}); got != "t1" {
		t.Errorf("unnamed: %q", got)
	}
}

// ── the real command tree ───────────────────────────────────────────────────────────────────────

// TestTeamsMembers_FormPicksTheTeamThenTheMember drives `teams members add` with nothing named on a
// terminal: two pickers, team first, and the posted body carries the USER id.
func TestTeamsMembers_FormPicksTheTeamThenTheMember(t *testing.T) {
	p := orgFormDefaultPayloads()
	p.teamMembers = nil // nobody on the team yet, so Ada is offered
	s, run := orgFormEnv(t, p)
	orgFormInteractive(t)
	prev := runHuhForm
	t.Cleanup(func() { runHuhForm = prev })
	asked := 0
	runHuhForm = func(...*huh.Group) error { asked++; return nil }
	code, out := run("teams", "members", "add", "--output", "json")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	if asked != 2 {
		t.Errorf("asked %d form(s), want the team picker then the member picker", asked)
	}
	path := "/api/cli/orgs/o1/teams/" + orgFormTeamID + "/members"
	if body := s.body(http.MethodPost, path); !strings.Contains(body, orgFormUserID) || strings.Contains(body, orgFormMemberID) {
		t.Errorf("posted %q; want the user id %s and never the member id", body, orgFormUserID)
	}
}

// TestTeamsMembers_NobodyLeftToAdd: when everyone active is already on the team, the picker has
// nothing to offer and says so rather than opening empty.
func TestTeamsMembers_NobodyLeftToAdd(t *testing.T) {
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	orgFormInteractive(t)
	code, out := run("teams", "members", "add", "--team", "platform")
	if code == 0 || !strings.Contains(out, "no active member of this organization is left to add") {
		t.Fatalf("exit %d: %s", code, out)
	}
	if muts := s.mutations(); len(muts) > 0 {
		t.Errorf("changed state: %v", muts)
	}
}

// TestTeamsMembers_RemoveDryRunAndList cover the remaining command arms through the real tree.
func TestTeamsMembers_RemoveDryRunAndList(t *testing.T) {
	// --dry-run is registered from the registry, as main does before it executes.
	applyCommandMeta()
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	code, out := run("teams", "members", "remove", "--team", "platform", "--email", "ada@example.com",
		"--dry-run", "--no-input")
	if code != 0 || !strings.Contains(out, "Would remove ada@example.com from team platform") {
		t.Fatalf("dry run: exit %d: %s", code, out)
	}
	if muts := s.mutations(); len(muts) > 0 {
		t.Errorf("a dry run changed state: %v", muts)
	}
	code, out = run("teams", "members", "list", "--team", "platform", "--output", "csv", "--no-input")
	if code != 0 || !strings.Contains(out, orgFormUserID+",ada@example.com,Ada Lovelace") {
		t.Fatalf("list: exit %d: %s", code, out)
	}
	code, out = run("teams", "members", "add", "--team", "platform", "--email", "ada@example.com",
		"--dry-run", "--no-input")
	if code != 0 || !strings.Contains(out, "Would add ada@example.com to team platform") {
		t.Fatalf("add dry run: exit %d: %s", code, out)
	}
}

// TestTeamsMembers_RemoveUnconfirmedRefusesWithTheCommandToRun: under --no-input without --yes the
// refusal hands back a command that names the team by --team, not an id to go and find.
func TestTeamsMembers_RemoveUnconfirmedRefusesWithTheCommandToRun(t *testing.T) {
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	code, out := run("teams", "members", "remove", "--team", "platform", "--email", "ada@example.com", "--no-input")
	if code != clierr.ExitInputRequired {
		t.Fatalf("exit %d, want %d: %s", code, clierr.ExitInputRequired, out)
	}
	if !strings.Contains(out, "--team platform") {
		t.Errorf("refusal = %q", out)
	}
	if muts := s.mutations(); len(muts) > 0 {
		t.Errorf("changed state: %v", muts)
	}
}

// teamsMembersCommands is each roster command with everything named, so only the precondition under
// test can stop it.
var teamsMembersCommands = [][]string{
	{"teams", "members", "list", "--team", "platform"},
	{"teams", "members", "add", "u1", "--team", "platform"},
	{"teams", "members", "remove", "u1", "--team", "platform", "--yes"},
}

// TestTeamsMembers_NeedASessionAndAnOrg: each command resolves its token, then its org, before it
// reads a flag or touches the control plane.
func TestTeamsMembers_NeedASessionAndAnOrg(t *testing.T) {
	for _, args := range teamsMembersCommands {
		t.Run(strings.Join(args[:3], "_")+"_no_session", func(t *testing.T) {
			_, run := fleetEnv(t, fleetOpts{noCredentials: true})
			fleetDeclineLogin(t)
			if got := run(args...); got != 1 {
				t.Errorf("exit code = %d, want 1", got)
			}
		})
		t.Run(strings.Join(args[:3], "_")+"_no_org", func(t *testing.T) {
			_, run := fleetEnv(t, fleetOpts{noActiveOrg: true})
			if got := run(args...); got != clierr.ExitConflict {
				t.Errorf("exit code = %d, want %d", got, clierr.ExitConflict)
			}
		})
	}
}

// TestTeamsMembers_UnknownNamesAreRefusedBeforeAnyWrite: a --team or an --email that names nothing
// is a not-found that lists what there is, and nothing is written.
func TestTeamsMembers_UnknownNamesAreRefusedBeforeAnyWrite(t *testing.T) {
	cases := []struct {
		args []string
		want string
	}{
		{[]string{"teams", "members", "list", "--team", "nope"}, `no team named "nope"`},
		{[]string{"teams", "members", "add", "--team", "nope", "--email", "ada@example.com"}, `no team named "nope"`},
		{[]string{"teams", "members", "remove", "--team", "nope", "--email", "ada@example.com", "--yes"}, `no team named "nope"`},
		{[]string{"teams", "members", "add", "--team", "platform", "--email", "zed@example.com"}, `no member named "zed@example.com"`},
		{[]string{"teams", "members", "remove", "--team", "platform", "--email", "zed@example.com", "--yes"}, `no team member named "zed@example.com"`},
	}
	for _, tc := range cases {
		t.Run(strings.Join(tc.args, " "), func(t *testing.T) {
			s, run := orgFormEnv(t, orgFormDefaultPayloads())
			code, out := run(append(append([]string{}, tc.args...), "--no-input")...)
			if code != clierr.ExitNotFound || !strings.Contains(out, tc.want) {
				t.Fatalf("exit %d, want %d naming %q: %s", code, clierr.ExitNotFound, tc.want, out)
			}
			if muts := s.mutations(); len(muts) > 0 {
				t.Errorf("changed state: %v", muts)
			}
		})
	}
}

// TestTeamsMembers_ADeclinedRemovalIsAQuietNoOp: on a terminal, answering no removes nobody and is
// not an error.
func TestTeamsMembers_ADeclinedRemovalIsAQuietNoOp(t *testing.T) {
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	orgFormInteractive(t)
	prev, prevTyped := confirm, confirmTypedName
	confirm = func(string, string) bool { return false }
	confirmTypedName = func(string, string, string) bool { return false }
	t.Cleanup(func() { confirm, confirmTypedName = prev, prevTyped })
	code, out := run("teams", "members", "remove", "--team", "platform", "--email", "ada@example.com")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	if muts := s.mutations(); len(muts) > 0 {
		t.Errorf("a declined removal changed state: %v", muts)
	}
}

// TestTeamsMembers_APositionalUserIdIsSentAsGiven: an id the caller already has needs no lookup.
func TestTeamsMembers_APositionalUserIdIsSentAsGiven(t *testing.T) {
	s, run := orgFormEnv(t, orgFormDefaultPayloads())
	code, out := run("teams", "members", "add", orgFormUserID, "--team", "platform", "--no-input", "--output", "json")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out)
	}
	path := "/api/cli/orgs/o1/teams/" + orgFormTeamID + "/members"
	if body := s.body(http.MethodPost, path); !strings.Contains(body, orgFormUserID) {
		t.Errorf("posted %q", body)
	}
	if s.saw(http.MethodGet, "/api/cli/orgs/o1/members") {
		t.Error("the org's members were fetched although the user id was given")
	}
}
