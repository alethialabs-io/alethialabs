// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaSignInPolicy is the registry's entries for the sign-in policy: the second-factor requirement, phishing-resistant factors only, IdP MFA, the absolute and idle session lifetimes, and each member's second-factor status.
//
// Empty on purpose (EDN-P0, #8649): the seams unit joins this family in commandRegistry so that
// EDN-P-sign-in-policy (#8661) adds its commands and their entries in its own files and never edits a shared list. The
// family's commands hang under `alethia sign-in-policy`, sit in the Organization help group, and register through
// the init() of their own sign_in_policy*.go file, as sso.go does. Every runnable command gets an entry here
// with its facts and literal examples, and every command that takes input gets an interactive form.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaSignInPolicy = []cmdmeta.Meta{}
