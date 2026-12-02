// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"io"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/spf13/cobra"
)

// `alethia teams members list|add|remove` — a team's roster from the CLI (#8316).
//
// The routes behind these run the SAME write path the console's manage-team dialog runs
// (apps/console/lib/authz/team-membership.ts): the PDP's member:manage_members, then the caller's
// membership role (owners and admins), the person's active membership, and the team's org. So a
// refusal printed here is the console's refusal, in the console's words.
//
// Both values are named, never copied: the team by `--team <name>` (or picked), the person by
// `--email` (or picked). A person is addressed by their USER id on the wire — the id a grant's
// principal carries — which is why the positional is `[user_id]` and not the member id that
// `members remove` takes.

// govKindTeamMember is the `kind` of a roster change's result.
const govKindTeamMember = "team_member"

var teamsMembersCmd = &cobra.Command{
	Use:     "members",
	Aliases: []string{"member"},
	Short:   "Manage who is on a team",
	Long: `List, add and remove the people on a team of the active organization.

Everyone on a team gets what the team's grants give. Adding or removing someone changes nothing
else about their organization membership or role.`,
}

// The selector flags. Each is reset between test runs by hygCliConfirmResetFlags' flag walk.
var (
	teamsMembersListTeam   string
	teamsMembersAddTeam    string
	teamsMembersAddEmail   string
	teamsMembersRemoveTeam string
	teamsMembersRemoveMail string
	teamsMembersRemoveYes  bool
)

var teamsMembersListCmd = &cobra.Command{
	Use:   "list",
	Short: "List the people on a team",
	Long: `List the people on one team of the active organization: user id, email and name.

Name the team with --team; with none on a terminal, pick from the org's teams.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		if err := runTeamsMembersListCmd(cmd); err != nil {
			fail(governanceError(err))
		}
	},
}

var teamMemberListColumns = []string{"User ID", "Email", "Name"}

// teamMemberListView is how `teams members list` is drawn.
var teamMemberListView = listView[api.TeamMember]{
	Spinner: "Fetching team members...",
	Title:   "team members",
	Empty:   "Nobody is on this team. Add someone with `alethia teams members add`.",
	Columns: teamMemberListColumns,
	Rows:    teamMemberRows,
}

// teamMemberRows projects a roster into table rows for outFmt: a missing name is a dash for a
// person and an empty cell for csv. The user id is there for `-o json`/`-o csv`; a person never
// copies it, because add and remove take --email.
func teamMemberRows(members []api.TeamMember, outFmt string) [][]string {
	rows := make([][]string, len(members))
	for i, m := range members {
		rows[i] = []string{m.UserID, m.Email, ui.Cell(outFmt, m.Name, ui.OrDash(m.Name))}
	}
	return rows
}

// runTeamsMembersListCmd is `teams members list`: it resolves the team and lists who is on it.
func runTeamsMembersListCmd(cmd *cobra.Command) error {
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	orgID, err := currentOrgID()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	team, err := resolveTeamFlag(teamMembersListTeamSpec, teamsMembersListTeam, teamChoices(client, orgID))
	if err != nil {
		return err
	}
	announceResolvedChoice(team.Summary, "Listing")
	return runListCommand(cmd, teamMemberListView, func() ([]api.TeamMember, error) {
		return client.ListTeamMembers(orgID, team.ID)
	})
}

// runTeamsMembersList fetches and renders one team's roster (the non-interactive path, for tests).
func runTeamsMembersList(c apiClient, out io.Writer, format, orgID, teamID string) error {
	members, err := c.ListTeamMembers(orgID, teamID)
	if err != nil {
		return governanceError(err)
	}
	return renderList(out, format, teamMemberListView, members)
}

var teamsMembersAddCmd = &cobra.Command{
	Use:   "add [user_id]",
	Short: "Add a member of the organization to a team",
	Long: `Add an active member of the organization to a team. They get what the team's grants give.

Name the team with --team and the person with --email; with either missing on a terminal, pick
from the list. Adding someone already on the team changes nothing and says so. --dry-run names
who would be added and sends nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runTeamsMembersAddCmd(cmd, args); err != nil {
			fail(governanceError(err))
		}
	},
}

// runTeamsMembersAddCmd is `teams members add`: team first, then the person, then the write.
func runTeamsMembersAddCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	orgID, err := currentOrgID()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	team, err := resolveTeamFlag(teamMembersAddTeamSpec, teamsMembersAddTeam, teamChoices(client, orgID))
	if err != nil {
		return err
	}
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	// The picker offers only who CAN be added; a named --email is looked up among every active
	// member, so naming someone already on the team reaches the route and is answered "already on".
	person, err := resolveOrgChoice(teamMembersAddPersonSpec, id, teamsMembersAddEmail,
		addableTeamMemberChoices(client, orgID, team.ID, strings.TrimSpace(teamsMembersAddEmail) == ""))
	if err != nil {
		return err
	}
	return runTeamsMembersAdd(client, p, orgID, team, person, cmdmeta.DryRunRequested(cmd))
}

// teamMemberRequest is the request a roster change sends, as a dry run reports it.
type teamMemberRequest struct {
	Organization string `json:"organization"`
	Team         string `json:"team"`
	UserID       string `json:"user_id"`
}

// runTeamsMembersAdd puts person on team, or with dryRun reports that it would.
func runTeamsMembersAdd(c apiClient, p *Printer, orgID string, team, person orgRef, dryRun bool) error {
	teamLabel, personLabel := orgRefLabel(team), orgRefLabel(person)
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: person.ID, Kind: govKindTeamMember, Action: ResultCreated,
			Object: plannedRequest{Request: teamMemberRequest{Organization: orgID, Team: team.ID, UserID: person.ID}},
		}, "Would add "+personLabel+" to team "+teamLabel)
	}
	member, added, err := c.AddTeamMember(orgID, team.ID, person.ID)
	if err != nil {
		return notFoundHint(err, teamMembersAddPersonSpec.ListCmd)
	}
	if member == nil {
		return errNoRecord("team member")
	}
	if member.Email != "" {
		personLabel = member.Email
	}
	if !added {
		return printChange(p, MutationResult{ID: member.UserID, Kind: govKindTeamMember, Action: ResultUnchanged, Object: member},
			personLabel+" is already on team "+teamLabel)
	}
	return printChange(p, MutationResult{ID: member.UserID, Kind: govKindTeamMember, Action: ResultCreated, Object: member},
		"Added "+personLabel+" to team "+teamLabel)
}

var teamsMembersRemoveCmd = &cobra.Command{
	Use:   "remove [user_id]",
	Short: "Remove someone from a team",
	Long: `Remove someone from a team. They stay in the organization with their role, and lose what
the team's grants gave them.

Name the team with --team and the person with --email; with either missing on a terminal, pick
from the list. You confirm by typing their email. With nobody to ask, pass --yes. --dry-run
names who would be removed and removes nobody.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runTeamsMembersRemoveCmd(cmd, args); err != nil {
			fail(governanceError(err))
		}
	},
}

// runTeamsMembersRemoveCmd is `teams members remove`: team, then the person on it, a confirmation
// by their email, then the write.
func runTeamsMembersRemoveCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	orgID, err := currentOrgID()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	team, err := resolveTeamFlag(teamMembersRemoveTeamSpec, teamsMembersRemoveTeam, teamChoices(client, orgID))
	if err != nil {
		return err
	}
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	choices := teamRosterChoices(client, orgID, team.ID)
	person, err := resolveOrgChoice(teamMembersRemovePersonSpec, id, teamsMembersRemoveMail, choices)
	if err != nil {
		return err
	}
	if cmdmeta.DryRunRequested(cmd) {
		return printDryRun(p, teamMemberRemoval(person),
			"Would remove "+orgRefLabel(person)+" from team "+orgRefLabel(team))
	}
	announceResolvedChoice(person.Summary, "Removing")
	ok, err := confirmChangeByName(teamsMembersRemoveYes,
		"alethia teams members remove "+shellQuote(person.ID)+" --team "+shellQuote(teamFlagValue(team)),
		"Remove them from "+orgRefLabel(team)+"?",
		"They lose what the team's grants gave them; their organization membership stays.",
		func() string { return learnOrgRefName(&person, choices) })
	if err != nil || !ok {
		return err
	}
	return runTeamsMembersRemove(client, p, orgID, team, person)
}

// teamFlagValue is what to pass as --team to name team again: its name when known, else its id.
func teamFlagValue(team orgRef) string {
	if team.Name != "" {
		return team.Name
	}
	return team.ID
}

// teamMemberRemoval is the result of taking person off a team.
func teamMemberRemoval(person orgRef) MutationResult {
	return MutationResult{
		ID: person.ID, Kind: govKindTeamMember, Action: ResultDeleted,
		Object: removedRecord{ID: person.ID, Name: person.Name},
	}
}

// runTeamsMembersRemove takes person off team.
func runTeamsMembersRemove(c apiClient, p *Printer, orgID string, team, person orgRef) error {
	if err := c.RemoveTeamMember(orgID, team.ID, person.ID); err != nil {
		return notFoundHint(err, "alethia teams members list --team "+shellQuote(teamFlagValue(team)))
	}
	return printChange(p, teamMemberRemoval(person),
		"Removed "+orgRefLabel(person)+" from team "+orgRefLabel(team))
}

// ── resolving the team from a flag, and the person from a roster ────────────────────────────────

// resolveTeamFlag answers "which team" from --team (a name, or an id) or the picker.
//
// The team is a FLAG here and not the positional `teams delete` takes, because the positional is
// the person: a roster command acts on one person of one team, and only one of the two can be
// positional. With no --team and nobody to ask, the refusal names --team.
func resolveTeamFlag(spec orgPickSpec, value string, list func() ([]orgChoice, error)) (orgRef, error) {
	value = strings.TrimSpace(value)
	if value == "" && requireInteractiveForm() != nil {
		return orgRef{}, refuseNoForm(spec.Field)
	}
	choices, err := list()
	if err != nil {
		return orgRef{}, err
	}
	if len(choices) == 0 {
		return orgRef{}, spec.notFound("%s", spec.Empty)
	}
	if value == "" {
		return pickOrgChoice(spec, choices)
	}
	for _, c := range choices {
		if c.ID == value || c.matches(value) {
			return orgRef{ID: c.ID, Summary: c.Label, Name: c.name()}, nil
		}
	}
	return orgRef{}, spec.notFound("no %s named %q (have: %s)", spec.Noun, value, orgChoiceKeys(choices))
}

// teamRosterLister is the slice of the client the roster pickers read.
type teamRosterLister interface {
	memberLister
	ListTeamMembers(orgID, teamID string) ([]api.TeamMember, error)
}

// teamMemberLabel renders one person on a team as "Ada Lovelace · ada@example.com".
func teamMemberLabel(m api.TeamMember) string {
	return ui.OrDash(m.Name) + " " + ui.SymbolBullet + " " + m.Email
}

// teamRosterChoices lists the people on team teamID, addressable by email, by USER id.
func teamRosterChoices(c teamRosterLister, orgID, teamID string) func() ([]orgChoice, error) {
	return func() ([]orgChoice, error) {
		members, err := c.ListTeamMembers(orgID, teamID)
		if err != nil {
			return nil, err
		}
		out := make([]orgChoice, len(members))
		for i, m := range members {
			out[i] = orgChoice{ID: m.UserID, Label: teamMemberLabel(m), Keys: []string{m.Email}}
		}
		return out, nil
	}
}

// addableTeamMemberChoices lists the organization's ACTIVE members, addressable by email, by USER id.
//
// Only active members, because the route refuses anyone else for certain (the provable-subset rule:
// the CLI may withhold only what the server would refuse). With excludeOnTeam — the picker — the
// people already on the team are left out too, since choosing one would change nothing.
func addableTeamMemberChoices(c teamRosterLister, orgID, teamID string, excludeOnTeam bool) func() ([]orgChoice, error) {
	return func() ([]orgChoice, error) {
		members, err := c.ListMembers(orgID)
		if err != nil {
			return nil, err
		}
		onTeam := map[string]bool{}
		if excludeOnTeam {
			roster, err := c.ListTeamMembers(orgID, teamID)
			if err != nil {
				return nil, err
			}
			for _, m := range roster {
				onTeam[m.UserID] = true
			}
		}
		var out []orgChoice
		for _, m := range members {
			if m.Status != "active" || onTeam[m.UserID] {
				continue
			}
			out = append(out, orgChoice{ID: m.UserID, Label: memberLabel(m), Keys: []string{m.Email}})
		}
		return out, nil
	}
}

// The pick specs, built from orgFields so the picker, the refusal and the docs read one wording.
var (
	teamMembersListTeamSpec = orgPickSpec{
		Field:   mustOrgField("alethia teams members list", orgFieldKeyTeam),
		Noun:    "team",
		ListCmd: "alethia teams list",
		Empty:   "this organization has no teams",
	}
	teamMembersAddTeamSpec = orgPickSpec{
		Field:   mustOrgField("alethia teams members add", orgFieldKeyTeam),
		Noun:    "team",
		ListCmd: "alethia teams list",
		Empty:   "this organization has no teams",
	}
	teamMembersAddPersonSpec = orgPickSpec{
		Field:   mustOrgField("alethia teams members add", orgFieldKeyMember),
		Noun:    "member",
		ListCmd: "alethia members list",
		Empty:   "no active member of this organization is left to add to this team",
	}
	teamMembersRemoveTeamSpec = orgPickSpec{
		Field:   mustOrgField("alethia teams members remove", orgFieldKeyTeam),
		Noun:    "team",
		ListCmd: "alethia teams list",
		Empty:   "this organization has no teams",
	}
	teamMembersRemovePersonSpec = orgPickSpec{
		Field:   mustOrgField("alethia teams members remove", orgFieldKeyMember),
		Noun:    "team member",
		ListCmd: "alethia teams members list",
		Empty:   "nobody is on this team",
	}
)

func init() {
	addYesFlag(teamsMembersRemoveCmd, &teamsMembersRemoveYes)
	teamsMembersListCmd.Flags().StringVar(&teamsMembersListTeam, "team", "",
		"The team whose members to list, by name")
	teamsMembersAddCmd.Flags().StringVar(&teamsMembersAddTeam, "team", "",
		"The team to add them to, by name")
	teamsMembersAddCmd.Flags().StringVar(&teamsMembersAddEmail, "email", "",
		"Add the member with this email, instead of naming a user id")
	teamsMembersRemoveCmd.Flags().StringVar(&teamsMembersRemoveTeam, "team", "",
		"The team to remove them from, by name")
	teamsMembersRemoveCmd.Flags().StringVar(&teamsMembersRemoveMail, "email", "",
		"Remove the person with this email, instead of naming a user id")
	teamsMembersCmd.AddCommand(teamsMembersListCmd)
	teamsMembersCmd.AddCommand(teamsMembersAddCmd)
	teamsMembersCmd.AddCommand(teamsMembersRemoveCmd)
	teamsCmd.AddCommand(teamsMembersCmd)
}
