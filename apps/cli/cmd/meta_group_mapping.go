// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaGroupMapping is the registry's entries for IdP group mappings: the claim groups, each group's mapping to a team or a member role, the group source and claim settings, and the link-team preview.
//
// Empty on purpose (EDN-P0, #8649): the seams unit joins this family in commandRegistry so that
// EDN-P-group-mapping (#8658) adds its commands and their entries in its own files and never edits a shared list. The
// family's commands hang under `alethia sso groups`, sit in the Organization help group, and register through
// the init() of their own group_mapping*.go file, as sso.go does. Every runnable command gets an entry here
// with its facts and literal examples, and every command that takes input gets an interactive form.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaGroupMapping = []cmdmeta.Meta{}
