// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

// The fields of `alethia sign-in-policy set` (#8661): what it takes, said once, read by the form,
// the refusal and the docs table on docsSignInPolicyPage.
//
// They join orgFields from this file's init rather than from the shared table, so this unit adds its
// rows without editing a list another unit owns, and they answer to the guards every orgFields row
// answers to: a field names a real flag (hyg_cli_orgform_test.go), and the docs table after
// `{/* fieldspec: alethia sign-in-policy set */}` mirrors the spec. Nothing reads orgFields while
// package variables are initialized: every lookup runs inside a command, after init.

// docsSignInPolicyPage is the reference page of the sign-in policy commands, from the repository root.
const docsSignInPolicyPage = "apps/docs/content/docs/reference/cli/identity/sign-in-policy.mdx"

// sipCmdSet is the command that changes the policy.
const sipCmdSet = "alethia sign-in-policy set"

// Field keys of `sign-in-policy set`.
const (
	sipKeySecondFactor = "require-second-factor"
	sipKeyPasskeyOnly  = "phishing-resistant-only"
	sipKeyIdpMfa       = "require-idp-mfa"
	sipKeyMaxAge       = "session-max-age"
	sipKeyIdle         = "session-idle"
)

// signInPolicyFields are `sign-in-policy set`'s fields, in the form's order.
var signInPolicyFields = []orgField{
	{
		Command: sipCmdSet, Key: sipKeySecondFactor, Title: "Require a second factor",
		Description: "on: every member must prove an authenticator app, a passkey or a security key before they act; off: stop requiring it",
		Flag:        sipKeySecondFactor, Page: docsSignInPolicyPage,
	},
	{
		Command: sipCmdSet, Key: sipKeyPasskeyOnly, Title: "Passkeys and security keys only",
		Description: "on: only a passkey or security key counts as the second factor; off: an authenticator app counts too",
		Flag:        sipKeyPasskeyOnly, Page: docsSignInPolicyPage,
	},
	{
		Command: sipCmdSet, Key: sipKeyIdpMfa, Title: "Require MFA at the identity provider",
		Description: "on: a member who signs in through the identity provider must have done MFA there; off: stop requiring it",
		Flag:        sipKeyIdpMfa, Page: docsSignInPolicyPage,
	},
	{
		Command: sipCmdSet, Key: sipKeyMaxAge, Title: "Session lifetime",
		Description: "How long a session lives at most, from 1h to 30d (such as 12h or 7d, or minutes); default for the instance's",
		Flag:        sipKeyMaxAge, Page: docsSignInPolicyPage,
	},
	{
		Command: sipCmdSet, Key: sipKeyIdle, Title: "Idle timeout",
		Description: "How long a session may sit unused, from 15m to 7d (such as 30m or 8h, or minutes); none for no limit",
		Flag:        sipKeyIdle, Page: docsSignInPolicyPage,
	},
}

func init() {
	orgFields = append(orgFields, signInPolicyFields...)
}
