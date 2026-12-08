// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia sso groups mappings list|add-role|link-team|delete` (#8658): what each group grants.

// The member roles a mapping may grant, as the route spells them. Never owner.
var mappedMemberRoles = []string{"admin", "member"}

// gmAddRoleFlags are `sso groups mappings add-role`'s flag values.
var gmAddRoleFlags struct {
	Group, ScimGroup, Role string
}

// gmLinkTeamFlags are `sso groups mappings link-team`'s flag values.
var gmLinkTeamFlags struct {
	Team, Group, ScimGroup string
	Yes                    bool
}

// gmUnmapFlags are `sso groups mappings delete`'s flag values.
var gmUnmapFlags struct {
	Yes bool
}

var ssoGroupsMappingsListCmd = &cobra.Command{
	Use:   "list",
	Short: "List group mappings",
	Long: `List the organization's group mappings, oldest first: the group each one reads (a claim group
or a SCIM group) and the team it links or the member role it gives.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		if err := runListCommand(cmd, groupMappingListView, client.ListGroupMappings); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// groupMappingListView is how `sso groups mappings list` is drawn.
var groupMappingListView = listView[api.GroupMapping]{
	Spinner: "Fetching group mappings...",
	Title:   "group mappings",
	Empty:   "No group mappings. Add one with `alethia sso groups mappings add-role` or `link-team`.",
	Columns: []string{"Group", "Source", "Grants", "ID"},
	Rows: func(mappings []api.GroupMapping, _ string) [][]string {
		rows := make([][]string, len(mappings))
		for i, m := range mappings {
			rows[i] = []string{groupMappingSourceName(m), m.SourceKind, groupMappingGrant(m), m.ID}
		}
		return rows
	},
}

// groupMappingSourceName is the group a mapping reads, by its label or name.
func groupMappingSourceName(m api.GroupMapping) string {
	if m.SourceName != nil && *m.SourceName != "" {
		return *m.SourceName
	}
	return m.SourceID
}

// groupMappingGrant is what a mapping gives: "team platform" or "role admin".
func groupMappingGrant(m api.GroupMapping) string {
	if m.TargetKind == "team" {
		name := ""
		if m.TeamName != nil {
			name = *m.TeamName
		}
		return "team " + ui.OrDash(name)
	}
	role := ""
	if m.Role != nil {
		role = *m.Role
	}
	return "role " + ui.OrDash(role)
}

// ── which group ─────────────────────────────────────────────────────────────────────────────────

// scimGroupChoices lists the SCIM groups, addressable by their name.
func scimGroupChoices(c groupMappingClient) func() ([]orgChoice, error) {
	return func() ([]orgChoice, error) {
		groups, err := c.ListGroupMappingScimGroups()
		if err != nil {
			return nil, err
		}
		out := make([]orgChoice, len(groups))
		for i, g := range groups {
			out[i] = orgChoice{ID: g.ID, Label: g.DisplayName + " " + ui.SymbolBullet + " SCIM", Keys: []string{g.DisplayName}}
		}
		return out, nil
	}
}

// groupPick is a resolved group: the source a mapping reads, and what to call it in a sentence.
type groupPick struct {
	Source api.GroupMappingSource
	Name   string
}

// resolveMappingSource answers which group a mapping reads: --group (a claim group), --scim-group,
// or, with neither on a terminal, a pick over both kinds. Naming both is refused.
func resolveMappingSource(c groupMappingClient, command, group, scimGroup string) (groupPick, error) {
	group, scimGroup = strings.TrimSpace(group), strings.TrimSpace(scimGroup)
	claimSpec := claimGroupPickSpec(command)
	scimSpec := orgPickSpec{
		Field:   mustOrgField(command, gmKeyScimGroup),
		Noun:    "SCIM group",
		ListCmd: "alethia sso groups scim-groups",
		Empty:   "the identity provider has pushed no SCIM groups for this organization",
	}
	switch {
	case group != "" && scimGroup != "":
		return groupPick{}, errBothGroups
	case group != "":
		ref, err := resolveTeamFlag(claimSpec, group, claimGroupChoices(c))
		if err != nil {
			return groupPick{}, err
		}
		return groupPick{Source: api.GroupMappingSource{ClaimGroupID: ref.ID}, Name: orgRefLabel(ref)}, nil
	case scimGroup != "":
		ref, err := resolveTeamFlag(scimSpec, scimGroup, scimGroupChoices(c))
		if err != nil {
			return groupPick{}, err
		}
		return groupPick{Source: api.GroupMappingSource{ScimGroupID: ref.ID}, Name: orgRefLabel(ref)}, nil
	}
	claims, err := claimGroupChoices(c)()
	if err != nil {
		return groupPick{}, err
	}
	scim, err := scimGroupChoices(c)()
	if err != nil {
		return groupPick{}, err
	}
	all := append(append([]orgChoice{}, claims...), scim...)
	if len(all) == 0 {
		return groupPick{}, claimSpec.notFound("%s", "this organization has no claim groups and no SCIM groups; add a claim group with `alethia sso groups create`")
	}
	ref, err := pickOrgChoice(claimSpec, all)
	if err != nil {
		return groupPick{}, err
	}
	for _, s := range scim {
		if s.ID == ref.ID {
			return groupPick{Source: api.GroupMappingSource{ScimGroupID: ref.ID}, Name: orgRefLabel(ref)}, nil
		}
	}
	return groupPick{Source: api.GroupMappingSource{ClaimGroupID: ref.ID}, Name: orgRefLabel(ref)}, nil
}

// noGroupRefusal is the refusal for a mapping command given no group with nobody to ask.
func noGroupRefusal(missing ...string) error {
	return refusal(clierr.CodeInputRequired, "alethia sso groups list",
		"interactive prompts are unavailable (--no-input, or stdin is not a terminal, "+
			"or the stream a prompt draws on is redirected): pass %s", strings.Join(missing, " and "))
}

// ── add-role ────────────────────────────────────────────────────────────────────────────────────

var ssoGroupsAddRoleCmd = &cobra.Command{
	Use:   "add-role",
	Short: "Map a group to a member role",
	Long: `Give the members of a group a member role: admin or member, never owner. Name the group with
--group (a claim group's label or value) or --scim-group (a SCIM group's name). Every active
member is then reconciled, so the group's members hold the role at once; an owner is never
changed. Omit anything on a terminal and you are asked for it. --dry-run sends nothing.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		f := gmAddRoleFlags
		if err := runGroupMappingAddRole(client, resultPrinter(cmd), f.Group, f.ScimGroup, f.Role, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// roleMappingRequest is the request `add-role` sends, as a dry run reports it.
type roleMappingRequest struct {
	api.GroupMappingSource
	Role string `json:"role"`
}

// runGroupMappingAddRole resolves the group and the role, then maps one to the other.
func runGroupMappingAddRole(c groupMappingClient, p *Printer, group, scimGroup, role string, dryRun bool) error {
	role = strings.TrimSpace(role)
	if role != "" {
		canonical, err := canonicalOneOf("role", role, mappedMemberRoles)
		if err != nil {
			return err
		}
		role = canonical
	}
	if !canPromptForm() {
		var missing []string
		if strings.TrimSpace(group) == "" && strings.TrimSpace(scimGroup) == "" {
			missing = append(missing, "--group or --scim-group")
		}
		if role == "" {
			missing = append(missing, "--role")
		}
		if len(missing) > 0 {
			return noGroupRefusal(missing...)
		}
	}
	pick, err := resolveMappingSource(c, gmCmdAddRole, group, scimGroup)
	if err != nil {
		return err
	}
	if role == "" {
		f := mustOrgField(gmCmdAddRole, gmKeyRole)
		role = "member"
		if err := runHuhForm(huh.NewGroup(
			huh.NewSelect[string]().Title(f.Title).Description(f.Description).
				Options(huh.NewOption("member", "member"), huh.NewOption("admin", "admin")).Value(&role),
		)); err != nil {
			return err
		}
	}
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: pick.Name, Kind: govKindGroupMapping, Action: ResultCreated,
			Object: plannedRequest{Request: roleMappingRequest{GroupMappingSource: pick.Source, Role: role}},
		}, fmt.Sprintf("Would give the members of %s the %s role", pick.Name, role))
	}
	var created *api.GroupMappingCreated
	runSpinner("Mapping the group...", func() { created, err = c.CreateRoleMapping(pick.Source, role) })
	if err != nil {
		return err
	}
	if created == nil {
		return errNoRecord("group mapping")
	}
	return printChange(p, MutationResult{ID: created.Mapping.ID, Kind: govKindGroupMapping, Action: ResultCreated, Object: created},
		fmt.Sprintf("Mapped %s to the %s role. %s", pick.Name, role, reconcileSentence(created.Reconciled)))
}

// ── link-team ───────────────────────────────────────────────────────────────────────────────────

var ssoGroupsLinkTeamCmd = &cobra.Command{
	Use:   "link-team",
	Short: "Link a team to a group",
	Long: `Link a team to a group, so the team follows the group: its members join the team and people not
in the group leave it. Owners are never moved. A team follows at most one group.

The link is previewed first: who would be taken off the team and who put on it. When anyone would
be taken off, you confirm; with nobody to ask, pass --yes. --dry-run prints the preview and
changes nothing. If the team's members change between the preview and the link, the link is
refused; run the command again.

Name the team with --team (its name) and the group with --group (a claim group's label or value)
or --scim-group (a SCIM group's name); omit them on a terminal and you pick.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		orgID, err := currentOrgID()
		if err != nil {
			fail(err)
		}
		f := gmLinkTeamFlags
		if err := runGroupMappingLinkTeam(client, resultPrinter(cmd), orgID, f.Team, f.Group, f.ScimGroup, f.Yes, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// linkTeamClient is what `link-team` calls: the group mappings, and the teams to pick from.
type linkTeamClient interface {
	groupMappingClient
	teamLister
}

// teamLinkPlan is a dry run's object: the link it would make, and the preview of it.
type teamLinkPlan struct {
	TeamID  string                 `json:"team_id"`
	Source  api.GroupMappingSource `json:"source"`
	Preview *api.TeamLinkPreview   `json:"preview"`
}

// runGroupMappingLinkTeam resolves the team and the group, previews the link, confirms the removals
// it would make, and links them.
func runGroupMappingLinkTeam(c linkTeamClient, p *Printer, orgID, team, group, scimGroup string, yes, dryRun bool) error {
	if !canPromptForm() {
		var missing []string
		if strings.TrimSpace(team) == "" {
			missing = append(missing, "--team")
		}
		if strings.TrimSpace(group) == "" && strings.TrimSpace(scimGroup) == "" {
			missing = append(missing, "--group or --scim-group")
		}
		if len(missing) > 0 {
			return noGroupRefusal(missing...)
		}
	}
	teamSpec := orgPickSpec{
		Field:   mustOrgField(gmCmdLinkTeam, gmKeyTeam),
		Noun:    "team",
		ListCmd: "alethia teams list",
		Empty:   "this organization has no teams; create one with `alethia teams create`",
	}
	teamRef, err := resolveTeamFlag(teamSpec, team, teamChoices(c, orgID))
	if err != nil {
		return err
	}
	pick, err := resolveMappingSource(c, gmCmdLinkTeam, group, scimGroup)
	if err != nil {
		return err
	}
	var preview *api.TeamLinkPreview
	runSpinner("Previewing the link...", func() { preview, err = c.PreviewTeamLink(teamRef.ID, pick.Source) })
	if err != nil {
		return err
	}
	if preview == nil {
		return errNoRecord("preview")
	}
	if preview.AlreadyLinked {
		return refusal(clierr.CodeConflict, "alethia sso groups mappings list",
			"team %s is already linked to a group; delete that mapping first", orgRefLabel(teamRef))
	}
	summary := teamLinkSummary(orgRefLabel(teamRef), pick.Name, preview)
	if warning := emptyGroupWarning(orgRefLabel(teamRef), pick, preview); warning != "" {
		p.Warn(warning)
	}
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: teamRef.ID, Kind: govKindGroupMapping, Action: ResultCreated,
			Object: teamLinkPlan{TeamID: teamRef.ID, Source: pick.Source, Preview: preview},
		}, "Would link: "+summary)
	}
	removals := make([]string, len(preview.WouldRemove))
	for i, person := range preview.WouldRemove {
		removals[i] = person.UserID
	}
	if len(removals) > 0 {
		ok, err := confirmChange(yes, "alethia sso groups mappings link-team --team "+shellQuote(orgRefLabel(teamRef))+" "+
			groupFlagFor(pick)+" --yes", "Link this team?", summary)
		if err != nil || !ok {
			return err
		}
	}
	var linked *api.TeamLinkResult
	runSpinner("Linking the team...", func() { linked, err = c.LinkTeamToGroup(teamRef.ID, pick.Source, removals) })
	if err != nil {
		return err
	}
	if linked == nil {
		return errNoRecord("team link")
	}
	return printChange(p, MutationResult{ID: linked.Mapping.ID, Kind: govKindGroupMapping, Action: ResultCreated, Object: linked},
		fmt.Sprintf("Linked team %s to %s; %d person(s) taken off the team. %s",
			orgRefLabel(teamRef), pick.Name, linked.Removed, reconcileSentence(linked.Reconciled)))
}

// emptyGroupWarning is the console's warning for a link to a group nobody is in yet, or "". It warns
// only: linking such a group is allowed, and takes everyone but owners off the team.
func emptyGroupWarning(team string, pick groupPick, preview *api.TeamLinkPreview) string {
	if preview.GroupMembers > 0 {
		return ""
	}
	if pick.Source.ScimGroupID != "" {
		return fmt.Sprintf("Your identity provider has pushed nobody into “%s”. Linking now takes everyone but owners off %s until it does.", pick.Name, team)
	}
	return fmt.Sprintf("Nobody is in “%s” yet, as far as Alethia knows. Claim groups fill as people sign in. "+
		"Linking now takes everyone but owners off %s until they sign in again with the group.", pick.Name, team)
}

// groupFlagFor is the flag that names a picked group again, for a command line to repeat.
func groupFlagFor(pick groupPick) string {
	if pick.Source.ScimGroupID != "" {
		return "--scim-group " + shellQuote(pick.Name)
	}
	return "--group " + shellQuote(pick.Name)
}

// teamLinkSummary says what a link would change, naming the people it would move, in the console's
// words: "Put on the team (N)", "Taken off the team (N)", "Owners stay."
func teamLinkSummary(team, group string, preview *api.TeamLinkPreview) string {
	people := func(list []api.TeamLinkPerson) string {
		names := make([]string, len(list))
		for i, person := range list {
			names[i] = person.Email
		}
		return strings.Join(names, ", ")
	}
	s := fmt.Sprintf("team %s follows %s", team, group)
	if len(preview.WouldAdd) > 0 {
		s += fmt.Sprintf(". Put on the team (%d): %s", len(preview.WouldAdd), people(preview.WouldAdd))
	}
	if len(preview.WouldRemove) > 0 {
		s += fmt.Sprintf(". Taken off the team (%d): %s", len(preview.WouldRemove), people(preview.WouldRemove))
	} else {
		s += ". Nobody is taken off the team"
	}
	return s + ". Owners stay."
}

// ── delete ──────────────────────────────────────────────────────────────────────────────────────

var ssoGroupsUnmapCmd = &cobra.Command{
	Use:   "delete [id]",
	Short: "Delete a group mapping",
	Long: `Delete a group mapping and undo what it gave: a linked team's members (owners aside) are taken
off it, and the members of a role mapping get back the role they held before, where no other
mapping applies. This cannot be undone.

Pass the mapping's id, or pick from the organization's mappings on a terminal. You confirm; with
nobody to ask, pass --yes. --dry-run names the mapping and deletes nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runGroupMappingUnmapCmd(cmd, args); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// mappingChoices lists the organization's mappings, as "Engineering → team platform".
func mappingChoices(c groupMappingClient) func() ([]orgChoice, error) {
	return func() ([]orgChoice, error) {
		mappings, err := c.ListGroupMappings()
		if err != nil {
			return nil, err
		}
		out := make([]orgChoice, len(mappings))
		for i, m := range mappings {
			label := groupMappingSourceName(m) + " " + ui.SymbolBullet + " " + groupMappingGrant(m)
			out[i] = orgChoice{ID: m.ID, Label: label, Keys: []string{label}}
		}
		return out, nil
	}
}

// runGroupMappingUnmapCmd is `sso groups mappings delete`: it resolves the mapping, confirms, and
// deletes it.
func runGroupMappingUnmapCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	client, err := groupMappingClientFor()
	if err != nil {
		return err
	}
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	spec := orgPickSpec{
		Field:   mustOrgField(gmCmdUnmap, gmKeyMapping),
		Noun:    "group mapping",
		ListCmd: "alethia sso groups mappings list",
		Empty:   "this organization has no group mappings",
	}
	ref, err := resolveOrgChoice(spec, id, "", mappingChoices(client))
	if err != nil {
		return err
	}
	if cmdmeta.DryRunRequested(cmd) {
		return printDryRun(p, removalResult(govKindGroupMapping, ref), "Would delete group mapping "+orgRefLabel(ref))
	}
	announceResolvedChoice(ref.Summary, "Deleting")
	ok, err := confirmChange(gmUnmapFlags.Yes, "alethia sso groups mappings delete "+shellQuote(ref.ID),
		"Delete this group mapping?",
		"What it gave is undone: people leave the team it linked, or get back the role they held before.")
	if err != nil || !ok {
		return err
	}
	return runGroupMappingUnmap(client, p, ref)
}

// runGroupMappingUnmap deletes a mapping and says what undoing it changed.
func runGroupMappingUnmap(c groupMappingClient, p *Printer, ref orgRef) error {
	deleted, err := c.DeleteGroupMapping(ref.ID)
	if err != nil {
		return notFoundHint(err, "alethia sso groups mappings list")
	}
	sentence := "Deleted group mapping " + orgRefLabel(ref)
	if deleted != nil {
		sentence += ". " + reconcileSentence(deleted.Undone)
	}
	return printChange(p, removalResult(govKindGroupMapping, ref), sentence)
}

func init() {
	ssoGroupsAddRoleCmd.Flags().StringVar(&gmAddRoleFlags.Group, "group", "",
		"The claim group the mapping reads; its label, its value, or its id")
	ssoGroupsAddRoleCmd.Flags().StringVar(&gmAddRoleFlags.ScimGroup, "scim-group", "",
		"Instead of a claim group: the SCIM group the mapping reads; its name or its id")
	ssoGroupsAddRoleCmd.Flags().StringVar(&gmAddRoleFlags.Role, "role", "",
		"The role the group's members hold: admin or member")
	ssoGroupsLinkTeamCmd.Flags().StringVar(&gmLinkTeamFlags.Team, "team", "",
		"The team that follows the group; its name or its id")
	ssoGroupsLinkTeamCmd.Flags().StringVar(&gmLinkTeamFlags.Group, "group", "",
		"The claim group the team follows; its label, its value, or its id")
	ssoGroupsLinkTeamCmd.Flags().StringVar(&gmLinkTeamFlags.ScimGroup, "scim-group", "",
		"Instead of a claim group: the SCIM group the team follows; its name or its id")
	addYesFlag(ssoGroupsLinkTeamCmd, &gmLinkTeamFlags.Yes)
	addYesFlag(ssoGroupsUnmapCmd, &gmUnmapFlags.Yes)
	ssoGroupsMappingsCmd.AddCommand(ssoGroupsMappingsListCmd, ssoGroupsAddRoleCmd, ssoGroupsLinkTeamCmd, ssoGroupsUnmapCmd)
}
