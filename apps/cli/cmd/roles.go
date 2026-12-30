// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/clierr"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"
	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/utils/ui"
	"github.com/alethialabs-io/alethialabs/packages/core/api"
	"github.com/charmbracelet/huh"
	"github.com/spf13/cobra"
)

var rolesCmd = &cobra.Command{
	Use:     "roles",
	Aliases: []string{"role"},
	Short:   "Manage RBAC roles",
	Long: `Roles are permission bundles. The four built-in templates (owner, admin,
operator, viewer) are read-only; custom roles are org-scoped and editable. List,
create, update, and delete the active organization's roles. Creating a custom role,
adding permissions to one or renaming it requires an Enterprise license; removing
permissions from one and deleting one work on any plan. If a deny uses the role, those
give back what the deny excluded, so you must hold those permissions yourself.`,
}

var rolesListCmd = &cobra.Command{
	Use:   "list",
	Short: "List roles (built-in templates + custom roles)",
	Long: `List every role the active organization can bind: the four built-in templates and
its custom roles, each with the number of permissions it carries. Under --output json each
role lists its permission keys.`,
	Args: cobra.NoArgs,
	Run: func(cmd *cobra.Command, args []string) {
		token, err := getAuthToken()
		if err != nil {
			fail(err)
		}
		client := api.NewClient(token)
		if err := runListCommand(cmd, roleListView, client.ListRoles); err != nil {
			fail(err)
		}
	},
}

var roleListColumns = []string{"Name", "Built-in", "Permissions", "ID"}

// roleListView is how `roles list` is drawn.
var roleListView = listView[api.Role]{
	Spinner: "Fetching roles...",
	Title:   "roles",
	Empty:   "No roles found.",
	Columns: roleListColumns,
	Rows:    roleRows,
}

// roleRows projects roles into plain table rows; built-ins are flagged with the
// brand marker and permissions render as a count.
func roleRows(roles []api.Role, outFmt string) [][]string {
	rows := make([][]string, len(roles))
	for i, r := range roles {
		rows[i] = []string{r.Name, ui.Cell(outFmt, ui.WireBool(r.IsBuiltin), ui.YesNo(r.IsBuiltin)), strconv.Itoa(len(r.PermissionKeys)), r.ID}
	}
	return rows
}

// runRolesList fetches and renders the roles (non-interactive path).
func runRolesList(c apiClient, out io.Writer, format string) error {
	roles, err := c.ListRoles()
	if err != nil {
		return governanceError(err)
	}
	return renderList(out, format, roleListView, roles)
}

var rolePermissions []string

var rolesCreateCmd = &cobra.Command{
	Use:   "create [name]",
	Short: "Create a custom role",
	Long: `Create a custom role with a set of permissions. Repeat --permission for
multiple keys (each is a resource:action key, e.g. project:deploy); with no --permission
on a terminal, the keys are offered as a list from the control plane's own catalog.
--dry-run checks the input and creates nothing.

Authoring custom roles requires an Enterprise license.`,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runRolesCreateCmd(cmd, args); err != nil {
			fail(governanceError(err))
		}
	},
}

// runRolesCreateCmd is `roles create`: it reads the name and the permission keys, asks for what
// is missing, and creates the role.
func runRolesCreateCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	name := ""
	if len(args) > 0 {
		name = strings.TrimSpace(args[0])
	}
	if name == "" {
		name, err = promptName("alethia roles create", orgFieldKeyName)
		if err != nil {
			return err
		}
	}
	permissions := rolePermissions
	// A role with no permissions is one the server accepts (`permission_keys` defaults to []),
	// so a scripted caller who omits --permission is not refused. On a terminal it is asked,
	// because a role that grants nothing is almost never what someone meant to create.
	if len(permissions) == 0 && canPromptForm() {
		permissions, err = promptRolePermissions(client, nil)
		if err != nil {
			return err
		}
	}
	return runRolesCreate(client, p, name, permissions, cmdmeta.DryRunRequested(cmd))
}

// roleRequest is the request `roles create` sends, as a dry run reports it.
type roleRequest struct {
	Name           string   `json:"name"`
	PermissionKeys []string `json:"permission_keys"`
}

// runRolesCreate creates a custom role and confirms it.
func runRolesCreate(c apiClient, p *Printer, name string, permissionKeys []string, dryRun bool) error {
	if dryRun {
		keys := append([]string{}, permissionKeys...)
		return printDryRun(p, MutationResult{
			ID: name, Kind: govKindRole, Action: ResultCreated,
			Object: plannedRequest{Request: roleRequest{Name: name, PermissionKeys: keys}},
		}, fmt.Sprintf("Would create role %s with %d permission(s)", name, len(keys)))
	}
	role, err := c.CreateRole(name, permissionKeys)
	if err != nil {
		return err
	}
	if role == nil {
		return errNoRecord("role")
	}
	return printChange(p, MutationResult{ID: role.ID, Kind: govKindRole, Action: ResultCreated, Object: role},
		fmt.Sprintf("Created role %s (%s) with %d permission(s)", role.Name, role.ID, len(role.PermissionKeys)))
}

// rolesUpdateName is the --name selector: name the custom role to change instead of copying a role
// id out of `roles list`.
var rolesUpdateName string

// rolesUpdateRename is --rename: the role's new name. Empty keeps the current one.
var rolesUpdateRename string

// rolesUpdatePermissions is --permission on `roles update`: the role's WHOLE new key set. Not given
// keeps the current keys.
var rolesUpdatePermissions []string

var rolesUpdateCmd = &cobra.Command{
	Use:   "update [role_id]",
	Short: "Change a custom role's name or permissions",
	Long: `Change a custom role: give it a new name with --rename, or a new set of permissions with
--permission (repeat it for each resource:action key). --permission REPLACES the role's keys:
the role carries exactly the keys you pass, and every grant that binds the role picks up the
change. What you do not pass stays as it is.

Name the role with --name, or pass the role id; with neither on a terminal, pick from the
organization's custom roles. With no --rename and no --permission on a terminal, you are asked
for both, starting from the role's current name and with its current keys ticked. --dry-run
shows the role as it would be saved and changes nothing.

The four built-in templates cannot be changed. Adding a permission or renaming a role requires
an Enterprise license; removing permissions works on any plan.` + propagatingHelp,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runRolesUpdateCmd(cmd, args); err != nil {
			fail(governanceError(err))
		}
	},
}

// updatableRolePickSpec is how `roles update` asks which role: the custom roles only, since a
// built-in template cannot be changed.
var updatableRolePickSpec = orgPickSpec{
	Field:   mustOrgField("alethia roles update", orgFieldKeyRole),
	Noun:    "custom role",
	ListCmd: "alethia roles list",
	Empty: "this organization has no custom roles — the four built-in templates " +
		"(owner, admin, operator, viewer) cannot be changed",
}

// roleUpdate is what `roles update` will save: the role's whole new state.
type roleUpdate struct {
	Name           string
	PermissionKeys []string
}

// roleUpdateRequest is the request `roles update` sends, as a dry run reports it.
type roleUpdateRequest struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	PermissionKeys []string `json:"permission_keys"`
}

// findCustomRole returns the role with id among roles. A built-in template is refused, as it is by
// `roles delete`: the route answers 404 for one, and saying why is the better answer. An id the
// list does not carry is not-found, because the update needs the role's current state to keep what
// the caller is not changing.
func findCustomRole(roles []api.Role, id string) (api.Role, error) {
	for _, r := range roles {
		if r.ID != id {
			continue
		}
		if r.IsBuiltin {
			return r, refusal(clierr.CodeConflict, "alethia roles list",
				"%s is a built-in role and cannot be changed; only custom roles can", r.Name)
		}
		return r, nil
	}
	return api.Role{}, updatableRolePickSpec.notFound("no custom role with id %q", id)
}

// resolveRoleUpdate decides what `roles update` saves from what was passed. Each of --rename and
// --permission replaces its own half and leaves the other as it is. With neither, the form asks for
// both, starting from the current role; with neither and no form, the refusal names both flags.
func resolveRoleUpdate(current api.Role, catalog []string, rename string, permissions []string, permissionsGiven bool) (roleUpdate, error) {
	rename = strings.TrimSpace(rename)
	if rename == "" && !permissionsGiven {
		return promptRoleUpdate(current, catalog)
	}
	out := roleUpdate{Name: current.Name, PermissionKeys: append([]string{}, current.PermissionKeys...)}
	if rename != "" {
		out.Name = rename
	}
	if permissionsGiven {
		out.PermissionKeys = append([]string{}, permissions...)
	}
	return out, nil
}

// promptRoleUpdate asks for a role's new name and keys, starting from its current ones.
//
// The key list is the server's own catalog (permissionCatalog), plus any key the role already
// carries that the catalog does not, so a key can be unticked even if it has left the catalog.
func promptRoleUpdate(current api.Role, catalog []string) (roleUpdate, error) {
	nameField := mustOrgField("alethia roles update", orgFieldKeyRename)
	permField := mustOrgField("alethia roles update", orgFieldKeyPermissions)
	if !canPromptForm() {
		return roleUpdate{}, refuseNoForm(nameField, permField)
	}
	keys := append([]string{}, catalog...)
	for _, k := range current.PermissionKeys {
		if !slices.Contains(keys, k) {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return roleUpdate{}, errNoPermissionCatalog
	}
	options := make([]huh.Option[string], len(keys))
	for i, k := range keys {
		options[i] = huh.NewOption(k, k)
	}
	name := current.Name
	chosen := append([]string{}, current.PermissionKeys...)
	if err := runHuhForm(
		huh.NewGroup(
			huh.NewInput().
				Title(nameField.Title).
				Description(nameField.Description).
				Value(&name).
				Validate(requireNonEmpty("name")),
			huh.NewMultiSelect[string]().
				Title(permField.Title).
				Description(permField.Description).
				Options(options...).
				Value(&chosen),
		),
	); err != nil {
		return roleUpdate{}, err
	}
	return roleUpdate{Name: strings.TrimSpace(name), PermissionKeys: chosen}, nil
}

// runRolesUpdateCmd is `roles update`: it resolves the role, reads its current state, works out the
// new one from the flags or the form, and saves it.
func runRolesUpdateCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	ref, err := resolveOrgChoice(updatableRolePickSpec, id, rolesUpdateName, deletableRoleChoices(client))
	if err != nil {
		return err
	}
	roles, err := client.ListRoles()
	if err != nil {
		return err
	}
	current, err := findCustomRole(roles, ref.ID)
	if err != nil {
		return err
	}
	change, err := resolveRoleUpdate(current, permissionCatalog(roles), rolesUpdateRename,
		rolesUpdatePermissions, cmd.Flags().Changed("permission"))
	if err != nil {
		return err
	}
	return runRolesUpdate(client, p, current, change, cmdmeta.DryRunRequested(cmd))
}

// runRolesUpdate saves a custom role's new name and keys, keeping its description, and confirms it.
func runRolesUpdate(c apiClient, p *Printer, current api.Role, change roleUpdate, dryRun bool) error {
	keys := append([]string{}, change.PermissionKeys...)
	if dryRun {
		return printDryRun(p, MutationResult{
			ID: current.ID, Kind: govKindRole, Action: ResultUpdated,
			Object: plannedRequest{Request: roleUpdateRequest{ID: current.ID, Name: change.Name, PermissionKeys: keys}},
		}, fmt.Sprintf("Would update role %s to %s with %d permission(s)", current.Name, change.Name, len(keys)))
	}
	role, state, err := c.UpdateRole(current.ID, change.Name, current.Description, keys)
	if err != nil {
		return notFoundHint(err, updatableRolePickSpec.ListCmd)
	}
	if role == nil {
		return errNoRecord("role")
	}
	line := fmt.Sprintf("Updated role %s (%s) with %d permission(s)", role.Name, role.ID, len(role.PermissionKeys))
	if state == api.GrantRevokePropagating {
		line += ". Removing the access of the permissions you took away has not finished everywhere yet; it is retried automatically."
	}
	return printChange(p, MutationResult{ID: role.ID, Kind: govKindRole, Action: ResultUpdated, Object: role, State: state}, line)
}

// rolesDeleteYes is the --yes opt-in: skip the confirmation prompt (and make the
// command usable with --no-input).
var rolesDeleteYes bool

// rolesDeleteName is the --name selector: name the custom role to delete instead of copying a role
// id out of `roles list`.
var rolesDeleteName string

var rolesDeleteCmd = &cobra.Command{
	Use:   "delete [role_id]",
	Short: "Delete a custom role",
	Long: `Delete a custom role. Grants that bind it are removed with it. This cannot be
undone.

Name the role with --name, or pass the role id; with neither on a terminal, pick from the
organization's custom roles. You confirm by typing the role's name. With nobody to ask,
pass --yes. --dry-run names the role that would be deleted and deletes nothing.

The four built-in templates cannot be deleted: they are not offered, and naming one is
refused.` + propagatingHelp,
	Args: cobra.MaximumNArgs(1),
	Run: func(cmd *cobra.Command, args []string) {
		if err := runRolesDeleteCmd(cmd, args); err != nil {
			fail(governanceError(err))
		}
	},
}

// errBuiltinRole is the refusal for a delete that names one of the four templates.
func errBuiltinRole(name string) error {
	return refusal(clierr.CodeConflict, "alethia roles list",
		"%s is a built-in role and cannot be deleted; only custom roles can", name)
}

// checkDeletableRole looks a role id up in the organization's roles. A built-in template is
// refused: the control plane's delete skips one and still answers ok, so sending it would report
// a deletion that did not happen. A role the list knows gives the reference its name. An id the
// list does not carry is passed on unchanged, and the control plane answers for it.
func checkDeletableRole(c roleLister, ref orgRef) (orgRef, error) {
	if ref.Name != "" {
		return ref, nil
	}
	roles, err := c.ListRoles()
	if err != nil {
		return ref, err
	}
	for _, r := range roles {
		if r.ID != ref.ID {
			continue
		}
		if r.IsBuiltin {
			return ref, errBuiltinRole(r.Name)
		}
		ref.Name = r.Name
	}
	return ref, nil
}

// runRolesDeleteCmd is `roles delete`: it resolves the role, refuses a built-in one, confirms by
// the role's name, and deletes it.
func runRolesDeleteCmd(cmd *cobra.Command, args []string) error {
	p := resultPrinter(cmd)
	token, err := getAuthToken()
	if err != nil {
		return err
	}
	client := api.NewClient(token)
	id := ""
	if len(args) > 0 {
		id = args[0]
	}
	ref, err := resolveOrgChoice(deletableRolePickSpec, id, rolesDeleteName, deletableRoleChoices(client))
	if err != nil {
		return err
	}
	if ref, err = checkDeletableRole(client, ref); err != nil {
		return err
	}
	if cmdmeta.DryRunRequested(cmd) {
		return printDryRun(p, removalResult(govKindRole, ref), "Would delete role "+orgRefLabel(ref))
	}
	announceResolvedChoice(ref.Summary, "Deleting")
	ok, err := confirmChangeByName(rolesDeleteYes, "alethia roles delete "+shellQuote(ref.ID),
		"Delete this role?", "Grants referencing it are removed too. This cannot be undone.",
		func() string { return orgRefLabel(ref) })
	if err != nil || !ok {
		return err
	}
	return runRolesDelete(client, p, ref)
}

// runRolesDelete deletes a custom role and confirms it, saying so when removing the access of the
// grants that assigned it has not finished yet.
func runRolesDelete(c apiClient, p *Printer, ref orgRef) error {
	state, err := c.DeleteRole(ref.ID)
	if err != nil {
		return notFoundHint(err, deletableRolePickSpec.ListCmd)
	}
	result := removalResult(govKindRole, ref)
	result.State = state
	if state == api.GrantRevokePropagating {
		return printChange(p, result,
			"Deleted role "+orgRefLabel(ref)+". Removing the access its grants gave has not finished yet; it is retried automatically.")
	}
	return printChange(p, result, "Deleted role "+orgRefLabel(ref))
}

func init() {
	addYesFlag(rolesDeleteCmd, &rolesDeleteYes)
	rolesCreateCmd.Flags().StringArrayVar(&rolePermissions, "permission", nil, "Permission key to grant (repeatable, e.g. project:deploy)")
	rolesDeleteCmd.Flags().StringVar(&rolesDeleteName, "name", "",
		"Delete the custom role with this name, instead of naming a role id")
	rolesUpdateCmd.Flags().StringVar(&rolesUpdateName, "name", "",
		"Change the custom role with this name, instead of naming a role id")
	rolesUpdateCmd.Flags().StringVar(&rolesUpdateRename, "rename", "", "Give the role this new name")
	rolesUpdateCmd.Flags().StringArrayVar(&rolesUpdatePermissions, "permission", nil,
		"Permission key the role carries from now on (repeatable; replaces the current set)")
	rolesCmd.AddCommand(rolesListCmd)
	rolesCmd.AddCommand(rolesCreateCmd)
	rolesCmd.AddCommand(rolesUpdateCmd)
	rolesCmd.AddCommand(rolesDeleteCmd)
	rootCmd.AddCommand(rolesCmd)
}
