// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cmd

// fakeAuditStream holds what the in-memory fake answers, and records, for the alethia audit-stream commands.
//
// Empty on purpose (EDN-P0, #8649): fakeClient (fake_test.go) embeds it, so EDN-P-audit-stream (#8660) adds its fields
// here and its fake methods (on *fakeClient, which can read the shared err field) in this file, and
// never edits fake_test.go.
type fakeAuditStream struct{}
