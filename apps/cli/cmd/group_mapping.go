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
	e, ok := governanceError(err).(*clierr.Error)
	if !ok {
		return err
	}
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
	var err error
	runSpinner("Fetching group-mapping settings...", func() { settings, err = c.GetGroupMappingSettings() })
	if err != nil {
		return err
	}
	if settings == nil {
		return errNoRecord("request")
	}
	return ui.RenderCard(out, format, "Group mapping", groupMappingSettingsRows(settings, format), settings)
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
}

var ssoGroupsSetSourceCmd = &cobra.Command{
	Use:   "set-source [source]",
	Short: "Set where group membership comes from",
	Long: `Set the organization's group source: none, scim (groups pushed over SCIM) or sso_claim (a
claim of the SSO sign-in). Only mappings of that source's groups apply. --claim names the OIDC
claim or SAML attribute that carries the groups; left out, the current one is kept. For a SAML
provider, the claim is written into its attribute mapping.

Every active member is then reconciled, so a changed source applies the other kind's mappings at
once, or none. With no source on a terminal, you pick one. --dry-run shows the change and sends
nothing.`,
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
		if err := runGroupMappingSetSource(client, resultPrinter(cmd), source, gmSetSourceFlags.Claim, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// groupSourceChange is the change `set-source` sends, as a dry run reports it.
type groupSourceChange struct {
	GroupSource string `json:"group_source"`
	GroupClaim  string `json:"group_claim"`
}

// runGroupMappingSetSource works out the source and the claim from the arguments, the form and the
// current settings, then saves them (or reports them).
func runGroupMappingSetSource(c groupMappingClient, p *Printer, source, claim string, dryRun bool) error {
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
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: source, Kind: govKindGroupMappingSettings, Action: ResultUpdated,
			Object: plannedRequest{Request: groupSourceChange{GroupSource: source, GroupClaim: claim}},
		}, fmt.Sprintf("Would set the group source to %s (claim %q)", source, claim))
	}
	var updated *api.GroupMappingSettingsUpdated
	var err error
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
	ssoGroupsCmd.AddCommand(ssoGroupsSettingsCmd, ssoGroupsSetSourceCmd, ssoGroupsListCmd,
		ssoGroupsScimGroupsCmd, ssoGroupsReconcileCmd, ssoGroupsMappingsCmd)
	ssoCmd.AddCommand(ssoGroupsCmd)
}
