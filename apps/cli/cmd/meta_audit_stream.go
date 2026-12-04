// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

import "github.com/alethialabs-io/alethialabs/apps/cli/pkg/cmdmeta"

// metaAuditStream is the registry's entries for audit-log streaming: destinations, their write-only secret, pause and resume, a test delivery, the delivery state, gaps and the published egress addresses.
//
// Empty on purpose (EDN-P0, #8649): the seams unit joins this family in commandRegistry so that
// EDN-P-audit-stream (#8660) adds its commands and their entries in its own files and never edits a shared list. The
// family's commands hang under `alethia audit-stream`, sit in the Organization help group, and register through
// the init() of their own audit_stream*.go file, as sso.go does. Every runnable command gets an entry here
// with its facts and literal examples, and every command that takes input gets an interactive form.
//
// Personal second-factor enrolment (TOTP, passkeys) is console-only and has no command here.
var metaAuditStream = []cmdmeta.Meta{}
