// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

// `alethia sso groups` — identity-provider group mappings from the CLI (#8658): the group source and
// claim, the claim groups, their mapping to a team or a member role, and the link-team preview.
//
// The routes behind these (apps/console/app/api/cli/group-mapping/**) run the console's own
// group-mapping reads and writes as the token's caller, so every permission, the Enterprise
// group-mapping entitlement and every rule of the setting is the console's, and a refusal printed
// here is the console's sentence.

// The `kind` of each subject a group-mapping command changes.
const (
	govKindGroupMappingSettings = "group_mapping_settings"
	govKindClaimGroup           = "claim_group"
	govKindGroupMapping         = "group_mapping"
)

// The group sources, as the route spells them.
var groupSources = []string{"none", "scim", "sso_claim"}

// signInPolicyCode is the code of a request the organization's sign-in policy refused.
const signInPolicyCode = "sign_in_policy"

// previewStaleCode is the code of a link refused because the team changed since its preview.
const previewStaleCode = "preview_stale"

var ssoGroupsCmd = &cobra.Command{
	Use:   "groups",
	Short: "Map identity-provider groups to teams and member roles",
	Long: `Map the groups your identity provider sends to Alethia teams and member roles.

A group comes from one place, the group source: none, scim (groups pushed over SCIM) or
sso_claim (a claim of the SSO sign-in, such as "groups"). A claim group is one value of that
claim. A mapping links a group to a team, which then follows the group's members, or gives the
group's members a member role (admin or member, never owner).

Changes run the same checks as the console's group-mapping settings: you must be an organization
owner or admin, and the organization needs an Enterprise plan.`,
}

var ssoGroupsMappingsCmd = &cobra.Command{
	Use:   "mappings",
	Short: "List, add and delete group mappings",
	Long: `List the organization's group mappings, map a group to a member role, link a team to a
group, and delete a mapping, which undoes what it gave.`,
}

// groupMappingError returns err classified for the fatal path, with what to do next. A request the
// organization's sign-in policy refused names the console and `alethia login`; a link whose preview
// went stale says to run the command again.
func groupMappingError(err error) error {
	if err == nil {
		return nil
	}
	e := clierr.From(governanceError(err))
	switch e.Code {
	case signInPolicyCode:
		e.Message = "the organization's sign-in policy refused this request: complete sign-in in the console, " +
			"then run `alethia login` and approve it from that browser session"
		e.Hint = "alethia login"
	case previewStaleCode:
		e.Hint = "run the command again: it previews the link afresh before it asks you to confirm"
	}
	return e
}

// groupMappingClientFor returns the control-plane client for the stored credentials.
func groupMappingClientFor() (*api.Client, error) {
	token, err := getAuthToken()
	if err != nil {
		return nil, err
	}
	return api.NewClient(token), nil
}

// ── settings ────────────────────────────────────────────────────────────────────────────────────

var ssoGroupsSettingsCmd = &cobra.Command{
	Use:   "settings",
	Short: "Show the group source and claim",
	Long: `Show where the organization's group membership comes from (none, scim or sso_claim), the
claim read when it is sso_claim, whether the plan includes group mapping, whether you may change
it, and the SSO providers whose groups a claim group can name.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		if err := runGroupMappingSettings(client, printer.Out, outputFormat(cmd)); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// runGroupMappingSettings fetches the settings and prints them as a card.
func runGroupMappingSettings(c groupMappingClient, out io.Writer, format string) error {
	var settings *api.GroupMappingSettings
	var missing *api.GroupClaimMissing
	var err error
	runSpinner("Fetching group-mapping settings...", func() {
		settings, err = c.GetGroupMappingSettings()
		if err == nil {
			missing, err = c.GetGroupClaimMissing()
		}
	})
	if err != nil {
		return err
	}
	if settings == nil {
		return errNoRecord("request")
	}
	rows := groupMappingSettingsRows(settings, format)
	if missing != nil {
		rows = append(rows, []string{fmt.Sprintf("Sign-ins without groups (%d days)", missing.Days), claimMissingCell(missing)})
	}
	return ui.RenderCard(out, format, "Group mapping", rows, groupMappingSettingsView{GroupMappingSettings: settings, ClaimMissing: missing})
}

// groupMappingSettingsView is the settings card's machine-readable object: the settings, and the
// sign-ins that carried no groups claim.
type groupMappingSettingsView struct {
	*api.GroupMappingSettings
	ClaimMissing *api.GroupClaimMissing `json:"claim_missing"`
}

// claimMissingCell says how many recent sign-ins carried no groups claim, and when the latest was.
func claimMissingCell(m *api.GroupClaimMissing) string {
	if m.Count == 0 {
		return "none"
	}
	s := fmt.Sprintf("%d", m.Count)
	if m.LastAt != nil {
		s += ", latest " + *m.LastAt
	}
	return s
}

// groupMappingSettingsRows are the settings' fields as a card's rows.
func groupMappingSettingsRows(s *api.GroupMappingSettings, outFmt string) [][]string {
	providers := make([]string, len(s.Providers))
	for i, p := range s.Providers {
		providers[i] = p.ProviderID + " (" + p.Type + ")"
	}
	return [][]string{
		{"Group source", s.GroupSource},
		{"Group claim", s.GroupClaim},
		{"Plan includes it", ui.Cell(outFmt, ui.WireBool(s.Entitled), ui.YesNo(s.Entitled))},
		{"You can change it", ui.Cell(outFmt, ui.WireBool(s.CanManage), ui.YesNo(s.CanManage))},
		{"SSO providers", ui.OrDash(strings.Join(providers, ", "))},
	}
}

// gmSetSourceFlags are `sso groups set-source`'s flag values.
var gmSetSourceFlags struct {
	Claim string
	Yes   bool
}

var ssoGroupsSetSourceCmd = &cobra.Command{
	Use:   "set-source [source]",
	Short: "Set where group membership comes from",
	Long: `Set the organization's group source: none, scim (groups pushed over SCIM) or sso_claim (a
claim of the SSO sign-in). Only mappings of that source's groups apply. --claim names the OIDC
claim or SAML attribute that carries the groups; left out, the current one is kept. For a SAML
provider, the claim is written into its attribute mapping.

Every active member is then reconciled, so a changed source applies the other kind's mappings at
once, or none. The switch is previewed first: which mappings stop and start applying, and who
would be taken off each linked team. When anyone would be taken off a team, you confirm; with
nobody to ask, pass --yes. Owners stay. With no source on a terminal, you pick one. --dry-run
shows the preview and sends nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		source := ""
		if len(args) > 0 {
			source = args[0]
		}
		if err := runGroupMappingSetSource(client, resultPrinter(cmd), source, gmSetSourceFlags.Claim, gmSetSourceFlags.Yes, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// groupSourceChange is the change `set-source` sends, as a dry run reports it, with its preview.
type groupSourceChange struct {
	GroupSource string                        `json:"group_source"`
	GroupClaim  string                        `json:"group_claim"`
	Preview     *api.GroupSourceSwitchPreview `json:"preview,omitempty"`
}

// runGroupMappingSetSource works out the source and the claim from the arguments, the form and the
// current settings, then saves them (or reports them).
func runGroupMappingSetSource(c groupMappingClient, p *Printer, source, claim string, yes, dryRun bool) error {
	source, claim = strings.TrimSpace(source), strings.TrimSpace(claim)
	if source != "" {
		canonical, err := canonicalOneOf("source", source, groupSources)
		if err != nil {
			return err
		}
		source = canonical
	}
	if source == "" || claim == "" {
		if source == "" && !canPromptForm() {
			return refuseNoForm(mustOrgField(gmCmdSetSource, gmKeySource))
		}
		var current *api.GroupMappingSettings
		var err error
		runSpinner("Fetching group-mapping settings...", func() { current, err = c.GetGroupMappingSettings() })
		if err != nil {
			return err
		}
		if current == nil {
			return errNoRecord("request")
		}
		if claim == "" {
			claim = current.GroupClaim
		}
		if source == "" {
			source, claim, err = askGroupSource(current.GroupSource, claim)
			if err != nil {
				return err
			}
		}
	}
	var preview *api.GroupSourceSwitchPreview
	var err error
	runSpinner("Previewing the switch...", func() { preview, err = c.PreviewGroupSourceSwitch(source) })
	if err != nil {
		return err
	}
	if preview == nil {
		return errNoRecord("preview")
	}
	summary := sourceSwitchSummary(preview)
	if dryRun {
		sentence := fmt.Sprintf("Would set the group source to %s (claim %q)", source, claim)
		if summary != "" {
			sentence += "\n" + summary
		}
		return printDryRun(p, MutationResult{
			ID: source, Kind: govKindGroupMappingSettings, Action: ResultUpdated,
			Object: plannedRequest{Request: groupSourceChange{GroupSource: source, GroupClaim: claim, Preview: preview}},
		}, sentence)
	}
	if preview.PeopleTakenOff > 0 {
		ok, err := confirmChange(yes, "alethia sso groups set-source "+source+" --claim "+shellQuote(claim)+" --yes",
			sourceSwitchQuestion(preview), summary)
		if err != nil || !ok {
			return err
		}
	}
	var updated *api.GroupMappingSettingsUpdated
	runSpinner("Saving group-mapping settings...", func() { updated, err = c.UpdateGroupMappingSettings(source, claim) })
	if err != nil {
		return err
	}
	if updated == nil {
		return errNoRecord("group-mapping settings")
	}
	sentence := fmt.Sprintf("Set the group source to %s (claim %q). %s",
		updated.Settings.GroupSource, updated.Settings.GroupClaim, reconcileSentence(updated.Reconciled))
	if updated.SamlProvidersUpdated > 0 {
		sentence += fmt.Sprintf(" The claim was added to %d SAML provider(s)' attribute mapping.", updated.SamlProvidersUpdated)
	}
	return printChange(p, MutationResult{
		ID: updated.Settings.GroupSource, Kind: govKindGroupMappingSettings, Action: ResultUpdated, Object: updated,
	}, sentence)
}

// sourceSwitchKind names the kind of group a source reads, for a sentence.
func sourceSwitchKind(kind string) string {
	if kind == "scim" {
		return "SCIM groups"
	}
	return "claim groups"
}

// peopleCount is "1 person" or "N people".
func peopleCount(n int) string {
	if n == 1 {
		return "1 person"
	}
	return fmt.Sprintf("%d people", n)
}

// switchGroupName is a mapping's group in a preview line.
func switchGroupName(group *string) string {
	if group == nil || *group == "" {
		return "a deleted group"
	}
	return *group
}

// sourceSwitchSide is the lines of one side of a switch: its heading, then one line per mapping.
func sourceSwitchSide(heading string, side api.SourceSwitchMappings, stopping bool) []string {
	n := len(side.Teams) + len(side.Roles)
	if n == 0 {
		return nil
	}
	kind := ""
	if len(side.Teams) > 0 {
		kind = side.Teams[0].SourceKind
	} else {
		kind = side.Roles[0].SourceKind
	}
	noun := "mappings"
	if n == 1 {
		noun = "mapping"
	}
	lines := []string{fmt.Sprintf("%s: %d %s on %s", heading, n, noun, sourceSwitchKind(kind))}
	for _, t := range side.Teams {
		line := fmt.Sprintf("  Team %s <- %s", t.TeamName, switchGroupName(t.Group))
		switch {
		case t.Emptied && t.WouldRemove > 0:
			line += fmt.Sprintf(": emptied (%s taken off)", peopleCount(t.WouldRemove))
		case t.WouldRemove > 0 || t.WouldAdd > 0:
			line += fmt.Sprintf(": %s taken off, %s put on", peopleCount(t.WouldRemove), peopleCount(t.WouldAdd))
		default:
			line += ": nobody moves"
		}
		lines = append(lines, line)
	}
	for _, r := range side.Roles {
		line := fmt.Sprintf("  Role %s <- %s: ", roleTitle(r.Role), switchGroupName(r.Group))
		if stopping {
			line += peopleCount(r.People) + " back to their earlier role, unless another mapping applies"
		} else {
			line += "applies to " + peopleCount(r.People)
		}
		lines = append(lines, line)
	}
	return lines
}

// roleTitle is a mapped role as the console writes it: "Admin", "Member".
func roleTitle(role string) string {
	if role == "" {
		return role
	}
	return strings.ToUpper(role[:1]) + role[1:]
}

// sourceSwitchSummary says what a switch would change, in the console's words; empty when the source
// does not change.
func sourceSwitchSummary(p *api.GroupSourceSwitchPreview) string {
	if p.From == p.To {
		return ""
	}
	lines := sourceSwitchSide("Stops applying", p.Stopping, true)
	lines = append(lines, sourceSwitchSide("Starts applying", p.Starting, false)...)
	if len(lines) == 0 {
		lines = append(lines, "No mapping stops or starts applying.")
	}
	if p.PeopleTakenOff > 0 {
		lines = append(lines, fmt.Sprintf("%s will be taken off %d team(s).", peopleCount(p.PeopleTakenOff), p.TeamsLosingPeople))
	}
	lines = append(lines, "Owners stay.")
	return strings.Join(lines, "\n")
}

// sourceSwitchQuestion is the confirmation's question, naming the effect: "Switch and empty 2 teams?"
// when every team that loses people is emptied, else how many people come off how many teams.
func sourceSwitchQuestion(p *api.GroupSourceSwitchPreview) string {
	emptied := 0
	for _, side := range []api.SourceSwitchMappings{p.Stopping, p.Starting} {
		for _, t := range side.Teams {
			if t.Emptied && t.WouldRemove > 0 {
				emptied++
			}
		}
	}
	verb := "Switch"
	if p.To == "none" {
		verb = "Turn off"
	}
	if emptied == p.TeamsLosingPeople {
		return fmt.Sprintf("%s and empty %d team(s)?", verb, emptied)
	}
	return fmt.Sprintf("%s and take %s off %d team(s)?", verb, peopleCount(p.PeopleTakenOff), p.TeamsLosingPeople)
}

// askGroupSource asks for the source, starting from the current one, and for the claim when the
// source reads one. Two forms: the source decides whether the claim is asked.
func askGroupSource(current, claim string) (string, string, error) {
	sourceField := mustOrgField(gmCmdSetSource, gmKeySource)
	source := current
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().Title(sourceField.Title).Description(sourceField.Description).
			Options(
				huh.NewOption("sso_claim: the group claim of an SSO sign-in", "sso_claim"),
				huh.NewOption("scim: groups pushed over SCIM", "scim"),
				huh.NewOption("none: no group mapping applies", "none"),
			).Value(&source),
	)); err != nil {
		return "", "", err
	}
	if source != "sso_claim" {
		return source, claim, nil
	}
	claimField := mustOrgField(gmCmdSetSource, gmKeyClaim)
	if err := runHuhForm(huh.NewGroup(
		huh.NewInput().Title(claimField.Title).Description(claimField.Description).Value(&claim).
			Validate(requireNonEmpty("group claim")),
	)); err != nil {
		return "", "", err
	}
	return source, strings.TrimSpace(claim), nil
}

// reconcileSentence says what re-applying the mappings changed.
func reconcileSentence(r api.GroupMappingReconcile) string {
	return fmt.Sprintf("Re-applied the mappings to %d member(s): %d team membership(s) added, %d removed, %d role(s) set.",
		r.Members, r.TeamsAdded, r.TeamsRemoved, r.RolesSet)
}

// ── claim groups and SCIM groups ────────────────────────────────────────────────────────────────

var ssoGroupsListCmd = &cobra.Command{
	Use:   "list",
	Short: "List claim groups",
	Long: `List the organization's claim groups: each value an SSO provider sends in its group claim that
a mapping can read, with its label, its provider and how many people the latest sign-ins placed
in it.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		if err := runListCommand(cmd, claimGroupListView, client.ListClaimGroups); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// claimGroupListView is how `sso groups list` is drawn.
var claimGroupListView = listView[api.ClaimGroup]{
	Spinner: "Fetching claim groups...",
	Title:   "claim groups",
	Empty:   "No claim groups. Add one with `alethia sso groups create`.",
	Columns: []string{"Label", "Value", "Provider", "Members", "ID"},
	Rows: func(groups []api.ClaimGroup, _ string) [][]string {
		rows := make([][]string, len(groups))
		for i, g := range groups {
			rows[i] = []string{g.Label, g.ClaimValue, g.ProviderID, strconv.Itoa(g.ObservedMembers), g.ID}
		}
		return rows
	},
}

var ssoGroupsScimGroupsCmd = &cobra.Command{
	Use:   "scim-groups",
	Short: "List the SCIM groups a mapping can read",
	Long: `List the groups your identity provider pushed over SCIM for the organization. A mapping reads
one of these while the group source is scim.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		if err := runListCommand(cmd, scimGroupListView, client.ListGroupMappingScimGroups); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// scimGroupListView is how `sso groups scim-groups` is drawn.
var scimGroupListView = listView[api.GroupMappingScimGroup]{
	Spinner: "Fetching SCIM groups...",
	Title:   "SCIM groups",
	Empty:   "No SCIM groups. Your identity provider pushes them once SCIM provisioning is connected.",
	Columns: []string{"Name", "ID"},
	Rows: func(groups []api.GroupMappingScimGroup, _ string) [][]string {
		rows := make([][]string, len(groups))
		for i, g := range groups {
			rows[i] = []string{g.DisplayName, g.ID}
		}
		return rows
	},
}

// ── reconcile ───────────────────────────────────────────────────────────────────────────────────

var ssoGroupsReconcileCmd = &cobra.Command{
	Use:   "reconcile",
	Short: "Re-apply the group mappings now",
	Long: `Re-apply the organization's group mappings to every active member now, as the daily sweep does:
people join and leave linked teams, and mapped roles are set. --dry-run sends nothing.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		if err := runGroupMappingReconcile(client, resultPrinter(cmd), cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// runGroupMappingReconcile re-applies the mappings (or reports that it would).
func runGroupMappingReconcile(c groupMappingClient, p *Printer, dryRun bool) error {
	result := MutationResult{ID: "reconcile", Kind: govKindGroupMapping, Action: ResultUpdated}
	if dryRun {
		return printDryRun(p, result, "Would re-apply the group mappings to every active member")
	}
	var reconciled *api.GroupMappingReconcile
	var err error
	runSpinner("Re-applying group mappings...", func() { reconciled, err = c.ReconcileGroupMappings() })
	if err != nil {
		return err
	}
	if reconciled == nil {
		return errNoRecord("reconcile")
	}
	result.Object = reconciled
	return printChange(p, result, reconcileSentence(*reconciled))
}

func init() {
	ssoGroupsSetSourceCmd.Flags().StringVar(&gmSetSourceFlags.Claim, "claim", "",
		"The OIDC claim or SAML attribute that carries the groups; left out, the current one is kept")
	addYesFlag(ssoGroupsSetSourceCmd, &gmSetSourceFlags.Yes)
	ssoGroupsCmd.AddCommand(ssoGroupsSettingsCmd, ssoGroupsSetSourceCmd, ssoGroupsListCmd,
		ssoGroupsScimGroupsCmd, ssoGroupsReconcileCmd, ssoGroupsMappingsCmd)
	ssoCmd.AddCommand(ssoGroupsCmd)
}
