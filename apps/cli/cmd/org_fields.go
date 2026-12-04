// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import (
	"github.com/spf13/cobra"

	"github.com/alethialabs-io/alethialabs/apps/cli/pkg/spec"
)

// The field spec for the org noun group — org, members, teams, roles, grants, sso, whoami.
//
// A CLI command that takes a value renders that value four times: as a flag or a positional, as a
// question in an interactive form, as the thing an error message tells you to pass, and as a row in
// the docs. Nothing made those four agree, and in this group they had already come apart in a way a
// reader could feel:
//
//   - `members remove`, `teams delete`, `roles delete`, `grants remove` and `sso get` each took an
//     opaque id as a REQUIRED positional. The only way to get one was to run the group's `list`
//     first and copy a uuid across by eye — the copied handoff this programme exists to remove.
//   - `alethia roles delete owner` printed "Role deleted" and deleted nothing: the server's DELETE
//     filters on `is_builtin = false`, so naming a built-in is a silent no-op that answers ok.
//   - the docs page for roles/grants/sso said every command takes `--org` while only `members`
//     and `teams` registered it. Closed by #3817: the ROOT registers it now and every command
//     inherits it, so the pages were right and the tree was wrong.
//
// This is the one place those fields are described. The forms and the refusal messages READ their
// wording from here rather than repeating it, so the form and the spec cannot disagree by
// construction; hyg_cli_orgform_test.go checks the other renderings — that the flag or positional
// named here exists on the real cobra command, and that the docs page named here carries the same
// rows in the same order.
//
// It is deliberately local, the way auth_fields.go is. The general field-spec kit is #3661's; this
// is one noun group's fields, described once.
// orgField is spec.Field. The struct declared here was one of five near-identical copies across the
// noun groups, each carrying a comment naming #3661 as where they converge. This is that
// convergence; an ALIAS rather than a new type so every literal in this file and every call site
// elsewhere reads unchanged. What the columns mean is documented once, on spec.Field.
type orgField = spec.Field

// Field keys. Constants rather than literals so a typo is a compile error and a rename reaches the
// form and the spec together.
const (
	orgFieldKeyOrg           = "org"
	orgFieldKeyEmail         = "email"
	orgFieldKeyRole          = "role"
	orgFieldKeyMember        = "member"
	orgFieldKeyName          = "name"
	orgFieldKeyTeam          = "team"
	orgFieldKeyPermissions   = "permissions"
	orgFieldKeyPrincipalType = "principal-type"
	orgFieldKeyPrincipal     = "principal"
	orgFieldKeyEffect        = "effect"
	orgFieldKeyBoundRole     = "bound-role"
	orgFieldKeyPermission    = "permission"
	orgFieldKeyResourceType  = "resource-type"
	orgFieldKeyResource      = "resource"
	orgFieldKeyGrant         = "grant"
	orgFieldKeyProvider      = "provider"
	orgFieldKeyRename        = "rename"
	orgFieldKeyProviderID    = "provider-id"
	orgFieldKeyProtocol      = "protocol"
	orgFieldKeyDomain        = "domain"
	orgFieldKeyIssuer        = "issuer"
	orgFieldKeyClientID      = "client-id"
	orgFieldKeyClientSecret  = "client-secret"
	orgFieldKeyEntryPoint    = "entry-point"
	orgFieldKeyCert          = "cert"
	orgFieldKeyIdpEntityID   = "idp-entity-id"
	orgFieldKeyIdpMetadata   = "idp-metadata-url"
	orgFieldKeyIdpMetaFile   = "idp-metadata-file"
)

// Docs pages, relative to the repository root.
const (
	docsOrganizationsPage = "apps/docs/content/docs/reference/cli/organizations.mdx"
	docsAccessPage        = "apps/docs/content/docs/reference/cli/access.mdx"
)

// orgFields is the spec. One entry per value a command in this group takes from a person.
//
// Order inside a command is the order of its docs table, of its form, and of `--help`.
var orgFields = []orgField{
	{
		Command:     "alethia org switch",
		Key:         orgFieldKeyOrg,
		Title:       "Organization",
		Description: "The organization to make active; its id, slug, or name",
		Arg:         "[org]",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia members add",
		Key:         orgFieldKeyEmail,
		Title:       "Email",
		Description: "Who to invite; they get an invitation at this address",
		Arg:         "[email]",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia members add",
		Key:         orgFieldKeyRole,
		Title:       "Role",
		Description: "What the invited member may do, from the org's roles",
		Flag:        "role",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia members remove",
		Key:         orgFieldKeyMember,
		Title:       "Member",
		Description: "Who to remove; name them by email rather than copying a member id",
		Arg:         "[member_id]",
		Selector:    "email",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia teams create",
		Key:         orgFieldKeyName,
		Title:       "Name",
		Description: "What the team is called, so a list of teams is a list of purposes",
		Arg:         "[name]",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia teams delete",
		Key:         orgFieldKeyTeam,
		Title:       "Team",
		Description: "Which team to delete; name it rather than copying a team id",
		Arg:         "[team_id]",
		Selector:    "name",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia teams members list",
		Key:         orgFieldKeyTeam,
		Title:       "Team",
		Description: "Which team's members to show; its name",
		Flag:        "team",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia teams members add",
		Key:         orgFieldKeyTeam,
		Title:       "Team",
		Description: "Which team to add them to; its name",
		Flag:        "team",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia teams members add",
		Key:         orgFieldKeyMember,
		Title:       "Member",
		Description: "Who to add, from the organization's active members; name them by email rather than copying a user id",
		Arg:         "[user_id]",
		Selector:    "email",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia teams members remove",
		Key:         orgFieldKeyTeam,
		Title:       "Team",
		Description: "Which team to remove them from; its name",
		Flag:        "team",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia teams members remove",
		Key:         orgFieldKeyMember,
		Title:       "Member",
		Description: "Who to remove, from the people on the team; name them by email rather than copying a user id",
		Arg:         "[user_id]",
		Selector:    "email",
		Page:        docsOrganizationsPage,
	},
	{
		Command:     "alethia roles create",
		Key:         orgFieldKeyName,
		Title:       "Name",
		Description: "What the custom role is called",
		Arg:         "[name]",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia roles create",
		Key:         orgFieldKeyPermissions,
		Title:       "Permissions",
		Description: "The resource:action keys the role carries, offered from the server's own catalog",
		Flag:        "permission",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia roles update",
		Key:         orgFieldKeyRole,
		Title:       "Role",
		Description: "Which custom role to change; built-in templates cannot be changed",
		Arg:         "[role_id]",
		Selector:    "name",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia roles update",
		Key:         orgFieldKeyRename,
		Title:       "New name",
		Description: "What the role is called from now on; unchanged when not given",
		Flag:        "rename",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia roles update",
		Key:         orgFieldKeyPermissions,
		Title:       "Permissions",
		Description: "The role's whole new set of resource:action keys, offered with the current ones ticked; unchanged when not given",
		Flag:        "permission",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia roles delete",
		Key:         orgFieldKeyRole,
		Title:       "Role",
		Description: "Which custom role to delete; built-in templates cannot be deleted",
		Arg:         "[role_id]",
		Selector:    "name",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia grants add",
		Key:         orgFieldKeyPrincipalType,
		Title:       "Principal kind",
		Description: "Whether the grant binds a user or a team",
		Flag:        "principal-type",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia grants add",
		Key:         orgFieldKeyPrincipal,
		Title:       "Principal",
		Description: "Who the grant is for — an email, a team name, or the id itself",
		Flag:        "principal",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia grants add",
		Key:         orgFieldKeyEffect,
		Title:       "Effect",
		Description: "Whether this grant allows or explicitly denies; a deny always wins",
		Flag:        "effect",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia grants add",
		Key:         orgFieldKeyBoundRole,
		Title:       "Role",
		Description: "The role to bind, by name or id (give this or a permission, never both)",
		Flag:        "role",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia grants add",
		Key:         orgFieldKeyPermission,
		Title:       "Permission",
		Description: "The single resource:action key to bind (give this or a role, never both)",
		Flag:        "permission",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia grants add",
		Key:         orgFieldKeyResourceType,
		Title:       "Resource kind",
		Description: "What kind of thing the grant is scoped to; org means org-wide",
		Flag:        "resource-type",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia grants add",
		Key:         orgFieldKeyResource,
		Title:       "Resource",
		Description: "Which one thing of that kind the grant is scoped to; the whole kind when none is given",
		Flag:        "resource",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia grants remove",
		Key:         orgFieldKeyGrant,
		Title:       "Grant",
		Description: "Which grant to revoke; pick it from the org's grants rather than copying an id",
		Arg:         "[grant_id]",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso get",
		Key:         orgFieldKeyProvider,
		Title:       "Provider",
		Description: "Which configured provider to show; name it by its email domain",
		Arg:         "[id]",
		Selector:    "domain",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyProviderID,
		Title:       "Provider id",
		Description: "A short lowercase slug for the provider, used in sign-in URLs and in the DNS record that verifies its domain",
		Arg:         "[provider_id]",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyProtocol,
		Title:       "Protocol",
		Description: "Which standard the identity provider speaks: oidc or saml",
		Flag:        "type",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyDomain,
		Title:       "Domain",
		Description: "The email domain the provider signs people in for",
		Flag:        "domain",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyIssuer,
		Title:       "Issuer",
		Description: "OIDC only: the issuer URL, where its discovery document is read. SAML takes none; Alethia sets its SP entity ID",
		Flag:        "issuer",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyClientID,
		Title:       "Client ID",
		Description: "OIDC: the client id of the application registered at the identity provider",
		Flag:        "client-id",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyClientSecret,
		Title:       "Client secret",
		Description: "OIDC: the application's client secret; pipe it in with --client-secret-stdin",
		Flag:        "client-secret",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyEntryPoint,
		Title:       "IdP single sign-on URL",
		Description: "SAML: the identity provider's single sign-on URL",
		Flag:        "entry-point",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyCert,
		Title:       "Signing certificate",
		Description: "SAML: the identity provider's signing certificate (PEM); paste it, or pass the file with --cert-file",
		Flag:        "cert-file",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyIdpEntityID,
		Title:       "IdP entity ID",
		Description: "SAML: the identity provider's own entity ID, never Alethia's SP entity ID",
		Flag:        "idp-entity-id",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyIdpMetadata,
		Title:       "IdP metadata URL",
		Description: "SAML: the identity provider's metadata URL, read once; it fills the sign-on URL, certificate and entity ID you leave out",
		Flag:        "idp-metadata-url",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso create",
		Key:         orgFieldKeyIdpMetaFile,
		Title:       "IdP metadata file",
		Description: "SAML: a file holding the identity provider's metadata XML; it fills what you leave out, as the URL does",
		Flag:        "idp-metadata-file",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyProvider,
		Title:       "Provider",
		Description: "Which configured provider to change; name it by its email domain",
		Arg:         "[id]",
		Selector:    "domain",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyDomain,
		Title:       "Domain",
		Description: "The email domain the provider serves from now on; it must be verified again",
		Flag:        "new-domain",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyIssuer,
		Title:       "Issuer",
		Description: "OIDC only: the issuer URL; changing it is refused while anyone signs in through the provider",
		Flag:        "issuer",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyClientID,
		Title:       "Client ID",
		Description: "OIDC: the client id of the application registered at the identity provider",
		Flag:        "client-id",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyClientSecret,
		Title:       "Client secret",
		Description: "OIDC: the application's client secret; pipe it in with --client-secret-stdin",
		Flag:        "client-secret",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyEntryPoint,
		Title:       "IdP single sign-on URL",
		Description: "SAML: the identity provider's single sign-on URL",
		Flag:        "entry-point",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyCert,
		Title:       "Signing certificate",
		Description: "SAML: the identity provider's signing certificate (PEM); paste it, or pass the file with --cert-file",
		Flag:        "cert-file",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyIdpEntityID,
		Title:       "IdP entity ID",
		Description: "SAML: the identity provider's own entity ID, never Alethia's SP entity ID",
		Flag:        "idp-entity-id",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyIdpMetadata,
		Title:       "IdP metadata URL",
		Description: "SAML: the identity provider's metadata URL, read once; it fills the sign-on URL, certificate and entity ID you leave out",
		Flag:        "idp-metadata-url",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso update",
		Key:         orgFieldKeyIdpMetaFile,
		Title:       "IdP metadata file",
		Description: "SAML: a file holding the identity provider's metadata XML; it fills what you leave out, as the URL does",
		Flag:        "idp-metadata-file",
		Page:        docsAccessPage,
	},
	{
		Command:     "alethia sso delete",
		Key:         orgFieldKeyProvider,
		Title:       "Provider",
		Description: "Which configured provider to remove; name it by its email domain",
		Arg:         "[id]",
		Selector:    "domain",
		Page:        docsAccessPage,
	},
}

// mustOrgField returns the spec for one field.
//
// It panics on a miss, and that is the right failure: both arguments are constants in this package,
// so a miss is a programming error, and the alternative — a zero orgField — is a form that opens
// with an empty title and asks the user for something unnamed. The behavioural tests drive every
// prompt, so an unresolvable key cannot ship.
func mustOrgField(command, key string) orgField {
	return orgGroup().Must(command, key)
}

// orgGroup wraps the org & identity group's table in the shared kit, so the lookup, the flag
// registration and the docs rendering are the ones every other group uses rather than five copies
// of each.
func orgGroup() spec.Group {
	return spec.Group{Name: "org", Source: "org_fields.go", Fields: orgFields}
}

// orgGroupRoots are the top-level commands this noun group owns. Used to derive the group's
// commands from the live tree, so a new subcommand joins the guards without anyone remembering to
// add it.
var orgGroupRoots = []string{"org", "members", "teams", "roles", "grants", "sso", "whoami"}

// orgGroupCommands returns every RUNNABLE command under orgGroupRoots. Derived from the tree rather
// than listed, for the reason hyg_cli_confirm_test.go records at length: a hand-written list of
// what a guard watches stops covering silently.
//
// "Runnable", not "leaf", for the same reason authGroupCommands gives: a group command with a Run
// of its own would sit outside every guard below. `whoami` is a runnable ROOT here, which a
// children-only walk would miss entirely.
func orgGroupCommands(root *cobra.Command) []*cobra.Command {
	inGroup := map[string]bool{}
	for _, r := range orgGroupRoots {
		inGroup[r] = true
	}
	var out []*cobra.Command
	for _, top := range root.Commands() {
		if !inGroup[top.Name()] {
			continue
		}
		var walk func(c *cobra.Command)
		walk = func(c *cobra.Command) {
			if c.Run != nil || c.RunE != nil {
				out = append(out, c)
			}
			for _, child := range c.Commands() {
				walk(child)
			}
		}
		walk(top)
	}
	return out
}
