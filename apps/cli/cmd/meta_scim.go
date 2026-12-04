// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaScim is the registry's entries for SCIM provisioning: connections, their credentials (the secret is shown once, by the CLI, to the person who created it), rotation, revocation and expiry, the OAuth client, and the JIT status.
//
// Empty on purpose (EDN-P0, #8649): the seams unit joins this family in commandRegistry so that
// EDN-P-scim (#8659) adds its commands and their entries in its own files and never edits a shared list. The
// family's commands hang under `alethia scim`, sit in the Organization help group, and register through
// the init() of their own scim*.go file, as sso.go does. Every runnable command gets an entry here
// with its facts and literal examples, and every command that takes input gets an interactive form.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaScim = []cmdmeta.Meta{}
