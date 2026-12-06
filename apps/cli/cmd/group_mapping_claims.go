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

// `alethia sso groups create|rename|delete` — the claim groups a mapping can read (#8658).

// gmCreateFlags are `sso groups create`'s flag values.
var gmCreateFlags struct {
	Provider, Label string
}

// gmRenameFlags are `sso groups rename`'s flag values.
var gmRenameFlags struct {
	Group, Label string
}

// gmDeleteFlags are `sso groups delete`'s flag values.
var gmDeleteFlags struct {
	Group string
	Yes   bool
}

// gmCreateExample is the complete command line the missing-value refusal of `sso groups create` offers.
const gmCreateExample = `alethia sso groups create 5f1c0d2e-entra-group --provider okta --label Engineering`

var ssoGroupsCreateCmd = &cobra.Command{
	Use:   "create [value]",
	Short: "Add a claim group",
	Long: `Add a claim group: a value one of the organization's SSO providers sends in its group claim,
such as an Entra group's object id. The value is matched exactly, so it is never trimmed or
case-folded, and it cannot change later. --provider names the SSO provider by its provider id
(okta); --label is a name for people, never matched.

Omit anything on a terminal and you are asked for it. --dry-run checks the input and sends nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		value := ""
		if len(args) > 0 {
			value = args[0]
		}
		draft := claimGroupDraft{Value: value, Provider: gmCreateFlags.Provider, Label: gmCreateFlags.Label}
		if err := runClaimGroupCreate(client, resultPrinter(cmd), draft, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// claimGroupDraft is one answered `sso groups create`.
type claimGroupDraft struct {
	Value, Provider, Label string
}

// claimGroupRequest is the request `sso groups create` sends, as a dry run reports it.
type claimGroupRequest struct {
	SsoProviderID string `json:"sso_provider_id"`
	ClaimValue    string `json:"claim_value"`
	Label         string `json:"label"`
}

// runClaimGroupCreate asks for what is missing, resolves the provider, and adds the group.
func runClaimGroupCreate(c groupMappingClient, p *Printer, d claimGroupDraft, dryRun bool) error {
	d.Provider, d.Label = strings.TrimSpace(d.Provider), strings.TrimSpace(d.Label)
	var missing []orgField
	if d.Value == "" {
		missing = append(missing, mustOrgField(gmCmdCreate, gmKeyValue))
	}
	if d.Provider == "" {
		missing = append(missing, mustOrgField(gmCmdCreate, gmKeyProvider))
	}
	if d.Label == "" {
		missing = append(missing, mustOrgField(gmCmdCreate, gmKeyLabel))
	}
	if len(missing) > 0 && !canPromptForm() {
		e := refuseNoForm(missing...)
		e.Hint = gmCreateExample
		return e
	}
	var settings *api.GroupMappingSettings
	var err error
	runSpinner("Fetching SSO providers...", func() { settings, err = c.GetGroupMappingSettings() })
	if err != nil {
		return err
	}
	if settings == nil {
		return errNoRecord("request")
	}
	providerSpec := orgPickSpec{
		Field:   mustOrgField(gmCmdCreate, gmKeyProvider),
		Noun:    "SSO provider",
		ListCmd: "alethia sso list",
		Empty:   "this organization has no SSO providers; register one with `alethia sso create`",
	}
	provider, err := resolveTeamFlag(providerSpec, d.Provider, func() ([]orgChoice, error) {
		out := make([]orgChoice, len(settings.Providers))
		for i, sp := range settings.Providers {
			out[i] = orgChoice{ID: sp.ID, Label: sp.ProviderID + " " + ui.SymbolBullet + " " + sp.Type, Keys: []string{sp.ProviderID}}
		}
		return out, nil
	})
	if err != nil {
		return err
	}
	if d.Value == "" {
		if d.Value, err = pickSeenClaimValue(c, provider.ID); err != nil {
			return err
		}
	}
	if d.Value == "" || d.Label == "" {
		if d, err = askClaimGroup(d); err != nil {
			return err
		}
	}
	request := claimGroupRequest{SsoProviderID: provider.ID, ClaimValue: d.Value, Label: d.Label}
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: d.Value, Kind: govKindClaimGroup, Action: ResultCreated, Object: plannedRequest{Request: request},
		}, fmt.Sprintf("Would add claim group %s (%q) for provider %s", d.Label, d.Value, orgRefLabel(provider)))
	}
	var group *api.ClaimGroup
	runSpinner("Adding claim group...", func() { group, err = c.CreateClaimGroup(provider.ID, d.Value, d.Label) })
	if err != nil {
		return err
	}
	if group == nil {
		return errNoRecord("claim group")
	}
	return printChange(p, MutationResult{ID: group.ID, Kind: govKindClaimGroup, Action: ResultCreated, Object: group},
		fmt.Sprintf("Added claim group %s (%q) for provider %s. Map it with `alethia sso groups mappings add-role` or `link-team`.",
			group.Label, group.ClaimValue, group.ProviderID))
}

// typeAnotherValue is the picker's option for a value no sign-in has carried yet.
const typeAnotherValue = ""

// pickSeenClaimValue offers the values provider providerID has sent in sign-ins that no claim group
// reads yet, newest first, so a value is picked rather than typed; "" when nothing was picked (the
// value is then typed). The list is a convenience: when it cannot be read, the value is typed.
func pickSeenClaimValue(c groupMappingClient, providerID string) (string, error) {
	seen, err := c.ListClaimValuesSeen()
	if err != nil {
		return "", nil
	}
	var options []huh.Option[string]
	for _, v := range seen {
		if v.SsoProviderID != providerID || v.Mapped {
			continue
		}
		options = append(options, huh.NewOption(v.ClaimValue+" "+ui.SymbolBullet+" last seen "+v.LastSeenAt, v.ClaimValue))
	}
	if len(options) == 0 {
		return "", nil
	}
	options = append(options, huh.NewOption("Type a value no sign-in has carried yet", typeAnotherValue))
	f := mustOrgField(gmCmdCreate, gmKeyValue)
	value := options[0].Value
	if err := runHuhForm(huh.NewGroup(
		huh.NewSelect[string]().Title(f.Title).Description("Values your identity provider sent in recent sign-ins. " + f.Description).
			Options(options...).Value(&value),
	)); err != nil {
		return "", err
	}
	return value, nil
}

// askClaimGroup asks for the value and the label the flags did not give.
func askClaimGroup(d claimGroupDraft) (claimGroupDraft, error) {
	var fields []huh.Field
	if d.Value == "" {
		f := mustOrgField(gmCmdCreate, gmKeyValue)
		fields = append(fields, huh.NewInput().Title(f.Title).Description(f.Description).Value(&d.Value).
			Validate(requireNonEmpty("group value")))
	}
	if d.Label == "" {
		f := mustOrgField(gmCmdCreate, gmKeyLabel)
		fields = append(fields, huh.NewInput().Title(f.Title).Description(f.Description).Value(&d.Label).
			Validate(requireNonEmpty("label")))
	}
	if err := runHuhForm(huh.NewGroup(fields...)); err != nil {
		return d, err
	}
	d.Label = strings.TrimSpace(d.Label)
	return d, nil
}

// claimGroupChoices lists the organization's claim groups, addressable by label and by value.
func claimGroupChoices(c groupMappingClient) func() ([]orgChoice, error) {
	return func() ([]orgChoice, error) {
		groups, err := c.ListClaimGroups()
		if err != nil {
			return nil, err
		}
		out := make([]orgChoice, len(groups))
		for i, g := range groups {
			out[i] = orgChoice{ID: g.ID, Label: claimGroupLabel(g), Keys: []string{g.Label, g.ClaimValue}}
		}
		return out, nil
	}
}

// claimGroupLabel renders one claim group as "Engineering · 5f1c… · okta".
func claimGroupLabel(g api.ClaimGroup) string {
	return strings.Join([]string{g.Label, g.ClaimValue, g.ProviderID}, " "+ui.SymbolBullet+" ")
}

// claimGroupPickSpec is how a claim-group command asks which group.
func claimGroupPickSpec(command string) orgPickSpec {
	return orgPickSpec{
		Field:   mustOrgField(command, gmKeyGroup),
		Noun:    "claim group",
		ListCmd: "alethia sso groups list",
		Empty:   "this organization has no claim groups; add one with `alethia sso groups create`",
	}
}

// ── seen ────────────────────────────────────────────────────────────────────────────────────────

var ssoGroupsSeenCmd = &cobra.Command{
	Use:   "seen",
	Short: "List the group values your SSO providers have sent",
	Long: `List the group-claim values the organization's SSO providers have sent in sign-ins, newest
first, at most 200, and whether a claim group already reads each one. Add one with
` + "`alethia sso groups create <value>`" + `. Only the values are kept: never who sent them.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		if err := runListCommand(cmd, claimValueSeenListView, client.ListClaimValuesSeen); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// claimValueSeenListView is how `sso groups seen` is drawn.
var claimValueSeenListView = listView[api.ClaimValueSeen]{
	Spinner: "Fetching the values seen...",
	Title:   "group values seen",
	Empty:   "No group values seen yet. They appear once people sign in while the group source is sso_claim.",
	Columns: []string{"Value", "Provider", "Last seen", "Mapped"},
	Rows: func(values []api.ClaimValueSeen, outFmt string) [][]string {
		rows := make([][]string, len(values))
		for i, v := range values {
			rows[i] = []string{v.ClaimValue, v.ProviderID, v.LastSeenAt, ui.Cell(outFmt, ui.WireBool(v.Mapped), ui.YesNo(v.Mapped))}
		}
		return rows
	},
}

// ── rename ──────────────────────────────────────────────────────────────────────────────────────

var ssoGroupsRenameCmd = &cobra.Command{
	Use:   "rename [id]",
	Short: "Rename a claim group",
	Long: `Change a claim group's label. Its value never changes: the mappings and the sign-ins match on
it. Name the group with --group, its label or its value, or pass its id; with neither on a
terminal, pick from the organization's claim groups. --dry-run sends nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		client, err := groupMappingClientFor()
		if err != nil {
			fail(err)
		}
		id := ""
		if len(args) > 0 {
			id = args[0]
		}
		if err := runClaimGroupRename(client, resultPrinter(cmd), id, gmRenameFlags.Group, gmRenameFlags.Label, cmdmeta.DryRunRequested(cmd)); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// runClaimGroupRename resolves the group, asks for the label when none was given, and saves it.
func runClaimGroupRename(c groupMappingClient, p *Printer, id, selector, label string, dryRun bool) error {
	label = strings.TrimSpace(label)
	labelField := mustOrgField(gmCmdRename, gmKeyLabel)
	if label == "" && !canPromptForm() {
		return refuseNoForm(labelField)
	}
	ref, err := resolveOrgChoice(claimGroupPickSpec(gmCmdRename), id, selector, claimGroupChoices(c))
	if err != nil {
		return err
	}
	if label == "" {
		if err := runHuhForm(huh.NewGroup(
			huh.NewInput().Title(labelField.Title).Description(labelField.Description).Value(&label).
				Validate(requireNonEmpty("label")),
		)); err != nil {
			return err
		}
		label = strings.TrimSpace(label)
	}
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: ref.ID, Kind: govKindClaimGroup, Action: ResultUpdated,
			Object: plannedRequest{Request: map[string]string{"label": label}},
		}, fmt.Sprintf("Would rename claim group %s to %s", orgRefLabel(ref), label))
	}
	var group *api.ClaimGroup
	runSpinner("Renaming claim group...", func() { group, err = c.RenameClaimGroup(ref.ID, label) })
	if err != nil {
		return notFoundHint(err, "alethia sso groups list")
	}
	if group == nil {
		return errNoRecord("claim group")
	}
	return printChange(p, MutationResult{ID: group.ID, Kind: govKindClaimGroup, Action: ResultUpdated, Object: group},
		fmt.Sprintf("Renamed claim group %q to %s", group.ClaimValue, group.Label))
}

// ── delete ──────────────────────────────────────────────────────────────────────────────────────

var ssoGroupsDeleteCmd = &cobra.Command{
	Use:   "delete [id]",
	Short: "Delete a claim group",
	Long: `Delete a claim group. Every mapping that reads it is deleted first, and what each gave is undone:
people leave the teams it linked, and get back the role they held before a role mapping. This
cannot be undone.

Name the group with --group, its label or its value, or pass its id; with neither on a terminal,
pick from the organization's claim groups. You confirm by typing the group's label. With nobody
to ask, pass --yes. --dry-run names the group that would be deleted and deletes nothing.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runClaimGroupDeleteCmd(cmd, args); err != nil {
			fail(groupMappingError(err))
		}
	},
}

// runClaimGroupDeleteCmd is `sso groups delete`: it resolves the group, confirms by its label, and
// deletes it.
func runClaimGroupDeleteCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	client, err := groupMappingClientFor()
	if err != nil {
		return err
	}
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	list := claimGroupChoices(client)
	ref, err := resolveOrgChoice(claimGroupPickSpec(gmCmdDelete), id, gmDeleteFlags.Group, list)
	if err != nil {
		return err
	}
	if cmdmeta.DryRunRequested(cmd) {
		return printDryRun(p, removalResult(govKindClaimGroup, ref), "Would delete claim group "+orgRefLabel(ref))
	}
	announceResolvedChoice(ref.Summary, "Deleting")
	ok, err := confirmChangeByName(gmDeleteFlags.Yes, "alethia sso groups delete "+shellQuote(ref.ID),
		"Delete this claim group?",
		"Every mapping that reads it is deleted and undone: people leave the teams it linked and lose the roles it gave.",
		func() string { return learnOrgRefName(&ref, list) })
	if err != nil || !ok {
		return err
	}
	return runClaimGroupDelete(client, p, ref)
}

// runClaimGroupDelete deletes a claim group and says how many mappings went with it.
func runClaimGroupDelete(c groupMappingClient, p *Printer, ref orgRef) error {
	deleted, err := c.DeleteClaimGroup(ref.ID)
	if err != nil {
		return notFoundHint(err, "alethia sso groups list")
	}
	sentence := "Deleted claim group " + orgRefLabel(ref)
	if deleted != nil && deleted.MappingsRemoved > 0 {
		sentence += fmt.Sprintf(", and the %d mapping(s) that read it", deleted.MappingsRemoved)
	}
	return printChange(p, removalResult(govKindClaimGroup, ref), sentence)
}

// errBothGroups refuses naming a claim group and a SCIM group for one mapping.
var errBothGroups = refusal(clierr.CodeInvalidUsage, "",
	"--group and --scim-group both name the group a mapping reads: pass one of them")

func init() {
	ssoGroupsCreateCmd.Flags().StringVar(&gmCreateFlags.Provider, "provider", "",
		"The SSO provider that sends the group; its provider id (okta)")
	ssoGroupsCreateCmd.Flags().StringVar(&gmCreateFlags.Label, "label", "",
		"A name for the group, for people only; it is never matched")
	ssoGroupsRenameCmd.Flags().StringVar(&gmRenameFlags.Group, "group", "",
		"Rename the claim group with this label or value, instead of naming its id")
	ssoGroupsRenameCmd.Flags().StringVar(&gmRenameFlags.Label, "label", "", "The group's new label")
	ssoGroupsDeleteCmd.Flags().StringVar(&gmDeleteFlags.Group, "group", "",
		"Delete the claim group with this label or value, instead of naming its id")
	addYesFlag(ssoGroupsDeleteCmd, &gmDeleteFlags.Yes)
	ssoGroupsCmd.AddCommand(ssoGroupsCreateCmd, ssoGroupsRenameCmd, ssoGroupsDeleteCmd, ssoGroupsSeenCmd)
}
